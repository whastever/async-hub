import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LocalServices } from "../../apps/desktop/src/main/system/services";
import type { ServiceSpec } from "@orbit/protocol";

test("本地服务配置写入与启动互斥，失败释放登记且不影响其他项目", async () => {
  const services = new LocalServices(() => {});
  const id = randomUUID();
  let finish!: () => void;
  const pending = services.change(
    id,
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  assert(services.inUse(id));
  const spec: ServiceSpec = {
    id,
    repo: randomUUID(),
    manager: "npm",
    script: "dev",
    port: 3000,
  };
  await assert.rejects(
    services.start("unused", spec, async () => true),
    /等待确认/,
  );
  await assert.rejects(
    services.change(id, async () => true),
    /请先停止/,
  );
  assert.equal(await services.change(randomUUID(), async () => 42), 42);
  finish();
  await pending;
  assert(!services.inUse(id));
  await assert.rejects(
    services.change(id, async () => {
      throw Error("未写入");
    }),
    /未写入/,
  );
  assert(!services.inUse(id));
  assert.deepEqual(services.list(), []);
  assert.throws(() => services.stop(id), /没有可停止/);
});
