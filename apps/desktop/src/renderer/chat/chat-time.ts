/** 侧栏按距上次更新的完整时长显示，所有会话共用主窗口的刷新时间。 */
export function chatRelativeTime(updated: number, now: number) {
  if (!Number.isFinite(updated) || updated <= 0) return "—";
  const minutes = Math.floor((now - updated) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes}分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}天前`;
  if (days < 365) return `${Math.floor(days / 7)}周前`;
  return `${Math.floor(days / 365)}年前`;
}
