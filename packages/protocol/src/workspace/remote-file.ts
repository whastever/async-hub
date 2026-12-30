import { z } from "zod";

// 与项目代码差异预览保持相同的单文件上限。读取、校验和暂存都按实际字节限制。
export const remoteFileLimit = 128 * 1024;

const address = z.string().min(1).max(16384);
const access = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("OSS"), address }),
  z.strictObject({
    kind: z.literal("WebDAV"),
    address,
    user: z.string().min(1).max(320),
    password: z.string().min(1).max(4096),
  }),
]);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const remoteFileRequest = z.strictObject({
  op: z.literal("remoteFile"),
  id: z.uuid(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("list") }),
    z.strictObject({ kind: z.literal("pin"), revision, access }),
    z.strictObject({
      kind: z.literal("preview"),
      revision,
      ref: z.uuid(),
      access,
    }),
    z.strictObject({ kind: z.literal("remove"), revision, ref: z.uuid() }),
  ]),
});
export type RemoteFileRequest = z.infer<typeof remoteFileRequest>;
export type FileAccess = z.infer<typeof access>;

/** 展示对象版本，永不包含签名、账号、临时凭据、任意响应头或文件内容。 */
export type RemoteFileRef = {
  id: string;
  kind: FileAccess["kind"];
  address: string;
  size: number;
  digest: string;
  etag: string;
  version?: string;
  created: number;
  checked: number;
  problem?: string;
};
export type RemoteFileList = {
  revision: string;
  files: RemoteFileRef[];
  /** 只在本次本人选择预览并通过重新校验时返回。 */
  preview?: { ref: string; text: string };
};
