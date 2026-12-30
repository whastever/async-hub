import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { releasePage, request } from "../../packages/protocol/src";
import { Releases } from "../../apps/desktop/src/main/app/updates";
import { ReleaseWatch } from "../../apps/desktop/src/main/app/release-watch";

const daily = 24 * 60 * 60 * 1000;

/** 仅模拟线上清单响应，其余走真实调度文件、共享检查器与主进程票据。 */
function reply(beta = false) {
  const name = "Orbit-2.1.0" + (beta ? "-beta.2" : "") + "-arm64.dmg";
  const tag_name = beta ? "v2.1.0-beta.2" : "v2.1.0";
  const item = {
    tag_name,
    draft: false,
    prerelease: beta,
    body: "只留在内存里的说明",
    html_url: releasePage + "/tag/" + tag_name,
    assets: [
      {
        state: "uploaded",
        name,
        size: 8,
        browser_download_url:
          releasePage + "/download/" + tag_name + "/" + name,
        digest: "sha256:" + "c".repeat(64),
      },
    ],
  };
  return Response.json(beta ? [item] : item);
}

/** 时钟推进与回执顺序完全可控，避免清单访问外部站点。 */
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orbit-release-schedule-")),
    file = join(root, "release-watch.json");
  const state = {
    at: Date.now(),
    checks: 0,
    busy: undefined as string | undefined,
    fetch: (async (url) =>
      reply(String(url).includes("per_page"))) as typeof fetch,
    idle: async (): Promise<string | undefined> => state.busy,
  };
  const watchers: ReleaseWatch[] = [];
  t.after(() => {
    for (const w of watchers) w.stop();
    rmSync(root, { recursive: true, force: true });
  });
  /** 模拟退出后从相同数据目录重新启动。 */
  function start(current = "1.0.0", isolated = false) {
    const releases = new Releases(
      current,
      "darwin",
      "arm64",
      (url, options) => {
        state.checks++;
        assert.equal(options?.redirect, "error");
        assert.equal(options?.credentials, "omit");
        return state.fetch(url, options);
      },
      () => state.at,
    );
    const watch = new ReleaseWatch(
      file,
      current,
      releases,
      () => state.idle(),
      () => {},
      isolated,
      () => state.at,
    );
    watchers.push(watch);
    watch.connect(false, false);
    return { watch, releases };
  }
  return { state, start, file };
}

test("定期更新 · 默认断网、立即检查、完成后排期、跨重启和多次唤醒只补一次、关闭持久生效", async (t) => {
  const { state, start, file } = setup(t);
  const { watch } = start();
  assert.equal(await watch.due(), undefined);
  assert.equal(state.checks, 0);
  assert.equal(existsSync(file), false);
  watch.enable(true);
  await Promise.all([watch.due(), watch.due(), watch.due()]);
  assert.equal(state.checks, 1);
  assert.equal(watch.view().last?.version, "2.1.0");
  assert.equal(watch.view().next, state.at + daily);
  assert.doesNotMatch(
    readFileSync(file, "utf8"),
    /票据|说明|ticket|download|http|digest/,
  );
  watch.stop();
  const second = start().watch;
  state.at += daily - 1;
  await second.due();
  assert.equal(state.checks, 1);
  state.at += daily * 5;
  await Promise.all([second.due(), second.due()]);
  assert.equal(state.checks, 2);
  second.enable(false);
  second.stop();
  state.at += daily * 2;
  await start().watch.due();
  assert.equal(state.checks, 2);
});

test("定期更新 · 忙碌顺延，迟到的空闲回执不能越过关闭或切换通道", async (t) => {
  const { state, start } = setup(t);
  const { watch } = start();
  watch.connect(false, true);
  watch.enable(true);
  state.busy = "任务运行中";
  await watch.due();
  assert.equal(watch.view().waiting, state.busy);
  assert.equal(state.checks, 0);
  let ready!: () => void;
  state.idle = () =>
    new Promise((resolve) => {
      ready = () => resolve(undefined);
    });
  const job = watch.due();
  watch.enable(false);
  ready();
  await job;
  assert.equal(state.checks, 0);
  watch.enable(true);
  const prior = watch.due();
  watch.connect(true, false);
  ready();
  await prior;
  assert.equal(state.checks, 0);
  await watch.due();
  assert.equal(watch.view().last?.version, "2.1.0-beta.2");
});

