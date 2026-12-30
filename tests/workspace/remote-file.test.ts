import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Store } from "../../apps/engine/src/store";
import { configuration } from "../../apps/engine/src/data/portable-data";
import { RemoteFiles } from "../../apps/engine/src/workspace/remote-file";
import {
  remoteFileLimit,
  reference,
  request,
  type RemoteFileRequest,
  type RemoteFileList,
  type FileAccess,
} from "../../packages/protocol/src";
import { deliveryEngine } from "./delivery-fixture";

/** 使用唯一的本机需求与临时 SQLite；授权由引擎生成，测试始终经协议检查命令。 */
async function fixture(t: TestContext) {
  const db = new Store(":memory:"),
    { call, engine } = deliveryEngine(db);
  t.after(() => engine.close());
  const space = {
    id: randomUUID(),
    product: "1",
    number: "5635",
    status: "进行中",
    name: "交付材料",
    owner: "",
    due: "",
    taskIds: [],
    members: [],
    presets: [],
    runs: [],
    threads: [],
    roots: [],
    links: [],
  };
  await call({ op: "workSave", data: space });
  /** 生成本次操作，检查序列化后不允许携带附加权限。 */
  function cmd(action: RemoteFileRequest["action"]): RemoteFileRequest {
    const req = { op: "remoteFile", id: space.id, action } as const;
    request.parse(req);
    return req;
  }
  /** 读取本地版本，不触发网络。 */
  function list() {
    return call(cmd({ kind: "list" }));
  }
  /** 模拟本人核对主进程的目标并取得单次许可。 */
  async function lease(m: RemoteFileRequest) {
    const { confirmation } = (await engine.handle(m, "preview")) as {
      confirmation: { token: string; detail: string };
    };
    assert.doesNotMatch(
      confirmation.detail,
      /LOCAL_PASSWORD|x-oss-|CREDENTIAL_SAMPLE|PRIVATE_PAYLOAD/,
    );
    return confirmation.token;
  }
  /** 严格使用同一版请求，不复用其他预览的授权。 */
  async function execute(m: RemoteFileRequest) {
    return (await engine.handle(m, await lease(m))) as RemoteFileList;
  }
  /** 新增和重新授权都使用引擎当前本机快照。 */
  async function read(access: FileAccess, ref?: string) {
    const { revision } = await list();
    return execute(
      cmd(
        ref
          ? { kind: "preview", access, ref, revision }
          : { kind: "pin", access, revision },
      ),
    );
  }
  return { db, space, engine, cmd, call, list, lease, execute, read };
}

/** 只模拟授权参数形状；签名由远端验证，测试不生成任何可用凭据。 */
function oss(address: string, time = Date.now(), ttl = 1800): FileAccess {
  const date = new Date(time).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const query = new URLSearchParams({
    "x-oss-signature-version": "OSS4-HMAC-SHA256",
    "x-oss-signature": "a".repeat(64),
    "x-oss-date": date,
    "x-oss-credential":
      "CREDENTIAL_SAMPLE/" +
      date.slice(0, 8) +
      "/cn-test/oss/aliyun_v4_request",
    "x-oss-expires": String(ttl),
    "x-oss-security-token": "TEMPORARY_SAMPLE",
    "x-oss-additional-headers": "host",
  });
  return { kind: "OSS", address: address + "?" + query };
}
const dav = {
  kind: "WebDAV",
  address: "https://files.example.invalid/team/report.txt",
  user: "LOCAL_USER",
  password: "LOCAL_PASSWORD",
} as const;
const source = oss(dav.address);

/** 构造替身的精确长度，可独立覆盖版本、正文和响应头。 */
function reply(body = "PRIVATE_PAYLOAD", more: Record<string, string> = {}) {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Length": String(Buffer.byteLength(body)),
      ETag: '"first"',
      ...more,
    },
  });
}

