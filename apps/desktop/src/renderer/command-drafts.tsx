import { useEffect, useState } from "react";
import { shortcutDefaults, desktopKeyIssue } from "../../../../packages/protocol/src";
import { NativeSelect, Option, Sheet } from "./components";
import { Flag, Group, Pick, usePreset } from "./preference-controls";
import { keyLabel } from "./key-label";

type Row = { name: string; hint?: string; disabled?: boolean };
type MapKeys = Record<string, string>;
const panels: Record<string, Row[]> = {
  浏览器: [
    { name: "收藏当前页" },
    { name: "关闭当前标签页" },
    { name: "刷新网页" },
    { name: "聚焦地址栏" },
    { name: "返回上一页" },
    { name: "前往下一页" },
  ],
  编程: [
    { name: "打开项目", hint: "项目" },
    { name: "在编辑器中打开", hint: "编辑器" },
    { name: "切换终端", hint: "终端" },
    { name: "打开代码审查", hint: "审查" },
  ],
  文档: [
    { name: "新建文档" },
    { name: "查找并替换" },
    { name: "插入链接" },
    { name: "切换粗体" },
    { name: "切换斜体" },
  ],
  智能伙伴: [{ name: "显示或隐藏智能伙伴" }, { name: "与智能伙伴聊天" }],
};
export const commandCategories = Object.keys(panels);
// 两侧修饰键需要同时按下，Mac 与 Windows 的候选按键不同。
const pairedKeys = navigator.platform.includes("Mac")
  ? ["Command", "Option", "Shift"]
  : ["Alt", "Shift"];
// 一组内保留每个序号，便于单独检索与核对和其他命令的冲突。
const series = [
  ["侧栏聊天", 9],
  ["最近聊天", 6],
  ["标签页", 9],
] as const;

