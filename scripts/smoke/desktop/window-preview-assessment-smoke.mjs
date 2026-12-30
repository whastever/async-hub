import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { desktopTest } from "../../desktop-test.mjs";

// 09f 仅在这个隐藏实例中验证状态边界，不注册产品命令，不枚举系统窗口，不连接系统捕获设备。
const desktop = desktopTest();
let app;
try {
  app = await desktop.launch();
  const result = await app.evaluate(async ({ BrowserWindow }) => {
    const owned = new Set(),
      reads = new Map(),
      events = [];
    let input = 0,
      shown = false;
    /** 生成同标题、不同底色的真实测试页，禁止脚本、网络和持久化浏览分区。 */
    async function make(color) {
      const w = new BrowserWindow({
        title: "交付核验",
        show: false,
        focusable: false,
        skipTaskbar: true,
        width: 300,
        height: 180,
        frame: false,
        webPreferences: {
          backgroundThrottling: false,
          partition: "preview-assessment",
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      owned.add(w);
      w.on("show", () => (shown = true));
      w.on("focus", () => (shown = true));
      w.webContents.on("before-input-event", () => input++);
      w.webContents.on("before-mouse-event", () => input++);
      const html =
        "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none';style-src 'unsafe-inline'\"><title>交付核验</title><style>html{background:" +
        color +
        "}</style>";
      await w.loadURL(
        "data:text/html;charset=utf-8," + encodeURIComponent(html),
      );
      return w;
    }
    /** 任一断言失败均释放全部测试窗口，不回传像素内容。 */
    function requireState(ok, note) {
      if (!ok) throw new Error(note);
    }
    const report = [];
    try {
      const a = await make("#cc2200"),
        b = await make("#1166ff");
      requireState(
        a.getTitle() === b.getTitle() && a.id !== b.id,
        "未构造同名窗口",
      );
      // 测试用前台/授权/锁屏信号源，不切换操作系统焦点，不探测用户的真实授权。
      const env = { active: a, owner: 1, granted: true, locked: false };
      const monitor = new EventTarget();
      let current,
        frame,
        epoch = 0;
      /** 先断开代次再释放单张内存图，旧请求无权停止新预览。 */
      function stop(session, cause) {
        if (!session || current !== session) return false;
        current = undefined;
        epoch++;
        frame = undefined;
        session.window.removeListener("closed", session.closed);
        session.window.removeListener("blur", session.blur);
        session.contents.removeListener(
          "did-start-navigation",
          session.navigate,
        );
        session.contents.removeListener("render-process-gone", session.crash);
        monitor.removeEventListener("change", session.check);
        events.push(cause);
        return true;
      }
      /** 实例、所属轮次、进程和页面必须在取帧前后保持一致。 */
      function live(session) {
        return (
          !!session &&
          session === current &&
          epoch === session.epoch &&
          session.owner === env.owner &&
          env.granted &&
          !env.locked &&
          env.active === session.window &&
          !session.window.isDestroyed() &&
          session.window.id === session.windowId &&
          !session.contents.isDestroyed() &&
          session.contents === session.window.webContents &&
          session.contents.id === session.contentsId &&
          session.contents.getOSProcessId() === session.pid
        );
      }
      /** 模拟一次明确选择。只允许本脚本亲自创建的实例，不提供标题匹配或前台回退。 */
      function begin(w) {
        if (
          current ||
          !owned.has(w) ||
          env.locked ||
          !env.granted ||
          w !== env.active ||
          w.isDestroyed()
        )
          return;
        const wc = w.webContents;
        const session = {
          window: w,
          windowId: w.id,
          contents: wc,
          contentsId: wc.id,
          pid: wc.getOSProcessId(),
          owner: env.owner,
          epoch: ++epoch,
          closed: () => stop(session, "关闭"),
          blur: () => stop(session, "失焦"),
          navigate: () => stop(session, "导航"),
          crash: () => stop(session, "进程中断"),
          pending: false,
          // 模拟系统只通知状态可能变化，具体原因由本次授权和当前状态比较得到。
          check: () => {
            if (env.locked) stop(session, "锁屏");
            else if (!env.granted) stop(session, "撤权");
            else if (env.owner !== session.owner) stop(session, "轮次结束");
            else if (env.active !== w) stop(session, "切换");
          },
        };
        w.once("closed", session.closed);
        w.once("blur", session.blur);
        wc.once("did-start-navigation", session.navigate);
        wc.once("render-process-gone", session.crash);
        monitor.addEventListener("change", session.check);
        current = session;
        return session;
      }
      /** 读取当前测试页自身的真实像素，允许在异步完成边界模拟迟到回调。 */
      async function sample(s, pause) {
        if (!live(s)) {
          stop(s, "当前目标失效");
          return false;
        }
        if (s.pending) return false;
        s.pending = true;
        reads.set(s.window, (reads.get(s.window) ?? 0) + 1);
        let picture;
        try {
          picture = await s.contents.capturePage(undefined, {
            stayHidden: true,
          });
        } catch {
          stop(s, "捕获失败");
          return false;
        }
        if (pause) await pause();
        if (!live(s) || picture.isEmpty()) {
          stop(s, "帧已失效");
          return false;
        }
        s.pending = false;
        frame = picture;
        return true;
      }
      /** 只比较测试色块的主色通道，避免把整张图带离隔离实例。 */
      function tone() {
        const pixels = frame.resize({ width: 2, height: 2 }).toBitmap();
        return pixels[2] > pixels[0] + 60
          ? "red"
          : pixels[0] > pixels[2] + 60
            ? "blue"
            : "other";
      }
      requireState(!begin(b) && !begin({ id: a.id }), "未选择的窗口不应启动");
      env.granted = false;
      requireState(!begin(a), "缺少授权");
      env.granted = true;
      env.locked = true;
      requireState(!begin(a), "锁屏不能启动");
      env.locked = false;
      for (const why of [
        "本人停止",
        "切换",
        "失焦",
        "撤权",
        "锁屏",
        "轮次结束",
        "导航",
        "关闭",
      ]) {
        const s = begin(a);
        requireState(s && !begin(b), "窗口绑定冲突");
        requireState(
          (await sample(s)) && tone() === "red",
          "未取得指定窗口 A 的真实像素",
        );
        const ready = Promise.withResolvers(),
          gate = Promise.withResolvers();
        const late = sample(s, () => {
          ready.resolve();
          return gate.promise;
        });
        await Promise.race([
          ready.promise,
          late.then(() => requireState(false, "未到达迟到帧边界")),
        ]);
        monitor.dispatchEvent(new Event("change"));
        requireState(
          current === s && !(await sample(s)),
          "状态未变时丢帧或重复排队",
        );
        if (why === "关闭") a.destroy();
        else if (why === "失焦") a.emit("blur");
        else if (why === "导航")
          await a.loadURL(
            "data:text/html," +
              encodeURIComponent(
                "<title>交付核验</title><style>html{background:#cc2200}</style>",
              ),
          );
        else {
          if (why === "切换") env.active = b;
          if (why === "撤权") env.granted = false;
          if (why === "锁屏") env.locked = true;
          if (why === "轮次结束") env.owner++;
          if (why === "本人停止") stop(s, why);
          else monitor.dispatchEvent(new Event("change"));
        }
        requireState(
          !current && !frame && events.at(-1) === why,
          "未即时清空：" + why,
        );
        const before = reads.get(a);
        requireState(
          !(await sample(s)) &&
            !stop(s, why) &&
            reads.get(a) === before &&
            !reads.get(b),
          "旧代重放或误读同名窗口",
        );
        // 允许外部条件恢复，之后必须再次显式选择。关窗后单独选择 B 验证不可跨代覆盖。
        env.active = why === "关闭" ? b : a;
        env.locked = false;
        env.granted = true;
        monitor.dispatchEvent(new Event("change"));
        requireState(!current && !frame, "解锁或恢复授权后不应自动开始");
        let replacement;
        if (why === "关闭") {
          replacement = begin(b);
          requireState(
            (await sample(replacement)) && tone() === "blue",
            "新选择 B 预览错误",
          );
        }
        gate.resolve();
        requireState(
          !(await late) &&
            (!replacement
              ? !frame && !current
              : current === replacement && tone() === "blue"),
          "迟到图像覆盖",
        );
        report.push(why);
        if (replacement) stop(replacement, "本人停止");
      }
      // 漏失系统信号时，取帧前后再次看选定身份，仍须丢弃。
      const s = begin(b);
      const count = reads.get(b);
      env.owner++;
      requireState(
        !(await sample(s)) && !frame && !current && reads.get(b) === count,
        "身份漂移仍读取",
      );
      return {
        report,
        reads: [reads.get(a), reads.get(b)],
        input,
        shown,
        retained: !!frame || !!current,
      };
    } finally {
      for (const w of owned) if (!w.isDestroyed()) w.destroy();
    }
  });
  assert.deepEqual(result.report, [
    "本人停止",
    "切换",
    "失焦",
    "撤权",
    "锁屏",
    "轮次结束",
    "导航",
    "关闭",
  ]);
  assert.deepEqual(result.reads, [16, 1]);
  assert.equal(result.input, 0);
  assert.equal(result.shown, false);
  assert.equal(result.retained, false);
  console.log(
    "✓ 09f 隐藏同名窗口实际取帧 A×16，明确改选 B×1，8 种停止与迟到帧隔离；焦点、撤权和锁屏为模拟信号，无系统输入",
  );
} finally {
  await app?.close().catch(() => {});
  rmSync(desktop.profile, { recursive: true, force: true });
}