test("09e 本人单次许可只适用原文件和本次账号，引用不进普通资料、备份或对话", async (t) => {
  const f = await fixture(t);
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    reads++;
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(url.href, dav.address);
    const h = new Headers(init.headers);
    assert.equal(
      h.get("authorization"),
      "Basic " + Buffer.from(dav.user + ":" + dav.password).toString("base64"),
    );
    assert.equal(h.get("if-match"), reads > 1 ? '"first"' : null);
    return reply();
  });
  const initial = await f.list();
  const pin = f.cmd({ kind: "pin", revision: initial.revision, access: dav });
  await assert.rejects(f.engine.handle(pin), /原生确认/);
  const token = await f.lease(pin);
  assert.equal(reads, 0);
  await assert.rejects(
    f.engine.handle(
      f.cmd({
        kind: "pin",
        revision: initial.revision,
        access: { ...dav, password: "other" },
      }),
      token,
    ),
    /确认失效/,
  );
  await assert.rejects(f.engine.handle(pin, token), /确认失效/);
  assert.equal(reads, 0);
  const v = await f.execute(pin);
  assert.equal(v.preview, undefined);
  assert.equal(v.files.length, 1);
  const ref = v.files[0].id;
  await assert.rejects(f.read({ ...dav, user: "other" }, ref), /不一致/);
  await assert.rejects(
    f.read({ ...dav, address: dav.address.replace("team", "private") }, ref),
    /不一致/,
  );
  await assert.rejects(f.read(source, ref), /不一致/);
  assert.equal(reads, 1);
  const result = await f.read(dav, ref);
  assert.deepEqual(result.preview, { ref, text: "PRIVATE_PAYLOAD" });
  assert.equal((await f.list()).preview, undefined);
  assert.equal(
    (await f.call({ op: "assetList" })).rows.find(
      (x) => x.name === "远端交付文件",
    )?.count,
    1,
  );
  const index = JSON.stringify(f.db.records("remoteFile"));
  assert.doesNotMatch(
    index,
    /PRIVATE_PAYLOAD|LOCAL_PASSWORD|LOCAL_USER|Basic /,
  );
  assert.doesNotMatch(
    JSON.stringify(configuration(f.db, ["work"])),
    /report\.txt|PRIVATE_PAYLOAD|LOCAL_/,
  );
  assert.equal(f.db.chatThreads().length, 0);
  await f.execute(f.cmd({ kind: "remove", revision: result.revision, ref }));
  assert.equal((await f.list()).files.length, 0);
  assert.equal(reads, 2);
  await assert.rejects(f.execute(pin), /已变化/);
});

test("09e 拒绝重定向、弱版本、长度未知、空白、超限、断流和非文本，不保留响应原文", async (t) => {
  const f = await fixture(t);
  const cases: [() => Response, RegExp][] = [
    [
      () =>
        new Response("PRIVATE_PAYLOAD", {
          status: 302,
          headers: { location: dav.address },
        }),
      /重定向/,
    ],
    [() => new Response("PRIVATE_PAYLOAD", { status: 403 }), /权限/],
    [() => new Response("PRIVATE_PAYLOAD", { status: 404 }), /不存在/],
    [() => new Response("PRIVATE_PAYLOAD", { status: 206 }), /完整/],
    [
      () => new Response("PRIVATE_PAYLOAD", { headers: { etag: '"x"' } }),
      /长度未知/,
    ],
    [() => reply("q", { ETag: 'W/"x"' }), /强 ETag/],
    [() => reply("q", { "content-encoding": "gzip" }), /编码/],
    [() => reply(" "), /为空/],
    [
      () => reply("x", { "Content-Length": String(remoteFileLimit + 1) }),
      /上限/,
    ],
    [() => reply("xx", { "Content-Length": "1" }), /实收超过/],
    [() => reply("x", { "Content-Length": "6" }), /不完整/],
    [
      () =>
        new Response(new Uint8Array([255]), {
          headers: { "content-length": "1", etag: '"x"' },
        }),
      /UTF-8/,
    ],
    [
      () => {
        throw Error("PRIVATE_PAYLOAD" + source.address);
      },
      /连接失败/,
    ],
  ];
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => cases[count++][0]());
  for (const [, why] of cases) {
    await assert.rejects(f.read(dav), (error: Error) => {
      assert.match(error.message, why);
      assert.doesNotMatch(
        error.message,
        /PRIVATE_PAYLOAD|x-oss-|CREDENTIAL_SAMPLE/,
      );
      return true;
    });
  }
  assert.equal(count, cases.length);
  assert.deepEqual((await f.list()).files, []);
});

test("09e OSS 同名文件必须同时符合 ETag、对象版本、长度和内容，旧记录不能被替换", async (t) => {
  const f = await fixture(t);
  let version = "v1",
    etag = '"one"',
    body = "首版",
    denied = false;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(new Headers(init.headers).has("authorization"), false);
    assert.equal(
      url.searchParams.get("x-oss-security-token"),
      "TEMPORARY_SAMPLE",
    );
    return denied
      ? new Response("", { status: 412 })
      : reply(body, { "x-oss-version-id": version, ETag: etag });
  });
  const v = await f.read(source);
  const ref = v.files[0];
  assert.equal(ref.address, dav.address);
  assert.doesNotMatch(
    JSON.stringify(f.db.records("remoteFile")),
    /CREDENTIAL_SAMPLE|x-oss-|TEMPORARY_SAMPLE|首版/,
  );
  await assert.rejects(f.read(source), /已引用/);
  version = "v2";
  await assert.rejects(f.read(source, ref.id), /变化/);
  version = "v1";
  etag = '"two"';
  await assert.rejects(f.read(source, ref.id), /变化/);
  etag = '"one"';
  body = "新版";
  await assert.rejects(f.read(source, ref.id), /变化/);
  denied = true;
  await assert.rejects(f.read(source, ref.id), /变化/);
  denied = false;
  const current = await f.list();
  assert.equal(current.files[0].digest, ref.digest);
  assert.match(current.files[0].problem!, /变化/);
  const next = await f.read(source);
  assert.equal(next.files.length, 2);
  assert.equal(
    (await f.read(oss(dav.address, Date.now(), 1500), next.files[0].id)).preview
      ?.text,
    body,
  );
  assert.ok((await f.list()).files[1].problem);
});

