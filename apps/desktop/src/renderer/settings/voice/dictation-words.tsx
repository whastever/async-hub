import { useState } from "react";
import { Option } from "../../shared/components";
import { Group, ScopeCheck, usePreset } from "../preference-controls";

type Word = { text: string; source: string };
type Plan = { file: string; words: Word[]; duplicate: number; bad: number };
const limit = 500;

/** 中英文词条都归一化空白与全半角，保留用户输入的显示形式。 */
function folded(text: string) {
  return text.normalize("NFKC").trim().toLowerCase();
}

/** 词典保存成功后更新本机识别词汇，不自动发送到模型或写入导入文件。 */
export function DictationWords() {
  const { prefs, change } = usePreset();
  const [items, keep] = useState<Word[]>(prefs.voiceWords ?? []),
    [text, write] = useState(""),
    [editing, edit] = useState<Word>();
  const [remove, ask] = useState<Word>(),
    [plan, preview] = useState<Plan>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  /** 整批写入成功才替换原词典。 */
  async function list(words: Word[]) {
    wait(true);
    fail("");
    try {
      if (await change({ voiceWords: words })) {
        keep(words);
        return true;
      }
      fail("词典保存失败，请重试。");
      return false;
    } finally {
      wait(false);
    }
  }
  const value = text.trim();
  const problem = items.some((w) => w !== editing && folded(w.text) === folded(value))
    ? "词语重复。"
    : value.length > 64 || /[\p{Cc}\p{Cf}]/u.test(value)
      ? "每条限 64 个字符，不含控制符。"
      : !editing && items.length >= limit
        ? "词典已满。"
        : "";
  /** 导入前先合并文件内重复和已有词条，整批超限时不截断写入。 */
  async function load(file?: File) {
    if (!file) return;
    if (!/\.txt$/i.test(file.name) || file.size > 128 * 1024) {
      fail("请选择 128 KiB 以内的 TXT 文件。");
      return;
    }
    wait(true);
    fail("");
    try {
      const seen = new Set(items.map((w) => folded(w.text)));
      const next: Plan = { file: file.name, words: [], duplicate: 0, bad: 0 };
      for (const raw of (await file.text()).split(/\r?\n/)) {
        const text = raw.trim();
        if (!text) continue;
        if (text.length > 64 || /[\p{Cc}\p{Cf}\uFFFD]/u.test(text)) {
          next.bad++;
          continue;
        }
        if (seen.has(folded(text))) {
          next.duplicate++;
          continue;
        }
        seen.add(folded(text));
        next.words.push({ text, source: file.name });
      }
      preview(next);
    } catch {
      fail("读取失败，请重新选择文本文件。");
    } finally {
      wait(false);
    }
  }
  /** 结束一次编辑后回到新增模式。 */
  function clear() {
    edit(undefined);
    write("");
  }
  const full = !!plan && plan.words.length + items.length > limit;
  return (
    <Group
      title="听写词典"
      note="在本机保存，下一次听写交给本机识别引擎。每行一个词，最多 500 条，不同步到账号。"
    >
      <div className="pref-toolbar">
        <input
          className="input"
          value={text}
          aria-label="词语"
          placeholder="输入专有名词"
          onChange={(e) => write(e.target.value)}
        />
        <button
          className="btn"
          disabled={!value || !!problem || busy}
          onClick={async () => {
            if (
              await list(
                editing
                  ? items.map((w) => (w === editing ? { text: value, source: "本机编辑" } : w))
                  : [...items, { text: value, source: "本机输入" }],
              )
            )
              clear();
          }}
        >
          {editing ? "保存词语" : "添加词语"}
        </button>
        {editing ? (
          <button className="link" onClick={clear}>
            取消编辑
          </button>
        ) : (
          <label className="btn pref-file">
            从本机导入
            <input
              aria-label="导入词语"
              disabled={busy}
              type="file"
              accept=".txt"
              onChange={(e) => {
                void load(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </label>
        )}
      </div>
      {problem && <p role="alert">{problem}</p>}
      {error && <p role="alert">{error}</p>}
      <details open>
        <summary>
          已保存词汇 · 本机 {items.length} / {limit}
        </summary>
        {items.map((w) => (
          <Option title={w.text} key={w.text} hint={w.source}>
            <button
              className="link"
              disabled={busy}
              onClick={() => {
                edit(w);
                write(w.text);
              }}
            >
              编辑词语
            </button>
            <button className="link" disabled={busy} onClick={() => ask(w)}>
              删除词语
            </button>
          </Option>
        ))}
        {!items.length && <p>尚未添加本机词语。</p>}
      </details>
      {remove && (
        <ScopeCheck
          title="删除词语？"
          close={() => ask(undefined)}
          action="确认删除"
          confirm={async () => {
            if (!(await list(items.filter((w) => w !== remove)))) return;
            if (editing === remove) clear();
            ask(undefined);
          }}
        >
          从本机词典删除「{remove.text}」。不会更改导入文件。
        </ScopeCheck>
      )}
      {plan && (
        <ScopeCheck
          title="导入词语预览"
          close={() => preview(undefined)}
          reason={
            full
              ? "导入后超过 500 条，请调整文件。"
              : !plan.words.length
                ? "没有可新增的词语。"
                : undefined
          }
          action="导入本机"
          confirm={
            full || !plan.words.length
              ? undefined
              : async () => {
                  if (!(await list([...items, ...plan.words]))) return;
                  preview(undefined);
                }
          }
        >
          <p>
            {plan.file} · 新增 {plan.words.length} · 重复 {plan.duplicate} · 无效 {plan.bad}
          </p>
          <pre className="license-body">
            {plan.words
              .slice(0, limit)
              .map((w) => w.text)
              .join("\n")}
          </pre>
        </ScopeCheck>
      )}
    </Group>
  );
}
