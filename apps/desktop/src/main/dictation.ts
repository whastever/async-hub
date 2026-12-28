import { createRequire } from "node:module";
import {
  Problem,
  type Prefs,
  type Request,
  type VoiceResult,
  type VoicePermission,
} from "../../../../packages/protocol/src";
import { WindowsDictation } from "./windows-dictation";

type VoiceCommand = Extract<Request, { op: "dictation" }>;
export interface SpeechBridge {
  run: (
    action: VoiceCommand["action"] | "request" | "status",
    language?: Prefs["voiceLanguage"],
  ) => VoiceResult & { permission: VoicePermission };
}
const idle: VoiceResult = { state: "idle", text: "" };

/** 仅主进程按需加载当前平台的组件，缺少本机模块时不连接任何替代服务。 */
export function speechBridge(file: string): SpeechBridge {
  if (process.platform === "win32") return new WindowsDictation();
  if (process.platform === "darwin") {
    try {
      return createRequire(__filename)(file) as SpeechBridge;
    } catch {
      /* 未构建或签名校验失败时保持不可用。 */
    }
  }
  return { run: () => ({ ...idle, permission: "unavailable" }) };
}

/** 会话编号只允许所属输入框读取。失焦、关窗、断开与 55 秒采音上限都由桌面进程独立控制。 */
export class Dictation {
  private backend?: SpeechBridge;
  private current?: { id: string; started: number; heartbeat: number; stopped?: number };
  private timer?: NodeJS.Timeout;
  /** 通过延迟工厂避免未使用语音时加载系统框架。 */
  constructor(
    private readonly load: () => SpeechBridge,
    private readonly now: () => number = Date.now,
  ) {}
  /** 获取一次系统状态，不返回别的会话的识别文本。 */
  access(action: "status" | "request") {
    this.backend ??= this.load();
    return this.backend.run(action).permission;
  }
  /** 主窗口状态不可信或输入框失联时立即释放采音资源。 */
  cancel() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.current = undefined;
    this.backend?.run("cancel");
  }
  /** 超过连续时间上限后只等最后一个结果。页面无心跳时直接丢弃。 */
  check() {
    const current = this.current;
    if (!current) return;
    if (this.now() - current.heartbeat > 3500) {
      this.cancel();
      return;
    }
    if (current.stopped === undefined && this.now() - current.started >= 55000) {
      current.stopped = this.now();
      this.backend?.run("stop");
    }
  }
  /** 只接收受信主窗口的单次听写命令。结果完成后立刻释放原生会话。 */
  handle({ id, action }: VoiceCommand, prefs?: Prefs): VoiceResult {
    if (action === "start") {
      if (!prefs?.voiceInput) throw new Problem("请先在语音设置中启用按键听写");
      if (this.current) throw new Problem("已有听写进行中");
      const permission = this.access("status");
      if (!["ready", "windows"].includes(permission))
        throw new Problem("请在语音设置中检查本机听写权限");
      this.current = { id, started: this.now(), heartbeat: this.now() };
      this.timer = setInterval(() => this.check(), 400);
      this.timer.unref();
    }
    const session = this.current;
    if (!session || session.id !== id) return idle;
    if (action === "cancel") {
      this.cancel();
      return idle;
    }
    session.heartbeat = this.now();
    if (action === "stop") session.stopped ??= this.now();
    try {
      const result = this.backend!.run(action, prefs?.voiceLanguage ?? "zh-CN");
      const text = result.text.slice(0, 16000);
      const state =
        session.stopped !== undefined && this.now() - session.stopped > 3500
          ? text
            ? "done"
            : "empty"
          : result.state;
      if (!["listening", "starting", "finishing"].includes(state)) this.cancel();
      return { state, text };
    } catch {
      this.cancel();
      throw new Problem("本机识别不可用，请检查麦克风和语音包");
    }
  }
}
