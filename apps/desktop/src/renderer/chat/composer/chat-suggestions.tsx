import { PageLoading } from "../../shared/loading";
import { useMentions } from "./chat-mentions";
import { ToolPanel } from "../../settings/extensions/codex-tools";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  ChevronRight,
  Blocks,
  Command,
  Cpu,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";
import {
  type ChatFile,
  type CodexModel,
  type CodexEntry,
  type CodexSkill,
  type CodexMode,
} from "@orbit/protocol";
import { Sheet } from "../../shared/components";
import type { ChatDraft } from "./chat-composer";

type Item = {
  nested?: boolean;
  label: string;
  hint: string;
  icon: LucideIcon;
  run: () => void;
};
type Trigger = {
  kind: "/" | "$" | "@";
  start: number;
  end: number;
  query: string;
};
type Options = {
  projectId?: string;
  read: (file: File) => Promise<ChatFile>;
  editor: RefObject<HTMLTextAreaElement | null>;
  draft: ChatDraft;
  models?: CodexModel[];
  update: (draft: ChatDraft) => void;
  start: () => void;
  attach: () => void;
  settings: () => void;
  running: boolean;
  projectRead?: boolean;
  celebrate?: () => void;
};

/** 斜杠只在整条命令中触发，技能允许放在正文的独立词位，避开路径、金额和代码插值。 */
function trigger(
  input: HTMLTextAreaElement,
  local: boolean,
): Trigger | undefined {
  const { value, selectionStart: end, selectionEnd } = input;
  if (end !== selectionEnd || (value[end] && !/\s/u.test(value[end]))) return;
  const left = value.slice(0, end);
  if (/^\s*\/[^\s/]*(?: [^\s/]*)?$/u.test(left) && !value.slice(end).trim())
    return {
      kind: "/",
      start: left.indexOf("/"),
      end,
      query: left.trimStart().slice(1),
    };
  // 允许紧跟中文和开标点，邮箱、包名和路径中的 @ 保持原样。
  const mention = left.match(
    /(?:^|[\s，。！？：（【、(]|\p{Script=Han})@([^\s@【]*)$/u,
  );
  if (mention)
    return { kind: "@", start: left.lastIndexOf("@"), end, query: mention[1] };
  const match = local && left.match(/(?:^|\s)\$([^\s$/{]*)$/u);
  if (match && !/^\d/u.test(match[1]))
    return {
      kind: "$",
      start: end - match[1].length - 1,
      end,
      query: match[1],
    };
}

/** 优先名称前缀，其次匹配说明和按顺序输入的名称缩写。 */
function rank(item: Item, query: string) {
  const label = item.label.slice(1).toLowerCase();
  if (label.startsWith(query)) return 0;
  if (label.includes(query)) return 1;
  if (item.hint.toLowerCase().includes(query)) return 2;
  let i = 0;
  for (const c of label) if (c === query[i]) i++;
  return i === query.length ? 3 : 4;
}

/** 键盘、鼠标和点击发送共用当前候选，异步结果只属于当前触发符和供应商。 */
export function useSuggestions({
  editor,
  projectId,
  read,
  draft,
  models,
  update,
  start,
  attach,
  settings,
  running,
  projectRead,
  celebrate,
}: Options) {
  const { choice, text } = draft;
  const provider = choice?.protocol === "codex" ? choice.providerId : undefined;
  const [token, setToken] = useState<Trigger>();
  const [index, highlight] = useState(0);
  const [catalog, setCatalog] = useState<{
    skills?: CodexSkill[];
    modes?: CodexMode[];
    note?: string;
  }>();
  const [shortcuts, receive] = useState<CodexEntry[]>();
  const [detail, inspect] = useState<CodexEntry>();
  const [directoryError, warn] = useState(false);
  const menuId = useId();
  const popup = useRef<HTMLDivElement>(null);
  const kind = token?.kind;
  const mentions = useMentions({
    editor,
    draft,
    update,
    read,
    projectId,
    range: kind === "@" ? token : undefined,
    reopen: changed,
  });
  useEffect(() => {
    if (!kind || kind === "@" || !provider) return;
    if (projectRead) {
      receive([]);
      setCatalog({
        note: "项目只读下仅支持对话与计划，指定技能或外部工具请先切回普通对话",
      });
      return;
    }
    let current = true;
    if (kind === "/") {
      receive(undefined);
      warn(false);
      void window.hub.call({ op: "chatCodexShortcuts", id: provider }).then(
        (rows) => {
          if (current) receive(rows);
        },
        () => {
          if (current) warn(true);
        },
      );
    }
    const load =
      kind === "$"
        ? window.hub
            .call({ op: "chatCodexSkills", id: provider })
            .then(({ skills, incomplete }) => ({
              skills,
              note: incomplete ? "部分技能读取失败" : undefined,
            }))
        : window.hub
            .call({ op: "chatCodexModes", id: provider })
            .then((modes) => ({ modes }));
    void load.then(
      (data) => {
        if (current) setCatalog(data);
      },
      () => {
        if (current)
          setCatalog({ note: "读取本机目录失败，请重新输入触发符重试" });
      },
    );
    return () => {
      current = false;
    };
  }, [kind, provider, projectRead]);

  /** 插件详情同样允许选择技能，插入标记后仍由用户决定何时发送。 */
  function chooseSkill(
    skill: Pick<CodexSkill, "key" | "name">,
    range: Trigger,
  ) {
    const before = text.slice(0, range.start) + "$" + skill.name + " ";
    const skills = (draft.skills ?? []).filter((s) => s.name !== skill.name);
    update({
      ...draft,
      text: before + text.slice(range.end).trimStart(),
      skills: [...skills, { name: skill.name, key: skill.key }],
    });
    requestAnimationFrame(() => {
      editor.current?.focus();
      editor.current?.setSelectionRange(before.length, before.length);
    });
  }
  /** 随输入框增高和窗口缩放重新分配空间，优先显示在输入框上方。 */
  useLayoutEffect(() => {
    const menu = popup.current,
      box = menu?.parentElement,
      main = box?.closest(".chat-main");
    if (!menu || !box || !main) return;
    /** 输入区的实际位置决定候选列表的展开方向。 */
    const resize = () => {
      const bounds = main.getBoundingClientRect(),
        rect = box.getBoundingClientRect();
      const above = rect.top - bounds.top - 12,
        below = bounds.bottom - rect.bottom - 12;
      const down = above < 140 && below > above;
      menu.dataset.down = String(down);
      menu.style.maxHeight =
        Math.min(320, Math.max(0, down ? below : above)) + "px";
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(main);
    observer.observe(box);
    return () => observer.disconnect();
  }, [kind, text]);

  /** 关闭后保留原文，继续编辑才重新触发。 */
  function close() {
    setToken(undefined);
    setCatalog(undefined);
    highlight(0);
  }
  /** 同一个标记内的筛选不重新启动 Codex。 */
  function changed(input: HTMLTextAreaElement) {
    const next = trigger(input, !!provider);
    if (next?.kind !== kind && next?.kind === "/") receive(undefined);
    if (next?.kind !== kind) setCatalog(undefined);
    setToken(next);
    highlight(0);
  }
  const items: Item[] = [];
  const clean = { ...draft, text: "" };
  if (token && choice) {
    if (kind === "@") items.push(...mentions.options);
    else if (kind === "$") {
      for (const skill of projectRead ? [] : (catalog?.skills ?? [])) {
        items.push({
          label: "$" + skill.name,
          hint: skill.description + " · " + skill.scope,
          icon: Blocks,
          run: () => chooseSkill(skill, token),
        });
      }
    } else {
      if (!running)
        items.push({
          label: "/new",
          hint: "新建对话",
          icon: Command,
          run: () => {
            update(clean);
            start();
          },
        });
      if (celebrate)
        items.push({
          label: "/confetti",
          hint: "撒彩纸 · 仅本机播放",
          icon: Command,
          run: celebrate,
        });
      for (const entry of provider && !projectRead
        ? (catalog?.modes ?? [])
        : [
            { mode: "plan", name: "计划" },
            {
              mode: "chat",
              name: projectRead ? "退出计划，保持项目只读" : "普通对话",
            },
          ]) {
        const mode = entry.mode === "plan" ? "plan" : "chat";
        if (draft.tool && mode === "plan") continue;
        items.push({
          label: "/" + (entry.mode === "default" ? "chat" : entry.mode),
          hint: entry.name + (mode === "plan" ? " · 制定计划" : " · 对话"),
          icon: Command,
          run: () =>
            update({
              ...clean,
              choice: { ...choice, mode },
              codexMode: provider && !projectRead ? entry.mode : undefined,
            }),
        });
      }
      items.push(
        {
          label: "/attach",
          hint: "添加附件",
          icon: Command,
          run: () => {
            update(clean);
            attach();
          },
        },
        {
          label: "/settings",
          hint: "打开模型与集成",
          icon: Command,
          run: () => {
            update(clean);
            settings();
          },
        },
      );
      if (provider) {
        for (const model of models ?? [])
          items.push({
            label: "/model " + model.model,
            hint: "切换本地模型",
            icon: Cpu,
            run: () =>
              update({
                ...clean,
                choice: {
                  ...choice,
                  model: model.model,
                  speed: undefined,
                  effort: model.defaultEffort ?? "auto",
                },
              }),
          });
        for (const effort of models?.find((m) => m.model === choice.model)
          ?.efforts ?? [])
          items.push({
            label: "/effort " + effort,
            hint: "推理强度",
            icon: SlidersHorizontal,
            run: () => update({ ...clean, choice: { ...choice, effort } }),
          });
        for (const entry of projectRead ? [] : (shortcuts ?? [])) {
          if (entry.kind === "技能") continue;
          items.push({
            label: "/" + entry.name,
            hint: entry.kind + " · " + entry.description,
            icon: Blocks,
            run: () => {
              update(clean);
              inspect(entry);
            },
          });
        }
      }
    }
  }
  const query = token?.query.toLowerCase() ?? "";
  const matches =
    kind === "@"
      ? items.map((item) => ({ item, score: 0 }))
      : items
          .map((item) => ({ item, score: rank(item, query) }))
          .filter((x) => x.score < 4)
          .sort((a, b) => a.score - b.score);
  const selected = matches[index]?.item;
  useLayoutEffect(() => {
    popup.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [index, selected?.label]);
  /** 选择只执行本地操作或更新草稿，后续发送仍需用户确认。 */
  function pick(item: Item) {
    close();
    editor.current?.focus();
    item.run();
  }
  /** 在目录加载完成前只接受确定匹配的动作，避免把未匹配的命令静默发给模型。 */
  function accept() {
    if (!token) return false;
    if (kind === "@") {
      if (selected) pick(selected);
      return true;
    }
    if (
      selected &&
      (!provider ||
        catalog ||
        selected.label.toLowerCase() === text.trim().toLowerCase())
    )
      pick(selected);
    else if (
      !selected &&
      (!provider || catalog) &&
      (kind === "$" || !provider || shortcuts || directoryError)
    )
      close();
    return true;
  }
  /** 候选优先于提交和停止生成，避免目录加载中误发触发符。 */
  function keydown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (!token) return false;
    if (e.key === "Escape") close();
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (matches.length)
        highlight(
          (index + (e.key === "ArrowDown" ? 1 : -1) + matches.length) %
            matches.length,
        );
    } else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
      return accept();
    } else return false;
    return true;
  }
  const note =
    kind === "@"
      ? undefined
      : provider && !catalog
        ? <PageLoading variant="inline" label="正在读取本机 Codex" />
        : (catalog?.note ??
          (kind === "/" && provider && !shortcuts
            ? directoryError
              ? "插件目录读取失败"
              : <PageLoading variant="inline" label="正在读取插件" />
            : undefined));
  return {
    changed,
    accept,
    menuId: token ? menuId : undefined,
    activeId: token && selected ? menuId + "-" + index : undefined,
    close,
    keydown,
    mentions: mentions.detail,
    detail: !projectRead && detail && (
      <Sheet center title={detail.name} close={() => inspect(undefined)}>
        <div className="plugin-detail">
          <small>
            {detail.kind} · {detail.source}
          </small>
          <p>{detail.description}</p>
          {shortcuts
            ?.filter((s) => s.parent === detail.key)
            .map((s) => (
              <p key={s.key}>
                <button
                  className="link"
                  onClick={() => {
                    inspect(undefined);
                    chooseSkill(s, { kind: "$", query: "", start: 0, end: 0 });
                  }}
                >
                  {"$" + s.name}
                </button>{" "}
                · {s.description}
              </p>
            ))}
          {detail.kind === "插件" ? (
            <p>选择技能后，发送时会附上该技能的说明。</p>
          ) : (
            <ToolPanel
              source={detail.key}
              choose={
                choice && choice.mode === "chat" && !running
                  ? (tool) => {
                      update({ ...clean, tool });
                      inspect(undefined);
                      editor.current?.focus();
                    }
                  : undefined
              }
            />
          )}
        </div>
      </Sheet>
    ),
    menu: token && (
      <div
        className="chat-suggestions"
        ref={popup}
        id={menuId}
        role="listbox"
        aria-label={
          kind === "@" ? "引用资料" : kind === "$" ? "本机技能" : "快捷命令"
        }
        onMouseDown={(e) => e.preventDefault()}
      >
        {note && (
          <div role={typeof note === "string" ? "status" : undefined}>{note}</div>
        )}
        {!matches.length && !note && (
          <div role="status">没有匹配项，按 Esc 返回正文</div>
        )}
        {matches.map(({ item }, i) => (
          <button
            key={item.label + i}
            id={menuId + "-" + i}
            type="button"
            role="option"
            aria-selected={i === index}
            tabIndex={-1}
            title={item.hint}
            onClick={() => pick(item)}
          >
            <item.icon size={15} />
            <b>{item.label}</b>
            <span>{item.hint}</span>
            {item.nested && (
              <ChevronRight size={15} style={{ marginLeft: "auto" }} />
            )}
          </button>
        ))}
      </div>
    ),
  };
}
