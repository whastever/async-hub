import assert from "node:assert/strict";
import test from "node:test";
import { normalizeFonts } from "../../apps/desktop/src/main/system/local-fonts";
import { describeAction } from "../../apps/desktop/src/main/app/recent";
import { request } from "../../packages/protocol/src";

test("本机字体按族名去重，保留中文名称，过滤路径和非法内容", () => {
  const list = normalizeFonts([
    { family: "  PingFang SC  ", label: "苹方-简", file: "/private/font.ttc" },
    { family: "pingfang sc", label: "另一种字重" },
    { family: "M+ 1p", label: "" },
    { family: "Source Han Sans (CN)", label: "思源黑体 CN" },
    { family: 'A"; color: red' },
    { family: "file:///font.otf" },
    { family: "/usr/fonts/file.ttf" },
    null,
  ]);
  assert.equal(list.length, 3);
  assert.deepEqual(
    list.find((x) => x.family === "PingFang SC"),
    {
      family: "PingFang SC",
      label: "苹方-简",
    },
  );
  assert.deepEqual(
    list.find((x) => x.family === "M+ 1p"),
    {
      family: "M+ 1p",
      label: "M+ 1p",
    },
  );
  assert.deepEqual(normalizeFonts(undefined), []);
});

test("字体清单请求不携带搜索词或路径，不写入近期操作", () => {
  const cmd = request.parse({ op: "localFonts" });
  assert.equal(request.safeParse({ ...cmd, path: "/tmp" }).success, false);
  assert.equal(request.safeParse({ ...cmd, query: "宋体" }).success, false);
  assert.equal(describeAction(cmd, [], false), undefined);
  assert.equal(describeAction(cmd, undefined, true), undefined);
});
