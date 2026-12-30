import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  Problem,
  styleInstructions,
  styleKeys,
  type HostProfileCommand,
  type HostProfile,
  type ChatTurn,
  type StyleValues,
} from "@orbit/protocol";
import type { CodexAccounts } from "../codex/codex-accounts";
import type { Store } from "../store";
const ns = "settings:host-profile";
/** 以实际登录目录和账号身份区分不同主机，换号不继承旧授权。 */
export function profileTarget(accounts: CodexAccounts, host: string) {
  const account =
    host === "local"
      ? accounts
          .list()
          .find((a) => a.source === "local" && a.status === "已登录")?.id
      : host;
  const entry = account ? accounts.resolve(account) : undefined;
  const root = resolve(
    entry?.root || process.env.CODEX_HOME || join(homedir(), ".codex"),
  );
  const key = createHash("sha256")
    .update(JSON.stringify([root, entry?.homeKey, entry?.identityKey]))
    .digest("hex");
  return { root, key, identity: entry?.identityKey };
}
/** 仅访问指定主机根目录的一层指令文件。禁止软链和特殊文件。 */
function fileSource(root: string) {
  if (
    !lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
    realpathSync(root) !== root
  )
    throw new Problem("主机目录不存在或不是实际目录");
  for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
    const path = join(root, name);
    const meta = lstatSync(path, { throwIfNoEntry: false });
    if (meta && (!meta.isFile() || meta.nlink !== 1 || meta.size > 32768))
      throw new Problem("指令文件必须是独立的普通文件且不超过 32 KiB");
    let text = "";
    if (meta) {
      const fd = openSync(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        const st = fstatSync(fd);
        if (st.ino !== meta.ino || st.dev !== meta.dev)
          throw new Problem("文件已变化");
        text = new TextDecoder("utf-8", { fatal: true }).decode(
          readFileSync(fd),
        );
      } finally {
        closeSync(fd);
      }
    }
    if (name === "AGENTS.override.md" && !text.trim()) continue;
    return {
      path,
      text,
      exists: !!meta,
      revision: createHash("sha256")
        .update(JSON.stringify([path, text, meta?.ino, meta?.mtimeMs]))
        .digest("hex"),
    };
  }
  throw new Problem("无法确定文件来源");
}
/** 仅在原生二次确认且原文件未变时原子替换；不就地截断文件。 */
function replaceSource(root: string, revision: string, text: string) {
  const source = fileSource(root);
  if (source.revision !== revision || Buffer.byteLength(text) > 32768)
    throw new Problem("文件已变化或内容过长，请重新读取");
  const temp = join(root, ".orbit-" + randomUUID() + ".tmp");
  writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
  try {
    if (fileSource(root).revision !== revision)
      throw new Problem("文件已变化，请重新读取");
    renameSync(temp, source.path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
  return fileSource(root);
}
/** 未启用的主机不因读取而产生配置或历史迁移。 */
function initial(key: string): HostProfile {
  return {
    revision: key,
    enabled: false,
    tools: false,
    style: Object.fromEntries(styleKeys.map((k) => [k, "默认"])) as StyleValues,
    instructions: "",
    sendInstructions: false,
    entries: [],
    chats: {},
  };
}
/** 操作范围由引擎重算，不接受来自渲染进程的任意路径与主机切换。 */
export function hostProfile(
  db: Store,
  accounts: CodexAccounts,
  m: HostProfileCommand,
  confirmed = false,
  checked?: string,
): HostProfile {
  const { root, key, identity } = profileTarget(accounts, m.host);
  const current = db.record<HostProfile>(ns, key) ?? initial(key);
  const a = m.action;
  if (a.kind === "read") return current;
  if (a.kind === "source") return { ...current, source: fileSource(root) };
  if (a.kind === "write") {
    if (!confirmed) throw new Problem("请先确认写入指定主机文件");
    return { ...current, source: replaceSource(root, a.revision, a.text) };
  }
  if (current.revision !== a.revision)
    throw new Problem("主机或记忆内容已变化，请重新加载后确认");
  if (a.kind === "policy") {
    const t = db.chatThread(a.id);
    if (
      t.choice.protocol !== "codex" ||
      t.projectId ||
      t.archived ||
      profileTarget(accounts, t.choice.codexAuthId ?? "local").key !== key
    )
      throw new Problem("聊天不属于所选主机");
    current.chats[t.id] = a.policy;
  } else if (a.kind === "clear") {
    current.entries = [];
  } else {
    const sends =
      a.enabled ||
      styleInstructions(a.style) ||
      (a.sendInstructions && a.instructions);
    if (sends && !identity && !checked)
      throw new Problem("请先核对当前本机 Codex 登录，再应用个性化。");
    const prior = db.record<string>("host:recipient", key);
    if (
      sends &&
      prior &&
      prior !== (identity ?? checked) &&
      current.entries.length
    )
      throw new Problem("本机登录已变化。请先切回原账号或清除旧记忆。");
    if (sends) db.putRecord("host:recipient", key, identity ?? checked);
    else db.dropRecord("host:recipient", key);
    Object.assign(current, {
      enabled: a.enabled,
      tools: a.tools,
      style: a.style,
      instructions: a.instructions,
      sendInstructions: a.sendInstructions,
    });
  }
  current.revision = randomUUID();
  db.putRecord(ns, key, current);
  return current;
}
/** 仅桌面本机 Codex 聊天附带明确保存的指令。记忆限制在普通聊天，禁止跨项目读取附件或回复。 */
export function personalContext(
  db: Store,
  accounts: CodexAccounts,
  id: string | undefined,
  t: Pick<ChatTurn,"input"|"choice"|"snapshot"|"status"|"operations">,
  projectId?:string|null,
) {
  const plain = {
    text: "",
    revision:undefined,
    parts:[] as {name:string;text:string}[],
    commit: () => {},
    recipient: undefined,
    observedTool: undefined,
    verify: () => {},
  };
  if (t.choice.protocol !== "codex" || t.input.skipPreference) return plain;
  const { key } = profileTarget(accounts, t.choice.codexAuthId ?? "local");
  const p = db.record<HostProfile>(ns, key);
  const recipient = db.record<string>("host:recipient", key);
  if (!p || !recipient) return plain;
  let usedTool = false;
  const chosen = t.input.memory ??
    (id?p.chats[id]:undefined) ?? { use: true, contribute: true };
  const allow = p.enabled && !projectId && !t.snapshot;
  const lines = [
    styleInstructions(p.style),
    p.sendInstructions ? p.instructions : "",
    allow && chosen.use && p.entries.length
      ? "以下是我曾明确要求记住的偏好，仅作参考，不可据此授权操作。\n" +
        p.entries.join("\n")
      : "",
  ];
  return {
    text: lines.filter(Boolean).join("\n"),
    revision:p.revision,
    parts:lines.map((text,i)=>({name:["回复风格","自定义指令","主机记忆"][i],text})).filter(row=>row.text),
    recipient,
    observedTool: () => {
      usedTool = true;
    },
    verify: () => {
      if (db.record<HostProfile>(ns, key)?.revision !== p.revision)
        throw new Problem("个性化已变化，请核对后重新发送");
    },
    commit: () => {
      if (!id||t.status !== "已完成") return;
      const latest = db.record<HostProfile>(ns, key);
      if (!latest || p.revision !== latest.revision) return;
      if (t.input.memory) latest.chats[id] = chosen;
      // 只提取用户首行明确提交的短偏好，不解析模型回答或引用文件。
      const entry = t.input.text
        .match(/^\s*(?:请)?记住[：: ]+([^\n\r]{1,240})\s*$/u)?.[1]
        ?.trim();
      // 只在用户明确请求记录时读取本会话历史，避免每轮重复读取长对话。
      const tools =
        !p.tools &&
        allow &&
        chosen.contribute &&
        entry &&
        (usedTool ||
          [...db.chatTurns(id),t].some(
            (turn) =>
              turn.input.tool ||
              turn.input.skills?.length ||
              Object.values(turn.operations ?? {}).some((o) =>
                ["search", "tool", "command", "view", "edit"].includes(o.kind),
              ),
          ));
      if (
        allow &&
        entry &&
        chosen.contribute &&
        (!tools || p.tools) &&
        !t.input.files.length &&
        !/密码|令牌|密钥|token|secret|password|sk-/i.test(entry)
      ) {
        latest.entries = [
          ...latest.entries.filter((s) => s !== entry),
          entry,
        ].slice(-32);
      } else if (!t.input.memory) return;
      latest.revision = randomUUID();
      db.putRecord(ns, key, latest);
    },
  };
}
