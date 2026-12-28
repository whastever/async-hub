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
      <Option
        title="按键听写"
        hint="在对话输入框按快捷键或点麦克风开始，再按一次结束。转写后先编辑，再手动发送。"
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
      <Option title="听写快捷键" hint="仅在对话输入框所在页面生效，可在「键盘快捷键」改键。">
        <kbd>{keyLabel(prefs.bindings?.dictation ?? shortcutDefaults.dictation)}</kbd>
      </Option>
      <p className="note">
        一次最长 55 秒。取消、切换窗口或关闭对话时停止采音。Orbit
        不保存录音。添加到草稿的文字会在你发送时交给模型。
      </p>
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
}: {
  disabled: boolean;
  space: number;
  insert: (text: string) => void;
}) {
  const prefs = useContext(DesktopPrefs);
  const [result, set] = useState<VoiceResult>(),
    [error, fail] = useState("");
  const active = useRef<string | undefined>(undefined),
    timer = useRef<number | undefined>(undefined);
  const combo = prefs.bindings?.dictation ?? shortcutDefaults.dictation;
  /** 清除心跳与本机识别。即使进程重启也不将上一轮文字带入其他会话。 */
  function cancel() {
    clearTimeout(timer.current);
    const id = active.current;
    active.current = undefined;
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
      if (["starting", "listening", "finishing"].includes(value.state))
        timer.current = window.setTimeout(() => void next(id, "read"), 240);
      else active.current = undefined;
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
    void next(id, "start");
  }
  /** 停止采音并保留预览，系统确认最后一段文字前不可提交。 */
  function stop() {
    const id = active.current;
    if (!id || result?.state !== "listening") return;
    clearTimeout(timer.current);
    set({ ...result, state: "finishing" });
    void next(id, "stop");
  }
  useShortcuts({ dictation: begin });
  useEffect(() => {
    if (!pending) return;
    /** 普通窗口命令在模态框内停用，仅允许本轮按键结束采音。 */
    function key(e: KeyboardEvent) {
      if (pressed(e) !== combo) return;
      e.preventDefault();
      stop();
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [pending, combo, result]);
  /** 丢弃预览不改变输入框光标或草稿。 */
  function close() {
    cancel();
    set(undefined);
    fail("");
  }
  return (
    <>
      <Icon
        i={Mic}
        label="开始听写"
        disabled={disabled}
        onClick={begin}
        title={"开始听写 · " + keyLabel(combo)}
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
                    disabled={disabled || !result.text.trim() || result.text.length > space}
                    onClick={() => {
                      insert(result.text);
                      close();
                    }}
                  >
                    加入草稿
                  </button>
                ) : (
                  <button className="btn" onClick={begin}>
                    重试
                  </button>
                )}
              </>
            }
          >
            <p role="status">{error || labels[result.state]}</p>
            {result.state === "listening" && (
              <small>按 {keyLabel(combo)} 结束，或按 Esc 丢弃。最长 55 秒。</small>
            )}
            {(pending || result.state === "done") && (
              <label className="pref-label">
                听写文本
                <textarea
                  aria-label="听写文本"
                  className="input"
                  rows={5}
                  value={result.text}
                  readOnly={pending}
                  maxLength={16000}
                  onChange={(e) => set({ ...result, text: e.target.value })}
                />
              </label>
            )}
            {result.text.length > space && (
              <p className="danger">超出草稿剩余字数，请先缩短文本。</p>
            )}
          </Sheet>,
          document.body,
        )}
    </>
  );
}
