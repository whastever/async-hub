import assert from "node:assert/strict";
import test from "node:test";
import { desktopCombo, desktopKeyIssue, type Prefs } from "../../packages/protocol/src";
import { desktopEffectPreferences } from "../../packages/protocol/src/settings/desktop-effects";
import { delivery } from "../../apps/engine/src/settings/desktop-events";
import { externalModifier } from "../../apps/desktop/src/renderer/app/desktop-commands";
import { DesktopCommands, activeSystemKeys } from "../../apps/desktop/src/main/app/desktop-commands";
import { Frontmost } from "../../apps/desktop/src/main/system/frontmost";
import { Dictation } from "../../apps/desktop/src/main/voice/dictation";

/** 按真实命令所需字段准备最小开关集。 */
function prefs(values: Partial<Prefs>): Prefs {
  return values as Prefs;
}

test("桌面设置：等待回答、待处理和伙伴通知合并策略，忽略未启用预设", () => {
  const p = prefs({ alerts: true, miniPet: "sprout", preferenceDrafts: { answerNotice: "始终" } });
  assert.equal(delivery(p, "answer"), "never");
  p.appliedPreferences = { answerNotice: "仅在后台", petNotice: "仅在后台", pendingNotice: "始终" };
  assert.equal(delivery(p, "answer"), "always");
  assert.equal(delivery(p, "approval"), "always");
  assert.equal(delivery(p, "complete"), "background");
  assert.equal(delivery(p, "failure"), "never");
  p.miniPet = "none";
  assert.equal(delivery(p, "answer"), "background");
  assert.equal(delivery(p, "approval"), "never");
  p.alerts = false;
  assert.equal(delivery(p, "answer"), "never");
});
test("桌面设置：系统快捷键随功能开关注册，互换后读新目标，保存失败、系统冲突与未授权不替换已生效映射", async () => {
  const active = new Map<string, () => void>(),
    fired: string[] = [];
  const host = new DesktopCommands(
    {
      register: (key, fn) => {
        if (active.has(key) || key.endsWith("+J")) return false;
        active.set(key, fn);
        return true;
      },
      unregister: (key) => active.delete(key),
    },
    (name) => fired.push(name),
    () => undefined,
  );
  const p = prefs({
    desktopKeys: {
      桌面全局唤起: "Mod+Alt+A",
      全局听写: "Mod+Alt+B",
      发送到智能伙伴: "Mod+Alt+C",
      发送到当前聊天: "Mod+Alt+D",
      发送到新聊天: "Mod+Alt+E",
      系统级捕获快捷键: "Mod+Alt+F",
    },
  });
  assert.deepEqual([...activeSystemKeys(p).values()], ["桌面全局唤起"]);
  p.snapshotEnabled = p.voiceInput = true;
  p.miniPet = "sprout";
  assert.deepEqual(
    [...activeSystemKeys(p).values()],
    ["桌面全局唤起", "系统级捕获快捷键", "发送到智能伙伴"],
  );
  p.appliedPreferences = { snapshotMode: "自定义", inAppKey: "使用全局快捷键" };
  await host.install(p, async () => true);
  assert.equal(active.size, 6);
  const d = "CommandOrControl+Alt+D";
  active.get(d)!();
  await host.install(
    {
      ...p,
      desktopKeys: { ...p.desktopKeys, 发送到当前聊天: "Mod+Alt+E", 发送到新聊天: "Mod+Alt+D" },
    },
    async () => true,
  );
  active.get(d)!();
  assert.deepEqual(fired, ["发送到当前聊天", "发送到新聊天"]);
  await assert.rejects(
    host.install({ ...p, desktopKeys: { 系统级捕获快捷键: "左右 Shift" } }, async () => true),
    /双修饰键/,
  );
  await assert.rejects(
    host.install(
      { ...p, desktopKeys: { 桌面全局唤起: "Mod+Alt+G", 系统级捕获快捷键: "Mod+Alt+J" } },
      async () => true,
    ),
    /冲突/,
  );
  await assert.rejects(
    host.install({ ...p, desktopKeys: { 桌面全局唤起: "Mod+Alt+G" } }, async () => {
      throw Error("拒绝保存");
    }),
  );
  assert.equal(active.size, 6);
  assert(!active.has("CommandOrControl+Alt+G"));
  active.get(d)!();
  assert.equal(fired.at(-1), "发送到新聊天");
  assert.throws(() => host.check(p, "CommandOrControl+Alt+F"), /冲突/);
  await host.install(prefs({ ...p, snapshotEnabled: false, voiceInput: false }));
  assert.equal(active.size, 1);
  host.close();
  assert.equal(active.size, 0);
});
test("桌面设置：快捷键、修饰键点击和语音词典校验", () => {
  const ctrl = { metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
  assert.equal(desktopCombo({ ...ctrl, code: "Digit8" }), "Mod+8");
  assert.equal(desktopCombo({ ...ctrl, metaKey: true, code: "KeyK" }), "");
  assert.equal(desktopCombo({ ...ctrl, shiftKey: true, code: "Enter" }), "Mod+Shift+Enter");
  assert.equal(externalModifier(ctrl, "⌘ / Ctrl + 单击"), true);
  assert.equal(externalModifier({ ...ctrl, shiftKey: true }, "⌘ / Ctrl + 单击"), false);
  assert.equal(externalModifier({ ...ctrl, shiftKey: true }, "⇧⌘ / Ctrl + Shift + 单击"), true);
  assert.equal(externalModifier({ ...ctrl, ctrlKey: false, altKey: true }, "⌥ / Alt + 单击"), true);
  assert(desktopKeyIssue("发送消息", "Alt+Enter"));
  assert(desktopKeyIssue("全局听写", "左右 Shift"));
  assert(!desktopKeyIssue("发送到当前聊天", "左右 Shift"));
  assert(
    !desktopEffectPreferences.desktopKeys.safeParse({
      发送消息: "Shift+Enter",
      插入换行: "Shift+Enter",
    }).success,
  );
  assert(!desktopEffectPreferences.desktopKeys.safeParse({ 未知操作: "Mod+G" }).success);
  assert(
    !desktopEffectPreferences.voiceWords.safeParse([
      { text: "Ｏrbit", source: "a" },
      { text: "orbit", source: "b" },
    ]).success,
  );
});
test("桌面设置：麦克风、词典和降低音量交给原生识别，文件重转使用内存样本并释放资源", async () => {
  const actions: string[] = [],
    sent: string[] = [],
    levels: string[] = [];
  const host = new Dictation(() => ({
    run: (op, _lang, args) => {
      actions.push(op);
      if (args) sent.push(args);
      return { permission: "ready", state: op === "read" ? "done" : "listening", text: "本机文本" };
    },
    inputs: () => ["输入设备"],
    file: (lang, args, data) => {
      assert.equal(lang, "zh-CN");
      assert.equal(data.length, 4);
      sent.push(args);
    },
    wave: (op) => {
      levels.push(op);
      return op === "stop" ? 0 : 0.8;
    },
  }));
  const p = prefs({
    voiceInput: true,
    voiceWords: [{ text: "Orbit", source: "本机编辑" }],
    audioInputLabel: "输入设备",
    appliedPreferences: { duck: true },
  });
  assert.deepEqual(host.inputs(), ["输入设备"]);
  host.handle({ op: "dictation", action: "start", id: "sample" }, p);
  await assert.rejects(host.transcribe("other", new Uint8Array(4), p));
  host.cancel();
  await assert.rejects(host.transcribe("file", new Uint8Array(3), p), /55/);
  assert.equal(await host.transcribe("file", new Uint8Array(4), p), "本机文本");
  assert.deepEqual(JSON.parse(sent[0]), { device: "输入设备", words: ["Orbit"], duck: true });
  assert.equal(sent[0], sent[1]);
  assert.equal(actions.at(-1), "cancel");
  host.wave("start");
  assert.equal(host.wave("read"), 0.8);
  host.wave("stop");
  assert.deepEqual(levels, ["start", "read", "stop"]);
});
test("桌面设置：应用引用须逐次授权，仅触发一次，撤回和拒绝不读取", async () => {
  const host = new Frontmost();
  let calls = 0;
  /** 只提供静态应用信息，不连接真实系统或读取窗口。 */
  function sample() {
    calls++;
    return { name: "Sample", bundle: "org.example.Sample" };
  }
  assert.equal(host.consume(sample), false);
  assert.equal(await host.arm("reject", async () => false), "");
  assert.equal(calls, 0);
  const closed = host.arm("close", async () => true);
  host.cancel("close");
  assert.equal(await closed, "");
  assert.equal(host.consume(sample), false);
  const pending = host.arm("ready", async () => true);
  await Promise.resolve();
  assert(host.consume(sample));
  assert.equal(await pending, "当前应用 · Sample (org.example.Sample)");
  assert.equal(host.consume(sample), false);
  assert.equal(calls, 1);
  const invalid = host.arm("bad", async () => true);
  await Promise.resolve();
  assert(host.consume(() => ({ name: "App", bundle: "x\n" })));
  assert.equal(await invalid, "");
});
