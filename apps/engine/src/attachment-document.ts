import { SaxesParser } from "saxes";
import { fromBufferPromise, type Entry } from "yauzl";
import { crc32 } from "node:zlib";
import { Problem, snapshotBytes } from "../../../packages/protocol/src";

/** 只读取指定页的文本层，扫描件没有可提取文字时如实报告。 */
async function pdfPage(bytes: Buffer, page: number) {
  const { getDocument } = await import("unpdf/pdfjs");
  const task = getDocument({
    data: new Uint8Array(bytes),
    verbosity: 0,
    useSystemFonts: false,
    useWasm: false,
  });
  try {
    const pdf = await task.promise;
    if (page > pdf.numPages) return "页码超出范围，共 " + pdf.numPages + " 页";
    const { items } = await (await pdf.getPage(page)).getTextContent();
    const text = items
      .map((item) =>
        "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "",
      )
      .join("");
    return (
      "PDF 第 " +
      page +
      "/" +
      pdf.numPages +
      " 页\n" +
      (text.trim() || "本页没有可提取的文字，可能是扫描件。")
    );
  } finally {
    await task.destroy();
  }
}

/** 仅收集 Office 正文字段。禁止 DTD，不求值公式、不运行宏也不跟随外链。 */
function officeText(xml: string, shared: string[], dictionary: boolean) {
  const parser = new SaxesParser();
  let output = "",
    cell = "",
    type = "",
    reference = "",
    capture = false,
    inCell = false;
  /** 重用的单元格字符串也计入展开预算，避免少量 XML 生成过大的正文。 */
  function append(value: string) {
    if (output.length + value.length > snapshotBytes)
      throw new Problem("表格展开过大，请拆分工作表");
    output += value;
  }
  parser.on("doctype", () => {
    throw new Problem("文档包含不支持的 XML 声明");
  });
  parser.on("opentag", (tag) => {
    const key = tag.name.split(":").pop();
    if (key === "c" || key === "si") {
      inCell = true;
      cell = "";
      type = tag.attributes.t;
      reference = tag.attributes.r;
    }
    if (key === "t" || key === "v") capture = true;
    if (key === "tab") append("\t");
    if (key === "br") append("\n");
  });
  parser.on("text", (text) => {
    if (!capture) return;
    if (inCell) cell += text;
    else append(text);
  });
  parser.on("closetag", (tag) => {
    const key = tag.name.split(":").pop();
    if (key === "t" || key === "v") capture = false;
    if (key === "c" || key === "si") inCell = false;
    if (key === "si" && dictionary) shared.push(cell);
    if (key === "c") {
      append(
        (reference ? reference + "=" : "") +
          (type === "s" ? (shared[Number(cell)] ?? "[缺少共享字符串]") : cell) +
          "\t",
      );
      type = reference = "";
    }
    if (key === "p" || key === "row") append("\n");
  });
  parser.write(xml).close();
  return output.trim();
}

/** 只在内存中查找 ZIP 条目。目录名称不是本机路径，任何条目都不会解压到磁盘。 */
async function archive(
  bytes: Buffer,
  member: string | undefined,
  signal: AbortSignal,
) {
  const zip = await fromBufferPromise(bytes, { strictFileNames: true });
  try {
    let remaining = snapshotBytes;
    /** 按解压后的实际字节再次计量，不能只信归档目录里的长度声明。 */
    async function read(entry: Entry) {
      if (entry.isEncrypted()) throw new Problem("无法读取加密压缩项");
      if (entry.uncompressedSize > remaining)
        throw new Problem("解压内容过大，请拆分文件");
      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        signal.throwIfAborted();
        remaining -= chunk.length;
        if (remaining < 0) throw new Problem("解压内容过大，请拆分文件");
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      if (crc32(data) !== entry.crc32)
        throw new Problem("压缩项校验失败，请检查原文件");
      return data;
    }
    const office: Entry[] = [];
    let names = "";
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      const name = entry.fileName;
      if (member) {
        if (name === member) return await read(entry);
        continue;
      }
      names += name + "\n";
      if (
        /^(word\/document|ppt\/slides\/slide\d+|xl\/(sharedStrings|worksheets\/sheet\d+))\.xml$/.test(
          name,
        )
      )
        office.push(entry);
    }
    if (member)
      throw new Problem("压缩包中没有该文件，请按目录中的完整名称读取");
    if (!office.length)
      return "ZIP 目录，指定 member 可读取其中的文件\n" + names;
    // 先解析共享字符串表，再按数字顺序读取工作表或幻灯片。
    office.sort((a, b) =>
      a.fileName.localeCompare(b.fileName, "en", { numeric: true }),
    );
    const shared: string[] = [];
    let text = "";
    for (const entry of office) {
      const dictionary = entry.fileName === "xl/sharedStrings.xml";
      const content = officeText(
        (await read(entry)).toString("utf8"),
        shared,
        dictionary,
      );
      if (!dictionary) text += entry.fileName + "\n" + content + "\n";
      if (text.length > snapshotBytes)
        throw new Problem("文档展开过大，请拆分文件");
    }
    return text || "文档没有可提取的文字";
  } finally {
    zip.close();
  }
}

/** 按文件签名解析，扩展名不能触发外部程序。嵌套压缩包不递归展开。 */
export async function readDocument(
  bytes: Buffer,
  page: number,
  member: string | undefined,
  signal: AbortSignal,
) {
  if (
    bytes.length >= 4 &&
    [0x04034b50, 0x06054b50].includes(bytes.readUInt32LE())
  )
    return archive(bytes, member, signal);
  if (member) throw new Problem("只有压缩文件可按条目读取");
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-")
    return pdfPage(bytes, page);
  return bytes;
}
