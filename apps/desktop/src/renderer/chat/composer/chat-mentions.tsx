import { PageLoading } from "../../shared/loading";
import { SearchInput } from "../../shared/search-input";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  MessageSquare,
  File as FileIcon,
  FileSpreadsheet,
  FileArchive,
  Presentation,
  FileText,
  FolderOpen,
  BookOpen,
  Bug,
  ClipboardList,
  Network,
  ScrollText,
  Brain,
  type LucideIcon,
} from "lucide-react";
import {
  attachmentIssue,
  attachmentLimit, httpAttachmentCount, snapshotBytes, snapshotSize, materialTokens, assetSize,
  mentionTag,
  type PromptInput,
  type ChatFile,
  type MentionHit,
  type FolderHit,
  mentionCategories,
  type MentionCategory,
} from "@orbit/protocol";
import { ImagePreview } from "../images/image-preview";
import { Sheet } from "../../shared/components";
import { fileSummary, fitReference } from "./chat-attachments";
import type { ChatDraft } from "./chat-composer";

type Category = MentionCategory | "目录" | "项目文件";
// 一级入口与二级选框共用同一组名称和图标，任务同时包含两种来源。
const categories: Record<Category, [LucideIcon, string]> = {
  目录: [FolderOpen, "临时选择目录并搜索"],
  项目文件: [FolderOpen, "搜索项目已绑定的源文件夹"],
  对话: [MessageSquare, "历史问答"],
  画布: [Network, "需求画布"],
  任务: [ClipboardList, "画布子任务、禅道任务"],
  Bug: [Bug, "本机缺陷快照"],
  需求: [ScrollText, "需求工作区"],
  知识: [BookOpen, "项目知识片段"],
  记忆: [Brain, "已确认的个人或项目记忆"],
  项目指令: [ScrollText, "预览并引用本项目手写指令"],
};
/** 引用标签沿用分类菜单图标，画布子任务归入任务。 */
export function mentionIcon(file: ChatFile) {
  if (file.type === "file") {
    if (/\.(xlsx?|ods)$/i.test(file.name)) return FileSpreadsheet;
    if (/\.(pptx?|odp)$/i.test(file.name)) return Presentation;
    if (/\.(zip|tar|gz|rar|7z)$/i.test(file.name)) return FileArchive;
    if (!/\.(docx?|pdf|odt)$/i.test(file.name)) return FileIcon;
  }
  const kind = file.mention?.source.kind;
  return kind ? categories[kind === "子任务" ? "任务" : kind][0] : FileText;
}
/** 业务类型已用图标表达，标题单独显示，普通文件名不做裁剪。 */
export function mentionTitle(file: ChatFile) {
  return file.mention ? file.name.replace(/^@[^ ]+ · /, "") : file.name;
}
/** 旧版已绑定的引用从正文挪到标签行，纯文本标记和用户原始输入保持原样。 */
export function questionText({ text, files }: PromptInput) {
  for (const file of files)
    if (file.slot && !file.chip) text = text.replaceAll(mentionTag(file), "");
  return text;
}
type LocalHit = { title: string; hint: string; file: File };
type Hit = MentionHit | LocalHit | FolderHit;
type Range = { start: number; end: number; query: string };
type Option = {
  label: string;
  hint: string;
  icon: LucideIcon;
  run: () => void;
  nested?: boolean;
};
type Props = {
  editor: RefObject<HTMLTextAreaElement | null>;
  draft: ChatDraft;
  update: (next: ChatDraft) => void;
  projectId?: string;
  range?: Range;
  reopen: (input: HTMLTextAreaElement) => void;
  read: (file: File) => Promise<ChatFile>;
};
type Search = {
  query: string;
  hybrid?: boolean;
  projectId?: string;
  items: (MentionHit | FolderHit)[];
  note?: string;
};

