import { useState } from "react";
import type {
  ManagedTree,
  TreeScripts,
} from "../../../../packages/protocol/src";
import { NativeSelect, Option, Toggle } from "./components";
import { Group, usePreset } from "./preference-controls";

const systems = ["macOS", "Windows", "Linux"];
const stages = ["初始化", "清理"];

/** 按主机上的项目目录绑定脚本，显式保存后仅在单独确认时执行。 */
export function EnvironmentScripts({
  project,
  source,
  trees,
  saved,
  onSave,
}: {
  saved?: TreeScripts;
  onSave: (scripts: TreeScripts) => void;
  project?: string;
  source: string;
  trees: ManagedTree[];
}) {
  const { prefs } = usePreset();
  const [notice, say] = useState(""),
    [busy, wait] = useState(false),
    [dirty, mark] = useState(false);
  const [values, change] = useState<Record<string, string>>(() => {
      const data: Record<string, string> = {};
      if (saved && project) {
        for (const [k, v] of Object.entries(saved.defaults))
          if (v !== undefined) data[project + ":" + k + ":默认"] = v;
        for (const [p, m] of Object.entries(saved.platforms))
          for (const [k, v] of Object.entries(m))
            if (v !== undefined) data[project + ":" + k + ":" + p] = v;
        for (const a of saved.actions) {
          const key = project + ":action:" + a.name;
          data[key] = a.command;
          data[key + ":platform"] = a.platform;
        }
      }
      return data;
    }),
    [platform, pick] = useState("默认");
  const [target, select] = useState(""),
    [action, choose] = useState("");
  const actions = prefs.environmentDetails?.actions ?? [];
  const current = actions.find((a) => a.name === action) ?? actions[0];
  const id = project ?? "unassigned";
  const tree = trees.find((t) => t.id === target) ?? trees[0];
  const actionKey = id + ":action:" + (current?.name ?? "");
  /** 空字符串表示明确的空覆盖，恢复继承时必须删除键。 */
  function store(key: string, value?: string) {
    const next = { ...values };
    if (value === undefined) delete next[key];
    else next[key] = value;
    change(next);
    mark(true);
    say("");
  }
  const validProject = project && source;
  const host = window.navigator.platform.startsWith("Mac") ? "macOS" : "";
  const targetPlatform = values[actionKey + ":platform"] ?? "全部平台";
  /** 只保存当前项目有名称的操作，保存失败使本页保持脏状态。 */
  async function save() {
    if (!project || !source) return;
    const [projectId, folderId] = project.split(":");
    const scripts: TreeScripts = { defaults: {}, platforms: {}, actions: [] };
    for (const stage of ["初始化", "清理"] as const) {
      const base = values[project + ":" + stage + ":默认"];
      if (base !== undefined) scripts.defaults[stage] = base;
      for (const p of ["macOS", "Windows", "Linux"] as const) {
        const v = values[project + ":" + stage + ":" + p];
        if (v !== undefined) (scripts.platforms[p] ??= {})[stage] = v;
      }
    }
    for (const a of actions) {
      const k = project + ":action:" + a.name;
      scripts.actions.push({
        name: a.name,
        command: values[k] ?? "",
        platform: (values[k + ":platform"] ??
          "全部平台") as TreeScripts["actions"][number]["platform"],
      });
    }
    wait(true);
    try {
      await window.hub.call({
        op: "treePolicy",
        action: { kind: "scripts", projectId, folderId, scripts },
      });
      onSave(scripts);
      mark(false);
      say("已保存本机环境，未执行命令。");
    } catch {
      say("保存失败。请核对目录、单行长度和重名操作。");
    } finally {
      wait(false);
    }
  }
  /** 操作执行须经系统确认，渲染层只传已保存的名称和工作树编号。 */
  async function run() {
    if (!tree?.target || !current) return;
    wait(true);
    try {
      const result = await window.hub.call({
        op: "chatWorktree",
        projectId: tree.target.projectId,
        folderId: tree.target.folderId,
        action: { kind: "run", worktree: tree.id, action: current.name },
      });
      say(result ? "操作已完成。" : "已取消执行。");
    } catch (e) {
      say((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <Group
        title="本地环境脚本"
        note="仅保存在当前项目的本机资料。脚本使用单行 sh 命令，最多 400 字符。请勿填写凭据。离开本项目会丢弃未保存输入。"
      >
        <Option
          title="脚本平台"
          hint="未覆盖时沿用默认。未接入跨平台执行服务。"
        >
          <NativeSelect
            aria-label="脚本平台"
            value={platform}
            onChange={(e) => pick(e.target.value)}
          >
            {["默认", ...systems].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </NativeSelect>
        </Option>
        {stages.map((stage, i) => {
          const base = id + ":" + stage + ":默认",
            key = id + ":" + stage + ":" + platform;
          const shared = platform === "默认",
            override = Object.hasOwn(values, key);
          const inherit = !shared && !override;
          return (
            <section key={stage}>
              <Option
                title={stage + "脚本"}
                hint={
                  i
                    ? "设计用于清理前，失败时应保留工作树。"
                    : "设计用于工作树创建后。原有单次命令仍需单独审核。"
                }
              >
                {!shared && (
                  <>
                    <Toggle
                      label={platform + " 覆盖" + stage}
                      on={override}
                      change={(on) =>
                        store(key, on ? (values[base] ?? "") : undefined)
                      }
                    />
                    <button
                      className="link"
                      disabled={!override}
                      onClick={() => store(key)}
                    >
                      恢复{stage}继承
                    </button>
                  </>
                )}
              </Option>
              <textarea
                className="input"
                rows={4}
                spellCheck={false}
                aria-label={stage + "脚本"}
                placeholder="可留空跳过执行"
                maxLength={400}
                disabled={inherit || busy}
                value={values[inherit ? base : key] ?? ""}
                onChange={(e) => store(key, e.target.value)}
              />
              <p className="preference-hint">
                {stage} ·{" "}
                {shared
                  ? "默认脚本"
                  : inherit
                    ? "继承默认"
                    : platform + " 覆盖"}{" "}
                · 仅 macOS 工作树支持执行
              </p>
            </section>
          );
        })}
        <details>
          <summary>初始化变量</summary>
          {trees.length > 0 && (
            <NativeSelect
              aria-label="变量预览目标"
              value={tree.id}
              onChange={(e) => select(e.target.value)}
            >
              {trees.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.path}
                </option>
              ))}
            </NativeSelect>
          )}
          <Option
            title="CODEX_SOURCE_TREE_PATH"
            hint="原工作空间路径，只展示来源，不增加写权限。"
          >
            {source || "未选择有效目录"}
          </Option>
          <Option
            title="CODEX_WORKTREE_PATH"
            hint="新工作树路径，以下使用已登记目标核对。"
          >
            {source && tree?.base ? tree.path : "未选择有效目标"}
          </Option>
        </details>
      </Group>
      <Group
        title="自定义操作脚本"
        note="先在上方环境配置操作名称。执行前会显示本机路径和完整命令，禁网，限时 90 秒。"
      >
        {actions.length ? (
          <NativeSelect
            aria-label="自定义操作名称"
            value={current?.name ?? ""}
            onChange={(e) => choose(e.target.value)}
          >
            {actions.map((a, i) => (
              <option key={i}>{a.name}</option>
            ))}
          </NativeSelect>
        ) : (
          <p>尚未添加操作，可先预览脚本。</p>
        )}
        <Option
          title="适用平台"
          hint={
            "工作目录 · " +
            (source && tree?.base ? tree.path : "需选择可用的工作树")
          }
        >
          <NativeSelect
            aria-label="操作适用平台"
            value={values[actionKey + ":platform"] ?? "全部平台"}
            onChange={(e) => store(actionKey + ":platform", e.target.value)}
          >
            {["全部平台", ...systems].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </NativeSelect>
        </Option>
        <textarea
          className="input"
          rows={4}
          spellCheck={false}
          aria-label="操作执行脚本"
          placeholder="工作树内执行的单行命令"
          disabled={busy}
          maxLength={400}
          value={values[actionKey] ?? ""}
          onChange={(e) => store(actionKey, e.target.value)}
        />
        <button
          className="btn"
          disabled={busy || !validProject || !dirty}
          onClick={() => void save()}
        >
          保存本项目脚本
        </button>
        <button
          className="btn"
          disabled={
            busy ||
            dirty ||
            !current ||
            !tree?.base ||
            !!tree.blocked ||
            !values[actionKey]?.trim() ||
            !host ||
            (targetPlatform !== "全部平台" && targetPlatform !== host)
          }
          onClick={() => void run()}
        >
          核对并执行
        </button>
        {notice && <p role="status">{notice}</p>}
      </Group>
    </>
  );
}
