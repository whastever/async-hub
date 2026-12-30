import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { crc32, deflateRawSync } from "node:zlib";
import {
  readAttachment,fitReference,
  fileSummary,
} from "../../apps/desktop/src/renderer/chat/composer/chat-attachments";
import { CodexAttachments } from "../../apps/engine/src/codex/codex-attachments";
import { request, codexHost, type ChatChoice } from "../../packages/protocol/src";

const signal = new AbortController().signal;

/** 生成最小 ZIP 结构，测试不依赖桌面 Office 或系统压缩工具。 */
function zip(files: Record<string, string>) {
  const body: Buffer[] = [],
    entries: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path),
      data = Buffer.from(text);
    const packed = deflateRawSync(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x800, 6);
    head.writeUInt16LE(8, 8);
    head.writeUInt32LE(crc32(data), 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    head.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    entries.push(entry, name);
    body.push(head, name, packed);
    offset += head.length + name.length + packed.length;
  }
  const index = Buffer.concat(entries),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length / 2, 8);
  end.writeUInt16LE(entries.length / 2, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, index, end]);
}

/** 构造没有二进制流的单页 PDF，验证入口不把合法 ASCII PDF 当成纯文本。 */
function pdf() {
  const text = "BT /F1 14 Tf 12 50 Td (Hello Orbit) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 120] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + text.length + " >>\nstream\n" + text + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let data = "%PDF-1.4\n",
    refs = "xref\n0 6\n0000000000 65535 f \n";
  objects.forEach((obj, i) => {
    refs += String(data.length).padStart(10, "0") + " 00000 n \n";
    data += i + 1 + " 0 obj\n" + obj + "\nendobj\n";
  });
  return (
    data +
    refs +
    "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" +
    data.length +
    "\n%%EOF"
  );
}

/** 走浏览器同款字节识别和引擎索引，文件名不能决定读取的内容。 */
async function documentReader(source: string | Buffer, name: string) {
  const file = await readAttachment(
    new File(
      [typeof source === "string" ? source : new Uint8Array(source)],
      name,
    ),
    true,
  );
  assert.equal(file.type, "file");
  const attachments = new CodexAttachments();
  assert.match(attachments.reference(file)!, /"index":1/);
  /** 接收动态工具的真实参数，保留服务端校验。 */
  return async (options: object = {}) => {
    const reply = await attachments.read({ index: 1, ...options }, signal);
    assert.equal(reply.type, "inputText");
    return reply.text;
  };
}

test("对话附件 · 本机超过 8 项、5 MiB 可用，工具只读已选范围，HTTP 保留原规则", async () => {
  const choice: ChatChoice = {
    providerId: randomUUID(),
    protocol: "codex",
    host: codexHost,
    model: "demo",
    effort: "auto",
    mode: "chat",
  };
  const http = { ...choice, protocol: "chat", host: "https://example.test" };
  const files = Array.from({ length: 9 }, (_, i) => ({
    type: "text" as const,
    name: i + ".md",
    data: "引用",
    slot: i + 1,
    chip: true as const,
  }));
  const large = await readAttachment(
    new File(["文".repeat(1800000) + "结尾"], "long.txt"),
    true,
  );
  const raw = await readAttachment(
    new File([new Uint8Array([0, 255])], "a.bin"),
    true,
  );
  /** 同一份材料分别通过本地和 HTTP 的共享命令校验。 */
  const valid = (choice: object, files: unknown[]) =>
    request.safeParse({ op: "chatSend", choice, input: { text: "", files } })
      .success;
  assert.ok(valid(choice, [...files, large, raw]));
  assert.ok(!valid(http, files));
  assert.ok(!valid(http, [{ ...large, data: "x".repeat(5242881) }]));
  assert.ok(!valid(http, [raw]));
  assert.ok(!valid(choice, [...files, files[0]]));
  assert.ok(!valid(choice, [{ ...raw, path: "/tmp/should-not-read" }]));
  assert.ok(!valid(choice, [{ ...raw, data: "bad" }]));
  assert.ok(!valid(choice, [{ ...raw, name: "../raw" }]));
  assert.ok(!valid(choice, [{ ...raw, mention: {} }]));
  assert.equal(fileSummary(raw), "BIN 文件 · 2 字节");
  const attachments = new CodexAttachments();
  attachments.reference(large);
  const part = await attachments.read({ index: 1, offset: 1800000 }, signal);
  assert.equal(part.type, "inputText");
  assert.match(part.text, /结尾$/);
  await assert.rejects(
    attachments.read({ index: 1, path: "/tmp/not-a-file" }, signal),
    /参数/,
  );
  await assert.rejects(attachments.read({ index: 2 }, signal), /无权/);
  await assert.rejects(
    attachments.read({ index: 1 }, AbortSignal.abort()),
    /abort/i,
  );
});

