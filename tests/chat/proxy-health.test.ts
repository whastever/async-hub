import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import test, { type TestContext } from "node:test";
import {
  proxyTargets,
  proxyConsent,
  request,
  type ProxyProbe,
} from "../../packages/protocol/src";
import { Store, type StoredProvider } from "../../apps/engine/src/store";
import {
  modelFetch,
  ModelNetwork,
  codexNetworkEnv,
} from "../../apps/engine/src/models/model-network";
import { measureProxy } from "../../apps/engine/src/models/proxy-health";

/** 只监听回环，代理替身自己响应，绝不转发请求。 */
async function listener(t: TestContext, answer: RequestListener) {
  const server = createServer(answer);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return { server, url: "http://127.0.0.1:" + addr.port };
}

/** 仅使用临时库、测试密文和三个模型，验证供应商及模型两层路由过滤。 */
function setup(t: TestContext, host: string) {
  const db = new Store(":memory:");
  const net = new ModelNetwork(db);
  t.after(() => {
    net.close();
    db.close();
  });
  const provider: StoredProvider = {
    id: randomUUID(),
    enabled: true,
    name: "测试",
    host: host + "/v1",
    protocol: "chat",
    models: ["chosen", "direct", "off"],
    modelOptions: [
      { id: "direct", useProxy: false },
      { id: "off", disabled: true },
    ],
    catalogPath: "/catalog/list",
    cipher: randomUUID(),
  };
  db.putChatProvider(provider);
  const rows = proxyTargets([
    provider,
    { ...provider, enabled: false },
    { ...provider, useProxy: false },
    { ...provider, protocol: "codex", host: "codex://local" },
  ]);
  assert.deepEqual(
    rows.map((r) => r.model),
    ["chosen"],
  );
  const target = rows[0];
  /** 只有主进程在原生确认后才会带上测试中模拟的私有证明。 */
  function make(...addresses: string[]) {
    const probe: ProxyProbe = {
      kind: "probe",
      id: randomUUID(),
      providerId: provider.id,
      model: target.model,
      current: net.configure(),
      addresses,
    };
    return { probe, proof: proxyConsent(probe, target, net.configure()) };
  }
  return { db, net, provider, target, make };
}

test("代理健康 · 指定模型、已选出口和确认必须一致，匿名 HEAD 遇跳转不跟随、不泄露凭据", async (t) => {
  const hits: string[] = [];
  const target = await listener(t, (_req, res) => {
    hits.push("绕过");
    res.end();
  });
  const proxy = await listener(t, (req, res) => {
    assert.equal(req.method, "HEAD");
    for (const key of [
      "cookie",
      "authorization",
      "proxy-authorization",
      "x-api-key",
      "referer",
    ])
      assert(!req.headers[key]);
    hits.push(req.url ?? "");
    res.writeHead(302, { location: target.url + "/outside" }).end();
  });
  const { make, net, db, provider } = setup(t, target.url);
  const { probe, proof } = make(proxy.url);
  const command = { op: "modelProxyHealth", action: probe };
  assert(request.safeParse(command).success);
  for (const invalid of [
    { endpoint: target.url },
    { addresses: [""] },
    { addresses: [proxy.url, proxy.url] },
    { addresses: [proxy.url, target.url] },
    { addresses: ["http://test:test@localhost:4567"] },
    { addresses: [proxy.url + "/path"] },
  ]) {
    assert(
      !request.safeParse({ ...command, action: { ...probe, ...invalid } })
        .success,
    );
  }
  await assert.rejects(net.health.run(probe), /确认/);
  await assert.rejects(
    net.health.run({ ...probe, id: randomUUID() }, proof),
    /确认/,
  );
  await assert.rejects(
    net.health.run({ ...probe, model: "direct" }, proof),
    /确认/,
  );
  await assert.rejects(
    net.health.run({ ...probe, addresses: [target.url] }, proof),
    /确认/,
  );
  db.putChatProvider({ ...provider, catalogPath: "/other" });
  await assert.rejects(net.health.run(probe, proof), /确认/);
  db.putChatProvider(provider);
  assert.deepEqual(hits, []);
  const [result] = await net.health.run(probe, proof);
  assert.equal(result.state, "跳转已拦截");
  assert.equal(result.code, 302);
  assert.deepEqual(hits, [target.url + "/v1/catalog/list"]);
  assert.equal(net.configure(), "");
  assert(!JSON.stringify(result).includes(provider.cipher!));
});

