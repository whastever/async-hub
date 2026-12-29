import { useState } from "react";
import { NativeSelect, Option, Sheet } from "../../shared/components";
import { CopyButton } from "../../chat/reply/reply-tools";

export const periods = ["过去一小时", "过去 24 小时", "过去 7 天", "过去 4 周", "所有时间"];
const kinds = [
  ["浏览历史记录", "移除访问记录"],
  ["Cookie 和网站数据", "可能需要重新登录网站"],
  ["缓存的图片和文件", "页面下次加载可能变慢"],
  ["下载记录", "不会删除已下载的文件"],
  ["自动填充表单数据", "可能移除已记住的表单内容"],
  ["网站权限设置", "恢复站点默认权限"],
];

/** 本阶段仅供用户规划系统浏览器中的操作，不接触浏览器配置、账号和工作台缓存。 */
export function BrowserDataRange({ historyPeriod }: { historyPeriod?: string } = {}) {
  const [open, show] = useState(false);
  const [profile, name] = useState("");
  const [period, choose] = useState(periods[0]);
  const [selected, check] = useState<string[]>([]);
  const [review, preview] = useState(false);
  const target = profile.trim() || "系统浏览器 · 当前使用的个人资料";
  const summary = [target, period, ...selected].join("\n");
  /** 关闭后清除用户填写的临时配置名称和本次选择。 */
  function close() {
    name("");
    choose(periods[0]);
    check([]);
    preview(false);
    show(false);
  }
  return (
    <>
      {historyPeriod ? (
        <button
          className="btn"
          onClick={() => {
            // 显式从本次历史筛选带入，取消后再次打开重新读取范围。
            choose(historyPeriod);
            check([kinds[0][0]]);
            show(true);
          }}
        >
          清理浏览历史
        </button>
      ) : (
        <Option
          title="清除浏览数据"
          hint="选择时间范围和类别并核对清单。请在系统浏览器中执行清除。"
        >
          <button className="btn" onClick={() => show(true)}>
            选择清除范围
          </button>
        </Option>
      )}
      {open && (
        <Sheet
          center
          title="清除浏览数据"
          close={close}
          foot={
            <>
              <button className="btn" onClick={close}>
                {review ? "关闭" : "取消"}
              </button>
              {review ? (
                <button className="btn" onClick={() => preview(false)}>
                  修改选择
                </button>
              ) : (
                <button
                  className="btn primary"
                  disabled={!selected.length}
                  onClick={() => preview(true)}
                >
                  核对范围
                </button>
              )}
            </>
          }
        >
          <p className="note">仅生成清单。Orbit 不读取或删除浏览器数据。</p>
          {review ? (
            <>
              <Option title="目标浏览配置" hint={target}>
                <CopyButton label="复制清除清单" text={summary} />
              </Option>
              <h3>{period}</h3>
              {kinds
                .filter(([key]) => selected.includes(key))
                .map(([key, hint]) => (
                  <p key={key}>
                    {key} · {hint}
                  </p>
                ))}
            </>
          ) : (
            <>
              <label className="pref-label">
                目标浏览配置
                <input
                  className="input"
                  maxLength={80}
                  placeholder="系统浏览器 · 当前使用的个人资料"
                  value={profile}
                  onChange={(e) => name(e.target.value)}
                />
              </label>
              <Option title="时间范围">
                <NativeSelect
                  aria-label="清除时间范围"
                  value={period}
                  onChange={(e) => choose(e.target.value)}
                >
                  {periods.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </NativeSelect>
              </Option>
              {kinds.map(([key, hint]) => (
                <Option key={key} title={key} hint={hint}>
                  <input
                    type="checkbox"
                    aria-label={key}
                    checked={selected.includes(key)}
                    onChange={(e) =>
                      check(
                        e.target.checked ? [...selected, key] : selected.filter((x) => x !== key),
                      )
                    }
                  />
                </Option>
              ))}
            </>
          )}
        </Sheet>
      )}
    </>
  );
}
