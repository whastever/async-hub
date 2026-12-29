import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "../../packages/protocol/src";
import { describeAction } from "../../apps/desktop/src/main/app/recent";
import { replyFile, replyWebUrl } from "../../apps/desktop/src/main/app/reply-actions";

import { nextPreview } from "../../apps/desktop/src/renderer/chat/chat-stream";

test("回复预览只修补行内语法，未完成的链接不能打开", async () => {
  const { previewMarkdown, standaloneFence } =
    await import("../../apps/desktop/src/renderer/chat/reply/reply-format.mjs");
  assert.equal(previewMarkdown("检查 **代码"), "检查 **代码**");
  assert.equal(previewMarkdown("~~过期"), "~~过期~~");
  assert.equal(previewMarkdown("运行 \x60pnpm"), "运行 \x60pnpm\x60");
  assert.equal(previewMarkdown("[文档](https://exam"), "文档");
  assert.deepEqual(standaloneFence("~~~~ts\nconst x = '**未闭合';\n~~~\n"), {
    language: "ts",
    text: "const x = '**未闭合';\n~~~",
    ready: false,
  });
  assert.deepEqual(standaloneFence("~~~ts\r\nconst x = 1;\r\n~~~\r\n"), {
    language: "ts",
    text: "const x = 1;",
    ready: true,
  });
  assert.equal(standaloneFence("~~~js\nx\n~~~\n后文"), undefined);
});
test("回复预览追加和替换均可还原原文，晚到的引用定义与块公式不拆段", () => {
  const prefix = "起始段落\n\n|主题|说明|\n|---|---|\n|内容|";
  let p = nextPreview(prefix);
  assert.equal(p.blocks.length, 2);
  for (const part of [
    "继续",
    "|\n\n",
    "~~~ts\n",
    "const a = 1;\n~~~\n\n",
    "[引用][a]",
    "\n\n[a]: https://example.invalid",
  ]) {
    const text = p.text + part;
    p = nextPreview(text, p);
    assert.equal(p.blocks.join(""), text);
  }
  assert.equal(p.blocks.length, 1);
  assert.deepEqual(nextPreview("替换", p).blocks, ["替换"]);
  const formula = "$$\n" + "a".repeat(520) + "\n\nb\n$$";
  assert.deepEqual(nextPreview(formula).blocks, [formula]);
});
test("回复表格导出保留引号换行并阻止公式，在 Excel 粘贴时避免跨单元格", async () => {
  const { spreadsheet } =
    await import("../../apps/desktop/src/renderer/chat/reply/reply-format.mjs");
  assert.equal(
    spreadsheet([['a"b', "a\nb", "=1+1", "-42"]], ","),
    '"a""b","a\nb","\'=1+1","-42"',
  );
  assert.equal(
    spreadsheet([[" @foo", "\t+SUM(1)", "x\ty"]], "\t"),
    "' @foo\t' +SUM(1)\tx y",
  );
});
test("回复链接和保存协议拒绝非网页、越权字段和可执行扩展，不写最近操作", () => {
  for (const url of [
    "file:///tmp/x",
    "javascript:alert(1)",
    "https://foo:bar@example.test",
    "https://example.test\n/path",
    "https:\\\\example.test",
  ])
    assert.throws(() => replyWebUrl(url));
  assert.equal(replyWebUrl("https://example.test"), "https://example.test/");
  assert.throws(() =>
    request.parse({ op: "replySave", format: "exe", content: "hi" }),
  );
  // 预览和下载分离，渲染成功也不能把模型提供的代码直接写成活动文档。
  for (const format of ["svg", "html", "js"])
    assert.throws(() => request.parse({ op: "replySave", format, content: "source" }));
  assert.throws(() =>
    request.parse({
      op: "replySave",
      format: "txt",
      content: "hi",
      path: "/tmp/x",
    }),
  );
  assert.throws(() => request.parse({op:"replySave",format:"txt",content:"abc",open:true}));
  assert.throws(() => request.parse({op:"replySave",format:"png",content:"abc",open:true,path:"/tmp/x"}));
  for (const cmd of [
    { op: "replySave", format: "png", content: "abc", open: true },
    { op: "replyBrowse", url: "https://example.test" },
    { op: "replyReveal", repo: "one", file: "README.md" },
    { op: "replySave", format: "txt", content: "hi" },
  ])
    assert.equal(
      describeAction(request.parse(cmd), undefined, false),
      undefined,
    );
});
test("回复定位只允许授权根内的普通文件，拒绝软链接、绝对越界和目录", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "reply-")));
  try {
    const path = join(root, "a.txt");
    await writeFile(path, "sample");
    await symlink(path, join(root, "link"));
    assert.equal(await replyFile(root, path), path);
    assert.equal(await replyFile(root, "a.txt"), path);
    for (const raw of [
      "link",
      "../a.txt",
      "a.txt:stream",
      "\\\\server\\share",
      "/etc/hosts",
      ".",
      "missing",
    ])
      await assert.rejects(replyFile(root, raw));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