test("代理健康 · 认证、限流、拒绝和超时只说明目录响应，拒绝 HTTPS 隧道不绕过代理", async (t) => {
  let code = 200,
    connects = 0;
  const proxy = await listener(t, (_req, res) => {
    if (code) res.writeHead(code).end();
  });
  const direct = await listener(t, () => assert.fail("不得直连"));
  const stop = new AbortController();
  for (const [status, label] of [
    [200, "收到响应"],
    [401, "目标需要认证"],
    [403, "目标拒绝"],
    [405, "接口不支持 HEAD"],
    [407, "代理需要认证"],
    [429, "请求受限"],
    [502, "服务异常"],
    [0, "超时"],
  ] as const) {
    code = status;
    const result = await measureProxy(
      proxy.url,
      direct.url,
      stop.signal,
      status ? 2000 : 60,
    );
    assert.equal(result.state, label, "HTTP " + status);
  }
  proxy.server.on("connect", (req, socket) => {
    assert.equal(req.url, new URL(direct.url).host);
    connects++;
    socket.end(
      "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n",
    );
  });
  const r = await measureProxy(
    proxy.url,
    direct.url.replace("http:", "https:"),
    stop.signal,
    1500,
  );
  assert.equal(r.state, "代理需要认证");
  assert.equal(connects, 1);
});

test("代理健康 · 首选断开、备选不可用不重放在途请求，双失败也不更改默认线路", async (t) => {
  const hits: string[] = [];
  const target = await listener(t, (_req, res) => {
    hits.push("直连");
    res.end();
  });
  const proxy = await listener(t, (_req, res) => {
    hits.push("当前");
    res.destroy();
  });
  const spare = await listener(t, (_req, res) => {
    hits.push("备选");
    res.destroy();
  });
  const { make, net, db } = setup(t, target.url);
  net.configure(proxy.url);
  await assert.rejects(
    net.run(true, () =>
      modelFetch(target.url, { method: "POST", body: "once" }),
    ),
    /模型连接失败/,
  );
  assert.deepEqual(hits, ["当前"]);
  const { probe, proof } = make(proxy.url, spare.url);
  const rows = await net.health.run(probe, proof);
  assert.deepEqual(
    rows.map((x) => x.state),
    ["连接失败", "连接失败"],
  );
  assert.deepEqual(hits.sort(), ["当前", "当前", "备选"].sort());
  assert.equal(net.configure(), proxy.url);
  assert.equal(db.record("modelNetwork", "proxy"), proxy.url);
});

test("代理健康 · 同一时刻只接受一次比较，撤销、更新和迟到的取消不串请求", async (t) => {
  const port = await listener(t, () => {});
  const { net, make, provider } = setup(t, port.url);
  for (const change of ["取消", "供应商", "代理"]) {
    const { probe, proof } = make(port.url);
    const arrived = once(port.server, "request");
    const active = net.health.run(probe, proof);
    await arrived;
    net.health.cancel(randomUUID());
    net.health.cancel(undefined, randomUUID());
    await assert.rejects(net.health.run(probe, proof), /已有检测/);
    if (change === "取消") net.health.cancel(probe.id);
    if (change === "供应商") net.health.cancel(undefined, provider.id);
    if (change === "代理") net.configure(port.url);
    await assert.rejects(active, /取消/);
  }
});

test("代理健康 · 手动保存只影响后续模型操作，旧池等待在途响应和取凭据中的请求，环境不变", async (t) => {
  const hits: string[] = [];
  const a = await listener(t, (req, res) => {
    hits.push("A" + req.method);
    if (req.method === "POST") res.write("部分");
    else res.end("旧");
  });
  const b = await listener(t, (req, res) => {
    hits.push("B" + req.method);
    res.end("新");
  });
  const direct = await listener(t, (_req, res) => {
    hits.push("直连");
    res.end("单独");
  });
  const { net } = setup(t, direct.url);
  const original = process.env.HTTPS_PROXY;
  net.configure(a.url);
  let start!: () => void;
  const waiting = new Promise<void>((resolve) => {
    start = resolve;
  });
  const before = net.run(true, async () => {
    await waiting;
    assert.equal(codexNetworkEnv()?.HTTPS_PROXY, a.url);
    return (await modelFetch(direct.url, {})).text();
  });
  const first = once(a.server, "request");
  const flowing = net.run(true, async () =>
    (await modelFetch(direct.url, { method: "POST", body: "test" })).text(),
  );
  const [, response] = await first;
  net.configure(b.url);
  assert.equal(
    await net.run(true, async () => {
      assert.equal(codexNetworkEnv()?.HTTPS_PROXY, b.url);
      return (await modelFetch(direct.url, {})).text();
    }),
    "新",
  );
  start();
  assert.equal(await before, "旧");
  response.end("结尾");
  assert.equal(await flowing, "部分结尾");
  assert.equal(
    await net.run(false, async () => (await modelFetch(direct.url, {})).text()),
    "单独",
  );
  assert.deepEqual(hits, ["APOST", "BGET", "AGET", "直连"]);
  assert.equal(process.env.HTTPS_PROXY, original);
});
