import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  applyProvider,
  projectProviders,
} from "../../apps/engine/src/codex/native-provider";
import { nativeProviderRequest } from "../../packages/protocol/src";

/** 采用实际 CLI 的三类请求形状，保留内存副本以验证写入后必须重新读取。 */
function fixture() {
  const list = {
    canChangeDefault: true,
    defaultProviderId: "openai",
    data: [
      {
        id: "openai",
        name: "OpenAI",
        canEdit: false,
        settings: { type: "openai" },
      },
      {
        id: "amazon-bedrock",
        name: "Bedrock",
        canEdit: true,
        settings: { type: "bedrock", profile: "default", region: "us-east-1" },
      },
      { id: "gcp", name: "GCP", canEdit: true, settings: { type: "gcp" } },
      {
        id: "gateway",
        name: "网关",
        canEdit: true,
        baseUrl: "https://gateway.example.org/v1",
        settings: { type: "customGateway", auth: { mode: "none", envKey: "" } },
      },
      {
        id: "custom",
        name: "受管网关",
        canEdit: true,
        baseUrl: "https://other.example.org/",
        settings: {
          type: "customGateway",
          auth: { mode: "externallyConfigured", envKey: "" },
        },
      },
    ],
  };
  const ctx = {
    identity: "temporary",
    managed: true,
    running: () => 0,
    target: "测试目录",
  };
  const calls: string[] = [];
  const rpc = {
    /** 测试内存底板只接受已声明的原生操作。 */
    async call(method: string, data: object) {
      calls.push(method);
      if (method === "modelProvider/list") return structuredClone(list);
      if (method === "modelProvider/default/set" && "providerId" in data)
        list.defaultProviderId = String(data.providerId);
      else if (method === "modelProvider/config/write" && "settings" in data) {
        const fields = data.settings as Record<string, string>;
        const item = list.data.find((i) => i.id === fields.providerId)!;
        if (fields.envKey)
          item.settings.auth = {
            mode: "environmentVariable",
            envKey: fields.envKey,
          };
        else Object.assign(item.settings, fields);
      } else if (method === "model/list")
        return { data: [{ model: "fixture" }] };
      else assert.fail("意外的 RPC " + method);
      return {};
    },
  };
  return {
    list,
    ctx,
    calls,
    rpc,
    revision: projectProviders(list, ctx).revision,
  };
}
test("21.05.02、21.06.02 · 变更受主机、版本、忙碌与确认约束，外部引导只读", async () => {
  const { list, ctx, calls, rpc, revision } = fixture();
  const action = { kind: "switch", providerId: "gcp", revision } as const;
  assert(
    !projectProviders(list, ctx).entries.find((i) => i.id === "custom")
      ?.writable,
  );
  await assert.rejects(applyProvider(rpc, ctx, action));
  await assert.rejects(
    applyProvider(rpc, { ...ctx, managed: false }, action, "native-confirmed"),
  );
  await assert.rejects(
    applyProvider(
      rpc,
      { ...ctx, running: () => 1 },
      action,
      "native-confirmed",
    ),
  );
  await assert.rejects(
    applyProvider(rpc, { ...ctx, identity: "new" }, action, "native-confirmed"),
  );
  assert(calls.every((v) => v === "modelProvider/list"));
  const next = await applyProvider(rpc, ctx, action, "native-confirmed");
  assert.equal(next.current, "gcp");
  assert.deepEqual(calls.slice(-3), [
    "modelProvider/list",
    "modelProvider/default/set",
    "modelProvider/list",
  ]);
  await assert.rejects(applyProvider(rpc, ctx, action, "native-confirmed"));
});
test("21.07.01–02 · Bedrock 区域、配置身份写入，显式目录读取和禁止跨供应商认证", async () => {
  const { ctx, rpc, revision } = fixture();
  const updated = await applyProvider(
    rpc,
    ctx,
    {
      kind: "bedrock",
      providerId: "amazon-bedrock",
      region: "us-west-2",
      profile: "example",
      revision,
    },
    "native-confirmed",
  );
  assert.equal(updated.entries[1].summary, "us-west-2 · example");
  const choice = {
    kind: "directory",
    providerId: "amazon-bedrock",
    aws: "访问密钥",
    revision: updated.revision,
  } as const;
  const result = await applyProvider(rpc, ctx, choice, "native-confirmed");
  assert.match(result.message!, /目录返回 1/);
  await assert.rejects(
    applyProvider(
      rpc,
      ctx,
      { ...choice, providerId: "gcp" },
      "native-confirmed",
    ),
  );
});
test("21.08.01–02 · 授权文件来源仅含文件名，拒绝软链与原始 IPC 路径，支持恢复默认凭据", async (t) => {
  const { ctx, rpc, revision } = fixture(),
    root = realpathSync(mkdtempSync(join(tmpdir(), "provider-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "fixture.json"),
    link = join(root, "link.json");
  writeFileSync(path, JSON.stringify({ demo: "never-return" }));
  symlinkSync(path, link);
  const action = {
    kind: "gcp",
    providerId: "gcp",
    projectId: "project-id",
    location: "us-central1",
    file: true,
    revision,
  } as const;
  assert(
    !nativeProviderRequest.safeParse({
      op: "nativeProvider",
      host: "local",
      action: { ...action, path },
    }).success,
  );
  await assert.rejects(applyProvider(rpc, ctx, action, "native-confirmed"));
  await assert.rejects(applyProvider(rpc, ctx, action, link));
  const fresh = await applyProvider(rpc, ctx, action, path);
  assert.match(
    fresh.entries[2].summary,
    /project-id · us-central1 · 指定凭据文件 · fixture.json/,
  );
  assert(
    !JSON.stringify(fresh).includes("never-return") &&
      !JSON.stringify(fresh).includes(root),
  );
  const reset = await applyProvider(
    rpc,
    ctx,
    { ...action, file: false, revision: fresh.revision },
    "native-confirmed",
  );
  assert.match(reset.entries[2].summary, /默认凭据/);
});
test("21.09.01 · 缺失环境变量和外部管理均阻止写入，IPC 与配置只见引用名称", async (t) => {
  const { ctx, rpc, revision, list } = fixture();
  const name = "FIXTURE_21_API_KEY";
  const action = {
    kind: "gateway",
    providerId: "gateway",
    revision,
    name,
  } as const;
  await assert.rejects(applyProvider(rpc, ctx, action, "native-confirmed"));
  process.env[name] = "fixture-ephemeral";
  t.after(() => {
    delete process.env[name];
  });
  await assert.rejects(
    applyProvider(
      rpc,
      ctx,
      { ...action, providerId: "custom" },
      "native-confirmed",
    ),
  );
  const result = await applyProvider(rpc, ctx, action, "native-confirmed");
  assert.match(result.entries[3].summary, /FIXTURE_21_API_KEY/);
  assert(!JSON.stringify([list, result]).includes("fixture-ephemeral"));
});

test("21 · 禁止外部地址借用云身份或未授权网关绑定内置凭据", async () => {
  const { list, ctx, rpc, calls } = fixture();
  list.data[1].baseUrl = "https://unknown.example.org/";
  list.data[2].baseUrl = "https://aiplatform.googleapis.com.example.org";
  list.data[3].baseUrl = "https://gateway.example.org/?private";
  const view = projectProviders(list, ctx);
  for (const entry of view.entries.slice(1, 4)) {
    assert(!entry.writable);
    await assert.rejects(
      applyProvider(
        rpc,
        ctx,
        { kind: "directory", providerId: entry.id, revision: view.revision },
        "native-confirmed",
      ),
    );
  }
  assert(calls.every((x) => x === "modelProvider/list"));
});