test("09e 凭据、目录跳转和历史版本不能变成引用或普通链接，过期不联网", async (t) => {
  const f = await fixture(t);
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => {
    count++;
    return reply();
  });
  for (const address of [
    "http://example.org/a",
    "https://u@example.org/a",
    "https://example.org/%2e%2e/a",
    "https://example.org/a//b",
    "https://example.org/a%2fb",
    "https://example.org/a#b",
    "https://example.org/a/",
    "https://example.org/a?secret=1",
  ]) {
    await assert.rejects(f.read({ ...dav, address }));
  }
  for (const suffix of [
    "&versionId=other",
    "&x-oss-expires=300",
    "&x-oss-process=other",
  ]) {
    await assert.rejects(
      f.read({ ...source, address: source.address + suffix }),
      /V4/,
    );
  }
  const link = { id: randomUUID(), pinned: false, title: "交付", kind: "原单" };
  assert.equal(
    reference.safeParse({ ...link, url: source.address }).success,
    false,
  );
  assert.equal(
    reference.safeParse({
      ...link,
      url: dav.address + "?OSSAccessKeyId=local&Signature=q",
    }).success,
    false,
  );
  assert.equal(
    reference.safeParse({ ...link, url: dav.address }).success,
    true,
  );
  await assert.rejects(f.read(oss(dav.address, Date.now() - 9000, 1)), /过期/);
  await assert.rejects(f.read(oss(dav.address, Date.now() + 40000)), /尚未/);
  assert.equal(count, 0);
});

test("09e 返回时授权已到期、等待确认超时和需求换绑都丢弃正文", async (t) => {
  const f = await fixture(t);
  let now = Date.now();
  const fresh = oss(dav.address, now, 60);
  const service = new RemoteFiles(f.db, () => now);
  t.after(() => service.close());
  const cmd = f.cmd({
    kind: "pin",
    access: fresh,
    revision: (await f.list()).revision,
  });
  const lease = await service.handle(cmd, "preview");
  assert.ok("confirmation" in lease);
  now += 130000;
  await assert.rejects(service.handle(cmd, lease.confirmation.token), /失效/);
  now -= 130000;
  const lease2 = await service.handle(cmd, "preview");
  assert.ok("confirmation" in lease2);
  let rebind = false;
  t.mock.method(globalThis, "fetch", async () => {
    now += 61000;
    if (rebind)
      await f.call({ op: "workSave", data: { ...f.space, number: "5699" } });
    return reply();
  });
  await assert.rejects(service.handle(cmd, lease2.confirmation.token), /过期/);
  const { files } = await f.read(dav);
  rebind = true;
  await assert.rejects(f.read(dav, files[0].id), /已变化/);
  assert.deepEqual((await f.list()).files, []);
});

test("09e 本机 WebDAV 回环只收到 GET 和条件版本，重定向不跟随且 401 清空预览", async (t) => {
  const f = await fixture(t);
  let status = 200;
  const calls: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.url, "/notes/file.txt");
    assert.equal(req.headers["accept-encoding"], "identity");
    assert.equal(
      req.headers.authorization,
      "Basic " + Buffer.from(dav.user + ":" + dav.password).toString("base64"),
    );
    calls.push(req.headers["if-match"]);
    res
      .writeHead(status, {
        "Content-Type": "text/plain",
        "Content-Length": "2",
        ETag: '"abc"',
        Location: "/not-allowed",
      })
      .end("ok");
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const access = {
    ...dav,
    address: "http://127.0.0.1:" + address.port + "/notes/file.txt",
  };
  const { files } = await f.read(access);
  assert.equal((await f.read(access, files[0].id)).preview?.text, "ok");
  status = 302;
  await assert.rejects(f.read(access, files[0].id), /重定向/);
  status = 401;
  await assert.rejects(f.read(access, files[0].id), /权限/);
  assert.deepEqual(calls, [undefined, '"abc"', '"abc"', '"abc"']);
  const list = await f.list();
  assert.equal(list.preview, undefined);
  assert.match(list.files[0].problem!, /权限/);
});

test("09e 授权被回显在版本头及旧链接中均不会写入本机索引和迁移包", async (t) => {
  const f = await fixture(t);
  t.mock.method(globalThis, "fetch", async () =>
    reply("text", {
      ETag: '"LOCAL_PASSWORD"',
      "x-oss-version-id": "TEMPORARY_SAMPLE",
    }),
  );
  await assert.rejects(f.read(dav), /版本头/);
  await assert.rejects(f.read(source), /版本头/);
  assert.deepEqual(f.db.records("remoteFile"), []);
  const legacy = {
    ...f.space,
    links: [
      {
        id: randomUUID(),
        url: source.address,
        title: "旧版地址",
        pinned: false,
        kind: "原单",
      },
    ],
  };
  f.db.putRecord("workspace", f.space.id, legacy);
  assert.throws(() => configuration(f.db, ["work"]), /核对.*资料链接/);
  assert.deepEqual(f.db.record("workspace", f.space.id), legacy);
});
