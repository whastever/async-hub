import { useState } from "react";
import { Option, Toggle } from "../../shared/components";

export type MemoryChoice = { use: boolean; contribute: boolean };

/** 单聊的记忆读取和贡献彼此独立，设置与输入框共用同一对开关。 */
export function MemoryOptions({
  value,
  disabled,
  change,
}: {
  value: MemoryChoice;
  disabled: boolean;
  change: (v: MemoryChoice) => void;
}) {
  return (
    <>
      <Option title="在此聊天中使用记忆" hint="允许在此聊天中参考已有记忆。">
        <Toggle
          label="在此聊天中使用记忆"
          disabled={disabled}
          on={value.use}
          change={(use) => change({ ...value, use })}
        />
      </Option>
      <Option
        title="允许此聊天贡献记忆"
        hint="允许日后创建新记忆时参考此聊天。"
      >
        <Toggle
          label="允许此聊天贡献记忆"
          disabled={disabled}
          on={value.contribute}
          change={(contribute) => change({ ...value, contribute })}
        />
      </Option>
    </>
  );
}

/** 新聊天可明确记住单聊选择，未选择时按主机规则；已发送的会话在个性化里独立调整。 */
export function ComposerMemory({
  started,
  current,
  save,
}: {
  started: boolean;
  current?: MemoryChoice;
  save?: (value: MemoryChoice) => void;
}) {
  const [value, change] = useState<MemoryChoice>(
    current ?? { use: false, contribute: false },
  );
  return (
    <details className="pref-disclosure">
      <summary>
        聊天记忆 ·{" "}
        {started ? "在个性化中管理" : current ? "已指定" : "跟随主机"}
      </summary>
      <p className="note">
        {started
          ? "对话开始后无法更改首轮选择，请到个性化管理后续轮次。"
          : "仅限已启用记忆主机的项目外普通聊天。确认后随下次成功发送保存。"}
      </p>
      {!started && (
        <MemoryOptions value={value} change={change} disabled={false} />
      )}
      {!started && (
        <button className="btn" onClick={() => save?.(value)}>
          使用此选择
        </button>
      )}
    </details>
  );
}
