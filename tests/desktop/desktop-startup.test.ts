import test from "node:test";
import assert from "node:assert/strict";
import { Releases } from "../../apps/desktop/src/main/app/updates";
import { displayLocale, desktopLabels } from "../../apps/desktop/src/desktop-language";
import { releasePage, draftChoices } from "../../packages/protocol/src";

test("启动与更新：语言选项、区域回退及界面词表", () => {
  assert.equal(displayLocale(undefined, "en-GB"), "zh-CN");
  assert.equal(displayLocale("跟随系统", "zh-Hant-HK"), "zh-TW");
  assert.equal(displayLocale("跟随系统", "en-GB"), "en");
  assert.equal(displayLocale("跟随系统", "xx"), "zh-CN");
  const all = draftChoices.language.slice(1).map((name) => displayLocale(name, "en"));
  assert.equal(new Set(all).size, 11);
  for (const locale of all) {
    const t = desktopLabels(locale);
    assert(t("设置"));
    assert(t("界面显示语言"));
    assert.equal(t("外部动态文本"), "外部动态文本");
  }
  assert.equal(desktopLabels("en")("键盘快捷键"), "Shortcuts");
  assert.equal(desktopLabels("de")("工作台"), "Übersicht");
});
test("启动与更新：严格校验测试发布和票据，数字排序，稳定版不降级，切换后不能使用前一通道票据", async () => {
  /** 测试用公开预发布清单，不发送网络请求。 */
  function entry(v: string) {
    const name = "Orbit-" + v + "-arm64.dmg";
    const tag_name = "v" + v;
    return {
      tag_name,
      draft: false,
      prerelease: true,
      html_url: releasePage + "/tag/" + tag_name,
      assets: [
        {
          name,
          state: "uploaded",
          size: 1234,
          digest: "sha256:" + "a".repeat(64),
          browser_download_url: releasePage + "/download/" + tag_name + "/" + name,
        },
      ],
    };
  }
  let items = [
    entry("1.5.0-beta.2"),
    entry("1.5.0-beta.12"),
    { ...entry("4.5.0-rc.1"), draft: true },
    { ...entry("5.0.0"), prerelease: false },
    entry("1.5.0-test.2"),
  ];
  const read: typeof fetch = async (url, opts) => {
    assert.equal(url, "https://api.github.com/repos/whastever/async-hub/releases?per_page=30");
    assert.equal(opts?.redirect, "error");
    assert.equal(opts?.credentials, "omit");
    return Response.json(items);
  };
  const service = new Releases("1.4.0", "darwin", "arm64", read);
  const first = await service.check(true);
  assert.equal(first.version, "1.5.0-beta.12");
  assert(first.newer);
  assert.equal(service.get(first.ticket, true).asset.name, items[1].assets[0].name);
  assert.throws(() => service.get(first.ticket), /过期/);
  assert(!(await new Releases("1.5.0", "darwin", "arm64", read).check(true)).newer);
  items.push(entry("1.5.0-rc.1"));
  assert.equal((await service.check(true)).version, "1.5.0-rc.1");
  items = [{ ...entry("1.6.0-rc.1"), html_url: "https://example.invalid/" }];
  await assert.rejects(service.check(true), /来源/);
  items = [];
  await assert.rejects(service.check(true), /暂无|没有/);
});
