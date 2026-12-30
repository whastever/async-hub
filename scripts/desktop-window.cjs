/** 仅在隔离的 Electron 测试进程内接管原生窗口，保留页面的键盘、点击和渲染。 */
function installTestWindows(electron, mode = process.env.HUB_TEST_WINDOW) {
  const { app, dialog } = electron;
  if (!app.commandLine.getSwitchValue("user-data-dir"))
    throw Error("桌面测试必须指定独立的用户目录");
  // 仅测试预加载器为开发构建提供临时 appData，真实入口没有可注入的数据根开关。
  const root = process.env.HUB_TEST_APP_DATA;
  if (root) {
    if (root !== app.commandLine.getSwitchValue("user-data-dir"))
      throw Error("开发测试与临时用户目录不匹配");
    app.setPath("appData", root);
    // Electron 会提前创建 --user-data-dir。只用该开关保护引导过程，接着按真实开发入口首次建库。
    app.commandLine.removeSwitch("user-data-dir");
    process.argv = process.argv.filter(arg => arg !== "--user-data-dir=" + root);
  }
  const mac = process.platform === "darwin";
  if (mac) app.setActivationPolicy("accessory");
  // 设置回归只检查当前隔离进程内的注册与释放，避免占用宿主的真实快捷键。
  if(process.env.HUB_TEST_SHORTCUTS==="isolated"){
    const keys=new Map();
    Object.defineProperties(electron.globalShortcut,{
      register:{value:(key,listener)=>{if(keys.has(key))return false;keys.set(key,listener);return true}},
      isRegistered:{value:key=>keys.has(key)},
      unregister:{value:key=>keys.delete(key)},
      unregisterAll:{value:()=>keys.clear()}
    });
    if(mac&&app.dock)Object.defineProperty(app.dock,"setIcon",{value:()=>{}});
  }

  /** 未设置替身的原生确认框只走显式取消项，避免意外确认外部操作。 */
  function cancel(options) {
    if (!Number.isInteger(options.cancelId))
      throw Error("桌面测试遇到未指定取消项的原生对话框");
    return options.cancelId;
  }
  dialog.showMessageBoxSync = (parent, options = parent) => cancel(options);
  dialog.showMessageBox = async (parent, options = parent) => ({
    response: cancel(options),
    checkboxChecked: false,
  });
  // 引擎致命错误仍须让测试失败，不能留下等待用户点击的系统弹窗。
  dialog.showErrorBox = (title) => {
    console.error("桌面测试遇到原生错误提示", title);
    app.exit(1);
  };

  app.on("browser-window-created", (_event, win) => {
    win.webContents.setBackgroundThrottling(false);
    win.setIgnoreMouseEvents(true);
    win.setFocusable?.(false);
    if (!mac) win.setSkipTaskbar(true);

    // 原生 show 自带聚焦。只保留不激活窗口的显示方法，覆盖托盘重开和二次启动。
    const preview = mode === "secondary" && win.isFocusable?.() === false;
    const showInactive = win.showInactive.bind(win);
    /** 忽略测试进程对系统焦点或前台显示的请求。 */
    function ignore() {}
    const show = preview ? showPreview : ignore;
    Object.defineProperties(win, {
      show: { value: show },
      showInactive: { value: show },
      focus: { value: ignore },
      restore: { value: show },
    });
    if (!preview) return;

    const { screen } = electron;
    /** 排除主屏、镜像屏以及容纳不下当前测试尺寸的副屏。 */
    function secondaryArea(bounds) {
      const primary = screen.getPrimaryDisplay();
      const p = primary.bounds;
      return screen
        .getAllDisplays()
        .find(
          ({ id, bounds: b, workArea: area }) =>
            id !== primary.id &&
            (b.x >= p.x + p.width ||
              b.y >= p.y + p.height ||
              b.x + b.width <= p.x ||
              b.y + b.height <= p.y) &&
            area.width >= bounds.width &&
            area.height >= bounds.height,
        )?.workArea;
    }
    /** 系统可能修正请求的坐标。只有最终边界完全位于副屏时才允许显示。 */
    function onSecondary() {
      const b = win.getBounds();
      const area = secondaryArea(b);
      return (
        area &&
        b.x >= area.x &&
        b.y >= area.y &&
        b.x + b.width <= area.x + area.width &&
        b.y + b.height <= area.y + area.height
      );
    }
    /** 预览只供观察，屏幕条件不满足时退回隐藏运行。 */
    function showPreview() {
      const bounds = win.getBounds();
      const area = secondaryArea(bounds);
      if (area && !win.isVisible()) {
        win.setPosition(
          area.x + Math.floor((area.width - bounds.width) / 2),
          area.y + Math.floor((area.height - bounds.height) / 2),
        );
        if (onSecondary()) showInactive();
      }
      hideIfOutside();
    }
    /** 副屏拔出、主屏切换或窗口变大时，禁止预览溢出到主屏。 */
    function hideIfOutside() {
      if (win.isVisible() && !onSecondary()) win.hide();
    }
    win.on("move", hideIfOutside);
    win.on("resize", hideIfOutside);
    const changes = [
      "display-added",
      "display-removed",
      "display-metrics-changed",
    ];
    for (const event of changes) screen.on(event, hideIfOutside);
    win.once("closed", () => {
      for (const event of changes) screen.off(event, hideIfOutside);
    });
  });
}

// 本地构建用 -r 在应用启动前安装。安装包由测试驱动在登录静默启动后注入同一函数。
if (process.type === "browser") installTestWindows(require("electron"));
module.exports = installTestWindows;