/** 在对话框内录入，同时按左右修饰键用显式菜单选择，不在全局安装监听器。 */
function DraftRecording({
  name,
  values,
  save,
  close,
  double,
}: {
  name: string;
  values: MapKeys;
  save: (next: MapKeys) => void;
  close: () => void;
  double?: boolean;
}) {
  const { prefs } = usePreset();
  const [value, record] = useState(values[name] ?? ""),
    [error, tell] = useState("");
  const [system, read] = useState<string>();
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "shortcutGet" }).then(
      (r) => {
        if (live) read(r.key.replace("CommandOrControl", "Mod"));
      },
      () => {
        if (live) read("");
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const other = value && Object.keys(values).find((k) => k !== name && values[k] === value);
  const conflict =
    value &&
    ((Object.values(prefs.bindings ?? shortcutDefaults) as string[]).includes(value) ||
      value === system);
  const reserved = desktopKeyIssue(name, value);
  const pair = other && values[name];
  return (
    <Sheet
      center
      title={"录入 · " + name}
      close={close}
      foot={
        <>
          <button
            className="link"
            onClick={() => {
              record("");
              tell("");
            }}
          >
            清除
          </button>
          <span className="flex" />
          <button className="btn" onClick={close}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={!!reserved || !!conflict || !!error || value === (values[name] ?? "")}
            onClick={() => {
              save({ ...values, ...(other ? { [other]: values[name] ?? "" } : {}), [name]: value });
              close();
            }}
          >
            {other ? (pair ? "确认互换" : "确认转移") : "保留预览"}
          </button>
        </>
      }
    >
      <p>使用修饰键和字母、数字或空格，也可录入回车。取消会保留原值。</p>
      <input
        aria-label="预览组合键"
        className="input"
        autoFocus
        readOnly
        value={keyLabel(value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" || e.key === "Tab" || e.nativeEvent.isComposing || e.repeat)
            return;
          e.preventDefault();
          e.stopPropagation();
          if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
          const key =
            e.code === "Space"
              ? "Space"
              : e.key === "Enter"
                ? "Enter"
                : /^Key[A-Z]$/.test(e.code)
                  ? e.code.slice(3)
                  : /^Digit[0-9]$/.test(e.code)
                    ? e.code.slice(-1)
                    : "";
          const mods = [
            (e.ctrlKey || e.metaKey) && "Mod",
            e.altKey && "Alt",
            e.shiftKey && "Shift",
          ].filter(Boolean);
          if (!key || (key !== "Enter" && !mods.length) || (e.ctrlKey && e.metaKey)) {
            tell("请换一个组合键。");
            return;
          }
          record([...mods, key].join("+"));
          tell("");
        }}
      />
      {double && (
        <div className="preference-form">
          <label>
            双修饰键触发
            <NativeSelect
              aria-label="双修饰键触发"
              value={value.startsWith("左右 ") ? value : ""}
              onChange={(e) => {
                record(e.target.value);
                tell("");
              }}
            >
              <option value="">使用组合键</option>
              {pairedKeys.map((k) => (
                <option key={k}>左右 {k}</option>
              ))}
            </NativeSelect>
          </label>
          <p className="preference-hint">同时按下键盘左侧和右侧的同名修饰键。</p>
        </div>
      )}
      {error || reserved ? (
        <p role="alert">{error || reserved}</p>
      ) : conflict ? (
        <p role="alert">此组合已由 Orbit 窗口或系统唤起占用。</p>
      ) : other ? (
        <p role="alert">
          与「{other}」冲突。确认后「{name}」将使用 {keyLabel(value)}，「{other}」将改为
          {keyLabel(values[name] ?? "")}。
        </p>
      ) : null}
      <p className="preference-hint">保留预览后可在列表中应用，注册失败时原有按键保留。</p>
    </Sheet>
  );
}

/** 只有显式应用才写入本机并向系统注册。拒绝跨命令组的隐式覆盖。 */
function ApplyKeys({
  values,
  defaults,
  system = false,
  done,
}: {
  values: MapKeys;
  defaults: MapKeys;
  system?: boolean;
  done?: () => void;
}) {
  const { prefs, change } = usePreset();
  const [error, report] = useState(""),
    [busy, wait] = useState(false);
  const dirty = Object.entries({ ...defaults, ...values }).some(
    ([name]) => (prefs.desktopKeys?.[name] ?? defaults[name] ?? "") !== (values[name] ?? ""),
  );
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "keyStatus" }).then(
      (status) => {
        if (live) report(status.error);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  /** 复核当前绑定，保存时保留其他组已有设置。 */
  async function apply() {
    const merged = { ...prefs.desktopKeys, ...values };
    // 仅编辑其他命令时不固定当前发送模式，保留「自动」随输入框内容切换的行为。
    if (!system && values.发送消息 === defaults.发送消息 && values.插入换行 === defaults.插入换行) {
      delete merged.发送消息;
      delete merged.插入换行;
    }
    const taken = new Set<string>();
    for (const [name, key] of Object.entries(merged)) {
      if (!key) continue;
      if (taken.has(key)) {
        report("与其他组的「" + name + "」冲突，请先解除占用。");
        return;
      }
      taken.add(key);
    }
    wait(true);
    report("");
    try {
      const ok = await change({ desktopKeys: merged });
      if (!ok) report("按键无法应用，请检查占用和系统授权。");
      else done?.();
    } finally {
      wait(false);
    }
  }
  return (
    <>
      {system && (
        <p className="preference-hint">
          应用后才在系统注册，启用对应功能后可从其他应用唤起 Orbit。双修饰键仅在 macOS
          授权后检查所选两键。关闭功能或清除绑定后释放。
        </p>
      )}
      <button className="btn" disabled={busy || !dirty} onClick={() => void apply()}>
        {system ? "应用全局快捷键" : "应用场景快捷键"}
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
/** 同一列表内可交换候选组合，撤销只影响临时预览。 */
export function DraftKeys({
  rows,
  double,
  initial = {},
}: {
  rows: Row[];
  double?: boolean;
  initial?: MapKeys;
}) {
  const { prefs } = usePreset();
  const [values, save] = useState<MapKeys>(() =>
      Object.fromEntries(
        rows.map(({ name }) => [name, prefs.desktopKeys?.[name] ?? initial[name] ?? ""]),
      ),
    ),
    [name, edit] = useState(""),
    [undo, keep] = useState<MapKeys>();
  return (
    <>
      {rows.map((row) => (
        <CommandKey key={row.name} row={row} value={values[row.name]} edit={edit} />
      ))}
      <ApplyKeys values={values} defaults={initial} system done={() => keep(undefined)} />
      {undo && (
        <button
          className="link"
          onClick={() => {
            save(undo);
            keep(undefined);
          }}
        >
          撤销上次录入
        </button>
      )}
      {name && (
        <DraftRecording
          name={name}
          double={double}
          values={values}
          close={() => edit("")}
          save={(next) => {
            keep(values);
            save(next);
          }}
        />
      )}
    </>
  );
}

/** 在预览行和正式生效的快捷键之间保持清晰的文案边界。 */
function CommandKey({
  row,
  value,
  edit,
}: {
  row: Row;
  value?: string;
  edit: (name: string) => void;
}) {
  return (
    <Option title={row.name} hint={row.hint}>
      <button
        className="btn"
        disabled={row.disabled}
        aria-label={"录入" + row.name}
        onClick={() => edit(row.name)}
      >
        <kbd>{keyLabel(value ?? "")}</kbd>
      </button>
    </Option>
  );
}

/** 筛选预览命令时保留跨组草稿，快捷键窗口的重置不触碰这些值。 */
export function CommandDrafts({
  query,
  category,
  matched,
}: {
  query: string;
  category: string;
  matched: boolean;
}) {
  const { prefs } = usePreset();
  const defaults = {
    发送消息: prefs.sendKey === "modified" ? "Mod+Enter" : "Enter",
    插入换行: "Shift+Enter",
  };
  const [values, save] = useState<MapKeys>(() => ({
      ...defaults,
      ...Object.fromEntries(
        Object.entries(prefs.desktopKeys ?? {}).filter(
          ([name]) =>
            Object.values(panels)
              .flat()
              .some((row) => row.name === name) ||
            Object.keys(defaults).includes(name) ||
            series.some(([prefix]) => name.startsWith(prefix + " ")),
        ),
      ),
    })),
    [name, edit] = useState("");
  const noPet = !prefs.miniPet || prefs.miniPet === "none";
  const all = category === "全部";
  /** 命令名、场景和已有录入共用搜索。 */
  function matches(row: Row) {
    const key = values[row.name] ?? "";
    return [
      row.name,
      row.hint ?? "",
      keyLabel(key),
      key.replace("Mod", "Ctrl"),
      key.replace("Mod", "Cmd"),
    ].some((v) => v.replace(/[ +]/g, "").toLowerCase().includes(query));
  }
  const groups = Object.entries(panels)
    .filter(([title]) => all || category === title)
    .map(([title, entries]) => ({
      title,
      rows: entries
        .filter(matches)
        .map((row) =>
          title === "智能伙伴" && noPet
            ? { ...row, disabled: true, hint: "请先在迷你界面选择伙伴" }
            : row,
        ),
    }))
    .filter((g) => g.rows.length);
  const nums = series
    .map(([title, count]) => ({
      title,
      count,
      rows: Array.from({ length: count }, (_, i) => ({ name: title + " " + (i + 1) })).filter(
        matches,
      ),
    }))
    .filter(
      (g) => (all || category === (g.title === "标签页" ? "浏览器" : "对话")) && g.rows.length,
    );
  const send =
    all || category === "对话" ? [{ name: "发送消息" }, { name: "插入换行" }].filter(matches) : [];
  const click = (all || category === "对话") && "修饰键点击链接".includes(query);
  /** 多个分类共用一个录入弹窗，冲突检查不受筛选影响。 */
  function keyRow(row: Row) {
    return <CommandKey key={row.name} row={row} value={values[row.name]} edit={edit} />;
  }
  return (
    <>
      {groups.map((g) => (
        <Group
          key={g.title}
          title={g.title + "命令"}
          note="录入后点击应用场景快捷键。仅在对应页面和命令可用时生效。"
        >
          {g.rows.map(keyRow)}
        </Group>
      ))}
      {!!nums.length && (
        <Group
          title="数字快捷键组"
          note="侧栏按显示顺序，最近聊天按更新时间，标签页仅在有对应标签时切换。"
        >
          {nums.map((g) => (
            <details key={g.title} open={!!query}>
              <summary>
                {g.title} 1–{g.count}
              </summary>
              {g.rows.map(keyRow)}
            </details>
          ))}
        </Group>
      )}
      {!!send.length && (
        <Group title="自定义发送与换行" note="应用后优先于通用发送方式，清除后恢复跟随。">
          {send.map(keyRow)}
        </Group>
      )}
      {click && (
        <Group title="链接操作">
          <Pick
            title="修饰键点击链接"
            id="externalClick"
            hint="按住相应按键并单击链接，在默认浏览器中打开。"
          />
        </Group>
      )}
      {!matched && !send.length && !click && !nums.length && !groups.length && (
        <p className="note">没有匹配的窗口命令。</p>
      )}
      <ApplyKeys defaults={defaults} values={values} />
      {name && <DraftRecording name={name} values={values} save={save} close={() => edit("")} />}
    </>
  );
}

/** 快照仅用手动填写的文字检查范围，不请求其他窗口或屏幕权限。 */
export function SnapshotPreferences() {
  const { flag, choice, prefs } = usePreset();
  const [visible, write] = useState(""),
    [hidden, set] = useState("");
  const pet = !!prefs.miniPet && prefs.miniPet !== "none",
    automatic = choice("snapshotMode") === "自动",
    include = flag("includeText"),
    offscreen = flag("offscreenText");
  return (
    <>
      <Group
        title="发送目标"
        note="自动按当前会话选择。自定义按键可指定单独的草稿，加入前仍需确认。"
      >
        <Pick
          id="snapshotMode"
          title="聊天行为"
          hint={automatic ? "按当前窗口自动选择。" : "为当前聊天与新聊天单独预览按键。"}
        />
        <Pick
          id="snapshotPet"
          title="智能伙伴行为"
          hint={pet ? "选择伙伴的显示位置。" : "请先选择智能伙伴。"}
          disabled={!pet}
        />
        <Flag id="miniFirst" title="迷你界面可见时优先使用" />
      </Group>
      <Group title="快照快捷键" note="启用快照后才注册系统按键。截取范围仅限 Orbit 主窗口。">
        <DraftKeys
          double
          rows={[
            { name: "系统级捕获快捷键" },
            { name: "发送到当前聊天", disabled: automatic },
            { name: "发送到新聊天", disabled: automatic },
            { name: "发送到智能伙伴", disabled: !pet },
          ]}
        />
      </Group>
      <Group
        title="快照内容"
        note="只处理 Orbit 页面文本。屏外内容可能包含不可见信息，每次需在快照中单独勾选；遮盖图像不会移除文字。下方可手动预演。"
      >
        <Flag title="包含窗口文本" id="includeText" />
        <Flag title="包含屏外内容" id="offscreenText" disabled={!include} />
        {include && (
          <div className="preference-form">
            <label>
              可见文本样例
              <textarea
                aria-label="可见文本样例"
                className="input"
                maxLength={4000}
                value={visible}
                onChange={(e) => write(e.target.value)}
              />
            </label>
            {offscreen && (
              <label>
                屏外文本样例
                <textarea
                  aria-label="屏外文本样例"
                  className="input"
                  maxLength={4000}
                  value={hidden}
                  onChange={(e) => set(e.target.value)}
                />
              </label>
            )}
            <details open>
              <summary>文本预览</summary>
              {visible && (
                <Option title={visible}>
                  <button className="link" onClick={() => write("")}>
                    剔除可见文本
                  </button>
                </Option>
              )}
              {offscreen && hidden && (
                <Option title={hidden}>
                  <button className="link" onClick={() => set("")}>
                    剔除屏外文本
                  </button>
                </Option>
              )}
              {!visible && !(offscreen && hidden) && <p>暂无文本。</p>}
            </details>
          </div>
        )}
      </Group>
    </>
  );
}
