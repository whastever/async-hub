import { randomUUID } from "node:crypto";
import { toolDigest } from "./tool-identity";
import {
  Problem,
  redact,
  marketURL,
  marketFile,
  newerPlugin,
  type MarketCommand,
  type MarketView,
  type PluginManifest,
} from "@orbit/protocol";
import type { Store } from "../store";

/** 限定公开 GitHub 的一个清单文件。匿名、禁止跳转、限制解压后大小，解析失败不保留响应。 */
async function download(url: string, request: typeof fetch) {
  try {
    const response = await request(url, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 200 || !response.body || response.redirected)
      throw Error();
    const reader = response.body.getReader(),
      parts: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if ((size += value.length) > 512 * 1024) throw Error();
        parts.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return marketFile.parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)),
      ),
    ).plugins;
  } catch {
    throw new Problem(
      "无法读取市场，请核对公开仓库、引用、路径、网络或清单格式。已有目录与安装保持不变。",
    );
  }
}
/** 数据存放在单独的本机记录，不混入偏好导入、共享 Codex 配置或聊天扩展。 */
function read(db: Store): MarketView {
  return (
    db.record<MarketView>("desktop:market", "local") ?? {
      revision: 0,
      catalogs: [],
      installed: [],
    }
  );
}
/** 刷新前检查同名同版内容不可变化，显示实际版本变化，不替换已安装的旧版本。 */
function changes(previous: PluginManifest[], next: PluginManifest[]) {
  const added = next.filter((x) => !previous.some((y) => x.name === y.name));
  const removed = previous.filter((x) => !next.some((y) => x.name === y.name));
  const changed: string[] = [];
  for (const old of previous) {
    const item = next.find((x) => x.name === old.name);
    if (!item) continue;
    if (item.version !== old.version)
      changed.push(old.name + " " + old.version + " → " + item.version);
    else if (toolDigest(old) !== toolDigest(item))
      throw new Problem("检测到同版本内容变更，保留旧目录，请核实发布者");
  }
  return (
    "新增 " +
    added.length +
    " 项，移除 " +
    removed.length +
    " 项，版本变化 " +
    changed.length +
    " 项" +
    (changed.length ? " · " + changed.join("、") : "")
  );
}
/** 对授权时看到的来源和版本做乐观校验。异步获取结束后再次检查，在同一条 SQLite 写入中切换。 */
export async function orbitMarket(
  db: Store,
  a: MarketCommand,
  confirmed = false,
  request = fetch,
): Promise<MarketView> {
  const data = read(db);
  // 单独保存同一注册来源曾出现过的声明摘要，防止临时下架或经过其他版本后又替换同版。
  const bucket = "desktop:market-versions";
  let revisions: { id: string; seen: Record<string, string> } | undefined;
  if (a.kind === "read") return data;
  if (data.revision !== a.revision)
    throw new Problem("市场内容已变化，请重新载入核对");
  const source =
    "source" in a ? data.catalogs.find((x) => x.id === a.source) : undefined;
  if ("source" in a && !source) throw new Problem("来源已不存在");
  if (a.kind === "refresh" || a.kind === "add") {
    if (!confirmed) throw new Problem("请先确认本次访问范围");
    const location = a.kind === "add" ? a.location : source!.location,
      url = marketURL(location);
    if (a.kind === "add") {
      if (data.catalogs.length >= 20)
        throw new Problem("最多保留 20 个市场来源");
      if (
        data.catalogs.some(
          (x) =>
            x.location.name === location.name || marketURL(x.location) === url,
        )
      )
        throw new Problem("该名称或来源已存在");
    }
    const plugins = await download(url, request);
    const row = {
      id: source?.id ?? randomUUID(),
      location,
      updated: Date.now(),
      plugins,
      summary: changes(source?.plugins ?? [], plugins),
    };
    const seen = db.record<Record<string, string>>(bucket, row.id) ?? {};
    // 兼容未建摘要的旧市场。移除来源时保留下来的安装仍需按完整 URL 核对。
    for (const plugin of [
      ...(source?.plugins ?? []),
      ...data.installed.filter((x) => x.origin === url).map((x) => x.plugin),
      ...plugins,
    ]) {
      const key = toolDigest([plugin.name, plugin.version]),
        digest = toolDigest(plugin);
      if (seen[key] && seen[key] !== digest)
        throw new Problem("检测到同版本内容变更，保留旧目录，请核实发布者");
      seen[key] = digest;
    }
    revisions = { id: row.id, seen };
    data.catalogs = source
      ? data.catalogs.map((x) => (x.id === row.id ? row : x))
      : [...data.catalogs, row];
  } else if (a.kind === "remove") {
    data.catalogs = data.catalogs.filter((x) => x.id !== a.source);
    if (a.uninstall)
      data.installed = data.installed.filter((x) => x.source !== a.source);
  } else if (a.kind === "uninstall") {
    if (!data.installed.some((x) => x.plugin.name === a.name))
      throw new Problem("安装项不存在");
    data.installed = data.installed.filter((x) => x.plugin.name !== a.name);
  } else {
    const next =
      a.kind === "install"
        ? source!.plugins.find((x) => x.name === a.name)
        : a.plugin;
    if (!next) throw new Problem("未找到待安装版本");
    const origin = source
      ? marketURL(source.location)
      : a.kind === "local"
        ? "本机目录 · " + a.directory
        : "Orbit 创建";
    const current = data.installed.find((x) => x.plugin.name === next.name);
    if (current) {
      if (current.source !== source?.id || !newerPlugin(next, current.plugin))
        throw new Problem("已安装同名插件。升级仅接受原市场的更高版本。");
      data.installed = data.installed.filter((x) => x !== current);
    }
    if (data.installed.length >= 200)
      throw new Problem("本机插件已满，请先卸载部分插件");
    data.installed.push({ origin, source: source?.id ?? origin, plugin: next });
  }
  const manifest = JSON.stringify(data);
  if (redact(manifest) !== manifest)
    throw new Problem("发现疑似敏感内容，拒绝写入插件清单");
  if (read(db).revision !== a.revision)
    throw new Problem("市场已在其他窗口更新，请重新载入核对");
  data.revision++;
  db.tx(() => {
    if (revisions) db.putRecord(bucket, revisions.id, revisions.seen);
    if (a.kind === "remove") db.dropRecord(bucket, a.source);
    db.putRecord("desktop:market", "local", data);
  });
  return data;
}
