import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  readFileSync,
  statSync,
  writeFileSync,
  truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readPortable,
  writePortable,
  maxPortableBytes,
} from "../../apps/engine/src/data/portable-file";

test("1.0 换机包逐份认证，写入失败后保留旧份，拒绝不完整、口令错误和超限文件", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const password = "仅用于测试的长口令 123",
    payload = { memo: "不应明文出现的演练清单", 版本: 1 };
  const first = await writePortable(dir, password, payload),
    second = await writePortable(dir, password, payload);
  const path = join(dir, first.name),
    other = join(dir, second.name),
    bytes = readFileSync(path);
  assert.equal(first.bytes, bytes.length);
  assert.ok(!bytes.includes(payload.memo) && !bytes.includes(password));
  assert.ok(!bytes.equals(readFileSync(other)));
  if (process.platform !== "win32")
    assert.equal(statSync(path).mode & 0o077, 0);
  await assert.rejects(writePortable(dir, "short", payload), /10 至/);
  await assert.rejects(writePortable(path, password, payload), /未完成/);
  assert.equal(readdirSync(dir).length, 2);
  await assert.rejects(readPortable(path, password + "!"), /错误或/);
  assert.deepEqual(await readPortable(path, password), payload);
  for (const i of [0, 8, 24, 38, bytes.length - 1]) {
    const modified = Buffer.from(bytes);
    modified[i] ^= 1;
    writeFileSync(other, modified);
    await assert.rejects(readPortable(other, password), /不兼容|不完整/);
  }
  truncateSync(other, 10);
  await assert.rejects(readPortable(other, password), /完整/);
  truncateSync(other, maxPortableBytes + 1);
  await assert.rejects(readPortable(other, password), /64 MiB/);
  assert.deepEqual(await readPortable(path, password), payload);
});
