import { existsSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import type { Plugin } from "vite";

type Notice = { name: string; version: string; license: string; text: string };

/** 从安装树按依赖所属位置解析 pnpm 多版本，仅读取本机声明文件，不加载第三方模块。 */
export function thirdPartyNotices() {
  const result: Notice[] = [];
  const seen = new Set<string>();
  /** 沿运行依赖和已安装的同级依赖递归，避免把构建工具和 Electron 下载器算成产品模块。 */
  function visit(name: string, parent: string) {
    const lookup = createRequire(join(parent, "package.json"));
    const file = lookup.resolve
      .paths(name)
      ?.map((dir) => join(dir, name, "package.json"))
      .find((p) => existsSync(p));
    if (!file) return;
    const folder = realpathSync(join(file, ".."));
    if (seen.has(folder)) return;
    seen.add(folder);
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    const files = readdirSync(folder, { withFileTypes: true })
      .filter((f) => f.isFile() && /^(?:licen[sc]e|copying|notice)(?:[._-].*)?$/i.test(f.name))
      .map((f) => f.name)
      .sort();
    let text = files.map((f) => readFileSync(join(folder, f), "utf8").trim()).join("\n\n");
    if (!text) {
      const readme = join(folder, "README.md");
      if (existsSync(readme))
        text =
          readFileSync(readme, "utf8")
            .match(/^#+\s+licen[sc]e\s*\n([^]*?)(?:\n#+ |$)/im)?.[1]
            ?.trim() ?? "";
    }
    // 个别发行包仅提供 SPDX 标识。使用同一许可的通用条款，不复制其他项目的署名。
    if (!text && typeof pkg.license === "string") text = licenseTerms(pkg.license, pkg.author);
    result.push({
      name: pkg.name,
      version: pkg.version,
      license: pkg.license?.type ?? pkg.license ?? "见声明",
      text,
    });
    if (name === "electron") return;
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) {
      if (!dep.startsWith("@types/") && !pkg.peerDependenciesMeta?.[dep]?.optional)
        visit(dep, folder);
    }
  }
  const project = resolve(".");
  const declared = JSON.parse(readFileSync(join(project, "package.json"), "utf8")).devDependencies;
  for (const root of ["apps", "packages"]) {
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!/\.[cm]?tsx?$/.test(file)) continue;
      const source = readFileSync(join(root, file), "utf8");
      for (const match of source.matchAll(
        /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)["']((?:@[\w-]+\/)?[\w.-]+)/g,
      )) {
        const name = match[1];
        if (Object.hasOwn(declared, name) && !name.startsWith("@types/")) visit(name, project);
      }
    }
  }
  for (const file of ["lobe-icons-LICENSE.txt", "service-icons-NOTICE.txt"]) {
    result.push({
      name: basename(file, ".txt"),
      version: "",
      license: "图标声明",
      text: readFileSync(join("apps/desktop/src/renderer/public", file), "utf8"),
    });
  }
  // 将 Chromium 随附的 credits 转为纯文本。保留重复名称对应的不同声明，不渲染本地 HTML。
  const credits = readFileSync("node_modules/electron/dist/LICENSES.chromium.html", "utf8");
  for (const match of credits.matchAll(
    /<span class="title">([^]*?)<\/span>[^]*?<pre>([^]*?)<\/pre>/gi,
  )) {
    result.push({
      name: decode(match[1]),
      version: "Chromium",
      license: "随附许可",
      text: decode(match[2]),
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

/** 无单独许可文件时附通用条款，明确区分包元数据与原始声明。 */
function licenseTerms(id: string, author?: string) {
  const note =
    "发行包仅声明 " +
    id +
    "，下列为对应的通用条款。" +
    (typeof author === "string" ? " 包作者 · " + author : "") +
    "\n\n";
  if (id === "MIT")
    return (
      note +
      readFileSync("LICENSE", "utf8")
        .split("Permission is hereby granted")
        .map((part, index) => (index ? "Permission is hereby granted" + part : ""))
        .join("")
    );
  if (id === "Apache-2.0")
    return note + readFileSync("node_modules/playwright/LICENSE", "utf8").trim();
  if (id === "ISC")
    return (
      note +
      `Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`
    );
  return "";
}

/** 只解码许可文本的转义符，保留用户可读的尖括号和署名。 */
function decode(text: string) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&")
    .trim();
}

/** 声明列表作为单独分包，仅在用户打开许可证时首次加载，不需要访问开发目录。 */
export function noticesPlugin(): Plugin {
  const id = "virtual:orbit-notices";
  return {
    name: "orbit-notices",
    /** 仅解析桌面端固定虚拟模块。 */
    resolveId(source) {
      if (source === id) return "\0" + id;
    },
    /** 构建时转为静态数据。 */
    load(source) {
      if (source === "\0" + id) return "export default " + JSON.stringify(thirdPartyNotices());
    },
  };
}
