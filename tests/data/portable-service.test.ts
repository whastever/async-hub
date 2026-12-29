import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  request,
  type BackupReceipt,
  type BackupStatus,
  type PendingBuild,
  type RestorePreview,
  type ArchiveEntry,
  type ArchiveDetail,
} from "../../packages/protocol/src";
import { PortableService } from "../../apps/engine/src/data/portable-service";
import { readPortable } from "../../apps/engine/src/data/portable-file";
import { capturePortable } from "../../apps/engine/src/data/portable-history";
import { flowFixture } from "../flow/flow-fixture";
import { migrationFixture } from "./portable-fixture";
const password = "测试专用口令-long-10";
test("1.0 周期备份保护口令、错过多轮仅补一次、并发互斥、失败留旧和停用", async (t) => {
  const path = mkdtempSync(join(tmpdir(), "orbit-schedule-"));
  const { db, host } = flowFixture(t);
  migrationFixture(db);
  let now = 100,
    ref = "",
    clear = "",
    failed = false;
  host.backupVault = async (action, id, value) => {
    if (action === "seal") {
      ref = id;
      clear = value;
      return "opaque";
    }
    if (failed) throw Error("系统密钥库不可用");
    assert.equal(ref, id);
    assert.equal(value, "opaque");
    return clear;
  };
  const op = {
    op: "portableWrite",
    selected: ["monitor", "build"],
    period: "每天",
    password,
  } as const;
  const m = request.parse(op);
  assert.equal(request.safeParse({ ...op, path }).success, false);
  assert.equal(
    request.safeParse({ ...op, selected: ["work", "work"] }).success,
    false,
  );
  if (m.op !== "portableWrite") throw Error();
  const service = new PortableService(db, host, () => now);
  t.after(() => {
    service.close();
    rmSync(path, { recursive: true, force: true });
  });
  await assert.rejects(service.handle(m), /系统对话框/);
  const task = service.handle(m, path);
  await assert.rejects(service.handle(m, path), /正在进行/);
  const first = (await task) as BackupReceipt;
  const schedule = db.record("backupMeta", "schedule");
  assert(
    !JSON.stringify(schedule).includes(password) &&
      !JSON.stringify(schedule).includes(path),
  );
  const status = async () =>
    (await service.handle({ op: "portableStatus" })) as BackupStatus;
  assert(!JSON.stringify(await status()).includes("opaque"));
  const day = 86400000;
  now += day * 8;
  await Promise.all([service.tick(), service.tick()]);
  assert.equal(readdirSync(path).length, 2);
  assert.equal((await status()).schedule!.next, now + day);
  now += day;
  failed = true;
  await service.tick();
  assert.match((await status()).schedule!.error!, /旧份保留/);
  assert.equal((await status()).receipts.length, 2);
  assert.equal(readdirSync(path).length, 2);
  assert.doesNotMatch(
    JSON.stringify(await readPortable(join(path, first.name), password)),
    /opaque|测试专用口令/,
  );
  await service.handle({ ...m, period: "单次" }, path);
  assert.equal((await status()).schedule!.period, "每天");
  now += day;
  const blocked = t.mock.method(db, "putRecord", () => {
    throw Error("不可写");
  });
  await service.tick();
  blocked.mock.restore();
  assert.match((await status()).schedule!.error!, /无法保存/);
  await service.tick();
  assert.equal(readdirSync(path).length, 3);
  await service.handle({ op: "portableStop" });
  now += day * 7;
  await service.tick();
  assert.equal((await status()).schedule, undefined);
  assert.equal(readdirSync(path).length, 3);
});
test("1.0 桌面路径之外禁止导入；重新绑定只生成待补参数草稿，再次换机保留归档", async (t) => {
  const path = mkdtempSync(join(tmpdir(), "orbit-transfer-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const a = flowFixture(t),
    b = flowFixture(t);
  const { ci } = migrationFixture(a.db);
  const pkg = (await a.engine.handle(
    {
      op: "portableWrite",
      selected: ["build", "history", "chat", "files"],
      period: "单次",
      password,
    },
    path,
  )) as BackupReceipt;
  await assert.rejects(
    b.engine.handle({ op: "portableInspect", password }),
    /系统对话框/,
  );
  const preview = (await b.engine.handle(
    { op: "portableInspect", password },
    join(path, pkg.name),
  )) as RestorePreview;
  await b.engine.handle({ op: "portableApply", ticket: preview.ticket });
  const [pending] = (await b.engine.handle({
    op: "portableJobs",
  })) as PendingBuild[];
  await assert.rejects(
    b.engine.handle({ op: "portableBind", id: pending.id, authId: ci.id }),
    /认证已变化/,
  );
  const authId = randomUUID();
  b.db.putAuth({ ...ci, id: authId });
  await b.engine.handle({ op: "portableBind", id: pending.id, authId });
  assert.equal(b.db.buildFavorites().length, 1);
  const [preset] = b.db.buildPresets();
  assert.equal(preset.needsSetup, true);
  assert.deepEqual(preset.values, {});
  assert.notEqual(preset.id, pending.presets[0].id);
  await assert.rejects(
    b.engine.handle({
      op: "ciSubmit",
      id: randomUUID(),
      authId,
      user: ci.user,
      job: preset.job,
      values: {},
      production: false,
      presetId: preset.id,
    }),
    /换机预设/,
  );
  assert.equal(b.db.builds().length, 0);
  const page = (await b.engine.handle({
    op: "portableHistory",
    category: "files",
    query: "说明",
    offset: 0,
  })) as { count: number; rows: ArchiveEntry[] };
  assert.equal(page.count, 1);
  assert.doesNotMatch(JSON.stringify(page), /仅附件/);
  const item = (await b.engine.handle({
    op: "portableRead",
    id: page.rows[0].id,
  })) as ArchiveDetail;
  assert.equal(item.file?.data, "仅附件");
  const inventory = b.db.assets.read(b.db);
  assert.equal(
    inventory.rows.find((x) => x.name === "只读归档 · 对话附件")?.count,
    1,
  );
  assert.equal(inventory.rows.find((x) => x.category === "build")?.count, 2);
  const next = capturePortable(b.db, ["history", "files"], "1.0.0", 100);
  assert.equal(next.data.files![0].file!.data, "仅附件");
  assert.equal(next.data.history!.length, 2);
});
