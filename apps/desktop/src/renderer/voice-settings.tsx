import { orbitText } from "./snapshot-text";
import { playTone } from "./sound-settings";
import { VoiceChoice, RecentRecordings } from "./voice-library";
import { createPortal } from "react-dom";
import { useContext, useEffect, useRef, useState } from "react";
import { Mic, Square } from "lucide-react";
import {
  shortcutDefaults,
  type Prefs,
  type VoicePermission,
  type VoiceResult,
} from "../../../../packages/protocol/src";
import {
  DesktopPrefs,
  keyLabel,
  pressed,
  useShortcuts,
  type PreferenceProps,
} from "./desktop-preferences";
import { Icon, NativeSelect, Option, Sheet, Toggle } from "./components";

const { call } = window.hub;
const hints: Record<VoicePermission, string> = {
  runtime: "当前宿主缺少语音权限声明，请使用 Orbit 的 macOS 安装包。",
  ask: "需要麦克风和语音识别权限。授权完成后，请在对话中主动开始听写。",
  asking: "请在系统弹窗中确认语音识别和麦克风权限。",
  ready: "麦克风和语音识别已授权。开始时将检查本机语言包。",
  windows: "使用 Windows 已安装的桌面语音包。请在系统隐私设置中允许桌面应用使用麦克风。",
  unavailable: "此环境未提供可用的本机识别组件。",
  denied: "权限已拒绝或受限，请在系统设置的「隐私与安全性」中核对麦克风和语音识别。",
};
/** 加载只查询状态。授权按钮不触发录音，状态不明时保持显式提示。 */
export function VoiceSettings({ prefs, change }: PreferenceProps) {
  const [status, show] = useState<VoicePermission>(),
    [error, fail] = useState(""),
    [retry, reload] = useState(0);
  useEffect(() => {
    let live = true;
    if (!prefs.voiceInput) {
      show(undefined);
      fail("");
      return;
    }
    const id = setTimeout(
      () => {
        void call({ op: "voiceAccess", action: "status" }).then(
          (v) => {
            if (live) {
              show(v);
              if (v === "asking") reload((n) => n + 1);
            }
          },
          () => {
            if (live) fail("权限状态未知");
          },
        );
      },
      status === "asking" ? 650 : 0,
    );
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [retry, prefs.voiceInput, status]);
  /** 权限检查单独发起，只有本人在前台主动点击才能触发系统请求。 */
  async function request() {
    fail("");
    try {
      show(await call({ op: "voiceAccess", action: "request" }));
      reload((n) => n + 1);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  return (
    <>
      <VoiceChoice {...{ prefs, change }} />
      <Option
        title="按键听写"
        hint="在对话输入框按快捷键或点麦克风开始听写。按住模式松开结束，其余模式再次触发结束。校对后再手动发送。"
      >
        <Toggle
          label="启用按键听写"
          on={!!prefs.voiceInput}
          change={(voiceInput) => change({ voiceInput })}
        />
      </Option>
      <Option title="识别语言" hint="只使用当前系统支持的本机语音包。">
        <NativeSelect
          aria-label="识别语言"
          disabled={!prefs.voiceInput}
          value={prefs.voiceLanguage ?? "zh-CN"}
          onChange={(e) => change({ voiceLanguage: e.target.value as Prefs["voiceLanguage"] })}
        >
          <option value="zh-CN">普通话 · 简体</option>
          <option value="zh-TW">国语 · 繁体</option>
          <option value="en-US">English (US)</option>
          <option value="ja-JP">日本語</option>
        </NativeSelect>
      </Option>
      <Option
        title="麦克风与识别权限"
        hint={!prefs.voiceInput ? "已关闭，不请求系统权限。" : status ? hints[status] : "正在检查"}
      >
        {status === "ask" ? (
          <button className="btn" onClick={() => void request()}>
            请求系统权限
          </button>
        ) : (
          <button
            className="btn"
            disabled={!prefs.voiceInput || status === "asking"}
            onClick={() => {
              fail("");
              reload((n) => n + 1);
            }}
          >
            重新检查
          </button>
        )}
      </Option>
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      <Option
        title="听写快捷键"
        hint="应用内组合可在「键盘快捷键」改键。全局组合仅用于唤起 Orbit 并听写。"
      >
        <kbd>
          {prefs.appliedPreferences?.inAppKey === "禁用"
            ? "已禁用"
            : prefs.appliedPreferences?.inAppKey === "使用全局快捷键"
              ? keyLabel(prefs.desktopKeys?.全局听写 ?? "")
              : keyLabel(prefs.bindings?.dictation ?? shortcutDefaults.dictation)}
        </kbd>
      </Option>
      <p className="note">
        一次最长 55 秒。取消、切换窗口或关闭对话时停止采音。Orbit
        不保存听写录音。添加到草稿的文字会在你发送时交给模型。
      </p>
      <RecentRecordings />
    </>
  );
}
const labels: Record<VoiceResult["state"], string> = {
  idle: "听写已中断，请保持当前窗口在前台。",
  starting: "正在启动本机识别…",
  listening: "正在听写",
  finishing: "正在生成最后一段文字…",
  done: "请核对转写结果，修改后加入草稿。",
  empty: "没有识别到语音，请重试。",
  unavailable: "本机识别不可用，请检查语音包、所选语言和麦克风权限。",
  device: "无法使用麦克风，请检查设备和系统权限。",
};

/** 每次按键建立一次独立的转写预览。窗口切换后丢弃迟到结果，绝不自动提交。 */
export function DictationButton({
  disabled,
  space,
  insert,
  answer = false,
  effort,
}: {
  disabled: boolean;
  space: number;
  insert: (text: string) => void;
  answer?: boolean;
  effort?: string;
}) {
  const prefs = useContext(DesktopPrefs);
  const [result, set] = useState<VoiceResult>(),
    [error, fail] = useState("");
  const active = useRef<string | undefined>(undefined),
    timer = useRef<number | undefined>(undefined);
  const options = prefs.appliedPreferences;
  const combo = ["禁用", "使用全局快捷键"].includes(String(options?.inAppKey))
    ? ""
    : (prefs.bindings?.dictation ?? shortcutDefaults.dictation);
  const [context, include] = useState("");
  const [reading, read] = useState(false);
  const request = useRef<string | undefined>(undefined);
  const globalKey = prefs.desktopKeys?.全局唤起语音聊天;
  /** 取消未使用的一次性授权，不影响其他会话。 */
  function revoke() {
    const id = request.current;
    request.current = undefined;
    if (id) void call({ op: "voiceApp", id, action: "cancel" }).catch(() => {});
  }
  useEffect(() => {
    read(false);
    include("");
    return revoke;
  }, [options?.appContext, globalKey]);
  /** 用户明确切换至目标应用并按快捷键后才会返回名称和标识符，失败时不回退读取其他内容。 */
  async function readApplication() {
    if (request.current) return;
    const id = crypto.randomUUID();
    request.current = id;
    fail("");
    read(true);
    try {
      const label = await call({ op: "voiceApp", id, action: "arm" });
      if (request.current !== id) return;
      if (label) include(label);
      else fail("引用已取消、已超时或未选择有效的前台应用。");
    } catch (e) {
      if (request.current === id) fail((e as Error).message);
    } finally {
      if (request.current === id) {
        request.current = undefined;
        read(false);
      }
    }
  }
  const gesture = options?.dictationMode;
  const last = useRef(0);
  const paused = useRef<HTMLMediaElement[]>([]);
  // 朗读走独立语音合成管线，只在本次听写实际暂停过时恢复。
  const pausedReading = useRef(false);
  const cue = useRef<(() => void) | undefined>(undefined);
  const shouldEnd = useRef(false);
  /** 恢复本轮由 Orbit 暂停的媒体，不触碰此前用户已暂停的媒体。 */
  function restore() {
    for (const player of paused.current)
      if (player.isConnected && player.paused && !player.ended) void player.play().catch(() => {});
    paused.current = [];
    if (pausedReading.current && window.speechSynthesis?.paused) window.speechSynthesis.resume();
    pausedReading.current = false;
  }
  /** 清除心跳与本机识别。即使进程重启也不将上一轮文字带入其他会话。 */
  function cancel() {
    clearTimeout(timer.current);
    const done = cue.current;
    cue.current = undefined;
    const id = active.current;
    active.current = undefined;
    done?.();
    restore();
    if (id) void call({ op: "dictation", action: "cancel", id }).catch(() => {});
  }
  useEffect(() => cancel, []);
  const pending = !!result && ["starting", "finishing", "listening"].includes(result.state);
  const sequence = useRef(0);
  /** 顺序查询，用户主动停止后忽略尚未返回的旧心跳。 */
  async function next(id: string, action: "start" | "read" | "stop") {
    const v = ++sequence.current;
    try {
      const value = await call({ op: "dictation", id, action });
      if (active.current !== id || v !== sequence.current) return;
      set(value);
      if (value.state === "listening" && shouldEnd.current) {
        shouldEnd.current = false;
        void next(id, "stop");
        return;
      }
      if (["starting", "listening", "finishing"].includes(value.state))
        timer.current = window.setTimeout(() => void next(id, "read"), 240);
      else {
        active.current = undefined;
        restore();
        if (options?.audioCue && ["done", "empty"].includes(value.state)) playTone("tink");
      }
    } catch (e) {
      if (active.current !== id || v !== sequence.current) return;
      cancel();
      set({ state: "idle", text: "" });
      fail((e as Error).message);
    }
  }
  /** 开始和停止共用快捷键，长按或输入法组字不重复启动。 */
  function begin() {
    if (disabled || active.current) return;
    const id = crypto.randomUUID();
    active.current = id;
    fail("");
    set({ state: "starting", text: "" });
    shouldEnd.current = false;
    if (options?.pauseMedia) {
      paused.current = Array.from(
        document.querySelectorAll<HTMLMediaElement>("audio,video"),
      ).filter((el) => !el.paused && !el.ended);
      paused.current.forEach((el) => el.pause());
      const reading = window.speechSynthesis;
      if (reading?.speaking && !reading.paused) {
        reading.pause();
        pausedReading.current = true;
      }
    }
    if (options?.audioCue) {
      cue.current = playTone("click", () => {
        cue.current = undefined;
        if (active.current === id) void next(id, "start");
      });
    } else void next(id, "start");
  }
  /** 停止采音并保留预览，系统确认最后一段文字前不可提交。 */
  function stop() {
    const id = active.current;
    if (!id) return;
    if (result?.state === "starting") {
      if (cue.current) {
        cancel();
        set(undefined);
        return;
      }
      shouldEnd.current = true;
      return;
    }
    if (result?.state !== "listening") return;
    clearTimeout(timer.current);
    set({ ...result, state: "finishing" });
    void next(id, "stop");
  }
  /** 单击或双击控制免手持录音。按住模式在按键释放时提交停止操作。 */
  function trigger() {
    if (active.current) {
      stop();
      return;
    }
    if (result || document.querySelector("dialog[open]")) return;
    if (gesture === "双击免手持") {
      const now = Date.now(),
        previous = last.current;
      last.current = now;
      if (now - previous > 430) return;
      last.current = 0;
    }
    begin();
  }
  useEffect(() => {
    /** 全局唤起只针对当前主输入框，不向问答卡隐式填入内容。 */
    function invoke() {
      if (
        !answer &&
        !disabled &&
        document.hasFocus() &&
        !(gesture === "按住说话" && active.current)
      )
        trigger();
    }
    /** 按住后释放，或从页面离开，均不得遗留后台录音。 */
    function release(e: KeyboardEvent | PointerEvent) {
      if (gesture !== "按住说话" || !active.current) return;
      if (e instanceof KeyboardEvent && e.key.length === 1) {
        const physical = e.code.replace(/^Key|^Digit/, "");
        if (
          ![combo, prefs.desktopKeys?.全局听写, prefs.desktopKeys?.全局唤起语音聊天].some(
            (v) => v && v.endsWith("+" + physical),
          )
        )
          return;
      }
      stop();
    }
    /** 离开窗口时不在后台继续录音。 */
    function away() {
      if (active.current) {
        cancel();
        set(undefined);
      }
    }
    window.addEventListener("orbit:voice-key", invoke);
    window.addEventListener("keyup", release);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", away);
    window.addEventListener("blur", away);
    return () => {
      window.removeEventListener("orbit:voice-key", invoke);
      window.removeEventListener("keyup", release);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", away);
      window.removeEventListener("blur", away);
    };
  });
  // 主输入框和提问卡可能并存。快捷键只交给当前编辑区，不能启动两个识别会话。
  useShortcuts(
    { dictation: combo ? trigger : undefined },
    (target) => (target instanceof Element && !!target.closest(".chat-inquiry")) === answer,
  );
  useEffect(() => {
    if (!pending) return;
    /** 普通窗口命令在模态框内停用，仅允许本轮按键结束采音。 */
    function key(e: KeyboardEvent) {
      if (!combo || pressed(e) !== combo) return;
      e.preventDefault();
      stop();
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [pending, combo, result]);
  /** 丢弃预览不改变输入框光标或草稿。 */
  function close() {
    revoke();
    read(false);
    cancel();
    set(undefined);
    include("");
    fail("");
  }
  return (
    <>
      <Icon
        i={Mic}
        label={answer ? "听写回答" : "开始听写"}
        disabled={disabled}
        cls={answer ? "" : "dictation-trigger"}
        onPointerDown={(e) => {
          if (e.button === 0 && gesture === "按住说话") trigger();
        }}
        onClick={(e) => {
          if (gesture !== "按住说话" || !e.detail) trigger();
        }}
        title={(answer ? "听写回答" : "开始听写") + (combo ? " · " + keyLabel(combo) : "")}
      />
      {result &&
        createPortal(
          <Sheet
            center
            title="按键听写"
            close={close}
            foot={
              <>
                <button className="btn" onClick={close}>
                  取消
                </button>
                {pending ? (
                  <button
                    className="btn primary"
                    disabled={result.state !== "listening"}
                    onClick={stop}
                  >
                    <Square size={13} />
                    结束听写
                  </button>
                ) : result.state === "done" ? (
                  <button
                    className="btn primary"
                    disabled={
                      disabled ||
                      reading ||
                      !result.text.trim() ||
                      result.text.length + (context ? context.length + 2 : 0) > space
                    }
                    onClick={() => {
                      insert([result.text, context].filter(Boolean).join("\n\n"));
                      close();
                    }}
                  >
                    {answer ? "填入回答" : "加入草稿"}
                  </button>
                ) : (
                  <button className="btn" onClick={begin}>
                    重试
                  </button>
                )}
              </>
            }
          >
            <p role="status">
              {error ||
                (answer && result.state === "done"
                  ? "请核对转写文字，填入回答后仍需手动提交。"
                  : labels[result.state])}
            </p>
            {result.state === "listening" && (
              <small>
                {combo ? "按 " + keyLabel(combo) + " 结束，" : "点击结束听写，"}或按 Esc 丢弃。最长
                55 秒。
              </small>
            )}
            {(pending || result.state === "done") && (
              <label className="pref-label">
                听写文本
                <textarea
                  aria-label="听写文本"
                  className="input"
                  rows={5}
                  value={pending && options?.transcript === false ? "" : result.text}
                  readOnly={pending}
                  maxLength={16000}
                  onChange={(e) => set({ ...result, text: e.target.value })}
                />
              </label>
            )}
            {result.state === "done" && effort && (
              <p>加入草稿后本次模型推理档位 · {effort}，发送前可更改。</p>
            )}
            {result.state === "done" && !answer && options?.appContext && (
              <>
                <p>
                  可单独读取 Orbit 可见文字，不含输入框。macOS
                  上也可临时引用其他应用的名称和标识符，不包含窗口内容。加入草稿后仍需手动发送。
                </p>
                {context ? (
                  <>
                    <pre className="license-body">{context}</pre>
                    <button className="link" onClick={() => include("")}>
                      移除引用
                    </button>
                  </>
                ) : reading ? (
                  <p>
                    授权后 30 秒内切换到目标应用，按 {keyLabel(globalKey ?? "")}{" "}
                    仅读取应用名称与标识符并返回此处。
                    <button
                      className="link"
                      onClick={() => {
                        revoke();
                        read(false);
                      }}
                    >
                      取消引用
                    </button>
                  </p>
                ) : (
                  <div className="line">
                    <button className="btn" onClick={() => include(orbitText().visible)}>
                      读取并检查可见文本
                    </button>
                    {navigator.platform.includes("Mac") &&
                      (globalKey ? (
                        <button className="btn" onClick={() => void readApplication()}>
                          仅本次引用前台应用
                        </button>
                      ) : (
                        <small>引用其他应用需先在语音设置中绑定全局唤起语音聊天按键。</small>
                      ))}
                  </div>
                )}
              </>
            )}
            {result.text.length + (context ? context.length + 2 : 0) > space && (
              <p className="danger">超出草稿剩余字数，请先缩短文本。</p>
            )}
          </Sheet>,
          document.body,
        )}
    </>
  );
}
