import { GitPreparationPanel } from "./git-preparation";
import { useState } from "react";
import { branchIssue } from "../../../../packages/protocol/src";
import { Option } from "./components";
import { Flag, Group, Pick, usePreset } from "./preference-controls";

/** 分支前缀随新建工作树分支生效，仍需完整 Git 冲突检查。 */
export function GitPreferences() {
  const { prefs, change, flag } = usePreset();
  const saved = prefs.branchPrefixDraft ?? "";
  const inactive = !!saved && !prefs.branchPrefixActive;
  const [draft, write] = useState<string>(),
    [notice, say] = useState(""),
    [busy, wait] = useState(false);
  const value = draft ?? saved,
    example = value + "topic",
    issue = branchIssue(example);
  /** 确认本机回读后清除编辑状态，失败时保留输入。 */
  async function save() {
    wait(true);
    try {
      if (await change({ branchPrefixDraft: value })) {
        say(value ? "前缀预设已保存" : "已清空前缀预设");
        write(undefined);
      } else say("保存失败，输入已保留。");
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <Group
        title="分支管理"
        scope="local"
        note="保存后用于新建工作树分支，实际创建前仍要核对完整名称和冲突。"
      >
        <Option
          title="分支前缀"
          hint={issue || "示例 · " + example + " · 尚未检查仓库重名"}
        >
          <input
            className="input"
            aria-label="分支前缀"
            value={value}
            disabled={busy}
            maxLength={100}
            placeholder="feature/"
            onChange={(e) => {
              write(e.target.value);
              say("");
            }}
          />
          <button
            className="btn"
            disabled={busy || !!issue || (value === saved && !inactive)}
            onClick={() => void save()}
          >
            保存前缀
          </button>
        </Option>
        {inactive && (
          <p role="status">旧版保存的预览前缀尚未启用，请重新保存。</p>
        )}
        {notice && <p role="status">{notice}</p>}
      </Group>
      <Group
        title="创建与合并偏好"
        scope="local"
        note="应用于下方本机请求。不会授予写权限，也不会自动创建、合并或推送。"
      >
        <Flag id="draftPr" title="默认创建草稿 PR" />
        <Pick
          id="merge"
          title="默认合并方法"
          hint="以目标仓库允许的合并方法为准。"
        />
        <Flag
          id="lease"
          title="带租约保护的强制推送"
          hint="仍可能改写远端历史。每次推送需另行核对目标与授权。"
        />
        {flag("lease") && (
          <p role="status">
            本机请求将核对预期的同名分支租约，不代表允许强制推送。
          </p>
        )}
        <Flag
          id="gitReview"
          title="基于 Git 的审查"
          hint="启用后，可在直接开发会话摘要中核对 HEAD、暂存区和工作区之间的差异。关闭后仅展示最近一轮及原有会话信息，不再提供 Git 差异读取。"
        />
      </Group>
      <GitPreparationPanel />
    </>
  );
}
