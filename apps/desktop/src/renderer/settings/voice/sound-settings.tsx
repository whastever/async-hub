import { useEffect, useRef, useState } from "react";
import { customTone } from "../../app/desktop-audio";
import { soundChoices, type SoundChoice } from "@orbit/protocol";
import { NativeSelect, Option } from "../../shared/components";
import type { PreferenceProps } from "../desktop-preferences";

const names = {
  system: "系统默认",
  none: "无（静音）",
  classic: "经典",
  basso: "Basso",
  glass: "Glass",
  ping: "Ping",
  pop: "Pop",
  purr: "Purr",
  tink: "Tink",
};
// 预设用本机振荡器生成短音。只对齐选项，不分发原应用或操作系统音频。
const tones = {
  classic: [740, 735, 0.82],
  basso: [242, 120, 0.32],
  glass: [1510, 1430, 0.65],
  ping: [990, 980, 0.41],
  pop: [410, 130, 0.14],
  purr: [225, 327, 0.46],
  tink: [1840, 1730, 0.16],
  click: [420, 180, 0.11],
} as const satisfies Record<
  Exclude<SoundChoice, "system" | "none"> | "click",
  readonly [number, number, number]
>;
type Tone = keyof typeof tones;

/** 仅合成一次短提示音。沿用默认输出设备和系统音量，不申请麦克风或更改系统静音。 */
export function playTone(kind: Tone, done?: (error?: boolean) => void) {
  let audio: AudioContext | undefined;
  let finished = false;
  /** 结束、停止和设备不可用共用清理，防止试听残留或重复回调。 */
  function stop(error = false) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (audio) void audio.close().catch(() => {});
    done?.(error);
  }
  const timer = window.setTimeout(() => stop(true), 2500);
  try {
    audio = new AudioContext();
    const [start, end, seconds] = tones[kind];
    const source = audio.createOscillator(),
      volume = audio.createGain();
    const t = audio.currentTime;
    source.frequency.setValueAtTime(start, t);
    source.frequency.exponentialRampToValueAtTime(end, t + seconds);
    volume.gain.setValueAtTime(0, t);
    volume.gain.linearRampToValueAtTime(0.11, t + 0.008);
    volume.gain.exponentialRampToValueAtTime(0.0001, t + seconds);
    source.connect(volume).connect(audio.destination);
    source.onended = () => stop();
    source.start(t);
    source.stop(t + seconds);
    if (audio.state === "suspended") void audio.resume().catch(() => stop(true));
  } catch {
    stop(true);
  }
  return () => stop();
}

/** 主进程仅在系统实际展示通知后发来音效标识，避免因刷新、失败或后台策略重复响铃。 */
export function notificationTone(id?: string) {
  if (id === "custom") {
    const fallback = () => {
      playTone("classic");
    };
    void window.hub.call({ op: "state" }).then((s) => {
      if (s.prefs.useNoticeAudio)
        customTone(s.prefs, (error) => {
          if (error) fallback();
        });
    }, fallback);
    return;
  }
  if (id && id !== "click" && Object.hasOwn(tones, id)) playTone(id as Tone);
}

/** 试听只播放本地音源，系统默认由操作系统投递，不发送测试通知冒充试听。 */
export function NotificationSound({ prefs, change }: PreferenceProps) {
  const sound = prefs.notificationSound ?? "system";
  const [playing, mark] = useState(false);
  const [failed, fail] = useState(false);
  const stop = useRef<() => void>(undefined);
  useEffect(() => () => stop.current?.(), [sound, prefs.noticeAudio?.id, prefs.useNoticeAudio]);
  /** 每次仅允许一个试听音源，换选择时停止。 */
  function preview() {
    if (playing) return stop.current?.();
    if (prefs.useNoticeAudio && prefs.noticeAudio) {
      mark(true);
      fail(false);
      stop.current = customTone(prefs, (error) => {
        mark(false);
        fail(error);
      });
      return;
    }
    if (sound === "system" || sound === "none") return;
    mark(true);
    fail(false);
    stop.current = playTone(sound, (error) => {
      mark(false);
      fail(!!error);
    });
  }
  return (
    <Option
      title="通知提示音"
      hint={
        failed
          ? "播放失败，请检查音频输出设备。"
          : prefs.useNoticeAudio && prefs.noticeAudio
            ? "使用本机保存的自定义提示音。"
            : sound === "system"
              ? "由系统决定提示音。选择内置音效可单独试听。"
              : "内置音效由本机合成，选择静音仍可收到通知。"
      }
    >
      <NativeSelect
        aria-label="通知提示音"
        value={prefs.useNoticeAudio && prefs.noticeAudio ? "custom" : sound}
        onChange={(e) => {
          stop.current?.();
          fail(false);
          if (e.target.value === "custom") void change({ useNoticeAudio: true });
          else
            void change({
              notificationSound: e.target.value as SoundChoice,
              ...(prefs.useNoticeAudio && { useNoticeAudio: false }),
            });
        }}
      >
        {prefs.noticeAudio && <option value="custom">自定义</option>}
        {soundChoices.map((key) => (
          <option key={key} value={key}>
            {names[key]}
          </option>
        ))}
      </NativeSelect>
      <button
        className="btn"
        disabled={!prefs.useNoticeAudio && (sound === "none" || sound === "system")}
        onClick={preview}
      >
        {playing ? "停止试听" : "试听"}
      </button>
    </Option>
  );
}