/** 预览与历史共用可复制的正文。选区按原始字符串计算，保留 CRLF 文件的字节顺序。 */
export function MentionPreview({
  persistent = false,
  budget,
  file,
  close,
  choose,
  error,
}: {
  file: ChatFile;
  persistent?: boolean;
  close: () => void;
  budget?: { local: boolean; existing: ChatFile[] };
  choose?: (item: ChatFile, remove?: number[]) => void;
  error?: string;
}) {
  const [part, select] = useState<[number, number]>();
  const { data, type, name, mention } = file;
  // 待移除项只存在于预览框，取消、返回或换引用都不能修改原草稿。
  const [remove, replace] = useState<number[]>([]);
  const kept = useMemo(()=>budget?.existing.filter((_,i)=>!remove.includes(i))??[],[budget?.existing,remove]);
  const usage = useMemo(()=>({
    bytes:kept.reduce((n,f)=>n+snapshotSize(f),0),
    units:kept.reduce((n,f)=>n+f.data.length,0),
  }),[kept]);
  if (type !== "text" && type !== "file")
    return <ImagePreview src={"data:" + type + ";base64," + data} name={name}
      file={file} choose={choose} error={error} close={close} />;
  const [start, end] = part ?? [0, data.length];
  const value = data.slice(start, end);
  const candidate={...file,data:value};
  const freeBytes=Math.min(snapshotBytes-usage.bytes,budget?.local || file.mention ? Infinity : attachmentLimit);
  const freeUnits=budget?.local?Infinity:attachmentLimit-usage.units;
  const issue=budget && (attachmentIssue([...kept,candidate],budget.local)||attachmentIssue([...kept,candidate],true)||
    (snapshotSize(candidate)>freeBytes?"文件内容过大，请缩短选区":undefined));
  const full=budget && (attachmentIssue([...kept,file],budget.local)||attachmentIssue([...kept,file],true)||snapshotSize(file)>freeBytes);
  const byCount=budget&&!budget.local&&kept.length>=httpAttachmentCount;
  // 只有原文过量时提供自动选区，选区仍需用户二次确认。
  const fit=full&&!byCount&&type==="text"?fitReference(data,freeBytes,freeUnits):0;
  return (
    <Sheet
      center
      wide
      title={mentionTitle(file)}
      close={close}
      foot={
        <>
          <button className="btn" onClick={close}>
            {choose ? "取消" : "关闭"}
          </button>
          {choose && (
            <button
              className="btn primary"
              disabled={!!issue || (type === "text" && !value.trim())}
              onClick={() =>
                choose({
                  ...file,
                  data: value,
                  mention: mention && {
                    ...mention,
                    start: mention.start + start,
                    end: mention.start + end,
                  },
                },remove)
              }
            >
              {remove.length ? "确认替换并加入" : part ? "引用选中片段" : "加入引用"}
            </button>
          )}
        </>
      }
    >
      <div className="mention-preview">
        {choose&&budget&&(full||!!remove.length)&&(
          <div className="mention-capacity">
            {issue?<strong role="alert">{issue}</strong>:<strong>所选范围可以加入</strong>}
            <p>{budget.local?"本轮剩余 "+assetSize(Math.max(0,freeBytes)):"还可加入 "+Math.max(0,httpAttachmentCount-kept.length)+" 项 · 剩余 "+Math.max(0,freeUnits).toLocaleString()+" 个编码单元"}</p>
            {fit>0&&fit<data.length&&<button className="link" onClick={()=>select([0,fit])}>选择可容纳的前 {fit.toLocaleString()} 个字符</button>}
            {!!budget.existing.length&&<details open={!!byCount||!!remove.length}>
              <summary>选择要替换的原有材料</summary>
              {budget.existing.map((f,i)=> <label key={i}>
                <input type="checkbox" disabled={!!f.slot&&!f.chip} checked={remove.includes(i)}
                  onChange={e=>replace(e.currentTarget.checked?[...remove,i]:remove.filter(v=>v!==i))}/>
                {f.name} · {assetSize(snapshotSize(f))}
              </label>)}
            </details>}
            <small>取消会保留原草稿。可先缩短选区、替换原有材料，或返回改用自己的摘要。</small>
          </div>
        )}
        {type === "text" ? (
          <>
            <p>
              {mention || choose || file.slot
                ? (mention?.source.kind ?? (file.folderId ? "项目文件" : "文件")) + (persistent ? " · 当前对话可继续使用" : " · 仅本轮发送")
                : "文件附件"}{" "}
              · {value.length.toLocaleString()} 字符 · 约{" "}
              {materialTokens(value).toLocaleString()} tokens
            </p>
            {choose && (
              <p>拖选需要的文字可只引用片段。发送时会交给当前模型供应商。</p>
            )}
            <textarea
              aria-label="引用正文"
              readOnly
              value={data.replace(/\r\n?/g, "\n")}
              spellCheck={false}
              onSelect={(event) => {
                if (!choose) return;
                const { selectionStart: a, selectionEnd: b } =
                  event.currentTarget;
                if (a === b) return select(undefined);
                /** 浏览器会把换行归一化，按原文补回每个 CRLF 中的回车。 */
                const offset = (position: number) => {
                  let actual = position;
                  for (let i = 0; i < actual; i++)
                    if (data[i] === "\r" && data[i + 1] === "\n") {
                      actual++;
                      i++;
                    }
                  return actual;
                };
                select([offset(a), offset(b)]);
              }}
            />
            {part && (
              <div>
                <span>仅取第 {start+1}–{end} 个字符 · 末尾「{value.slice(-42)}」 </span>
                <button className="link" onClick={() => select(undefined)}>恢复全文</button>
              </div>
            )}
          </>
        ) : (
          <>
            <p>{fileSummary(file)} · {choose || file.slot ? persistent ? "当前对话可继续使用" : "仅本轮发送" : "普通附件"}</p>
            <p>本地 Codex 可按需读取所选副本。此处不预览文件内容。</p>
          </>
        )}
        {error && <div role="alert">{error}</div>}
      </div>
    </Sheet>
  );
}

