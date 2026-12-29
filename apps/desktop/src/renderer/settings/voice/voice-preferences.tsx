import { useEffect, useRef, useState } from "react";
import { SystemLink } from "../application-preferences";
import { DraftKeys } from "../command-drafts";
import { NativeSelect, Option, Toggle } from "../../shared/components";
import { DictationWords } from "./dictation-words";
import { Flag, Group, Pick, usePreset } from "../preference-controls";

/** 用户发起时才枚举设备，不请求媒体流，只保存用户选择的本机设备。 */
function AudioRoutes() {
  const { prefs, change } = usePreset();
  const [devices, set] = useState<MediaDeviceInfo[]>(),
    [picks, select] = useState<Record<string, string>>({
      audioinput: prefs.audioInput ?? "",
      audiooutput: prefs.audioOutput ?? "",
    }),
    [error, fail] = useState("");
  const seq = useRef(0);
  /** 拔出后显示回退，枚举失败不声称设备可用。 */
  async function refresh() {
    const id = ++seq.current;
    try {
      const rows = await navigator.mediaDevices.enumerateDevices();
      const status = await window.hub.call({ op: "keyStatus", inputs:true }).catch(() => undefined);
      for (const label of status?.microphones ?? [])
        if (!rows.some((it) => it.kind === "audioinput" && it.label === label))
          rows.push({ label, kind: "audioinput", deviceId: "core:" + label } as MediaDeviceInfo);
      if (id === seq.current) {
        set(rows);
        fail("");
      }
    } catch {
      if (id === seq.current) {
        set([]);
        fail("无法列出音频设备，请检查系统权限。");
      }
    }
  }
  useEffect(() => {
    if (prefs.audioInput || prefs.audioOutput) void refresh();
  }, []);
  const enabled = !!devices;
  useEffect(() => {
    if (!enabled) return;
    const events = navigator.mediaDevices;
    events?.addEventListener("devicechange", refresh);
    return () => {
      seq.current++;
      events?.removeEventListener("devicechange", refresh);
    };
  }, [enabled]);
  return (
    <Group
      title="音频设备"
      note="麦克风用于 macOS 本机听写，音频输出用于录音回放和系统音色试听。未授权时只列出系统允许的设备。Windows 听写使用系统默认输入。"
    >
      {(["audioinput", "audiooutput"] as const).map((type) => {
        const list =
          devices?.filter((d) => d.kind === type && d.deviceId && d.deviceId !== "default") ?? [];
        const title = type === "audioinput" ? "麦克风 · 音频输入" : "音频输出";
        const missing = picks[type] && !list.some((d) => d.deviceId === picks[type]);
        return (
          <Option
            key={type}
            title={title}
            hint={
              missing
                ? "设备已失效，回退到系统默认。"
                : enabled
                  ? "可选设备 " + list.length + " 个。"
                  : "可重新检测可用设备。"
            }
          >
            <NativeSelect
              aria-label={title}
              value={missing ? "" : (picks[type] ?? "")}
              onChange={async (e) => {
                const id = e.target.value;
                const label = list.find((item) => item.deviceId === id)?.label ?? "";
                if (
                  await change(
                    type === "audioinput"
                      ? { audioInput: id, audioInputLabel: label }
                      : { audioOutput: id },
                  )
                )
                  select((v) => ({ ...v, [type]: id }));
              }}
            >
              <option value="">系统默认</option>
              {list.map((d, i) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || title + " " + (i + 1)}
                </option>
              ))}
            </NativeSelect>
          </Option>
        );
      })}
      <button className="btn" onClick={() => void refresh()}>
        重新检测音频设备
      </button>
      {error && <p role="alert">{error}</p>}
    </Group>
  );
}

