import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../../apps/engine/src/store";
import { orbitMarket } from "../../apps/engine/src/extensions/orbit-market";
import {
  marketURL,
  orbitMarketRequest,
  type MarketCommand,
} from "../../packages/protocol/src";
const location = {
  name: "源",
  repository: "owner/repo",
  ref: "v1",
  path: "samples/catalog",
};
const plugin = {
  name: "示例",
  version: "1.2.3",
  description: "演示",
  permissions: ["技能"],
  instructions: "核对文档",
};
/** 建立独立内存库，所有联网请求都由模拟器返回。 */
function fixture(t: test.TestContext) {
  const db = new Store(":memory:");
  t.after(() => db.close());
  let json: unknown = { plugins: [plugin] };
  const serve: typeof fetch = async (url, opts) => {
    assert.equal(
      url,
      "https://raw.githubusercontent.com/owner/repo/v1/samples/catalog/orbit-market.json",
    );
    assert.equal(opts?.method, "GET");
    assert.equal(opts?.redirect, "error");
    assert.equal(opts?.credentials, "omit");
    return Response.json(json);
  };
  const run = (action: MarketCommand, confirmed = true) =>
    orbitMarket(
      db,
      orbitMarketRequest.parse({ op: "orbitMarket", action }).action,
      confirmed,
      serve,
    );
  return { db, run, set: (data: unknown) => (json = data) };
}
test("13.08.01/02 · 只读指定的公开清单，拒绝未确认、非 GitHub、路径穿越、未描述的入口和重复来源", async (t) => {
  const { run } = fixture(t);
  for (const bad of [
    { repository: "https://sample.invalid/a/b" },
    { path: "../x" },
    { path: "a/%2f" },
    { ref: "a?b" },
  ])
    assert.throws(() => marketURL({ ...location, ...bad }));
  await assert.rejects(
    run({ kind: "add", revision: 0, location }, false),
    /确认/,
  );
  await run({ kind: "add", revision: 0, location });
  await assert.rejects(run({ kind: "add", revision: 1, location }), /存在/);
  const view = await run({ kind: "read" });
  assert.deepEqual(view.catalogs[0].location, location);
  assert.equal(view.installed.length, 0);
  assert.equal(
    orbitMarketRequest.safeParse({
      op: "orbitMarket",
      action: {
        kind: "create",
        revision: 0,
        plugin: { ...plugin, main: "./x.sh" },
      },
    }).success,
    false,
  );
});
test("13.01.04/13.08.03 · 刷新只更新目录，升级前保留旧版，拒绝错误、同版替换、降级和过期提交", async (t) => {
  const { run, set } = fixture(t);
  const source = (await run({ kind: "add", revision: 0, location })).catalogs[0]
    .id;
  const prior = await run({
    kind: "install",
    revision: 1,
    name: plugin.name,
    source,
  });
  const next = { ...plugin, permissions: ["钩子"], version: "1.10.0" };
  for (const invalid of [
    null,
    { plugins: [{ ...next, version: plugin.version }] },
    { plugins: [plugin, plugin] },
    { plugins: [{ ...plugin, instructions: "x".repeat(1024 * 520) }] },
  ]) {
    set(invalid);
    await assert.rejects(run({ kind: "refresh", revision: 2, source }));
    assert.deepEqual(await run({ kind: "read" }), prior);
  }
  set({ plugins: [next] });
  const fresh = await run({ kind: "refresh", revision: 2, source });
  assert.match(fresh.catalogs[0].summary, /1.2.3 → 1.10.0/);
  assert.deepEqual(fresh.installed, prior.installed);
  await assert.rejects(
    run({ kind: "install", revision: 2, source, name: plugin.name }),
    /变化/,
  );
  const upgraded = await run({
    kind: "install",
    revision: 3,
    source,
    name: plugin.name,
  });
  assert.deepEqual(upgraded.installed[0].plugin, next);
  set({ plugins: [plugin] });
  await run({ kind: "refresh", revision: 4, source });
  await assert.rejects(
    run({ kind: "install", revision: 5, source, name: plugin.name }),
    /更高/,
  );
  assert.deepEqual((await run({ kind: "read" })).installed, upgraded.installed);
});
test("13.08.04 · 移除来源时可保留或卸载同源安装，不影响其他本机插件", async (t) => {
  for (const uninstall of [false, true]) {
    const { run } = fixture(t);
    const source = (await run({ kind: "add", revision: 0, location }))
      .catalogs[0].id;
    await run({ kind: "install", source, name: plugin.name, revision: 1 });
    await run({
      kind: "create",
      plugin: { ...plugin, name: "另建" },
      revision: 2,
    });
    const view = await run({ kind: "remove", revision: 3, source, uninstall });
    assert.equal(view.catalogs.length, 0);
    assert.deepEqual(
      view.installed.map((x) => x.plugin.name),
      uninstall ? ["另建"] : [plugin.name, "另建"],
    );
  }
});
test("13.01.05、13.09.02 · 创建、卸载、目录安装保存来源和文本，拒绝敏感内容", async (t) => {
  const { run } = fixture(t);
  const mine = await run({ kind: "create", revision: 0, plugin });
  assert.deepEqual(mine.installed[0].plugin, plugin);
  assert.equal(
    (await run({ kind: "uninstall", revision: 1, name: plugin.name })).installed
      .length,
    0,
  );
  await assert.rejects(
    run({
      kind: "local",
      directory: "foo",
      revision: 2,
      plugin: { ...plugin, instructions: "password=fixture" },
    }),
    /敏感/,
  );
  await run({ kind: "local", directory: "sample", revision: 2, plugin });
  assert.match((await run({ kind: "read" })).installed[0].origin, /sample/);
});

test("09c 下架再上架和版本往返都不能替换同名同版的工具，拒绝执行入口与重复声明", async (t) => {
  const { run, set } = fixture(t);
  const tool = {
    name: "audit",
    access: "read",
    inputs: ["file"],
    description: "检查单个文件",
  };
  const pack = {
    ...plugin,
    toolDeclarations: [tool],
    dependencies: [{ name: "rules", version: "1.0.0" }],
  };
  set({ plugins: [pack] });
  const source = (await run({ kind: "add", revision: 0, location })).catalogs[0]
    .id;
  set({ plugins: [] });
  const prior = await run({ kind: "refresh", source, revision: 1 });
  for (const tools of [
    [{ ...tool, access: "write" }],
    [{ ...tool, command: "launch" }],
    [tool, tool],
  ]) {
    set({ plugins: [{ ...pack, toolDeclarations: tools }] });
    await assert.rejects(
      run({ kind: "refresh", source, revision: 2 }),
      /同版本|无法读取/,
    );
    assert.deepEqual(await run({ kind: "read" }), prior);
  }
  set({ plugins: [{ ...pack, version: "2.0.0" }] });
  await run({ kind: "refresh", source, revision: 2 });
  set({ plugins: [{ ...pack, dependencies: [] }] });
  await assert.rejects(run({ kind: "refresh", source, revision: 3 }), /同版本/);
  set({ plugins: [pack] });
  await run({ kind: "refresh", source, revision: 3 });
  const view = await run({
    kind: "install",
    source,
    revision: 4,
    name: pack.name,
  });
  assert.deepEqual(
    view.installed.map((x) => x.plugin),
    [pack],
  );
});
