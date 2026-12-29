import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { FileText, TextQuote, Upload } from "lucide-react";
import {
  activeTemplate,
  normalizedName,
  personalText,
  redact,
  snippet,
  type CapabilityReplies,
  type LocalSnippet,
  type Snippet,
} from "@orbit/protocol";
import { Icon, NativeSelect, Option, Sheet } from "../../shared/components";
import { PageLoading } from "../../shared/loading";
import { openReviews } from "../../review/reviews";
import { ComposerMemory } from "../host/memory-options";

const { call } = window.hub;
type Candidate = { name: string; item?: Snippet; reason?: string };
type Skill = NonNullable<CapabilityReplies["capPreview"]>;

/** 文本只来自本人选择的文件，按字节预检再严格解码，不解析文件中的配置或动作。 */
async function candidate(file: File, names: Set<string>): Promise<Candidate> {
  const name = redact(file.name).slice(0, 128);
  const key = normalizedName(file.name);
  if (names.has(key)) return { name, reason: "重名跳过" };
  if (!/\.(txt|md)$/i.test(file.name) || file.size > 65536)
    return { name, reason: "仅接受 64 KiB 以内的 Markdown 或文本文件" };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    const parsed = snippet.safeParse({ name: file.name, text });
    if (!parsed.success)
      return { name, reason: "文件为空、超出 16000 字、包含敏感字段或格式不支持" };
    names.add(key);
    return { name, item: parsed.data };
  } catch {
    return { name, reason: "无法读取，请使用 UTF-8 纯文本" };
  }
}