/** 分别管理两级检索，关闭选框或改词时丢弃旧结果。 */
function useMentionSearch(
  query: string | undefined,
  projectId: string | undefined,
  category: Category,
  hybrid: boolean,
) {
  const [results, show] = useState<Search>();
  useEffect(() => {
    if (query === undefined || category === "目录") {
      show(undefined);
      return;
    }
    if (query.length > 160) {
      show({ query, projectId, hybrid, items: [], note: "请缩短搜索词" });
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      if (category === "项目文件" && !projectId) return;
      const request = category === "项目文件"
        ? window.hub.call({ op: "chatFolderFiles", projectId: projectId!, query })
        : window.hub.call({ op: "chatMentions", projectId, query, category, hybrid: hybrid || undefined });
      void request.then(
        (result) => {
          if (active) show({ query, projectId, hybrid, ...result });
        },
        () => {
          if (active)
            show({
              query,
              projectId,
              hybrid,
              items: [],
              note: "资料读取失败，请重新搜索",
            });
        },
      );
    }, 160);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, projectId, category, hybrid]);

  return results?.query === query && results?.projectId === projectId && !!results?.hybrid === hybrid
    ? results
    : undefined;
}

/** 进入二级选框才检索对应分类，筛选不改动原输入框。 */
function MentionPicker({
  category,
  directory,
  changeDirectory,
  initial,
  projectId,
  close,
  pick,
}: {
  category: Category;
  directory: File[];
  changeDirectory: () => void;
  initial: string;
  projectId?: string;
  close: () => void;
  pick: (hit: Hit) => void;
}) {
  const [query, search] = useState(initial);
  const [index, highlight] = useState(0);
  // 只有明确点击才把本次问题传给已授权的本机嵌入模型，改词后恢复全文。
  const [hybrid, mix] = useState(false);
  const result = useMentionSearch(query, projectId, category, hybrid);
  const [Icon] = categories[category];
  const chat = category === "对话";
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const items: Hit[] = result?.items ?? [];
  const local = category === "目录";
  if (local) {
    const word = query.trim().toLowerCase();
    for (const file of directory) {
      if (!file.webkitRelativePath.toLowerCase().includes(word)) continue;
      items.push({ title: file.name, hint: file.webkitRelativePath, file });
      if (items.length === 40) break;
    }
  }
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  useEffect(() => {
    list.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [index, result]);
  return (
    <Sheet
      center
      title={local ? "选择目录中的文件" : "选择" + category}
      close={close}
    >
      <div className="mention-picker">
        <SearchInput
          ref={input}
          type="text"
          aria-label={chat ? "搜索对话和问答" : "搜索" + category}
          placeholder={
            chat
              ? "搜索标题、提问或回复"
              : local || category === "项目文件"
                ? "搜索文件名或相对路径"
                : "搜索" + category + "名称、编号或关键词"
          }
          maxLength={160}
          value={query}
          role="combobox"
          aria-expanded="true"
          aria-controls="mention-turns"
          aria-activedescendant={
            items[index] ? "mention-turn-" + index : undefined
          }
          onChange={(e) => {
            search(e.target.value);
            mix(false);
            highlight(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (items.length)
                highlight(
                  (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) %
                    items.length,
                );
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (items[index]) pick(items[index]);
            }
          }}
        />
        {category==="知识"&&projectId&&query.trim()&&(
          <div className="review-row">
            <button type="button" className="btn" disabled={query.length>160} onClick={()=>{mix(!hybrid);highlight(0);}}>
              {hybrid?"切回全文":"本机混合检索"}
            </button>
            <small>仅本次向已建索引的本机模型提交问题</small>
          </div>
        )}
        <div
          role="listbox"
          id="mention-turns"
          aria-label={chat ? "对话问答" : category + "列表"}
          ref={list}
        >
          {items.map((hit, i) => (
            <button
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={index === i}
              title={"ticket" in hit ? hit.hint : undefined}
              id={"mention-turn-" + i}
              key={i}
              onClick={() => pick(hit)}
            >
              <Icon size={16} />
              <b>{hit.title}</b>
              <small>
                {category === "任务" && "source" in hit
                  ? hit.source.kind === "子任务"
                    ? "画布子任务 · "
                    : "禅道任务 · "
                  : ""}
                {hit.hint}
              </small>
            </button>
          ))}
        </div>
        {local && (
          <button type="button" className="link" onClick={changeDirectory}>
            更换目录
          </button>
        )}
        {!local && !result ? (
          <PageLoading variant="section" label={"正在查找" + category} />
        ) : (result?.note || !items.length || (local && items.length === 40)) && (
          <p role="status">
            {result?.note ??
              (items.length
                ? "最多展示 40 项，请缩小搜索范围"
                : chat
                  ? "当前分组没有匹配的已完成问答"
                  : "没有匹配的" + (local ? "文件" : category))}
          </p>
        )}
      </div>
    </Sheet>
  );
}

/** 候选按当前草稿查询，只有明确选中才读正文或本机文件，取消不改草稿。 */
export function useMentions({
  editor,
  draft,
  update,
  projectId,
  range,
  read,
  reopen,
}: Props) {
  const [dialog, browse] = useState<Range & { category: Category }>();
  const [directory, setDirectory] = useState<File[]>([]);
  const [pending, open] = useState<{
    range: Range;
    load: () => Promise<ChatFile>;
  }>();
  const [file, preview] = useState<ChatFile>();
  const [error, fail] = useState("");
  const picker = useRef<HTMLInputElement>(null),
    folder = useRef<HTMLInputElement>(null);
  // 原生选择器返回时菜单已关闭，用原光标范围替换触发词。
  const position = useRef<Range | undefined>(undefined);

  useEffect(() => {
    if (!pending) return;
    let active = true;
    void pending.load().then(
      (f) => {
        if (active) preview(f);
      },
      (e) => {
        if (active) fail((e as Error).message);
      },
    );
    return () => {
      active = false;
    };
  }, [pending]);
  /** 弹窗卸载时还原原草稿的光标位置。 */
  function close() {
    open(undefined);
    preview(undefined);
    fail("");
    requestAnimationFrame(() => editor.current?.focus());
  }
  /** 引用与普通附件共用输入预算。确认后才消耗触发词，其他文字保持原样。 */
  function choose(item: ChatFile, remove: number[] = []) {
    if (!pending) return;
    const { text } = draft;
    const files=draft.files.filter((_,i)=>!remove.includes(i));
    const { start, end, query } = pending.range;
    if (text.slice(start, end) !== "@" + query)
      return fail("草稿已变化，请重新选择");
    const issue = attachmentIssue([...files, item], draft.choice?.protocol === "codex")||attachmentIssue([...files,item],true);
    if (issue) return fail(issue);
    if (
      files.some(
        (f) =>
          f.name === item.name &&
          f.data === item.data &&
          JSON.stringify(f.mention) === JSON.stringify(item.mention),
      )
    )
      return fail("该内容已加入草稿");
    // 删除后补用空号，保留其他引用已经显示的编号。
    const used = new Set(files.map((f) => f.slot));
    let slot = 1;
    while (used.has(slot)) slot++;
    // 图片预览可能生成新副本，保留原来的项目归属直至发送复核。
    const tagged = { ...item, folderId: file?.folderId, slot, chip: true as const };
    const before = text.slice(0, start);
    const next = before + text.slice(end);
    if (next.length > 100000) return fail("消息过长，请缩短正文再引用");
    update({ ...draft, text: next, files: [...files, tagged] });
    browse(undefined);
    close();
    requestAnimationFrame(() =>
      editor.current?.setSelectionRange(before.length, before.length),
    );
  }
  /** 只有点击检索结果才读取该文件，沿用手选附件的类型识别和容量检查。 */
  async function loadHit(hit: Hit) {
    if ("file" in hit) return read(hit.file);
    if ("ticket" in hit) {
      if (!projectId) throw Error("请进入项目对话后重新选择");
      const { name, bytes, folderId } = await window.hub.call({
        op: "chatFolderRead", projectId, ticket: hit.ticket,
      });
      return { ...await read(new File([bytes], name)), folderId };
    }
    return window.hub.call({ op: "chatMentionRead", projectId, source: hit.source });
  }
  const options: Option[] = [];
  if (range) {
    options.push({
      label: "文件",
      hint: draft.choice?.protocol === "codex" ? "选择任意类型的文件" : "文本、代码或图片",
      icon: FileText,
      run: () => {
        position.current = range;
        picker.current?.click();
      },
    });
    for (const category of ["项目文件", "目录", ...mentionCategories] as const) {
      if ((category === "项目文件" || category === "项目指令") && !projectId) continue;
      const [icon, hint] = categories[category];
      options.push({
        label: category,
        hint,
        icon,
        nested: true,
        run: () => {
          if (category === "目录" && !directory.length) {
            position.current = range;
            folder.current?.click();
          } else browse({ ...range, category });
        },
      });
    }
    // 输入分类名只调整排序。业务关键词在进入二级后才交给对应来源。
    const q = range.query.toLowerCase();
    if (q) {
      const category =
        options.find((o) => o.label.toLowerCase().startsWith(q))?.label ??
        (/^bug[-#]?\d/.test(q)
          ? "Bug"
          : /^req[-#]?\d/.test(q)
            ? "需求"
            : /^task[-#]?\d/.test(q)
              ? "任务"
              : projectId && /[./]/.test(q)
                ? "项目文件"
                : "对话");
      const match = options.findIndex((o) => o.label === category);
      if (match > 0) options.unshift(...options.splice(match, 1));
    }
  }
  return {
    options,
    detail: (
      <>
        <input
          hidden
          type="file"
          ref={picker}
          aria-label="选择引用文件"
          onChange={(e) => {
            const f = e.target.files?.[0],
              at = position.current;
            e.target.value = "";
            if (f && at) open({ range: at, load: () => read(f) });
          }}
        />
        <input
          hidden
          type="file"
          ref={folder}
          aria-label="选择引用目录"
          {...{ webkitdirectory: "" }}
          onChange={(e) => {
            const at = position.current;
            if (!at || !e.target.files?.length) return;
            setDirectory(
              Array.from(e.target.files).filter(
                (f) =>
                  !f.webkitRelativePath
                    .split("/")
                    .some(
                      (part) => part.startsWith(".") || part === "node_modules",
                    ),
              ),
            );
            e.target.value = "";
            browse({ ...at, category: "目录" });
          }}
        />
        {dialog && (
          <MentionPicker
            category={dialog.category}
            directory={directory}
            changeDirectory={() => folder.current?.click()}
            projectId={projectId}
            initial={
              dialog.query.toLowerCase() === dialog.category.toLowerCase()
                ? ""
                : dialog.query.slice(0, 160)
            }
            close={() => {
              browse(undefined);
              requestAnimationFrame(() => {
                const input = editor.current;
                if (input) {
                  input.focus();
                  input.setSelectionRange(dialog.end, dialog.end);
                  reopen(input);
                }
              });
            }}
            pick={(hit) =>
              open({
                range: dialog,
                load: () => loadHit(hit),
              })
            }
          />
        )}
        {pending &&
          (file ? (
            <MentionPreview
              persistent={draft.choice?.protocol === "codex" && draft.choice.mode === "chat" && !draft.skills?.length && !draft.tool && !draft.codexMode}
              file={file}
              budget={{existing:draft.files,local:draft.choice?.protocol==="codex"}}
              close={close}
              choose={choose}
              error={error}
            />
          ) : (
            <Sheet center title="引用预览" close={close}>
              {error ? (
                <p role="alert">{error}</p>
              ) : (
                <PageLoading variant="section" label="正在读取引用预览" />
              )}
            </Sheet>
          ))}
      </>
    ),
  };
}
