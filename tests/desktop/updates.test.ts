import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { releasePage, request } from "../../packages/protocol/src";
import { Releases, verifyRelease } from "../../apps/desktop/src/main/app/updates";

const payload = "示例安装包",
  digest = createHash("sha256").update(payload).digest("hex"),
  tag = "v1.10.0";
/** 模拟公开元数据。只有内存响应，不接触实际发行渠道。 */
function manifest(name = "Orbit-1.10.0-arm64.dmg") {
  return {
    tag_name: tag,
    prerelease: false,
    draft: false,
    html_url: releasePage + "/tag/" + tag,
    body: "版本说明",
    assets: [
      {
        name,
        state: "uploaded",
        size: Buffer.byteLength(payload),
        browser_download_url:
          releasePage + "/download/" + tag + "/" + encodeURIComponent(name),
        digest: "sha256:" + digest,
      },
    ],
  };
}
test("1.0 更新只认固定仓库正式版本和当前架构，拒绝缺摘要、异常来源和过期票据", async () => {
  let data = manifest(),
    time = 10;
  const load: typeof fetch = async (url, options) => {
    assert.equal(
      url,
      "https://api.github.com/repos/whastever/async-hub/releases/latest",
    );
    assert.equal(options?.method, "GET");
    assert.equal(options?.redirect, "error");
    assert.equal(options?.credentials, "omit");
    return Response.json(data);
  };
  const service = new Releases("1.9.9", "darwin", "arm64", load, () => time);
  const info = await service.check();
  assert(info.newer && info.asset?.digest === digest);
  assert.equal(
    service.get(info.ticket).url,
    data.assets[0].browser_download_url,
  );
  time += 1800000;
  assert.throws(() => service.get(info.ticket), /过期/);
  data.assets[0].browser_download_url = "https://external.example.test/app";
  await assert.rejects(service.check(), /来源/);
  data = manifest();
  data.html_url += "?from=xxx";
  await assert.rejects(service.check(), /来源/);
  data = manifest();
  data.prerelease = true;
  await assert.rejects(service.check(), /验证/);
  data = manifest();
  data.assets[0].digest = "";
  const incomplete = await service.check();
  assert.throws(() => service.get(incomplete.ticket), /摘要/);
  data = manifest("Orbit Setup 1.10.0.exe");
  assert.equal((await service.check()).asset, undefined);
  const win = new Releases("2.0.0", "win32", "x64", load);
  const result = await win.check();
  assert(
    !result.newer &&
      win.get(result.ticket).url.endsWith("Orbit%20Setup%201.10.0.exe"),
  );
  assert(
    !request.safeParse({
      op: "updateDownload",
      ticket: randomUUID(),
      url: "https://external.example.test/",
    }).success,
  );
  const missing = new Releases(
    "1.0.0",
    "darwin",
    "arm64",
    async () => new Response(null, { status: 404 }),
  );
  await assert.rejects(missing.check(), /暂无发布/);
});
test("1.0 安装包先比长度和摘要，核签后复核文件，校验过程不启动安装", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-checkpkg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asset = { ...manifest().assets[0], digest };
  const path = join(dir, asset.name);
  writeFileSync(path, payload);
  assert.deepEqual(await verifyRelease(path, asset, async () => "通过"), {
    complete: true,
    signature: "通过",
  });
  assert.equal(
    (await verifyRelease(path, asset, async () => "未通过")).signature,
    "未通过",
  );
  assert.equal(
    (
      await verifyRelease(path, asset, async () => {
        writeFileSync(path, payload + "X");
        return "通过";
      })
    ).complete,
    false,
  );
  assert.equal((await verifyRelease(path, asset)).signature, "未检查");
  writeFileSync(path, payload.replace("示", "改"));
  assert.equal((await verifyRelease(path, asset)).signature, "未检查");
  if (process.platform !== "win32") {
    writeFileSync(path, payload);
    const alias = join(dir, "alias.dmg");
    symlinkSync(path, alias);
    assert.equal((await verifyRelease(alias, asset)).complete, false);
  }
});
