/** 概括可识别的公开错误。未提供审核原因时不推测具体触发内容。 */
export function issueTitle(detail: string) {
  if (
    /moderation_blocked|content_policy_violation|content_filter|safety system/i.test(
      detail,
    )
  )
    return "内容审核未通过";
  if (/insufficient_quota|quota_exceeded/i.test(detail)) return "模型额度不足";
  if (/rate_limit|too many requests|HTTP 429/i.test(detail))
    return "请求过于频繁，请稍后再试";
  if (/context_length_exceeded/i.test(detail))
    return "对话超出上下文限制，请缩短内容";
  if (/model_offline|model_not_found/i.test(detail)) return "当前模型不可用";
  if (/unauthorized|invalid_api_key|HTTP 40[13]/i.test(detail))
    return "请检查登录状态或模型权限";
  if (/timeout|timed out|HTTP (408|504)/i.test(detail))
    return "等待服务响应超时";
  if (/service_unavailable|server_error|overloaded|HTTP 5\d\d/i.test(detail))
    return "模型服务暂时不可用";
  if (/connection (reset|refused)|network error|ECONNRESET/i.test(detail))
    return "网络连接已中断";
  if (/permission_denied|permission denied/i.test(detail))
    return "操作权限不足";
  if (/^命令退出码 /.test(detail)) return detail;
  if (
    detail.length <= 120 &&
    /[\u4e00-\u9fff]/.test(detail) &&
    !/\bHTTP \d|request.?id/i.test(detail)
  )
    return detail;
  return "服务返回错误";
}

/** 旧记录和整轮错误共用中文摘要。仅在主动展开后呈现引擎清理过的详情。 */
export function ChatIssue({
  detail,
  prefix = "",
}: {
  detail: string;
  prefix?: string;
}) {
  const title = issueTitle(detail);
  return (
    <div className="chat-issue" role="status">
      <span>
        {prefix}
        {title}
      </span>
      {title !== detail && (
        <details>
          <summary>查看详情</summary>
          <div>{detail}</div>
        </details>
      )}
    </div>
  );
}
