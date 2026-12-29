import type { WebContents } from "electron";
import {
  browserCommands,
  desktopCombo,
  systemActions,
  shortcutDefaults,
  Problem,
  type BrowserKey,
  type DesktopKeys,
  type Prefs,
} from "../../../../packages/protocol/src";

type Registrar = {
  register: (key: string, action: () => void) => boolean;
  unregister: (key: string) => void;
};
let browser: DesktopKeys = {};
/** 独立浏览宿主只消费已绑定且有可用动作的命令，不改写网页中的普通输入。 */
export function attachBrowserKeys(
  contents: WebContents,
  run: (action: BrowserKey) => Promise<boolean>,
) {
  contents.on("before-input-event", (e, input) => {
    if (input.type !== "keyDown" || input.isAutoRepeat || input.isComposing) return;
    const key = desktopCombo({
      code: input.code,
      ctrlKey: input.control,
      metaKey: input.meta,
      altKey: input.alt,
      shiftKey: input.shift,
    });
    const name =
      key &&
      (Object.keys(browserCommands) as (keyof typeof browserCommands)[]).find(
        (n) => browser[n] === key,
      );
    if (!name) return;
    e.preventDefault();
    void run(browserCommands[name]).catch(() => {});
  });
}
/** 失效的宿主不能继续占用系统按键。关闭对应功能时注销，重启按保存的开关回读。 */
export function activeSystemKeys(prefs: Prefs) {
  const enabled = new Map<string, string>();
  for (const name of systemActions) {
    const key = prefs.desktopKeys?.[name];
    if (!key) continue;
    if (name.includes("全局") && name !== "桌面全局唤起") {
      if (
        !prefs.voiceInput ||
        (name === "全局听写" && prefs.appliedPreferences?.inAppKey !== "使用全局快捷键")
      )
        continue;
    } else if (name !== "桌面全局唤起") {
      if (!prefs.snapshotEnabled) continue;
      if (name === "发送到智能伙伴" && (!prefs.miniPet || prefs.miniPet === "none")) continue;
      if (
        (name === "发送到当前聊天" || name === "发送到新聊天") &&
        prefs.appliedPreferences?.snapshotMode !== "自定义"
      )
        continue;
    }
    enabled.set(key.replace("Mod+", "CommandOrControl+").replace("Enter", "Return"), name);
  }
  return enabled;
}
/** 先申请新增按键，提交成功后再释放旧映射；注册或写库失败时整组回滚。 */
export class DesktopCommands {
  private keys = new Map<string, string>();
  private writing = false;
  private hold = false;
  private timer?: NodeJS.Timeout;
  error = "";
  constructor(
    private native: Registrar,
    private fire: (name: string, hold: boolean) => void,
    private pair: (key: string) => boolean | undefined,
  ) {}
  /** 判断变更是否和应用快捷键或全局搜索冲突。 */
  check(prefs: Prefs, search: string) {
    const used = [
      ...Object.values(prefs.bindings ?? shortcutDefaults),
      search.replace("CommandOrControl+", "Mod+"),
    ];
    if (Object.values(prefs.desktopKeys ?? {}).some((v) => v && used.includes(v)))
      throw new Problem("快捷键与窗口命令或系统唤起冲突，请先解绑。");
  }
  /** 批量互换不重复申请原按键。双修饰键仅按授权状态检查指定键，不监听任意输入。 */
  async install<T>(prefs: Prefs, save?: () => Promise<T>) {
    if (this.writing) {
      if (save) throw new Problem("请等待前一次注册完成");
      return;
    }
    this.writing = true;
    const added: string[] = [];
    const next = activeSystemKeys(prefs);
    try {
      const pairs = [...next.keys()].filter((k) => k.startsWith("左右 "));
      for (const key of pairs)
        if (this.pair(key) === undefined)
          throw new Problem("当前平台不支持双修饰键，或尚未授权输入监控。");
      for (const key of next.keys())
        if (!this.keys.has(key) && !pairs.includes(key)) {
          if (!this.native.register(key, () => this.dispatch(key)))
            throw new Problem("系统快捷键冲突或注册失败，请换键。");
          added.push(key);
        }
      const result = await save?.();
      for (const key of this.keys.keys())
        if (!next.has(key) && !key.startsWith("左右 ")) this.native.unregister(key);
      this.keys = next;
      this.hold = prefs.appliedPreferences?.dictationMode === "按住说话";
      this.error = "";
      browser = prefs.desktopKeys ?? {};
      clearInterval(this.timer);
      const down = new Set<string>(pairs.filter((key) => this.pair(key)));
      if (pairs.length) {
        this.timer = setInterval(() => {
          for (const key of pairs) {
            if (!this.pair(key)) down.delete(key);
            else if (!down.has(key)) {
              down.add(key);
              this.dispatch(key);
            }
          }
        }, 70);
        this.timer.unref();
      }
      return result;
    } catch (e) {
      for (const key of added) this.native.unregister(key);
      this.error = e instanceof Problem ? e.message : "快捷键应用失败，请检查系统权限并重试。";
      if (save) throw new Problem(this.error);
    } finally {
      this.writing = false;
    }
  }
  /** 在注册回调触发时读取最新目标，避免互换后仍指向旧命令。 */
  private dispatch(key: string) {
    const name = this.keys.get(key);
    if (name && !this.writing) this.fire(name, this.hold);
  }
  /** 应用退出和引擎断开时及时释放热键。 */
  close() {
    clearInterval(this.timer);
    for (const key of this.keys.keys()) if (!key.startsWith("左右 ")) this.native.unregister(key);
    this.keys.clear();
    browser = {};
  }
}
