import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { opendir, lstat, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative } from "node:path";
import {
  Problem,
  codeLanguages,
  redact,
  type LanguageService,
  type NavigationResponse,
  type NavigationAction,
  type CodeLanguage,
  type NavigationHit,
  type NavigationServer,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
import { fingerprint } from "./agent-access";
import { projectRootAvailable } from "./project-folders";
import {
  assertProjectRoot,
  bytes,
  stamp,
  skip,
  sensitive,
} from "./project-snapshot";
import { definitions, symbolHits } from "./navigation-symbols";
import {
  inspectProgram,
  languageRequest,
  serverSupported,
  type LocalProgram,
  type Documents,
} from "./navigation-lsp";

type Binding = Omit<NavigationServer, "state" | "executable" | "stdio"> & {
  key: string;
  language: CodeLanguage;
  identity: string;
  selected: string;
  program: LocalProgram;
  failed?: boolean;
};
type ServerAction = Extract<
  NavigationAction,
  { kind: "bindServer" | "probeServer" | "unbindServer" }
>;
/** 与具体项目、目录和语言对应，移除项目不会将旧绑定复用于其他项目。 */
function serverKey(action: Pick<Binding, "language" | "project" | "folder">) {
  return fingerprint([action.language, action.project, action.folder]);
}

const unavailable = "导航设置、语言服务或目录已变化，请重新授权";
const languageVersion = "1.0";
/** 规则包只包含静态词法数据，升级后旧包不会静默替换或执行。 */
function packaged(language: CodeLanguage) {
  return JSON.stringify({
    version: languageVersion,
    language,
    ...definitions[language],
  });
}

/** 内置词法服务按项目启用，只有用户逐次授权后扫描目录。源文件、匹配和授权不写入索引。 */
export class CodeNavigation {
  private active?: AbortController;
  private ticket?: { token: string; key: string; selected?: string };
  private runningServer?: string;
  /** 与引擎共用单一资料库，不使用系统语言服务的安装目录。 */
  constructor(
    private db: Store,
    private request = languageRequest,
  ) {}
  /** 关闭服务后取消进行中的读取，未提交的批准同时作废。 */
  cancel() {
    this.active?.abort();
    this.ticket = undefined;
  }
  /** 专用安装目录由本机用户资料推导，拒绝符号链接和相对路径。 */
  private root() {
    const path = join(this.db.codexRoot(), "../..");
    if (!isAbsolute(path)) throw new Problem("需要独立的本机资料目录");
    return realpathSync.native(path);
  }
  /** 仅允许固定文件名；目录被替换时不得访问其内容。 */
  private file(language: CodeLanguage) {
    const root = join(this.root(), "navigation");
    if (
      existsSync(root) &&
      (!lstatSync(root).isDirectory() || realpathSync.native(root) !== root)
    )
      throw new Problem(unavailable);
    return join(root, language + ".json");
  }
  /** 核验包实际存在、无额外硬链接、未被篡改后才允许加载或删除。 */
  private available(language: CodeLanguage) {
    const file = this.file(language);
    if (!existsSync(file)) return false;
    const s = lstatSync(file),
      data = packaged(language);
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.size !== Buffer.byteLength(data) ||
      readFileSync(file, "utf8") !== data
    )
      throw new Problem("语言服务包异常，已停止加载");
    return true;
  }
  /** 每次按实际安装文件和仍存在的项目列出状态，不采用历史项目名称。 */
  private list() {
    const projects = this.db.chatProjects();
    const servers = this.db.records<Binding>("navigationLsp");
    return codeLanguages.map((language): LanguageService => {
      const enabled =
        this.db.record<string[]>("navigationProject", language) ?? [];
      const info: LanguageService = {
        language,
        externalSupported: serverSupported(),
        servers: servers
          .filter((b) => b.language === language)
          .map((b) => {
            const folder = projects
              .find((p) => p.id === b.project)
              ?.folders?.find((f) => f.id === b.folder);
            const state: NavigationServer["state"] =
              !folder ||
              folder.identity !== b.identity ||
              !projectRootAvailable(folder)
                ? "需重新绑定"
                : this.runningServer === b.key
                  ? "运行中"
                  : b.failed
                    ? "检测失败"
                    : "可用";
            return {
              project: b.project,
              folder: b.folder,
              executable: b.program.executable,
              stdio: b.program.stdio,
              name: b.name,
              version: b.version,
              checked: b.checked,
              definitions: b.definitions,
              references: b.references,
              state,
            };
          }),
        runtime:
          "Orbit 词法服务 " +
          languageVersion +
          " · Node " +
          process.versions.node,
        status: "未安装",
        location: "",
        projects: projects
          .filter((p) => enabled.includes(p.id))
          .map(({ id, name }) => ({ id, name })),
      };
      try {
        if (this.available(language)) {
          info.location = this.file(language);
          info.status =
            this.active && this.running.includes(language)
              ? "运行中"
              : "已安装";
        }
      } catch {
        info.status = "加载失败";
      }
      return info;
    });
  }
  // 同一时刻只允许一次导航查询，避免删除正在使用的语言包。
  private running: CodeLanguage[] = [];
  /** 预览票据绑定根目录身份、语言服务、操作与符号，窗口无法直接提交。 */
  private approve(
    action: NavigationAction,
    detail: string,
    services: LanguageService[],
    mode?: string,
    signature = "",
  ): NavigationResponse | undefined {
    const key = fingerprint([action, detail, signature]);
    if (mode === "preview") {
      this.ticket = { token: randomUUID(), key };
      return { services, confirmation: { detail, token: this.ticket.token } };
    }
    const ticket = this.ticket;
    this.ticket = undefined;
    if (!ticket || ticket.key !== key || ticket.token !== mode)
      throw new Problem("请在桌面窗口重新确认");
  }
  /** 用户选择的程序不得来自项目或私有资料目录。真实路径和文件身份都参与单次确认。 */
  private program(path: string, stdio: boolean) {
    try {
      return inspectProgram(path, stdio, [
        this.root(),
        ...this.db
          .chatProjects()
          .flatMap((p) => p.folders?.map((f) => f.path) ?? []),
      ]);
    } catch {
      throw new Problem(
        "程序不可用，请选择项目外的已安装本机可执行文件。仅支持 macOS 独立程序或 env node 入口。",
      );
    }
  }
  /** 探测只进行标准初始化，不发送源文件。解绑只移除这条关系，不卸载用户程序。 */
  private async server(
    action: ServerAction,
    services: LanguageService[],
    mode?: string,
  ): Promise<NavigationResponse> {
    const { language, project, folder } = action,
      key = serverKey(action);
    const old = this.db.record<Binding>("navigationLsp", key);
    const current = services.find((s) => s.language === language)!;
    const projectInfo = this.db.chatProjects().find((p) => p.id === project),
      root = projectInfo?.folders?.find((f) => f.id === folder);
    if (action.kind === "unbindServer") {
      if (!old) throw new Problem(unavailable);
      const preview = this.approve(
        action,
        [
          language,
          old.program.executable,
          projectInfo?.name,
          root?.path,
          "仅解除这个目录的绑定，保留系统程序和本机词法服务。",
        ].join("\n"),
        services,
        mode,
        fingerprint(old),
      );
      if (preview) return preview;
      this.db.dropRecord("navigationLsp", key);
      return { services: this.list() };
    }
    if (
      !root ||
      current.status !== "已安装" ||
      !current.projects.some((p) => p.id === project)
    )
      throw new Problem("请先安装本机导航并启用此项目");
    assertProjectRoot(root, this.root());
    const bind = action.kind === "bindServer";
    const picking = bind && mode?.startsWith("preview-lsp:");
    const selected = bind
      ? picking
        ? mode!.slice("preview-lsp:".length)
        : this.ticket?.selected
      : old?.selected;
    if (!selected || (!bind && old?.identity !== root.identity))
      throw new Problem("请先在桌面窗口选择并绑定程序");
    const program = this.program(
      selected,
      bind ? action.stdio : old!.program.stdio,
    );
    if (!bind && old?.program.fingerprint !== program.fingerprint)
      throw new Problem(unavailable);
    const detail = [
      language + " · " + projectInfo?.name,
      root.path,
      program.executable + (program.stdio ? " --stdio" : ""),
      program.node ? "运行时 · " + program.node : "独立程序",
      "仅以标准输入输出连接并核对 LSP 能力，禁网、只读、限时 15 秒。不会读取源代码或执行项目脚本。成功后仅绑定这个目录，不会在下次查询时自动运行。",
    ].join("\n");
    const preview = this.approve(
      action,
      detail,
      services,
      picking ? "preview" : mode,
      fingerprint([root.identity, program, old]),
    );
    if (preview) {
      if (this.ticket && bind) this.ticket.selected = selected;
      return preview;
    }
    const controller = (this.active = new AbortController());
    this.runningServer = key;
    try {
      const { info } = await this.request(program, language, controller.signal);
      const latest = this.db
        .chatProjects()
        .find((p) => p.id === project)
        ?.folders?.find((f) => f.id === folder);
      if (
        controller.signal.aborted ||
        latest?.identity !== root.identity ||
        !projectRootAvailable(root) ||
        !this.db.settings().appliedPreferences?.navigation ||
        !this.available(language) ||
        this.program(selected, program.stdio).fingerprint !==
          program.fingerprint
      )
        throw new Problem(unavailable);
      this.db.putRecord("navigationLsp", key, {
        ...info,
        checked: Date.now(),
        key,
        language,
        project,
        folder,
        identity: root.identity,
        selected,
        program,
      } satisfies Binding);
    } catch (e) {
      if (!bind && old && !controller.signal.aborted)
        this.db.putRecord("navigationLsp", key, { ...old, failed: true });
      throw e;
    } finally {
      this.active = undefined;
      this.runningServer = undefined;
    }
    return { services: this.list() };
  }
  /** 安装不读取项目，移除需确认实际关联范围。每次查询仅遍历指定项目内的单个已绑定目录。 */
  async handle(
    action: NavigationAction,
    mode?: string,
  ): Promise<NavigationResponse> {
    if (!this.db.settings().appliedPreferences?.navigation)
      throw new Problem("代码导航尚未启用");
    const services = this.list();
    if (action.kind === "list") return { services };
    if (this.active) throw new Problem("已有导航查询在运行，请等待或关闭导航");
    if (
      action.kind === "bindServer" ||
      action.kind === "probeServer" ||
      action.kind === "unbindServer"
    )
      return this.server(action, services, mode);
    if (action.kind !== "query" && action.kind !== "resolveSymbol") {
      const { language } = action;
      const current = services.find((s) => s.language === language)!;
      if (action.kind === "install") {
        if (!this.available(language)) {
          const path = join(this.root(), "navigation");
          if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
          writeFileSync(this.file(language), packaged(language), {
            flag: "wx",
            mode: 0o600,
          });
        }
      } else if (action.kind === "remove") {
        if (!this.available(language)) throw new Problem("未安装该语言服务");
        const bindings = this.db
          .records<Binding>("navigationLsp")
          .filter((b) => b.language === language);
        const detail =
          language +
          " · " +
          current.location +
          "\n同一服务的全部关联项目将停止此语言的导航，可重新安装。不会删除项目或系统工具。\n" +
          (current.projects.map((p) => p.name).join("、") || "尚无关联项目") +
          "\n同时解除 " +
          bindings.length +
          " 个外部服务器绑定，保留系统程序。";
        const preview = this.approve(
          action,
          detail,
          services,
          mode,
          fingerprint([current.projects, bindings]),
        );
        if (preview) return preview;
        unlinkSync(this.file(language));
        this.db.dropRecord("navigationProject", language);
        for (const b of bindings) this.db.dropRecord("navigationLsp", b.key);
      } else {
        if (action.enabled && !this.available(language))
          throw new Problem("请先安装此语言服务");
        if (!this.db.chatProjects().some((p) => p.id === action.project))
          throw new Problem(unavailable);
        const ids = current.projects
          .map((p) => p.id)
          .filter((id) => id !== action.project);
        if (action.enabled) ids.push(action.project);
        this.db.putRecord("navigationProject", language, ids);
      }
      return { services: this.list() };
    }
    const { symbol, definition } = action;
    const project = this.db.chatProjects().find((p) => p.id === action.project);
    const root = project?.folders?.find((f) => f.id === action.folder);
    if (!project || !root) throw new Problem(unavailable);
    const base = this.root();
    assertProjectRoot(root, base);
    const lookup = action.kind === "resolveSymbol" ? action : undefined;
    const binding = lookup
      ? this.db.record<Binding>("navigationLsp", serverKey(lookup))
      : undefined;
    if (
      lookup &&
      (!binding ||
        binding.identity !== root.identity ||
        binding.failed ||
        this.program(binding.selected, binding.program.stdio).fingerprint !==
          binding.program.fingerprint)
    )
      throw new Problem("语言服务器已失效，请重新检测或绑定");
    const languages = services
      .filter(
        (s) =>
          (!lookup || s.language === lookup.language) &&
          s.status === "已安装" &&
          s.projects.some((p) => p.id === project.id),
      )
      .map((s) => s.language);
    if (!languages.length)
      throw new Problem("未连接对应的项目语言服务，请安装并启用");
    const detail = [
      project.name,
      root.path,
      languages.join("、"),
      action.symbol + " · " + (action.definition ? "定义" : "引用"),
      "仅本次本机读取匹配语言文件，最多 16 MiB。可能包含私有源码。仅展示候选位置及片段，不联网，不运行项目。",
      ...(lookup && binding
        ? [
            binding.program.executable +
              (binding.program.stdio ? " --stdio" : ""),
            lookup.path + " · " + lookup.line + ":" + lookup.column,
            "允许这个程序仅本次以只读、禁网方式接收上述语言的代码内存副本，最多 512 份。拒绝远端写入与工作区编辑，限时 15 秒。",
          ]
        : []),
    ].join("\n");
    const approval = this.approve(
      action,
      detail,
      services,
      mode,
      fingerprint([root.identity, binding]),
    );
    if (approval) return approval;
    const controller = (this.active = new AbortController()),
      signal = controller.signal;
    this.running = languages;
    const hits: NavigationHit[] = [];
    const docs: Documents = new Map();
    const snapshots = new Map<string, string>();
    let count = 0,
      total = 0,
      entries = 0,
      skipped = 0;
    // 双重上限防止异常工作区占用引擎；命中上限必须显示覆盖范围。
    const budget = 16 * 1024 * 1024;
    /** 取消或目录身份变化后，禁止继续读取或返回已经收集的内容。 */
    const live = () => {
      if (signal.aborted || !projectRootAvailable(root))
        throw new Problem(unavailable);
    };
    /** 命中规模、遍历条目数和文件字节任一达到上限即停止整棵目录的搜索。 */
    const full = () =>
      hits.length >= 200 ||
      docs.size >= 512 ||
      entries >= 12000 ||
      total >= budget;
    /** 读取文件前再次检查项目绑定，避免项目已解除授权时继续搜索。 */
    const authorized = () => {
      live();
      const current = this.db
        .chatProjects()
        .find((p) => p.id === project.id)
        ?.folders?.find((f) => f.id === root.id);
      if (current?.path !== root.path || current.identity !== root.identity) {
        controller.abort();
        throw new Problem(unavailable);
      }
    };
    try {
      const device = (await lstat(root.path, { bigint: true })).dev;
      /** 逐级检查父路径，禁止父目录链接、同盘硬链接、跨卷绑定、隐藏目录及敏感文件。 */
      async function visit(path: string, depth: number) {
        live();
        if (depth > 24 || (await realpath(path)) !== path) {
          skipped++;
          return;
        }
        const folder = await opendir(path);
        for await (const entry of folder) {
          if (full()) break;
          live();
          entries++;
          if (
            skip.test(entry.name) ||
            sensitive.test(entry.name) ||
            /[\p{Cc}\p{Cf}]/u.test(entry.name) ||
            redact(entry.name) !== entry.name
          )
            continue;
          const file = join(path, entry.name);
          const language = languages.find((l) =>
            definitions[l].extensions.includes(
              extname(entry.name).slice(1).toLowerCase(),
            ),
          );
          if (!entry.isDirectory() && !language) continue;
          try {
            const stat = await lstat(file, { bigint: true });
            if (
              stat.dev !== device ||
              stat.isSymbolicLink() ||
              (await realpath(file)) !== file
            ) {
              skipped++;
              continue;
            }
            if (stat.isDirectory()) {
              await visit(file, depth + 1);
              continue;
            }
            if (
              !language ||
              !stat.isFile() ||
              stat.nlink !== 1n ||
              stat.size > 524288n ||
              stat.size > BigInt(budget - total)
            ) {
              skipped++;
              continue;
            }
            authorized();
            const raw = await bytes(file, stamp(stat), budget - total, signal);
            total += raw.length;
            live();
            if (
              (await realpath(file)) !== file ||
              stamp(await lstat(file, { bigint: true })) !== stamp(stat)
            )
              throw new Problem(unavailable);
            const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
            if (
              /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(
                text,
              )
            ) {
              skipped++;
              continue;
            }
            if (lookup) {
              if (redact(text) !== text) {
                skipped++;
                continue;
              }
              const name = relative(root!.path, file);
              docs.set(name, text);
              snapshots.set(name, stamp(stat));
              count++;
              continue;
            }
            count++;
            hits.push(
              ...symbolHits(
                text,
                relative(root!.path, file),
                language,
                symbol,
                definition,
                200 - hits.length,
              ),
            );
          } catch {
            live();
            skipped++;
          }
        }
      }
      await visit(root.path, 0);
      authorized();
      if (lookup && binding) {
        if (!docs.has(lookup.path))
          throw new Problem("所选文件不在授权清单内或已被排除");
        const program = this.program(binding.selected, binding.program.stdio);
        if (program.fingerprint !== binding.program.fingerprint)
          throw new Problem(unavailable);
        this.runningServer = binding.key;
        const result = await this.request(
          program,
          lookup.language,
          signal,
          docs,
          lookup,
        );
        authorized();
        for (const path of new Set([
          lookup.path,
          ...result.hits.map((h) => h.path),
        ])) {
          const full = join(root.path, path);
          if (
            !snapshots.has(path) ||
            (await realpath(full)) !== full ||
            stamp(await lstat(full, { bigint: true })) !== snapshots.get(path)
          )
            throw new Problem(unavailable);
        }
        if (
          this.program(binding.selected, program.stdio).fingerprint !==
          program.fingerprint
        )
          throw new Problem(unavailable);
        authorized();
        hits.push(...result.hits);
        this.db.putRecord("navigationLsp", binding.key, {
          ...binding,
          ...result.info,
          checked: Date.now(),
        });
      }
      live();
      const current = this.db
        .chatProjects()
        .find((p) => p.id === project.id)
        ?.folders?.find((f) => f.id === root.id);
      if (
        !this.db.settings().appliedPreferences?.navigation ||
        current?.path !== root.path ||
        current.identity !== root.identity ||
        languages.some((l) => !this.available(l))
      )
        throw new Problem(unavailable);
    } catch (e) {
      throw e instanceof Problem ? e : new Problem("项目读取失败或权限已变化");
    } finally {
      this.active = undefined;
      this.running = [];
      this.runningServer = undefined;
    }
    return {
      services: this.list(),
      hits,
      report:
        "已核对 " +
        count +
        " 个文件，跳过 " +
        skipped +
        " 项。" +
        (full() ? "达到范围上限，结果可能不完整。" : "") +
        (lookup
          ? "已按 LSP 查询指定位置，仅返回本次授权的内存文档中的结果。未加载完整项目依赖。"
          : "词法匹配不区分同名作用域，未分析依赖和生成目录。"),
    };
  }
}
