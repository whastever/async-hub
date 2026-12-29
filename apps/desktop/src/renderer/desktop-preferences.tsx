import { createContext, useContext, useEffect, useState } from "react";
import { commandCategories, CommandDrafts } from "./command-drafts";
import { keyLabel } from "./key-label";
import { Keyboard, RotateCcw } from "lucide-react";
import {
  accelerator,
  prefs,
  shortcutDefaults,
  shortcutIds,
  shortcutIssue,
  type Prefs,
  type Shortcut,
} from "../../../../packages/protocol/src";
import { NativeSelect, Option, Sheet } from "./components";
import "./desktop-settings.css";

export type PreferenceProps = {
  prefs: Prefs;
  change: (data: Partial<Prefs>) => Promise<boolean>;
};
export const DesktopPrefs = createContext<Prefs>(prefs);
const mac = navigator.platform.includes("Mac");
const labels: Record<Shortcut, [string, string]> = {
  search: ["全局搜索", "窗口"],
  settings: ["打开设置", "窗口"],
  newChat: ["新建对话", "对话"],
  findChat: ["搜索对话", "对话"],
  snapshot: ["截取 Orbit 页面", "窗口 · 需开启快照"],
  dictation: ["开始或停止听写", "对话 · 需开启听写"],
  mini: ["显示或隐藏迷你窗", "窗口"],
};

export { keyLabel } from "./key-label";
/** 输入法组字、被控件消费的按键和长按重复不触发命令。 */
export function pressed(e: KeyboardEvent) {
  if (
    e.defaultPrevented ||
    e.repeat ||
    e.isComposing ||
    e.keyCode === 229 ||
    e.altKey ||
    (!e.metaKey && !e.ctrlKey) ||
    (e.metaKey && e.ctrlKey)
  )
    return "";
  const key =
    e.code === "Comma" ? "," : /^Digit[0-9]$/.test(e.code) ? e.code.slice(-1) : e.key.toUpperCase();
  return key.length === 1 ? "Mod+" + (e.shiftKey ? "Shift+" : "") + key : "";
}

/** 页面级快捷键共用弹窗保护，同键的多个编辑区先判断归属再消费按键。 */
export function useShortcuts(
  commands: Partial<Record<Shortcut, () => void>>,
  ownsFocus?: (target: EventTarget | null) => boolean,
) {
  const keys = useContext(DesktopPrefs).bindings ?? shortcutDefaults;
  useEffect(() => {
    /** 只拦截当前作用域内存在的命令。 */
    function handle(e: KeyboardEvent) {
      const key = pressed(e);
      if (!key || document.querySelector("dialog[open]")) return;
      const id = shortcutIds.find((id) => keys[id] === key);
      if (!id || !commands[id] || (ownsFocus && !ownsFocus(e.target))) return;
      e.preventDefault();
      commands[id]();
    }
    document.addEventListener("keydown", handle);
    return () => document.removeEventListener("keydown", handle);
  }, [keys, commands, ownsFocus]);
  return keys;
}

// 系统级唤起只使用原生菜单，不纳入窗口组重置。
const shortcutGroups: Record<string, Shortcut[]> = {
  窗口: ["search", "settings", "mini"],
  对话: ["newChat", "findChat"],
  其他: ["snapshot", "dictation"],
};

