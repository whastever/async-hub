import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";

// 直接加载测试进程使用的脚本，单测不启动 Electron，也不操作真实显示器。
const installTestWindows = createRequire(import.meta.url)(
  "../../scripts/desktop-window.cjs",
);

/** 用逻辑坐标模拟主屏及位于左侧、留有菜单栏的副屏。 */
function display(id: number, x: number, width = 1600) {
  return {
    id,
    bounds: { x, y: 0, width, height: 1000 },
    workArea: { x, y: 20, width, height: 980 },
  };
}

/** 记录原生窗口请求，任何直接抢焦点的调用都会导致单测失败。 */
function fixture(mode: string, displays = [display(1, 0), display(2, -1600)]) {
  const app = Object.assign(new EventEmitter(), {
    commandLine: { getSwitchValue: () => "/tmp/hub-desktop-test" },
    setActivationPolicy: (policy: string) => assert.equal(policy, "accessory"),
  });
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => displays[0],
    getAllDisplays: () => displays,
  });
  const dialog = {} as Pick<
    Electron.Dialog,
    "showMessageBoxSync" | "showMessageBox"
  >;
  installTestWindows({ app, screen, dialog }, mode);

  /** 每次重开均创建新窗口，断言各自的监听和显示策略。 */
  function open() {
    const bounds = { x: 10, y: 10, width: 1200, height: 800 };
    const win = Object.assign(new EventEmitter(), {
      visible: false,
      focusable: true,
      mouseIgnored: false,
      webContents: {
        setBackgroundThrottling: (value: boolean) => assert.equal(value, false),
      },
      setSkipTaskbar: (value: boolean) => assert.equal(value, true),
      setFocusable: (value: boolean) => (win.focusable = value),
      isFocusable: (): boolean => win.focusable,
      setIgnoreMouseEvents: (value: boolean) => (win.mouseIgnored = value),
      getBounds: () => bounds,
      setPosition: (x: number, y: number) => Object.assign(bounds, { x, y }),
      isVisible: (): boolean => win.visible,
      hide: () => (win.visible = false),
      showInactive: () => (win.visible = true),
      focus: () => assert.fail("不得聚焦"),
      show: () => assert.fail("不得激活窗口"),
      restore: () => assert.fail("不得恢复到前台"),
    });
    app.emit("browser-window-created", {}, win);
    return win;
  }
  return { open, displays, screen, dialog };
}

test("桌面测试默认隐藏，首次显示、重复唤起和重开均不占用鼠标或焦点", () => {
  for (const mode of ["", "invalid"]) {
    const { open } = fixture(mode);
    for (const win of [open(), open()]) {
      win.show();
      win.focus();
      win.restore();
      win.showInactive();
      assert.equal(win.visible, false);
      assert.equal(win.focusable, false);
      assert.equal(win.mouseIgnored, true);
      win.emit("closed");
    }
  }
});

test("桌面测试仅在副屏预览，拔屏或窗口越界后隐藏，关窗移除监听", () => {
  const { open, displays, screen } = fixture("secondary");
  const win = open();
  win.show();
  win.focus();
  assert.equal(win.visible, true);
  assert.equal(win.focusable, false);
  assert.equal(win.mouseIgnored, true);
  assert.deepEqual(win.getBounds(), {
    x: -1400,
    y: 110,
    width: 1200,
    height: 800,
  });
  win.getBounds().width = 1500;
  win.emit("resize");
  assert.equal(win.visible, false);
  win.show();
  assert.equal(win.visible, true);
  displays.pop();
  screen.emit("display-removed");
  win.show();
  assert.equal(win.visible, false);
  win.emit("closed");
  assert.deepEqual(screen.eventNames(), []);
});

test("桌面测试拒绝在单屏、镜像屏、过小副屏和系统改回主屏时显示", () => {
  const primary = display(1, 0);
  for (const displays of [
    [primary],
    [primary, display(2, 0)],
    [primary, display(2, 1600, 900)],
  ]) {
    const win = fixture("secondary", displays).open();
    win.show();
    assert.equal(win.visible, false);
  }
  const win = fixture("secondary").open();
  win.setPosition = () => win.getBounds();
  win.show();
  assert.equal(win.visible, false);
});

test("桌面测试缺少隔离目录时拒绝接管，原生确认框仅返回显式取消项", async () => {
  assert.throws(
    () =>
      installTestWindows({
        app: { commandLine: { getSwitchValue: () => "" } },
      }),
    /独立的用户目录/,
  );
  const { dialog } = fixture("");
  const close = {
    message: "关闭到托盘",
    buttons: ["关闭", "取消"],
    cancelId: 1,
  };
  assert.equal(dialog.showMessageBoxSync(close), 1);
  const submit = { message: "提交", buttons: ["取消", "确认"], cancelId: 0 };
  assert.equal((await dialog.showMessageBox(submit)).response, 0);
  assert.throws(
    () => dialog.showMessageBoxSync({ message: "未指定" }),
    /取消项/,
  );
});
