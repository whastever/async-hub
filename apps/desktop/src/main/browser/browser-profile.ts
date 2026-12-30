import { app } from "electron";
import { checkSelection, safeStorage } from "../app/profile";
import {
  readFile,
  rename,
  writeFile,
  unlink,
  lstat,
  realpath,
  access,
  constants,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, isAbsolute } from "node:path";

import {
  Problem,
  localBrowsing,
  type LocalBrowsing,
  type BrowserRow,
} from "@orbit/protocol";

/** 未连接时只返回无敏感资料的空结构。 */
export function emptyBrowsing(): LocalBrowsing {
  return {
    records: { 书签: [], 历史记录: [], 下载记录: [], 扩展程序: [] },
    locations: {},
    agents: {},
    extensions: {},
  };
}

/** 独立的本机浏览资料。下载目录、书签和浏览记录加密保存，不进入偏好、备份或业务凭据表。 */
export class BrowserProfile {
  data = emptyBrowsing();
  connected = false;
  private tail = Promise.resolve();
  private generation = 0;
  /** 配置与用户目录绑定，禁止从网页或配置导入指定路径。 */
  private get file() {
    return join(app.getPath("userData"), "orbit-browser.bin");
  }
  /** 解密或模式校验失败时不覆写或删除原文件。 */
  async connect() {
    const generation = ++this.generation;
    await this.tail;
    let next = emptyBrowsing();
    try {
      if (
        !(await safeStorage.isAsyncEncryptionAvailable()) ||
        (process.platform === "linux" &&
          ["basic_text", "unknown"].includes(
            safeStorage.getSelectedStorageBackend(),
          ))
      )
        throw Error();
      const info = await lstat(this.file).catch((e) => {
        if (e.code !== "ENOENT") throw e;
        return null;
      });
      if (info) {
        if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024)
          throw Error();
        const { result } = await safeStorage.decryptStringAsync(
          await readFile(this.file),
        );
        const [identity, data] = JSON.parse(result);
        if (identity !== "orbit-browse-v1") throw Error();
        next = localBrowsing.parse(data);
        if (next.downloads) checkSelection(next.downloads);
      }
    } catch {
      throw new Problem(
        "无法安全打开浏览配置，请检查系统凭据服务和配置文件。原数据已保留。",
      );
    }
    if (generation !== this.generation) throw new Problem("本次连接已取消");
    this.data = next;
    this.connected = true;
  }
  /** 退出时清除内存对象，让排队中的旧请求失效。 */
  disconnect() {
    ++this.generation;
    this.connected = false;
    this.data = emptyBrowsing();
  }
  /** 串行读取最新快照并替换，避免下载回执或快速修改站点策略时丢失记录。 */
  async change(edit: (next: LocalBrowsing) => void) {
    const generation = this.generation;
    const update = this.tail.then(async () => {
      if (!this.connected || generation !== this.generation)
        throw new Problem("请先连接本机浏览配置");
      const next = structuredClone(this.data);
      edit(next);
      const file = this.file;
      const temp = file + "." + randomUUID();
      try {
        const text = JSON.stringify([
          "orbit-browse-v1",
          localBrowsing.parse(next),
        ]);
        if (
          Buffer.byteLength(text) > 15 * 1024 * 1024 ||
          !(await safeStorage.isAsyncEncryptionAvailable())
        )
          throw Error();
        const encrypted = await safeStorage.encryptStringAsync(text);
        await writeFile(temp, encrypted, { mode: 0o600, flag: "wx" });
        if (generation !== this.generation) throw Error();
        await rename(temp, file);
        if (generation === this.generation) this.data = next;
      } catch {
        await unlink(temp).catch(() => {});
        throw new Problem(
          "浏览配置未保存。请检查系统凭据服务、存储空间与可用容量。",
        );
      }
    });
    this.tail = update.catch(() => {});
    return update;
  }
  /** 自动记录只保存来源，显式收藏保留无查询与片段的路径。 */
  async record(
    kind: "书签" | "历史记录" | "下载记录",
    raw: string,
    title: string,
    agent: boolean,
  ) {
    const url = URL.parse(raw);
    if (
      !url ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    const row: BrowserRow = {
      title: title.trim().slice(0, 160) || url.hostname,
      origin: url.origin,
      permissions: [],
      agent,
      time: Date.now(),
    };
    if (kind === "书签") row.url = url.origin + url.pathname;
    await this.change((d) => {
      const rows = d.records[kind];
      if (kind === "书签") {
        if (rows.some((v) => (v.url ?? v.origin) === (row.url ?? row.origin)))
          return;
        if (rows.length >= 2000)
          throw new Problem("书签已达上限，请先移除不用的书签");
      }
      rows.unshift(row);
      if (rows.length > 2000) rows.length = 2000;
    });
  }
}
/** 反复核对真实目录和写权限，失效时不回退到其他位置。 */
export async function downloadLocation(path: string) {
  try {
    if (
      !isAbsolute(path) ||
      !(await lstat(path)).isDirectory() ||
      (await realpath(path)) !== path
    )
      throw Error();
    await access(path, constants.W_OK);
    return path;
  } catch {
    throw new Problem("下载目录已失效或不可写，请重新选择");
  }
}
