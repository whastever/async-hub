import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { configProblem } from "../../apps/engine/src/codex/codex";
import { handlerRows } from "../../apps/engine/src/settings/host-settings";

// 集成复核必须显式指定受信任的 CLI。空目录不含真实账号、历史或可运行的第三方软件。
const binary = process.env.ORBIT_TEST_CODEX_CLI;
/** 仅发送初始化、配置与钩子读取命令，读取完立即退出。不发送任何模型请求。 */
async function inspect(
  home: string,
  method: "config/read" | "hooks/list",
  disabled = false,
) {
  const cli = spawn(
    binary!,
    [
      "app-server",
      "--listen",
      "stdio://",
      "-c",
      "features.plugins=false",
      "-c",
      "features.apps=false",
      ...(disabled ? ["-c", "features.hooks=false"] : []),
    ],
    {
      cwd: home,
      env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 10000,
    },
  );
  const closed = new Promise<void>((resolve, reject) => {
    cli.once("exit", () => resolve());
    cli.once("error", reject);
  });
  const lines = createInterface({ input: cli.stdout });
  try {
    cli.stdin.write(
      JSON.stringify({
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "orbit_test", version: "1" },
          capabilities: { experimentalApi: true },
        },
      }) + "\n",
    );
    for await (const line of lines) {
      const response = JSON.parse(line);
      if (response.id === 1) {
        cli.stdin.write('{"method":"initialized","params":{}}\n');
        cli.stdin.write(
          JSON.stringify({
            id: 2,
            method,
            params:
              method === "config/read" ? { includeLayers: true } : { cwds: [] },
          }) + "\n",
        );
      }
      if (response.id === 2) return response;
    }
    throw Error("未收到设置检查回执");
  } finally {
    lines.close();
    cli.stdin.end();
    await closed;
  }
}
test(
  "真实主机 CLI · 只读钩子枚举和配置坐标，独立空目录、无模型请求",
  { skip: !binary },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "orbit-host-rpc-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    await writeFile(join(home, "config.toml"), 'model = "sample"\n');
    await writeFile(
      join(home, "hooks.json"),
      JSON.stringify({
        hooks: {
          Stop: [
            { hooks: [{ type: "command", command: "echo isolated_fixture" }] },
          ],
        },
      }),
    );
    const hidden = await inspect(home, "hooks/list", true);
    assert.equal(
      handlerRows(hidden.result, "fixture", [], false, false).rows.length,
      0,
    );
    const result = await inspect(home, "hooks/list");
    const handlers = handlerRows(result.result, "fixture", [], false, false);
    assert.equal(handlers.rows.length, 1);
    assert.equal(handlers.rows[0].approved, false);
    assert.equal(handlers.rows[0].source, "user");
    assert.doesNotMatch(JSON.stringify(handlers), /isolated_fixture/);
    await writeFile(
      join(home, "config.toml"),
      'model = "sample"\nmodel_verbosity =\n',
    );
    const failure = await inspect(home, "config/read");
    assert.equal(
      configProblem(failure.error.message)?.message,
      "config.toml 解析失败 · 第 2 行，第 18 列",
    );
  },
);
