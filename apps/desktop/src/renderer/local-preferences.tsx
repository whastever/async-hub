import { useState } from "react";
import { codexEffortLabels, type Prefs } from "../../../../packages/protocol/src";
import { NativeSelect, Option, Sheet, Toggle } from "./components";
import type { PreferenceProps } from "./desktop-preferences";

/** 展示偏好只更改输入栏可见项。打开完全访问入口前明确说明风险。 */
export function ComposerPreferences({
  prefs,
  change,
  threadId,
}: PreferenceProps & { threadId?: string }) {
  const [confirm, ask] = useState(false);
  const [levels, edit] = useState<string[]>();
  const [busy, wait] = useState(false);
  const hidden = prefs.hiddenEfforts ?? [];
  const current = threadId && prefs.contextByChat?.[threadId];
  const labels = Array.from(codexEffortLabels.keys());
  /** 单次提交，失败保留编辑状态和原值。 */
  async function save(patch: Partial<Prefs>) {
    wait(true);
    if (await change(patch)) {
      ask(false);
      edit(undefined);
    }
    wait(false);
  }
  return (
    <section className="preference-group">
      <h3>输入栏与模型</h3>
      <Option title="显示上下文用量" hint="在模型选择器旁显示当前聊天使用的上下文。">
        <Toggle
          label="显示上下文用量"
          on={prefs.contextUsage !== false}
          change={(contextUsage) => change({ contextUsage })}
        />
      </Option>
      {threadId && (
        <Option title="当前聊天的用量显示" hint="只覆盖上次打开的聊天，不改变其他聊天。">
          <NativeSelect
            aria-label="当前聊天的用量显示"
            value={current == null ? "default" : String(current)}
            onChange={(e) =>
              change({
                contextByChat: {
                  [threadId]: e.target.value === "default" ? null : e.target.value === "true",
                },
              })
            }
          >
            <option value="default">跟随默认值</option>
            <option value="true">显示</option>
            <option value="false">隐藏</option>
          </NativeSelect>
        </Option>
      )}
      <Option title="显示完全访问选项" hint="仅控制审批菜单。已授予的权限仍需在项目中撤销。">
        <Toggle
          label="显示完全访问选项"
          on={prefs.showFullAccess !== false}
          change={(on) => (on ? ask(true) : void save({ showFullAccess: false }))}
        />
      </Option>
      <Option
        title="可用推理等级"
        hint="控制模型选择器中的档位。各模型仅展示自身支持的等级，已选值不会自动改变。"
      >
        <button className="btn" aria-label="选择可用推理等级" onClick={() => edit(hidden)}>
          {hidden.length
            ? "已选 " + labels.filter((k) => !hidden.includes(k)).length + " 项"
            : "全部等级"}
        </button>
      </Option>
      {confirm && (
        <Sheet
          center
          title="显示完全访问选项？"
          close={() => !busy && ask(false)}
          foot={
            <>
              <button className="btn" disabled={busy} onClick={() => ask(false)}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => void save({ showFullAccess: true })}
              >
                显示选项
              </button>
            </>
          }
        >
          <p>
            选择完全访问后，模型可能无需逐次审批即可读写电脑文件并联网。这里仅恢复菜单入口，授权仍需单独确认。
          </p>
        </Sheet>
      )}
      {levels && (
        <Sheet
          center
          title="可用推理等级"
          close={() => !busy && edit(undefined)}
          foot={
            <>
              <button className="link" disabled={busy} onClick={() => edit([])}>
                全选
              </button>
              <span className="flex" />
              <button className="btn" disabled={busy} onClick={() => edit(undefined)}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={busy || labels.every((k) => levels.includes(k))}
                onClick={() => void save({ hiddenEfforts: levels })}
              >
                保存
              </button>
            </>
          }
        >
          {labels.map((id) => (
            <label className="preference-check" key={id}>
              <input
                type="checkbox"
                checked={!levels.includes(id)}
                onChange={(e) =>
                  edit(e.target.checked ? levels.filter((k) => k !== id) : [...levels, id])
                }
              />
              {codexEffortLabels.get(id)} <small>{id}</small>
            </label>
          ))}
          {labels.every((k) => levels.includes(k)) && <p role="alert">请至少保留一个等级。</p>}
        </Sheet>
      )}
    </section>
  );
}

/** 设置控件字号与浏览器缩放、正文、输入及代码字号分别保存。 */
export function InterfaceSize({ prefs, change }: PreferenceProps) {
  return (
    <Option title="界面字号" hint="调整菜单、按钮和设置文字。正文与代码沿用独立字号。">
      <NativeSelect
        aria-label="界面字号"
        value={prefs.interfaceSize ?? 14}
        onChange={(e) => change({ interfaceSize: Number(e.target.value) })}
      >
        {[12, 13, 14, 15, 16, 17, 18].map((n) => (
          <option value={n} key={n}>
            {n} px{n === 14 ? "（默认）" : ""}
          </option>
        ))}
      </NativeSelect>
    </Option>
  );
}

const instructions = {
  commitInstructions: "提交指令",
  prInstructions: "Pull Request 指令",
} as const;
type Field = keyof typeof instructions;

/** 保留两份独立的原始指令。空字符串明确清空，退出未保存草稿需要确认。 */
export function GitInstructions({ prefs, change }: PreferenceProps) {
  const [field, select] = useState<Field>();
  const [draft, edit] = useState("");
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  /** 不转换占位符，也不将生成指令写入现有提交模板。 */
  async function save() {
    if (!field || busy) return;
    wait(true);
    const ok = await change({ [field]: draft.trim() ? draft : "" });
    wait(false);
    fail(!ok);
    if (ok) select(undefined);
  }
  return (
    <section className="preference-group">
      <h3>生成指令</h3>
      <p className="note">单独保存在本机。当前只管理指令，生成时不会自动发送给模型。</p>
      {(Object.keys(instructions) as Field[]).map((key) => (
        <Option
          key={key}
          title={instructions[key]}
          hint={
            prefs[key]
              ? "已保存 · " + prefs[key]!.length + " 字"
              : key === "commitInstructions"
                ? "用于生成提交信息"
                : "用于生成 PR 标题和描述"
          }
        >
          <button
            className="btn"
            aria-label={"编辑" + instructions[key]}
            onClick={() => {
              select(key);
              edit(prefs[key] ?? "");
              fail(false);
            }}
          >
            编辑
          </button>
        </Option>
      ))}
      {field && (
        <Sheet
          center
          title={instructions[field]}
          dirty={draft !== (prefs[field] ?? "")}
          close={() => !busy && select(undefined)}
          foot={(close) => (
            <>
              <button className="link" disabled={busy || !draft} onClick={() => edit("")}>
                清空
              </button>
              <span className="flex" />
              <button className="btn" disabled={busy} onClick={close}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={busy || draft === (prefs[field] ?? "")}
                onClick={() => void save()}
              >
                保存
              </button>
            </>
          )}
        >
          <textarea
            className="input"
            rows={7}
            maxLength={6000}
            autoFocus
            disabled={busy}
            aria-label={instructions[field]}
            value={draft}
            onChange={(e) => edit(e.target.value)}
          />
          <small>{draft.length} / 6000 · 不要填写令牌或密码</small>
          {error && <p role="alert">未能保存，草稿仍在此处。</p>}
        </Sheet>
      )}
    </section>
  );
}
