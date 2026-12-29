import { useState } from "react";
import { Bug, Hammer, Play, Plus, Terminal, TestTubeDiagonal, Trash2, Wrench } from "lucide-react";
import {
  actionIcons,
  environmentDetails,
  type EnvironmentDetails,
} from "../../../../packages/protocol/src";
import { Icon, NativeSelect, Option, Sheet } from "./components";
import type { PreferenceProps } from "./desktop-preferences";

const defaultEnvironment: EnvironmentDetails = { name: "本地环境", description: "", actions: [] };
const icons = {
  run: Play,
  debug: Bug,
  test: TestTubeDiagonal,
  build: Hammer,
  terminal: Terminal,
  tool: Wrench,
};
const labels = {
  run: "运行",
  debug: "调试",
  test: "测试",
  build: "构建",
  terminal: "终端",
  tool: "工具",
};

/** 仅保存工作树设置中的本机展示信息。预览不能启动脚本或写入工作目录。 */
export function EnvironmentSettings({ prefs, change }: PreferenceProps) {
  const saved = prefs.environmentDetails ?? defaultEnvironment;
  const [draft, edit] = useState<EnvironmentDetails>();
  const [advanced, expand] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(saved);
  const parsed = environmentDetails.safeParse(draft);
  const empty = draft?.actions.some((a) => !a.name.trim());
  /** 一次写入完整草稿。失败时保留现有输入，取消和关闭用 Sheet 的脏状态保护。 */
  async function save() {
    if (!parsed.success || busy) return;
    wait(true);
    const ok = await change({ environmentDetails: parsed.data });
    if (ok) edit(undefined);
    fail(!ok);
    wait(false);
  }
  return (
    <section className="pref-section" aria-label="环境">
      <h3>环境</h3>
      <Option
        title={saved.name}
        hint={saved.description || "仅在本机保存名称和操作标识，不运行脚本。"}
      >
        <button
          className="btn"
          onClick={() => {
            edit(saved);
            expand(false);
            fail(false);
          }}
        >
          编辑本地环境
        </button>
      </Option>
      <ActionPreview value={saved} />
      {draft && (
        <Sheet
          title="本地环境详情"
          center
          dirty={dirty}
          close={() => !busy && edit(undefined)}
          foot={(close) => (
            <>
              <button className="btn" disabled={busy} onClick={close}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={busy || !dirty || !parsed.success}
                onClick={save}
              >
                保存
              </button>
            </>
          )}
        >
          <label className="pref-label">
            环境名称
            <input
              className="input"
              value={draft.name}
              maxLength={80}
              required
              onChange={(e) => edit({ ...draft, name: e.target.value })}
            />
          </label>
          {!draft.name.trim() && <p role="alert">请填写环境名称</p>}
          <button className="link" aria-expanded={advanced} onClick={() => expand(!advanced)}>
            高级选项
          </button>
          {advanced && (
            <label className="pref-label">
              环境说明
              <textarea
                className="input"
                value={draft.description}
                maxLength={500}
                rows={3}
                onChange={(e) => edit({ ...draft, description: e.target.value })}
              />
            </label>
          )}
          <div className="pref-toolbar">
            <h3>自定义操作</h3>
            <span className="flex" />
            <button
              className="btn"
              disabled={draft.actions.length >= 32}
              onClick={() =>
                edit({ ...draft, actions: [...draft.actions, { name: "", icon: "run" }] })
              }
            >
              <Plus size={14} />
              添加操作
            </button>
          </div>
          <p className="note">预览名称和图标。此处不配置可执行命令。</p>
          {draft.actions.map((action, index) => {
            /** 只更新对应行，其他输入和高级信息原样保留。 */
            function update(patch: Partial<typeof action>) {
              if (draft)
                edit({
                  ...draft,
                  actions: draft.actions.map((a, i) => (i === index ? { ...a, ...patch } : a)),
                });
            }
            return (
              <div key={index} className="pref-toolbar">
                <input
                  className="input"
                  placeholder="操作名称"
                  aria-label={"操作名称 " + (index + 1)}
                  required
                  maxLength={60}
                  value={action.name}
                  onChange={(e) => update({ name: e.target.value })}
                />
                <NativeSelect
                  aria-label={"操作图标 " + (index + 1)}
                  value={action.icon}
                  onChange={(e) => update({ icon: e.target.value as typeof action.icon })}
                >
                  {actionIcons.map((icon) => (
                    <option key={icon} value={icon}>
                      {labels[icon]}
                    </option>
                  ))}
                </NativeSelect>
                <Icon
                  i={Trash2}
                  label={"删除操作 " + (index + 1)}
                  onClick={() =>
                    edit({ ...draft, actions: draft.actions.filter((_, i) => i !== index) })
                  }
                />
              </div>
            );
          })}
          {empty && <p role="alert">请填写操作名称</p>}
          <ActionPreview value={draft} />
          {error && <p role="alert">保存失败，草稿仍在本页。</p>}
        </Sheet>
      )}
    </section>
  );
}

/** 非交互标识避免把预览误认为启动按钮。 */
function ActionPreview({ value }: { value: EnvironmentDetails }) {
  if (!value.actions.length) return null;
  return (
    <div className="pref-toolbar" aria-label="操作预览">
      {value.actions.map(({ name, icon }, i) => {
        const Glyph = icons[icon];
        return (
          <span className="action-sample" key={i}>
            <Glyph size={15} aria-label={labels[icon]} />
            {name || "未命名"}
          </span>
        );
      })}
    </div>
  );
}
