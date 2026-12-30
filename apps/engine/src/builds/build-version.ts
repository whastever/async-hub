import { z } from "zod";
import type { BuildRun } from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";

/** 版本证据只在原账号、任务、本机提交、队列与构建号同时匹配时有效。 */
export function buildBinding(run: BuildRun) {
  return fingerprint([
    run.id,
    run.authId,
    run.user,
    run.job,
    run.queue,
    run.number,
  ]);
}

/** 有多个仓库插件回执时无法证明每条属于哪一仓，保留缺口。分支参数、描述或日志均不作为版本来源。 */
export function buildVersion(
  run: BuildRun,
  queue: number | undefined,
  revisions: unknown[],
): NonNullable<BuildRun["revision"]> {
  const binding = buildBinding(run);
  if (run.queue !== undefined && queue !== run.queue)
    return { binding, reason: "队列未核实" };
  const rows = revisions.filter((x) => x != null);
  if (rows.length > 1) return { binding, reason: "多个版本" };
  if (!rows.length) return { binding, reason: "未返回提交" };
  const row = z.object({ SHA1: z.string().optional() }).safeParse(rows[0]);
  if (row.success && !row.data.SHA1) return { binding, reason: "未返回提交" };
  if (
    !row.success ||
    !row.data.SHA1 ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(row.data.SHA1) ||
    /^0+$/.test(row.data.SHA1)
  )
    return { binding, reason: "格式未知" };
  return { binding, sha: row.data.SHA1.toLowerCase() };
}