test("定期更新 · 手动检查和到期检查合并，检查失败清空旧票据且无错误正文", async (t) => {
  const { state, start } = setup(t);
  const { watch, releases } = start();
  watch.enable(true);
  const due = watch.due(),
    a = watch.manual(),
    b = watch.manual();
  assert.strictEqual(a, b);
  const info = await a;
  await due;
  assert.equal(state.checks, 1);
  assert.ok(releases.get(info.ticket));
  assert.equal(watch.view().last?.automatic, false);
  state.fetch = async () => {
    throw Error("敏感错误内容");
  };
  await assert.rejects(watch.manual(), /网络/);
  assert.throws(() => releases.get(info.ticket), /过期/);
  assert.doesNotMatch(JSON.stringify(watch.view()), /敏感/);
  await watch.due();
  assert.equal(state.checks, 2);
  state.at += daily;
  state.fetch = async () => new Response(null, { status: 429 });
  await watch.due();
  assert.match(watch.view().last?.issue ?? "", /限制/);
  state.at += daily;
  state.fetch = async () => new Response("<html>");
  await watch.due();
  assert.match(watch.view().last?.issue ?? "", /清单格式/);
});

test("定期更新 · 退出中断保留最早下次时间，已撤销的回执不会改写新开关或原通道", async (t) => {
  const { state, start } = setup(t);
  const { watch } = start();
  let resolve!: (v: Response) => void, signal: AbortSignal | undefined;
  state.fetch = (_, options) =>
    new Promise((done) => {
      signal = options?.signal ?? undefined;
      resolve = done;
    });
  watch.enable(true);
  const first = watch.due();
  assert.ok(signal && !signal.aborted);
  watch.enable(false);
  assert.ok(signal.aborted);
  resolve(reply());
  await first;
  assert.equal(watch.view().last, undefined);
  watch.enable(true);
  const next = watch.due();
  watch.stop();
  resolve(reply());
  await next;
  const second = start();
  assert.match(second.watch.view().last?.issue ?? "", /中断/);
  await second.watch.due();
  assert.equal(state.checks, 2);
  state.fetch = async () => reply();
  const read = await second.watch.manual();
  second.watch.connect(true, false);
  second.watch.connect(false, false);
  assert.throws(() => second.releases.get(read.ticket), /过期/);
  assert.equal(second.watch.view().last, undefined);
});

test("定期更新 · 损坏配置、隔离开发、配置被换和非法命令均不得触发联网", async (t) => {
  const { state, start, file } = setup(t);
  const { watch } = start();
  watch.enable(true);
  watch.stop();
  const isolated = start("1.0.0", true);
  assert.throws(() => isolated.watch.enable(true), /独立开发/);
  await isolated.watch.due();
  writeFileSync(file, '{"enabled":true}');
  const bad = start();
  await bad.watch.due();
  assert.equal(bad.watch.view().enabled, false);
  assert.match(bad.watch.view().unavailable ?? "", /无法验证/);
  rmSync(file);
  const locked = start().watch;
  const target = file + ".other";
  writeFileSync(target, "保留");
  symlinkSync(target, file);
  assert.throws(() => locked.enable(true), /未保存/);
  assert.equal(readFileSync(target, "utf8"), "保留");
  assert.equal(state.checks, 0);
  for (const data of [
    { url: "https://example.org" },
    { interval: 1 },
    { action: "install" },
    { enabled: 1 },
  ]) {
    assert.equal(
      request.safeParse({ op: "updateSchedule", ...data }).success,
      false,
    );
  }
  assert.equal(request.safeParse({ op: "updateInstall" }).success, false);
});
