import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  request,
  type EmbeddingModel,
  type KnowledgeVector,
} from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { KnowledgeFiles } from "../../apps/engine/src/skills/knowledge-files";
import { Knowledge } from "../../apps/engine/src/skills/knowledge";
import { LocalEmbeddings, unit } from "../../apps/engine/src/skills/ollama";

const model: EmbeddingModel = { name: "local:small", digest: "b".repeat(64) };
/** 可控服务仅检验传输、撤权和异常路径；命中收益另用实际模型测量。 */
async function setup(t: TestContext) {
  const state = {
    digest: model.digest,
    inputs: [] as string[][],
    mode: "正常",
    calls: 0,
    after: undefined as undefined | (() => void),
  };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const b of req) raw += b;
    const body = raw ? JSON.parse(raw) : undefined;
    state.calls++;
    if (state.mode === "跳转") {
      res.writeHead(307, { location: "/blocked" }).end();
      return;
    }
    if (req.url === "/api/tags") {
      const base = { ...model, digest: "sha256:" + state.digest, size: 8192 };
      res.end(
        JSON.stringify({
          models: [
            base,
            { ...base, name: "foo-cloud" },
            { ...base, name: "hidden", remote_host: "none" },
            { ...base, name: "chat" },
            { ...base, name: "wrong", digest: 1 },
            { ...base, name: "remote" },
            { ...base, name: "dup" },
            { ...base, name: "dup" },
          ],
        }),
      );
    } else if (req.url === "/api/show") {
      res.end(
        JSON.stringify({
          remote_model: body.model === "remote" ? "test" : undefined,
          capabilities: body.model === "chat" ? ["completion"] : ["embedding"],
        }),
      );
    } else if (req.url === "/api/embed") {
      const batch = body.input as string[];
      assert.equal(body.truncate, false);
      state.inputs.push(batch);
      const fn = state.after;
      state.after = undefined;
      fn?.();
      if (state.mode === "中断") return;
      if (state.mode === "失败") {
        res.writeHead(500).end("NEVER_INCLUDE_RAW");
        return;
      }
      const embeddings = batch.map((s, i) => [
        s.length % 5,
        1,
        1,
        0,
        0,
        0,
        0,
        1,
        ...(state.mode === "错维" && i === 1 ? [2] : []),
      ]);
      res.end(
        JSON.stringify({
          model: model.name,
          embeddings: state.mode === "遗漏" ? embeddings.slice(1) : embeddings,
        }),
      );
    } else res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = server.address();
  if (!endpoint || typeof endpoint === "string") throw Error();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kb-test-")));
  const dir = join(root, "docs"),
    dbPath = join(root, "app.db");
  mkdirSync(dir);
  const path = join(dir, "internal.md");
  writeFileSync(path, "# 排班\n团队下班申请\n# 目录\n停用知识库");
  const client = new LocalEmbeddings(endpoint.port);
  let db = new Store(dbPath);
  let kb = new KnowledgeFiles(db, Date.now, client);
  t.after(() => {
    kb.vectors.close();
    db.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (let n = 0; n < 2; n++)
    db.putChatProject({ id: randomUUID(), name: "同名", pinned: false });
  const [project, other] = kb.projects().map((p) => p.key);
  const { id, revision } = kb.bind({ op: "knowledgeBind", project }, dir);
  /** 从原数据库重启，目录映射必须重新授权。 */
  const restart = () => {
    kb.vectors.close();
    db.close();
    db = new Store(dbPath);
    kb = new KnowledgeFiles(db, Date.now, client);
  };
  /** 版本、授权和本次选择由上层调用明确提供。 */
  const build = (persistent = false, previous: KnowledgeVector | null = null) =>
    kb.build({
      op: "knowledgeBuild",
      project,
      id,
      revision,
      model,
      persistent,
      previous: previous?.token ?? null,
    });
  /** 指定项目和检索词复核索引隔离及回退。 */
  const find = (query = "请假", key = project) =>
    kb.find({ op: "knowledgeSearch", project: key, query, mode: "混合" });
  return {
    state,
    client,
    server,
    dir,
    path,
    project,
    other,
    id,
    revision,
    restart,
    build,
    find,
    /** 总是返回重启后生效的临时库，避免检查已关闭句柄。 */
    get db() {
      return db;
    },
    /** 重启后改用新建的索引读取入口。 */
    get kb() {
      return kb;
    },
  };
}

test("09b 能力与输入校验拒绝云端、畸形向量、代理地址、缺少原生确认和跳转", async (t) => {
  const f = await setup(t);
  assert.deepEqual(await f.client.models(), [model]);
  assert.equal(f.state.inputs.length, 0);
  for (const v of [
    [],
    [1, 2],
    Array(8).fill(0),
    Array(8).fill(Infinity),
    Array(8193).fill(1),
    Array(8).fill("2"),
  ])
    assert.throws(() => unit(v));
  const m = {
    op: "knowledgeBuild" as const,
    id: f.id,
    revision: f.revision,
    project: f.project,
    model,
    persistent: true,
    previous: null,
  };
  assert.ok(request.safeParse(m).success);
  assert.ok(!request.safeParse({ ...m, port: 9999 }).success);
  assert.ok(!request.safeParse({ ...m, url: "http://localhost" }).success);
  await assert.rejects(new Knowledge(f.db, Date.now).handle(m), /本机窗口/);
  f.state.mode = "跳转";
  const calls = f.state.calls;
  await assert.rejects(f.client.models(), /Ollama/);
  assert.equal(f.state.calls, calls + 1);
});

test("09b 普通全文无请求，临时不驻盘，异项目、路径过滤及重启不能继承", async (t) => {
  const f = await setup(t);
  const text = await f.kb.find({
    op: "knowledgeSearch",
    project: f.project,
    query: "排班",
  });
  assert.equal(text.total, 1);
  assert.equal((await f.find()).report.mode, "全文");
  assert.equal(f.state.calls, 0);
  const v = await f.build();
  assert.equal(v.persistent, false);
  assert.equal(v.count, 2);
  assert.deepEqual(f.db.records("kbVector"), []);
  assert.deepEqual(f.db.records("kbVectorSpec"), []);
  const got = await f.find();
  assert.equal(got.report.indexed, 2);
  assert.equal(got.report.mode, "混合");
  for (const p of got.matches)
    assert.deepEqual(f.kb.resolve(f.project, p.ref), p);
  const n = f.state.inputs.length;
  assert.equal((await f.find("排班", f.other)).total, 0);
  assert.equal(f.state.inputs.length, n);
  assert.equal(
    (
      await f.kb.find({
        op: "knowledgeSearch",
        project: f.project,
        query: "排班",
        path: "other",
        mode: "语义",
      })
    ).total,
    0,
  );
  f.restart();
  assert.equal(f.kb.list()[0].vector, undefined);
  assert.equal((await f.find("排班")).total, 0);
});

test("09b 持久索引不存原文，重启修复同一目录可复用，替换目录与撤销清理", async (t) => {
  const f = await setup(t);
  const v = await f.build(true);
  assert.doesNotMatch(
    JSON.stringify([f.db.records("kbVector"), f.db.records("kbVectorSpec")]),
    /申请|internal.md|停用知识库/,
  );
  const pending = (await f.find()).matches[0];
  f.restart();
  assert.equal(f.kb.list()[0].active, false);
  assert.equal((await f.find("排班")).total, 0);
  const m = {
    op: "knowledgeBind" as const,
    project: f.project,
    replace: { id: f.id, revision: 1 },
  };
  const rebound = f.kb.bind(m, f.dir);
  assert.throws(() => f.kb.resolve(f.project, pending.ref), /修订/);
  const got = await f.find();
  assert.equal(got.report.indexed, 2);
  assert.equal(got.matches[0].ref.revision, rebound.revision);
  assert.equal(f.kb.list()[0].vector?.token, v.token);
  const other = join(f.dir, "another");
  mkdirSync(other);
  f.kb.bind({ ...m, replace: { id: f.id, revision: 2 } }, other);
  assert.equal(f.db.record("kbVector", f.id), undefined);
  assert.equal(f.db.record("kbVectorSpec", f.id), undefined);
  f.kb.revoke(f.id, 3);
  assert.deepEqual(f.kb.list(), []);
});

test("09b 同名模型替换、半批失败和主动停止不能覆盖成功批号，服务离线自动退回全文", async (t) => {
  const f = await setup(t);
  const v = await f.build(true);
  f.state.digest = "c".repeat(64);
  const count = f.state.inputs.length;
  await assert.rejects(f.build(true, v), /模型版本/);
  const stale = await f.find("排班");
  assert.equal(stale.report.mode, "全文");
  assert.match(stale.report.note!, /版本/);
  assert.equal(count, f.state.inputs.length);
  f.state.digest = model.digest;
  for (const kind of ["错维", "遗漏", "失败"]) {
    f.state.mode = kind;
    await assert.rejects(
      f.build(true, v),
      (e) => e instanceof Error && !/NEVER_INCLUDE_RAW/.test(e.message),
    );
    assert.equal(f.kb.list()[0].vector?.token, v.token);
  }
  f.state.mode = "中断";
  f.state.after = () => f.kb.vectors.cancel(f.id);
  await assert.rejects(f.build(false, v), /停止/);
  assert.equal(f.kb.list()[0].vector?.token, v.token);
  f.state.mode = "正常";
  const temp = await f.build(false, v);
  assert.equal(f.db.record("kbVector", f.id), undefined);
  assert.throws(() => f.kb.vectors.remove(f.id, v.token), /索引已更新/);
  f.server.closeAllConnections();
  f.server.close();
  const fallback = await f.find("排班");
  assert.equal(fallback.total, 1);
  assert.equal(fallback.report.mode, "全文");
  assert.match(fallback.report.note!, /Ollama/);
  f.kb.vectors.remove(f.id, temp.token);
});

test("09b 生成期间换文档或模型拒绝提交，查询期间修改、删除、撤权均不显示旧结果", async (t) => {
  const f = await setup(t);
  f.state.after = () => writeFileSync(f.path, "# 其他\n当前文档");
  await assert.rejects(f.build(true), /变化/);
  assert.deepEqual(f.db.records("kbVectorSpec"), []);
  f.state.after = () => {
    f.state.digest = "a".repeat(64);
  };
  await assert.rejects(f.build(true), /模型版本/);
  assert.deepEqual(f.db.records("kbVector"), []);
  f.state.digest = model.digest;
  const v = await f.build(true);
  f.state.after = () => writeFileSync(f.path, "# 完全更换\n另一个版本");
  const changed = await f.find("当前文档");
  assert.equal(changed.total, 0);
  assert.equal(changed.report.indexed, 0);
  const next = await f.build(true, v);
  f.state.after = () => unlinkSync(f.path);
  assert.equal((await f.find("另一个版本")).total, 0);
  writeFileSync(f.path, "# 再次绑定\n当前文档");
  await f.build(true, next);
  f.state.after = () => f.kb.revoke(f.id, f.revision);
  assert.equal((await f.find("当前文档")).total, 0);
  assert.equal(f.db.record("kbVector", f.id), undefined);
  assert.deepEqual(f.kb.list(), []);
});