/** 指令进入可手动引用的本机列表，技能复用能力中心的一次性原生文件票据。 */
export function InstructionImport() {
  const input = useRef<HTMLInputElement>(null);
  const [items, set] = useState<LocalSnippet[]>(),
    [preview, show] = useState<Candidate[]>([]);
  const [skill, select] = useState<Skill>(),
    [conflict, duplicate] = useState(false);
  const [error, fail] = useState(""),
    [messages, note] = useState<string[]>([]),
    [busy, wait] = useState(false);
  const [removing, remove] = useState<LocalSnippet>(),
    [revision, reload] = useState(0);
  useEffect(() => {
    let live = true;
    void call({ op: "snippets" }).then(
      (v) => {
        if (live) set(v);
      },
      () => {
        if (live) fail("无法读取指令列表");
      },
    );
    return () => {
      live = false;
    };
  }, [revision]);
  /** 分别给出每个文件的去向，失败的文件不阻塞同批可用项。 */
  async function inspect(files: File[]) {
    fail("");
    note([]);
    select(undefined);
    show([]);
    if (files.length > 16) return fail("一次最多导入 16 个文件");
    const names = new Set(items?.map((i) => normalizedName(i.name)));
    wait(true);
    const next: Candidate[] = [];
    for (const file of files) next.push(await candidate(file, names));
    show(next);
    wait(false);
  }
  /** 在当前技能索引中复核显示名，安装时引擎再次核对内容和名称。 */
  async function chooseSkill() {
    fail("");
    note([]);
    select(undefined);
    show([]);
    wait(true);
    try {
      const v = await call({ op: "capPreview", from: { kind: "single" } });
      if (!v) return;
      const { skills } = await call({ op: "capIndex" });
      duplicate(skills.some((s) => normalizedName(s.name) === normalizedName(v.card.name)));
      select(v);
    } catch (e) {
      const text = (e as Error).message;
      if (text.includes("已存在相同版本")) note(["相同技能版本已存在，已跳过"]);
      else fail(text);
    } finally {
      wait(false);
    }
  }
  const accepted = preview.flatMap((x) => (x.item ? [x.item] : []));
  /** 只提交已经预览的内容或技能票据。清除旧票据后必须重新选择。 */
  async function save() {
    fail("");
    wait(true);
    try {
      if (skill && !conflict) {
        const card = await call({ op: "capInstall", ticket: skill.ticket, skipExisting: true });
        note([card.name + " · 已保存到能力中心，尚未挂载到角色"]);
        select(undefined);
      } else if (accepted.length) {
        const result = await call({ op: "snippetImport", items: accepted });
        note([
          ...result.map((x) => x.name + " · " + x.status),
          ...preview.filter((x) => x.reason).map((x) => x.name + " · " + x.reason),
        ]);
        show([]);
        reload((n) => n + 1);
      }
    } catch (e) {
      fail((e as Error).message);
      if (skill) select(undefined);
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <p className="note">
        仅导入说明文本。请核对敏感信息和文件中的指令。不会导入认证、目录权限、历史或脚本执行权。
      </p>
      <input
        ref={input}
        hidden
        type="file"
        multiple
        accept=".md,.txt"
        aria-label="选择指令文件"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length) void inspect(files);
        }}
      />
      <Option
        title="指令文件"
        hint="Markdown 或 TXT，每次最多 16 份，每份最多 16000 字。仅手动引用。"
      >
        <button className="btn" disabled={busy || !items} onClick={() => input.current?.click()}>
          <Upload size={14} />
          选择指令
        </button>
      </Option>
      <Option title="技能文件" hint="选择含技能名称和说明的 Markdown。预览通过后存为只读快照。">
        <button className="btn" disabled={busy} onClick={() => void chooseSkill()}>
          <FileText size={14} />
          选择技能
        </button>
      </Option>
      {busy && <PageLoading variant="inline" label="正在处理文件" />}
      {error && (
        <p className="danger" role="alert">
          {error}
        </p>
      )}
      {(skill || !!preview.length) && (
        <section className="pref-section">
          <h3>导入预览</h3>
          {preview.map(({ name, item, reason }, i) => (
            <details className="pref-detail" key={i} open={!!item}>
              <summary>
                {name} · {reason ?? "待导入"}
              </summary>
              {item && <pre className="pref-text">{item.text}</pre>}
            </details>
          ))}
          {skill && (
            <div className="pref-detail">
              <strong>
                {skill.card.name} · {conflict ? "重名跳过" : "待导入"}
              </strong>
              <p>{skill.card.description}</p>
              <pre className="pref-text">{skill.instructions}</pre>
              {skill.card.ignored.length > 0 && (
                <small>忽略字段 · {skill.card.ignored.join("、")}</small>
              )}
              {skill.card.gaps.map((g, i) => (
                <p key={i}>{g}</p>
              ))}
            </div>
          )}
          <div className="pref-toolbar">
            <button
              className="btn primary"
              disabled={busy || (skill ? conflict : !accepted.length)}
              onClick={() => void save()}
            >
              {skill ? "导入技能" : "确认导入 " + accepted.length + " 份"}
            </button>
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                select(undefined);
                show([]);
              }}
            >
              取消预览
            </button>
          </div>
        </section>
      )}
      {messages.length > 0 && (
        <div className="pref-detail" role="status">
          <strong>导入结果</strong>
          {messages.map((s, i) => (
            <p key={i}>{s}</p>
          ))}
        </div>
      )}
      <div className="pref-toolbar">
        <h3>本机指令{items && " · " + items.length + " / 64"}</h3>
        <span className="flex" />
        <button
          className="link"
          onClick={() => openReviews({ source: "direct", capabilities: true })}
        >
          管理技能
        </button>
      </div>
      {!items?.length && <p className="note">在对话框中通过「偏好与指令」引用，发送前可以编辑。</p>}
      {items?.map((i) => (
        <details className="pref-detail" key={i.id}>
          <summary>
            {i.name} · {i.text.length} 字
          </summary>
          <pre className="pref-text">{i.text}</pre>
          <button className="link danger" onClick={() => remove(i)}>
            移除指令
          </button>
        </details>
      ))}
      {removing && (
        <Sheet
          title="移除本机指令？"
          center
          close={() => remove(undefined)}
          foot={
            <button
              className="btn danger"
              onClick={() => {
                void call({ op: "snippetRemove", id: removing.id }).then(
                  () => {
                    reload((n) => n + 1);
                    remove(undefined);
                  },
                  (e) => {
                    remove(undefined);
                    fail(e.message);
                  },
                );
              }}
            >
              确认移除
            </button>
          }
        >
          <p>{removing.name}</p>
          <p>原文件和已引用的内容将保留。</p>
        </Sheet>
      )}
    </>
  );
}

