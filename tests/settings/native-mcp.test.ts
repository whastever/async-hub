import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "../../apps/engine/src/codex/codex";
import { directoryKey } from "../../apps/engine/src/codex/codex-directory";
import { nativeLogin } from "../../apps/engine/src/extensions/native-mcp";

/** 模拟独立目录的原生登录，不调用浏览器、网络或系统钥匙串。 */
function fixture(
  status = "oAuth",
  address = "https://login.example.test/?state=private_test",
) {
  const registered = {
    url: "https://service.example.test/mcp",
    http_headers: { example: "private_test" },
  };
  const server = directoryKey(
    "native-login",
    "fixture",
    "only",
    JSON.stringify(registered),
  );
  const modes: string[] = [];
  let step = 0;
  const client = {
    account: "fixture",
    call: async (method: string, p: Record<string, string>) => {
      if (method === "config/read")
        return {
          config: {
            mcp_servers: {
              only: registered,
              blocked: { url: registered.url, enabled: false },
              other: { command: "never" },
            },
          },
        };
      if (method === "mcpServer/oauth/login") {
        assert.equal(p.name, "only");
        modes.push(p.clientRegistration);
        return { authorizationUrl: address, loginId: "expected" };
      }
      assert.equal(method, "mcpServerStatus/list");
      assert.equal(p.serverName, "only");
      return { data: [{ name: "only", authStatus: status }] };
    },
    next: async () => ({
      method: "mcpServer/oauthLogin/completed",
      params:
        step++ === 0
          ? { loginId: "unrelated", success: false, name: "only" }
          : { loginId: "expected", success: true, name: "only" },
    }),
  } as unknown as Client;
  return {
    client,
    modes,
    registered,
    action: {
      kind: "login" as const,
      server,
      registration: "auto" as const,
      attempt: randomUUID(),
    },
  };
}

test("独立 MCP · 三种注册方式精确匹配完成通知，重连后才显示状态", async () => {
  for (const registration of ["auto", "cimd", "dcr"] as const) {
    const { client, modes, action } = fixture();
    const approvals: string[] = [];
    const data = await nativeLogin(
      client,
      { ...action, registration },
      async (detail, url) => {
        assert.doesNotMatch(detail, /private_test/);
        approvals.push(url ? "授权页" : "服务器");
        return true;
      },
      () => {},
    );
    assert.deepEqual(modes, [registration]);
    assert.deepEqual(approvals, ["服务器", "授权页"]);
    assert.equal(data.servers.length, 1);
    assert.equal(data.connected, action.server);
    assert.doesNotMatch(
      JSON.stringify(data),
      /private_test|loginId|http_headers/,
    );
  }
});
test("独立 MCP · 取消、变更、非 HTTPS 授权页、连接失败都不能通过", async () => {
  const f = fixture();
  await assert.rejects(
    nativeLogin(
      f.client,
      f.action,
      async () => false,
      () => {},
    ),
    /取消/,
  );
  assert.deepEqual(f.modes, []);
  await assert.rejects(
    nativeLogin(
      f.client,
      f.action,
      async () => {
        f.registered.url += "2";
        return true;
      },
      () => {},
    ),
    /变化/,
  );
  assert.deepEqual(f.modes, []);
  for (const [status, url] of [
    ["notLoggedIn", "https://login.example.test"],
    ["oAuth", "file:///private/example"],
  ]) {
    const g = fixture(status, url);
    await assert.rejects(
      nativeLogin(
        g.client,
        g.action,
        async () => true,
        () => {},
      ),
      /未确认|未打开/,
    );
  }
});
