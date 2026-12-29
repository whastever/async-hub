import { useEffect, useRef, useState } from "react";
import { Volume2 } from "lucide-react";
import { Icon, NativeSelect, Sheet } from "../../shared/components";

/** 由用户打开指定回复后才枚举本地声线，不把聊天发送到在线朗读服务。 */
function SpeechPreview({ text, close }: { text: string; close: () => void }) {
  const [voices, set] = useState<SpeechSynthesisVoice[]>([]),
    [choice, pick] = useState("");
  const [state, status] = useState<"就绪" | "朗读中" | "已暂停" | "已停止" | "无法朗读">("就绪");
  const current = useRef<SpeechSynthesisUtterance | undefined>(undefined);
  const voice = voices.find((v) => v.voiceURI === choice) ?? voices[0];
  const active = state === "朗读中" || state === "已暂停";
  useEffect(() => {
    const speech = window.speechSynthesis;
    if (!speech) return;
    /** 排除系统列出的在线音色，避免无本地音色时隐式改用其他引擎。 */
    function refresh() {
      set(speech.getVoices().filter((v) => v.localService));
    }
    refresh();
    speech.addEventListener("voiceschanged", refresh);
    return () => {
      speech.removeEventListener("voiceschanged", refresh);
      if (current.current) {
        current.current = undefined;
        speech.cancel();
      }
    };
  }, []);
  /** 暂停状态下释放朗读队列，避免下次启动时继续停在暂停态。 */
  function stop() {
    current.current = undefined;
    window.speechSynthesis.cancel();
    window.speechSynthesis.resume();
    status("已停止");
  }
  /** 仅处理当前播放对象的结束事件，避免上一条消息晚到的回调停止下一条。 */
  function play() {
    if (!voice) return;
    try {
      const utterance = new SpeechSynthesisUtterance(text);
      current.current = utterance;
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.onend = () => {
        if (current.current === utterance) {
          current.current = undefined;
          status("已停止");
        }
      };
      utterance.onerror = () => {
        if (current.current === utterance) {
          current.current = undefined;
          status("无法朗读");
        }
      };
      status("朗读中");
      window.speechSynthesis.resume();
      window.speechSynthesis.speak(utterance);
    } catch {
      current.current = undefined;
      status("无法朗读");
    }
  }
  return (
    <Sheet
      center
      title="朗读回复"
      close={close}
      foot={
        <>
          {active && (
            <button className="btn" onClick={stop}>
              停止朗读
            </button>
          )}
          <button
            className="btn primary"
            disabled={!active && !voice}
            onClick={() => {
              if (!active) play();
              else if (state === "朗读中") {
                speechSynthesis.pause();
                status("已暂停");
              } else {
                speechSynthesis.resume();
                status("朗读中");
              }
            }}
          >
            {!active ? "开始朗读" : state === "朗读中" ? "暂停朗读" : "继续朗读"}
          </button>
        </>
      }
    >
      <p role="status">{!voice ? "找不到可用的本机朗读音色。" : state + " · 仅使用本机音色"}</p>
      <NativeSelect
        aria-label="回复朗读音色"
        value={voice?.voiceURI ?? ""}
        disabled={!voice || active}
        onChange={(e) => pick(e.target.value)}
      >
        {voices.map((v) => (
          <option key={v.voiceURI} value={v.voiceURI}>
            {v.name} · {v.lang}
          </option>
        ))}
      </NativeSelect>
      <pre className="license-body">{text}</pre>
    </Sheet>
  );
}

/** 只有点击当前回复的朗读入口时才创建播放器。 */
export function ReadAloud({ text }: { text: string }) {
  const [open, show] = useState(false);
  return (
    <>
      <Icon i={Volume2} label="朗读回复" size={14} onClick={() => show(true)} />
      {open && <SpeechPreview text={text} close={() => show(false)} />}
    </>
  );
}