/** 借助手势检查按键状态和临时转录替换，预览不打开话筒。 */
function GestureTest({ mode }: { mode: string }) {
  const { flag } = usePreset();
  const [running, set] = useState(false),
    [sample, write] = useState(""),
    [final, show] = useState("");
  const hold = mode === "按住说话",
    double = mode === "双击免手持";
  /** 中途取消时丢弃临时文本，不改写上一次最终结果。 */
  function stop(cancel = false) {
    if (running && !cancel && sample.trim()) show(sample.trim());
    write("");
    set(false);
  }
  useEffect(() => {
    /** 隐藏或切换窗口时始终释放手势。 */
    function cancel() {
      set(false);
      write("");
    }
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, []);
  return (
    <>
      <Option
        title="测试听写手势"
        hint={
          hold
            ? "按住按钮或空格键，松开结束。"
            : double
              ? "双击锁定，点击立即停止。"
              : "单击开始，再次单击结束。"
        }
      >
        <button
          className="btn"
          aria-label="测试听写手势"
          aria-pressed={running}
          onPointerDown={(e) => {
            if (hold && e.button === 0) {
              e.currentTarget.setPointerCapture(e.pointerId);
              set(true);
            }
          }}
          onPointerUp={() => {
            if (hold) stop();
          }}
          onPointerCancel={() => stop(true)}
          onKeyDown={(e) => {
            if (e.key === "Escape") stop(true);
            if (hold && e.key === " ") {
              e.preventDefault();
              set(true);
            }
          }}
          onKeyUp={(e) => {
            if (hold && e.key === " ") stop();
          }}
          onBlur={() => {
            if (hold) stop(true);
          }}
          onClick={() => {
            if (!hold && !double) {
              if (running) stop();
              else set(true);
            }
          }}
          onDoubleClick={() => {
            if (double) set(true);
          }}
        >
          {running ? (double ? "已锁定" : "模拟听写中") : mode}
        </button>
        {running && (
          <button className="btn" onClick={() => stop()}>
            立即停止
          </button>
        )}
      </Option>
      {running && flag("transcript", true) && (
        <input
          className="input"
          aria-label="临时转录样例"
          value={sample}
          maxLength={500}
          placeholder="输入样例，停止后查看最终文本"
          onChange={(e) => write(e.target.value)}
        />
      )}
      <output>
        {running && flag("transcript", true)
          ? "临时转录 · " + sample
          : "最终文本 · " + (final || "无")}
      </output>
    </>
  );
}

/** 按已生效的应用内听写、本机选择和授权范围显示语音选项。 */
export function VoicePreferences() {
  const { choice, flag, save } = usePreset();
  const context = flag("appContext"),
    select = (enabled: boolean) => void save("appContext", enabled),
    [notice, tell] = useState("");
  return (
    <>
      <AudioRoutes />
      <Group
        title="语音聊天"
        note="听写在本机进行。当前对话模型支持所选推理档位时，在听写加入草稿后应用。"
      >
        <Pick title="语音推理深度" id="voiceDepth" hint="仅影响听写后使用的对话模型。" />
        <Pick title="更多应用内快捷键" id="inAppKey" />
        <Pick title="全局听写模式" id="dictationMode" />
      </Group>
      <Group
        title="语音聊天快捷键"
        note="仅在启用听写时注册。唤起主窗口后在目标会话中主动开始采音，不向外部应用写入。"
      >
        <DraftKeys rows={[{ name: "全局唤起语音聊天" }, { name: "全局听写" }]} />
        <Option
          title="引用当前应用"
          hint="听写后可读取 Orbit 可见文本。macOS 还可另行授权一次，通过全局语音快捷键仅引用其他前台应用的名称和标识符。"
        >
          <Toggle on={context} change={select} label="引用当前应用" />
        </Option>
        {context && (
          <Option title="应用上下文" hint="Orbit · 未授权前不读取内容">
            <button className="btn" onClick={() => select(false)}>
              撤回选择
            </button>
          </Option>
        )}
        <p className="preference-hint">朗读可在单条回复的操作栏中打开，需要本机可用的朗读音色。</p>
      </Group>
      <Group
        title="听写行为"
        note="手势预览不会打开麦克风。降低音量依赖 macOS 14 及以上的音频处理能力。暂停播放仅影响 Orbit 当前页面的媒体。"
      >
        <Flag title="实时转录" id="transcript" initial />
        <Flag title="降低其他应用音量" id="duck" />
        <Flag title="暂停媒体播放" id="pauseMedia" />
        <Flag title="开始和停止音效" id="audioCue" />
        <GestureTest key={choice("dictationMode")} mode={choice("dictationMode")} />
      </Group>
      <DictationWords />
      <Group title="系统权限" note="从系统设置返回后可重新核对。输入监控请以系统面板为准。">
        <SystemLink target="microphone" label="麦克风系统设置" />
        <SystemLink target="input" label="全局输入授权" />
        <button
          className="btn"
          onClick={async () => {
            try {
              tell(
                "麦克风 · " +
                  (await window.hub.call({ op: "voiceAccess", action: "status" })) +
                  "。全局输入状态需在系统中核对。检测结果 · " +
                  (await window.hub.call({ op: "keyStatus" })).input,
              );
            } catch {
              tell("权限读取失败，请重试。");
            }
          }}
        >
          重新检测语音权限
        </button>
        <p role="status">{notice}</p>
      </Group>
    </>
  );
}
