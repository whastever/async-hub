import { useState } from "react";

/** 只把已验证原单交给浏览器或剪贴板。无服务提供的分享链接时不做猜测或降级。 */
export function ReviewLinkActions({
  identity,
  sha,
  open,
}: {
  identity: string;
  sha: string;
  open: () => void;
}) {
  const [feedback, say] = useState(""),
    [busy, wait] = useState(false);
  /** 每次都重新根据清单、提交与当前生效的偏好解析，拒绝陈旧的链接。 */
  async function handle(copy: boolean) {
    wait(true);
    say("");
    try {
      const route = await window.hub.call({
        op: "reviewLink",
        identity,
        sha,
        copy,
      });
      if (route.destination === "内置审查") open();
      else if (route.destination === "复制原始链接" && route.url) {
        await navigator.clipboard.writeText(route.url);
        say("已复制托管平台原始链接");
      } else if (
        route.destination === "跟随浏览器偏好" &&
        route.url &&
        !(await window.hub.call({ op: "replyBrowse", url: route.url }))
      )
        say("未打开审查链接");
    } catch (e) {
      say((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <button
        className="btn"
        disabled={busy}
        onClick={() => void handle(false)}
      >
        打开审查链接
      </button>
      <button
        className="link"
        disabled={busy}
        onClick={() => void handle(true)}
      >
        复制审查链接
      </button>
      {feedback && <span role="status">{feedback}</span>}
    </>
  );
}
