import { z } from "zod";
import {
  Problem,
  redact,
  type ReviewEffect,
  type ReviewScope,
  type ReviewTarget,
} from "@orbit/protocol";
import type { Store } from "../store";
import type { Host } from "../engine";
import type { WorkspaceService } from "../workspace/workspace";
import { original, type Reader } from "../connections/reader";
import { commitBytes } from "../skills/extra-read";
import { reviewEvidence } from "../connections/details";
import { utf8 } from "../skills/skill-package";

/** GitLab 会将无权访问也返回为 404。仅当已授权且读到完整根目录时才断定文件缺失。 */
async function missing(reader: Reader, t: ReviewTarget, file: string) {
  const project = t.key.split(":")[0];
  const { data, h } = await reader.detail(
    "/projects/" + project + "/repository/tree",
    { ref: t.sha, per_page: "100", page: "1" },
  );
  const rows = z
    .array(z.object({ name: z.string(), type: z.string() }))
    .safeParse(data);
  if (
    !rows.success ||
    h.get("x-next-page") ||
    h.get("x-total") !== String(rows.data.length)
  )
    return false;
  return !rows.data.some((row) => row.name === file);
}

/** 仅向窗口返回所选固定修订的短文本。仓库指令视为不可信数据，不加入模型上下文。 */
export async function reviewFile(
  reader: Reader,
  t: ReviewTarget,
  file: "AGENTS.md" | "SECURITY.md",
) {
  await reviewEvidence(reader, t, "version");
  let raw: Buffer;
  try {
    raw = await commitBytes(reader, t, { path: file });
  } catch (error) {
    if (
      error instanceof Problem &&
      error.message === "查询范围或接口不存在，或当前账号无权访问" &&
      (await missing(reader, t, file))
    ) {
      await reviewEvidence(reader, t, "version");
      throw new Problem("已核对该修订的根目录，未找到 " + file);
    }
    throw error;
  }
  const source = utf8(raw);
  const text = redact(source)
    .replace(
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,
      "",
    )
    .slice(0, 64000);
  await reviewEvidence(reader, t, "version");
  return { text, partial: text !== source };
}

/** 以当前清单重定位实例、原单和修订，不接受来自窗口的主机链接、路径或仓库编号。 */
export async function reviewSettings(
  db: Store,
  host: Pick<Host, "open">,
  workspace: Pick<WorkspaceService, "read">,
  targets: () => ReviewTarget[],
  m: Exclude<ReviewEffect, { op: "codeNavigation" }>,
  confirmed: boolean,
) {
  if (m.op === "reviewScope") {
    const scope = m.scope ??
      db.record<ReviewScope>("reviewSettings", "scope") ?? {
        provider: "GitLab",
        instance: "",
      };
    if (m.scope) {
      if (
        scope.instance &&
        (scope.provider !== "GitLab" ||
          !targets().some((t) => t.host === scope.instance))
      )
        throw new Problem("此实例当前不可用");
      db.putRecord("reviewSettings", "scope", scope);
    }
    return scope;
  }
  const t = targets().find((t) => t.identity === m.identity);
  const item = db.checklist().find((i) => i.identity === m.identity && !i.s);
  if (!t || !item || t.key !== item.key || item.sha !== t.sha)
    throw new Problem("评审清单已变更，请刷新");
  const connection = db.conn(db.task(item.task).conn);
  if (!connection.active || connection.s !== 0 || connection.host !== t.host)
    throw new Problem("原连接已改变");
  if (m.op === "reviewFile") {
    if (!confirmed || m.binding !== t.binding)
      throw new Problem("请在桌面窗口确认当前修订");
    const file = await workspace.read(connection.authId, 0, (r) =>
      reviewFile(r, t, m.file),
    );
    if (
      !targets().some(
        (v) => v.identity === m.identity && v.binding === m.binding,
      )
    )
      throw new Problem("评审清单已变更，请刷新");
    return file;
  }
  const row = db
    .list(item.task)
    ?.find((i) => i.key === t.key && !i.s && i.sha === m.sha);
  if (!row || m.sha !== t.sha) throw new Problem("原单或提交已改变");
  const url = original(connection.host, row.url);
  if (!url.endsWith("/merge_requests/" + t.key.split(":")[1]))
    throw new Problem("原单编号不匹配");
  const prefs = db.settings().appliedPreferences;
  if (m.copy) {
    if (prefs?.reviewCopy === "可分享的审查链接")
      throw new Problem(
        "当前连接未提供可分享的审查链接。请改选托管平台原始链接，剪贴板未改动。",
      );
    return { destination: "复制原始链接", url };
  }
  const destination = prefs?.reviewOpen ?? "内置审查";
  if (destination === "托管平台") host.open(url);
  return {
    destination,
    url: destination === "跟随浏览器偏好" ? url : undefined,
  };
}