test("对话附件 · 识别缺失 MIME 的图片、UTF-16 文本与空文件，超出内联预算的图片仍以图片返回", async () => {
  const bitmap = new Uint8Array(4 * 1024 * 1024);
  bitmap.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const image = await readAttachment(new File([bitmap], "clipboard"), true);
  assert.equal(image.type, "image/png");
  const attachments = new CodexAttachments();
  assert.ok(attachments.reference(image));
  const result = await attachments.read({ index: 1 }, signal);
  assert.equal(result.type, "inputImage");
  assert.equal(result.imageUrl, "data:image/png;base64," + image.data);
  assert.equal(
    (
      await readAttachment(
        new File([new Uint8Array([255, 254, 65, 0])], "a.txt"),
        true,
      )
    ).data,
    "A",
  );
  const empty = await readAttachment(new File([], "empty"), true);
  assert.equal(empty.type, "file");
  assert.equal(empty.data, "");
  await assert.rejects(
    readAttachment(new File([new Uint8Array([0])], "sample"), false),
    /本地 Codex/,
  );
});

test("对话附件 · PDF 按页提取，损坏文件不回显底层异常", async () => {
  const read = await documentReader(pdf(), "方案.pdf");
  assert.match(await read(), /第 1\/1 页\nHello Orbit/);
  assert.match(await read({ page: 2 }), /超出范围/);
  const broken = await documentReader("%PDF-1.7\nbad", "bad.pdf");
  await assert.rejects(broken(), /无法提取附件正文/);
  assert.match(await broken({ format: "hex" }), /25504446/);
});

test("对话附件 · 中文旧编码、长文续读和二进制偏移分别按正确单位处理", async () => {
  const legacy = await documentReader(
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
    "legacy.csv",
  );
  assert.match(await legacy({ format: "gb18030" }), /中文$/);
  assert.match(await legacy({ format: "hex", offset: 2 }), /cec4$/);
  await assert.rejects(legacy({ member: "unrelated" }), /只有压缩文件/);
  const archive = await documentReader(
    zip({ "notes.txt": "a".repeat(16383) + "😀末尾" }),
    "notes.zip",
  );
  const start = await archive({ member: "notes.txt" });
  const { next } = JSON.parse(start.split("\n")[0]);
  assert.equal(next, 16383);
  assert.match(await archive({ member: "notes.txt", offset: next }), /😀末尾$/);
});

test("对话附件 · Word、PPT、Excel 压缩正文和共享字符串可以读取", async () => {
  const doc = await documentReader(
    zip({
      "word/document.xml":
        "<w:document><w:p><w:r><w:t>甲&amp;乙</w:t></w:r></w:p></w:document>",
      "word/embeddings/hidden.txt": "未主动读取的条目",
    }),
    "方案.docx",
  );
  assert.match(await doc(), /甲&乙/);
  assert.doesNotMatch(await doc(), /未主动读取的条目/);
  const ppt = await documentReader(
    zip({
      "ppt/slides/slide10.xml": "<a:p><a:t>第十张</a:t></a:p>",
      "ppt/slides/slide2.xml": "<a:p><a:t>第二张</a:t></a:p>",
    }),
    "汇报.pptx",
  );
  assert.match(await ppt(), /第二张[\s\S]*第十张/);
  const xls = await documentReader(
    zip({
      "xl/worksheets/sheet1.xml":
        '<worksheet><row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c><c r="C1" t="inlineStr"><is><t>追加</t></is></c></row></worksheet>',
      "xl/sharedStrings.xml":
        "<sst><si><r><t>合</t></r><r><t>计</t></r></si></sst>",
    }),
    "费用.xlsx",
  );
  assert.match(await xls(), /A1=合计\tB1=42\tC1=追加/);
});

test("对话附件 · ZIP 只取指定条目，拒绝越界、加密或不安全的 XML 声明", async () => {
  const archive = await documentReader(
    zip({ "子目录/内容.txt": "所选材料", "other.txt": "其他材料" }),
    "资料.zip",
  );
  const list = await archive();
  assert.match(list, /子目录\/内容.txt/);
  assert.doesNotMatch(list, /所选材料/);
  assert.match(await archive({ member: "子目录/内容.txt" }), /所选材料$/);
  await assert.rejects(archive({ member: "../outside" }), /没有该文件/);
  const bad = await documentReader(
    zip({ "word/document.xml": "<!DOCTYPE doc><doc/>" }),
    "bad.docx",
  );
  await assert.rejects(bad(), /XML 声明/);
  const encrypted = zip({ a: "private" });
  encrypted.writeUInt16LE(
    1,
    encrypted.indexOf(Buffer.from([80, 75, 1, 2])) + 8,
  );
  const locked = await documentReader(encrypted, "secret.zip");
  await assert.rejects(locked({ member: "a" }), /加密/);
  const corrupt = zip({ x: "bad" });
  corrupt.writeUInt32LE(0, corrupt.indexOf(Buffer.from([80, 75, 1, 2])) + 16);
  const damaged = await documentReader(corrupt, "broken.zip");
  await assert.rejects(damaged({ member: "x" }), /校验失败/);
});

test("06b · 选区按本机字节和 HTTP 编码双重约束，保留代理对和换行",()=>{
  const text="甲😺\r\n乙";
  for(const [bytes,units,length] of [[2,9,0],[3,9,1],[6,9,1],[7,2,1],[7,9,3],[8,9,3],[9,9,5],[12,9,6],[12,0,0]]){
    assert.equal(fitReference(text,bytes,units),length);
  }
});
