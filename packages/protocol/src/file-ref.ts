import { z } from "zod";
export const relativeFile = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (x) =>
      !/[\\:%?#\x00-\x1f]/.test(x) &&
      x.split("/").every((p) => !!p && !p.startsWith(".") && !/[. ]$/.test(p)),
    "只允许根目录内的普通相对路径",
  );
const id = z.uuid(),
  version = z.int().positive(),
  key = z.string().regex(/^[a-f0-9]{64}$/);
export const fileRef = z.strictObject({
  source: id,
  revision: version,
  path: relativeFile,
  hash: key,
  line: version,
  end: version,
});