/** 录入候选组合后显式保存，冲突不覆盖其他绑定。 */
export function KeyboardSettings({ prefs, change }: PreferenceProps) {
  const keys = prefs.bindings ?? shortcutDefaults;
  const [query, search] = useState("");
  const [editing, select] = useState<Shortcut>();
  const [candidate, capture] = useState("");
  const [recording, record] = useState(false);
  const [category, filter] = useState("全部");
  const [hidden, collapse] = useState<Record<string, boolean>>({});
  const [reset, confirm] = useState("");
  const [busy, wait] = useState(false);
  const [global, update] = useState<{ key: string; error?: string }>();
  const [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    window.hub.call({ op: "shortcutGet" }).then(
      (v) => {
        if (live) update(v);
      },
      () => {
        if (live) fail("系统快捷键读取失败");
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const duplicate = candidate && shortcutIds.find((id) => id !== editing && keys[id] === candidate);
  const problem = duplicate
    ? "与「" + labels[duplicate][0] + "」冲突"
    : candidate && shortcutIssue(candidate);
  const changes = (reset === "全部" ? shortcutIds : (shortcutGroups[reset] ?? [])).filter(
    (id) => keys[id] !== shortcutDefaults[id],
  );
  const restored = { ...keys };
  for (const id of changes) restored[id] = shortcutDefaults[id];
  const conflict = changes.find((id) =>
    shortcutIds.some((other) => id !== other && restored[other] === restored[id]),
  );
  /** 改键与恢复共用提交，失败时保留对话框。 */
  async function save(id?: Shortcut) {
    wait(true);
    // 重新分配与解绑一次提交完整映射，写入失败时原命令仍可用。
    const bindings = id ? { ...keys, [id]: candidate } : restored;
    if (id && duplicate) bindings[duplicate] = "";
    if (await change({ bindings })) {
      select(undefined);
      confirm("");
    }
    wait(false);
  }
  /** 系统快捷键由主进程原子换绑，失败继续显示原组合。 */
  async function register(key: string) {
    fail("");
    wait(true);
    try {
      await window.hub.call({ op: "shortcutSave", key });
      update({ key });
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const term = query.replace(/[ +]/g, "").toLowerCase();
  const matches = shortcutIds.filter(
    (id) =>
      (category === "全部" || shortcutGroups[category]?.includes(id)) &&
      [
        labels[id].join(""),
        keyLabel(keys[id]),
        keys[id].replace("Mod", "Ctrl"),
        keys[id].replace("Mod", "Cmd"),
      ].some((v) => v.replace(/[ +]/g, "").toLowerCase().includes(term)),
  );
  return (
    <>
      <p className="note">
        {mac ? "macOS · ⌘ 为 Command" : "Windows / Linux · Ctrl 为控制键"}。窗口命令仅在 Orbit
        内生效，系统级唤起单独设置。
      </p>
      <div className="pref-toolbar">
        <input
          type="search"
          className="input"
          placeholder="搜索命令或按键"
          aria-label="搜索快捷键"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <NativeSelect
          aria-label="快捷键分类"
          value={category}
          onChange={(e) => filter(e.target.value)}
        >
          {["全部", ...Object.keys(shortcutGroups), ...commandCategories].map((name) => (
            <option key={name}>{name}</option>
          ))}
        </NativeSelect>
        <button className="btn" onClick={() => record(true)}>
          <Keyboard size={15} />
          按键查找
        </button>
        <button
          className="btn"
          disabled={busy || !shortcutIds.some((id) => keys[id] !== shortcutDefaults[id])}
          onClick={() => confirm("全部")}
        >
          <RotateCcw size={14} />
          恢复所有默认键
        </button>
      </div>
      {Object.entries(shortcutGroups).map(([name, all]) => {
        const visible = all.filter((id) => matches.includes(id));
        if (!visible.length) return null;
        const changed = all.filter((id) => keys[id] !== shortcutDefaults[id]).length;
        return (
          <section key={name} aria-label={name + "快捷键"} className="pref-section">
            <div className="pref-toolbar">
              <button
                className="link"
                aria-expanded={!hidden[name]}
                aria-label={name + "快捷键组"}
                onClick={() => collapse({ ...hidden, [name]: !hidden[name] })}
              >
                {hidden[name] ? "展开" : "收起"} {name}
              </button>
              <small>{changed ? "已自定义 " + changed + " 项" : "默认预设"}</small>
              <span className="flex" />
              <button
                className="btn"
                aria-label={"恢复" + name + "组预设"}
                disabled={busy || !changed}
                onClick={() => confirm(name)}
              >
                恢复整组预设
              </button>
            </div>
            {!hidden[name] &&
              visible.map((id) => (
                <Option key={id} title={labels[id][0]} hint={labels[id][1]}>
                  {keys[id] !== shortcutDefaults[id] && <small>已自定义</small>}
                  <button
                    className="btn binding"
                    disabled={busy}
                    aria-label={"修改" + labels[id][0] + "快捷键"}
                    onClick={() => {
                      capture(keys[id]);
                      select(id);
                    }}
                  >
                    <kbd>{keyLabel(keys[id])}</kbd>
                  </button>
                </Option>
              ))}
          </section>
        );
      })}
      {reset && (
        <Sheet
          center
          title={"恢复" + reset + "快捷键预设"}
          close={() => !busy && confirm("")}
          foot={(close) => (
            <>
              <button className="btn" onClick={close}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={busy || !!conflict || !changes.length}
                onClick={() => void save()}
              >
                确认恢复
              </button>
            </>
          )}
        >
          {changes.map((id) => (
            <Option key={id} title={labels[id][0]}>
              <kbd>{keyLabel(keys[id])}</kbd> → <kbd>{keyLabel(shortcutDefaults[id])}</kbd>
            </Option>
          ))}
          {conflict && (
            <p role="alert">
              默认组合 {keyLabel(restored[conflict])} 已在其他组使用，请先修改冲突键。
            </p>
          )}
        </Sheet>
      )}
      <CommandDrafts query={term} category={category} matched={matches.length > 0} />
      <Option title="系统快捷键" hint="在其他应用中唤起全局搜索。单独注册，不受上方重置影响。">
        <NativeSelect
          aria-label="系统快捷键"
          value={global?.key ?? "关闭"}
          disabled={!global || busy}
          onChange={(e) => void register(e.target.value)}
        >
          {accelerator.options.map((key) => (
            <option key={key} value={key}>
              {keyLabel(key.replace("CommandOrControl", "Mod"))}
            </option>
          ))}
        </NativeSelect>
      </Option>
      {(error || global?.error) && (
        <p role="alert" className="danger">
          {error || global?.error}
        </p>
      )}
      {(editing || recording) && (
        <Sheet
          center
          title={editing ? "修改快捷键 · " + labels[editing][0] : "按键查找"}
          close={() => {
            if (!busy) {
              select(undefined);
              record(false);
            }
          }}
          foot={(close) => (
            <>
              {editing && !!candidate && (
                <button className="link" disabled={busy} onClick={() => capture("")}>
                  取消绑定
                </button>
              )}
              {editing && (
                <button
                  className="link"
                  disabled={busy}
                  onClick={() => capture(shortcutDefaults[editing])}
                >
                  恢复默认
                </button>
              )}
              <span className="flex" />
              <button className="btn" onClick={close}>
                取消
              </button>
              {editing && (
                <button
                  className="btn primary"
                  disabled={busy || (!!problem && !duplicate) || keys[editing] === candidate}
                  onClick={() => void save(editing)}
                >
                  {duplicate ? "确认重新分配" : "保存"}
                </button>
              )}
            </>
          )}
        >
          <p>在下方按下组合键，支持 {mac ? "⌘" : "Ctrl"} 加字母、数字或逗号，可加 Shift。</p>
          <input
            className="input"
            aria-label="录入组合键"
            autoFocus
            readOnly
            value={editing ? keyLabel(candidate) : ""}
            onKeyDown={(e) => {
              if (["Escape", "Tab"].includes(e.key)) return;
              const key = pressed(e.nativeEvent);
              e.preventDefault();
              if (!key) return;
              if (recording) {
                filter("全部");
                collapse({});
                search(keyLabel(key));
                record(false);
              } else capture(key);
            }}
          />
          {editing && problem && (
            <p className="danger" role="alert">
              {problem}
              {duplicate &&
                "。确认后「" +
                  labels[duplicate][0] +
                  "」将变为未绑定，组合键转给「" +
                  labels[editing][0] +
                  "」。"}
            </p>
          )}
        </Sheet>
      )}
    </>
  );
}
