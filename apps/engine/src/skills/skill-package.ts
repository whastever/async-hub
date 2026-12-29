import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import {
  constraints,
  relativeFile,
  Problem,
  redact,
  parseSkillFile,
  skillSpec,
  type SkillCard,
  type SkillSource,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import { validDirectory, repository } from "../workspace/repositories";
import { codexLocation } from "../codex/codex";
import type { Store } from "../store";

export type Guide = {
  instructions: string;
  resources: { name: string; text: string }[];
};
/** 在读取前后校验路径、文件身份和边界。特殊设备、链接和写入中的文件均不接受。 */
export async function bounded(root: string, name: string, limit = 262144) {
  if (!isAbsolute(root) || !relativeFile.safeParse(name).success)
    throw new Problem("非法相对路径");
  const path = join(root, name);
  try {
    if ((await realpath(path)) !== path) throw new Problem("路径含链接");
    const before = await lstat(path);
    if (!before.isFile() || before.nlink !== 1 || before.size > limit)
      throw new Problem("文件非常规、存在链接或超限");
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const check = await file.stat();
      if (
        check.ino !== before.ino ||
        check.dev !== before.dev ||
        check.ctimeMs !== before.ctimeMs ||
        (await realpath(path)) !== path
      )
        throw new Problem("路径已变化");
      const data = Buffer.alloc(before.size + 1);
      let n = 0;
      while (n < data.length) {
        const { bytesRead } = await file.read(data, n, data.length - n, null);
        if (!bytesRead) break;
        n += bytesRead;
      }
      if (
        n !== before.size ||
        (await file.stat()).ctimeMs !== before.ctimeMs ||
        (await realpath(path)) !== path
      )
        throw new Problem("文件已变化");
      return data.subarray(0, n);
    } finally {
      await file.close();
    }
  } catch (e) {
    throw new Problem(
      "无法读取 " +
        redact(name) +
        " · " +
        (e instanceof Problem ? e.message : "文件不可用"),
    );
  }
}
/** 二进制、非法编码和空字节不能转为模型文本。 */
export function utf8(raw: Buffer) {
  try {
    if (!raw.includes(0))
      return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {}
  throw new Problem("仅支持 UTF-8 文本");
}
/** 从不可伪造的原生选择或本机已有登记取得来源，永不把绝对目录返回页面。 */
export async function scan(db: Store, from: SkillSource, selected?: string) {
  let parent: string | undefined,
    source: SkillCard["source"] = "外部导入",
    root = "",
    entry = "SKILL.md";
  if (from.kind === "project") {
    source = "项目";
    root = join(repository(db, from.repo).path, from.path);
  } else if (from.kind === "codex") {
    const s = await codexLocation(from.key, db.settings().codexItems);
    source = "Codex";
    root = dirname(s.path);
    parent = s.parent;
  } else {
    if (!selected || !isAbsolute(selected))
      throw new Problem("请通过本机选择来源");
    if (from.kind === "single") {
      root = dirname(selected);
      entry = basename(selected);
      if (!/\.md$/i.test(entry)) throw new Problem("仅接受 Markdown");
    } else root = selected;
  }
  await validDirectory(root);
  const single = from.kind === "single",
    files: SkillCard["files"] = [],
    texts = new Map<string, string>();
  let left = 1048576,
    entries = 0;
  /** 脚本仅计算摘要，不解析内容，也不进入可用资源集合。 */
  async function collect(name: string) {
    if (++entries > 128) throw new Problem("技能目录条目超限");
    const raw = await bounded(root, name, Math.min(left, 131072));
    left -= raw.length;
    files.push({
      name,
      hash: createHash("sha256").update(raw).digest("hex"),
      size: raw.length,
    });
    if (!name.startsWith("scripts/")) {
      if (!/\.(md|json|txt|csv|ya?ml|toml)$/i.test(name))
        throw new Problem("不支持的资源 " + name);
      texts.set(name, utf8(raw));
    }
  }
  /** 只递归公开的四种目录。任何目录链接都终止预览。 */
  async function walk(folder: string, depth = 0) {
    if (depth > 8 || ++entries > 128 || !relativeFile.safeParse(folder).success)
      throw new Problem("目录层级、路径或条目超限");
    const dir = join(root, folder);
    await validDirectory(dir);
    for (const it of await readdir(dir, { withFileTypes: true })) {
      const name = folder + "/" + it.name;
      if (it.isDirectory()) await walk(name, depth + 1);
      else await collect(name);
    }
  }
  await collect(entry);
  const md = texts.get(entry)!,
    info = parseSkillFile(md);
  const ignored = [
    ...(
      md.replace(/\r\n/g, "\n").match(/^---\s*\n([\s\S]*?)\n---/)?.[1] ?? ""
    ).matchAll(/^([\w.-]+):/gm),
  ]
    .map((m) => m[1])
    .filter((x) => !["name", "description"].includes(x));
  if (!single) {
    for (const name of await readdir(root)) {
      if (["references", "templates", "assets", "scripts"].includes(name))
        await walk(name);
      else if (name === "orbit.json") await collect(name);
      else if (name !== entry && ignored.length < 128) ignored.push(name);
    }
  }
  let meta: unknown = {};
  try {
    if (texts.has("orbit.json")) meta = JSON.parse(texts.get("orbit.json")!);
  } catch {
    throw new Problem("orbit.json 格式错误");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta))
    throw new Problem("技能配置必须是对象");
  const mapped = Object.entries(meta).filter(([k]) => {
    if (Object.hasOwn(constraints.shape, k)) return true;
    ignored.push(k);
    return false;
  });
  const parsed = constraints.safeParse(Object.fromEntries(mapped));
  if (!parsed.success)
    throw new Problem(
      "技能元数据无效 · " +
        parsed.error.issues.map((i) => i.path.join(".")).join("，"),
    );
  const rules = parsed.data;
  const wanted = new Set(rules.resources);
  if (!single)
    for (const link of info.instructions.matchAll(/\]\(\s*<?([^)\s>]+)/g)) {
      const name = link[1].replace(/^\.\//, "");
      const target = name.split("#")[0];
      if (target.startsWith("scripts/") && files.some((f) => f.name === target))
        continue;
      if (!/^(https?:\/\/|#)/i.test(name)) wanted.add(target);
    }
  const resources = [...wanted].map((name) => {
    if (!/^(references|templates|assets)\//.test(name) || !texts.has(name))
      throw new Problem("引用越界或失效 · " + redact(name));
    return { name, text: texts.get(name)! };
  });
  for (const file of files) if (wanted.has(file.name)) file.selected = true;
  const id = "pkg." + fingerprint([from, root, entry]);
  const check = skillSpec.safeParse({
    ...info,
    id,
    version: 1,
    tools: ["模型"],
    needs: rules.needs ?? [],
  });
  if (!check.success) throw new Problem("请核对技能名称、简介和正文长度");
  const body: Guide = { instructions: info.instructions, resources };
  files.sort((a, b) => a.name.localeCompare(b.name));
  const scripts =
    files.some((f) => f.name.startsWith("scripts/")) || rules.scriptRequired;
  const available = single
    ? 1
    : mapped.length
      ? 3
      : files.some((f) => /^(references|templates|assets)\//.test(f.name))
        ? 2
        : 1;
  const card: SkillCard = {
    id,
    version: 1,
    name: info.name,
    description: info.description,
    source,
    origin: single ? entry : basename(root),
    parent,
    codex: from.kind === "codex" ? from.key : undefined,
    project: from.kind === "project" ? from.repo : undefined,
    hash: fingerprint([files, parent]),
    rules,
    needs: check.data.needs,
    disabled: false,
    level: scripts ? 4 : available,
    available,
    ignored,
    files,
    gaps: rules.scriptRequired ? ["必需脚本尚不可执行"] : [],
  };
  const content = JSON.stringify([card, body]);
  if (redact(content) !== content)
    throw new Problem("技能疑似包含凭据，请先移除");
  return { card, body };
}