/** 每次打开重新读取项目覆盖与导入项，手动引用与自动应用独立选择。 */
export function InstructionPicker({
  projectId,
  memory,memoryValue,onMemory,
  skip,
  onSkip,
  disabled,
  space,
  insert,
}: {
  projectId?: string;
  memory?:"new"|"started";
  memoryValue?:import("../host/memory-options").MemoryChoice;
  onMemory?:(value:import("../host/memory-options").MemoryChoice)=>void;
  skip?: boolean;
  onSkip: (value: boolean) => void;
  disabled: boolean;
  space: number;
  insert: (text: string, manualPreference: boolean) => void;
}) {
  const [open, show] = useState(false),
    [rows, set] = useState<{ name: string; text: string; automatic?: boolean }[]>(),
    [index, choose] = useState(0),
    [error, fail] = useState("");
  useEffect(() => {
    if (!open) return;
    let live = true;
    choose(0);
    set(undefined);
    fail("");
    void Promise.all([call({ op: "templates", kind: "personal" }), call({ op: "snippets" })]).then(
      ([templates, items]) => {
        if (!live) return;
        const row = activeTemplate(templates, projectId);
        const prefs =
          row?.value.kind === "personal"
            ? [
                {
                  name: row.scope === "default" ? "个人默认偏好" : "当前项目偏好",
                  text: personalText(row.value),
                  automatic: row.value.automatic,
                },
              ]
            : [];
        set([...prefs, ...items]);
      },
      () => {
        if (live) fail("本机指令读取失败");
      },
    );
    return () => {
      live = false;
    };
  }, [open, projectId]);
  const selected = rows?.[index];
  return (
    <>
      <Icon
        i={TextQuote}
        label="偏好与指令"
        title="预览并加入个人偏好或本机指令"
        disabled={disabled}
        onClick={() => show(true)}
      />
      {open &&
        createPortal(
          <Sheet
            title="偏好与指令"
            center
            close={() => show(false)}
            foot={
              <button
                className="btn primary"
                disabled={disabled || !selected || selected.text.length > space}
                onClick={() => {
                  if (selected) {
                    insert(selected.text, !!selected.automatic);
                    show(false);
                  }
                }}
              >
                加入草稿
              </button>
            }
          >
            <label className="pref-toolbar"><input type="checkbox" checked={!!skip} onChange={e=>onSkip(e.target.checked)} disabled={disabled}/>本轮跳过自动偏好、主机指令和记忆</label>
            {memory && <ComposerMemory key={memory} current={memoryValue} save={onMemory} started={memory === "started"} />}
            {error ? (
              <p role="alert">{error}</p>
            ) : !rows ? (
              <PageLoading variant="section" label="正在读取指令" />
            ) : !selected ? (
              <p>先在设置的「个性化」保存偏好，或在「导入」选择指令文件。</p>
            ) : (
              <>
                <NativeSelect
                  aria-label="选择本轮指令"
                  value={index}
                  onChange={(e) => choose(Number(e.target.value))}
                >
                  {rows.map((r, i) => (
                    <option key={i} value={i}>
                      {r.name}
                    </option>
                  ))}
                </NativeSelect>
                {selected.automatic && <label className="pref-toolbar">
                  <input type="checkbox" checked={!skip} disabled={disabled}
                    onChange={e => onSkip(!e.target.checked)} />
                  本轮自动附加以下偏好给所选模型
                </label>}
                <pre className="pref-text">{selected.text}</pre>
                {selected.text.length > space ? (
                  <p role="alert">加入后超过输入长度，请先缩短草稿。</p>
                ) : (
                  <p>{selected.automatic && !skip
                    ? "可直接关闭面板继续输入。手动加入草稿后以编辑内容为准。"
                    : "加入后仍可编辑。点击发送才会随本轮消息提交给所选模型。"}</p>
                )}
              </>
            )}
          </Sheet>,
          document.body,
        )}
    </>
  );
}
