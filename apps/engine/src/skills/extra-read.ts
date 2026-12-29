import { z } from "zod";
import {
  Problem,
  redact,
  relativeFile,
  type ReviewProof,
  type ReviewTarget,
  type ExtraRead,
  type CodexTool,
  type TrustedTool,
} from "@orbit/protocol";
import { bounded, utf8 } from "./skill-package";
import { repository } from "../workspace/repositories";
import { authorize, toolArguments, matchTool } from "../codex/codex-tools";
import { executeCodexTool, listCodexTools } from "../codex/codex";
import type { Store } from "../store";
import type { Reader } from "../connections/reader";
import { fingerprint } from "../agent/agent-access";

const shape = z.strictObject({
  type: z.literal("object"),
  properties: z.record(
    z.string().regex(/^[a-zA-Z][\w-]{0,63}$/),
    z.strictObject({
      type: z.enum(["string", "integer", "boolean"]),
      description: z.string().optional(),
    }),
  ),
  required: z.array(z.string()).optional(),
  additionalProperties: z.literal(false),
});
/** 只接收可以完整校验的窄参数集合。服务标注意味着可申请核验，不能直接执行。 */
export function unsuitable(tool: CodexTool) {
  if (
    !tool.readOnly ||
    !/^(get|list|read|search|lookup|find)(?:$|[_.-])/i.test(tool.name) ||
    /(delete|send|write|create|update|exec|shell|post|mutate|remove|upload|install)/i.test(
      tool.name,
    )
  )
    return "操作不属于已支持的只读查询";
  const s = shape.safeParse(JSON.parse(tool.schema));
  if (
    !s.success ||
    s.data.required?.some((k) => !Object.hasOwn(s.data.properties, k))
  )
    return "只支持封闭的基础参数结构";
  if (
    Object.keys(s.data.properties).some((k) =>
      /url|uri|command|script|shell|token|secret|password|path|file|header|sql|querycode|constructor|prototype/i.test(
        k,
      ),
    )
  )
    return "含动态目标、凭据或执行参数";
  return "";
}
/** 旧会话授权不参与本机核验和每次审批。 */
export function trusted(
  db: Store,
  x: Extract<ExtraRead, { kind: "external" }>,
) {
  const t = db.record<TrustedTool>("capTrust", x.key);
  if (!t || unsuitable(t.ref)) throw new Problem("工具尚未独立核验或已撤销");
  authorize({ prefs: () => db.settings() }, t.ref.source, t.ref);
  const schema = shape.parse(JSON.parse(t.ref.schema));
  toolArguments(x.args);
  if (
    JSON.stringify(x.args).length > 8000 ||
    schema.required?.some((k) => !Object.hasOwn(x.args, k)) ||
    Object.entries(x.args).some(([k, v]) => {
      const type = schema.properties[k]?.type;
      return type === "integer" ? !Number.isSafeInteger(v) : typeof v !== type;
    })
  )
    throw new Problem("工具参数与已核验定义不符");
  return t;
}
/** 每次审批前重新核对来源、登录身份、参数和版本指纹。 */
export async function refreshTool(
  db: Store,
  x: Extract<ExtraRead, { kind: "external" }>,
) {
  const { ref } = trusted(db, x);
  matchTool(
    await listCodexTools(
      ref.source,
      { prefs: () => db.settings(), requireIdentity: true },
      AbortSignal.timeout(15000),
    ),
    ref,
  );
}
/** 只允许显式选定的文本文件，禁止隐藏目录、设备名及常见凭据文件。 */
export function checkFile(path: string) {
  if (
    !relativeFile.safeParse(path).success ||
    !/\.(md|txt|css|less|scss|html|vue|[cm]?[jt]sx?|java|kt|rs|py|go|swift|c|cc|cpp|hpp|h|rb|php|json|ya?ml|toml|xml|sql)$/i.test(
      path,
    ) ||
    /(^|\/)(?:aux|con|prn|nul|com\d|lpt\d)(?:\.|\/)|credentials?|password|secrets?|id_rsa|private[-_]?key|token/i.test(
      path,
    ) ||
    redact(path) !== path
  )
    throw new Problem("只支持授权范围内的普通代码或文本文件");
}
type Lines = Exclude<ExtraRead, { kind: "external" }>;
/** 仅保留所选行，不截断伪装完整结果，本地工作区与提交证据分别标注。 */
function slice(x: Lines, raw: Buffer, sha: string): ReviewProof {
  const lines = utf8(raw).split(/\r\n?|\n/);
  if (lines.at(-1) === "") lines.pop();
  const end = x.line + x.count - 1;
  if (end > lines.length) throw new Problem("补读行号超出文件范围");
  const value = lines.slice(x.line - 1, end).join("\n");
  if (value.length > 10000) throw new Problem("补读片段超限，请缩小行范围");
  const text = redact(value),
    local = x.kind === "local";
  return {
    field: x.kind,
    sha,
    coverage: text === value ? "complete" : "partial",
    reason:
      (local ? "本地工作区，未核对提交" : "固定提交") +
      " · 仅选定行" +
      (text === value ? "" : " · 已脱敏"),
    items: [
      {
        ref: local ? "L1" : "F1",
        path: x.path + "#L" + x.line + "-" + end,
        text,
      },
    ],
  };
}
/** 只读取登记过的项目，不调用 Git 或命令解释器。 */
export async function localLines(
  db: Store,
  x: Extract<ExtraRead, { kind: "local" }>,
  sha: string,
) {
  checkFile(x.path);
  return slice(x, await bounded(repository(db, x.repo).path, x.path), sha);
}
/** 通过专用工具接口取得文本，结果先留本地，模型回传另行审批。 */
export async function externalRead(
  db: Store,
  x: Extract<ExtraRead, { kind: "external" }>,
  sha: string,
  signal: AbortSignal,
  recheck: () => void,
): Promise<ReviewProof> {
  const { ref } = trusted(db, x);
  const text = await executeCodexTool(
    ref,
    x.args,
    {
      prefs: () => db.settings(),
      requireIdentity: true,
      recheck: () => {
        signal.throwIfAborted();
        recheck();
      },
    },
    AbortSignal.any([signal, AbortSignal.timeout(60000)]),
  );
  const partial =
    text.length > 10000 ||
    text.includes("[已隐藏") ||
    text === "调用完成，未返回文本结果";
  return {
    field: "external",
    sha,
    coverage: partial ? "partial" : "complete",
    reason: "外部工具，未核对提交" + (partial ? " · 已截断、脱敏或无文本" : ""),
    items: [
      {
        ref: "T1",
        path: ref.label + " · " + ref.name,
        text: text.slice(0, 10000),
      },
    ],
  };
}
/** 文件接口必须返回目标提交本身，不能拿文件最后修改提交代替。 */
export async function commitBytes(reader:Reader,target:ReviewTarget,x:{path:string}) {
  checkFile(x.path);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(target.sha))
    throw new Problem("必须使用完整固定提交");
  const path =
    "/projects/" +
    target.key.split(":")[0] +
    "/repository/files/" +
    encodeURIComponent(x.path);
  const result = z
    .object({
      file_path: z.literal(x.path),
      commit_id: z.literal(target.sha),
      encoding: z.literal("base64"),
      size: z.int().min(0).max(262144),
      content: z.string().max(370000),
    })
    .safeParse((await reader.detail(path, { ref: target.sha })).data);
  if (!result.success) throw new Problem("文件路径、提交、编码不符或文件超限");
  const b64 = result.data.content.replace(/\r?\n/g, ""),
    raw = Buffer.from(b64, "base64");
  if (raw.toString("base64") !== b64 || raw.length !== result.data.size)
    throw new Problem("文件内容不完整");
  return raw;
}
/** 审查补读取严格行范围，不将整个仓库文件发送给模型。 */
export async function commitLines(reader:Reader,target:ReviewTarget,x:Extract<ExtraRead,{kind:"file"}>){
  return slice(x,await commitBytes(reader,target,x),target.sha);
}
/** 任务只绑定项目定位和授权版本，绝对路径不进入审计字段。 */
export function extraBinding(db: Store, x?: ExtraRead) {
  if (!x) return "";
  if (x.kind === "external") return fingerprint([x, trusted(db, x)]);
  checkFile(x.path);
  return fingerprint([
    x,
    x.kind === "local" ? repository(db, x.repo).path : null,
  ]);
}
