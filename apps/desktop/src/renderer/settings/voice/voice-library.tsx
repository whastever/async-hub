import { displayLocale } from "../../../desktop-language";
import { audioStore, routeAudio } from "../../app/desktop-audio";
import { DesktopPrefs } from "../desktop-preferences";
import { useContext, useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { NativeSelect, Option, Sheet } from "../../shared/components";
import { ScopeCheck } from "../preference-controls";
import { CopyButton } from "../../chat/reply/reply-tools";
import type { LocalVoice } from "@orbit/protocol";
import type { PreferenceProps } from "../desktop-preferences";

/** 音色来自主进程的本机目录。播放走当前窗口的媒体管线，切换后忽略晚到的响应。 */
export function VoiceChoice({ prefs, change }: PreferenceProps) {
  const [voices, list] = useState<LocalVoice[]>([]);
  const [loading, load] = useState(true);
  const [unavailable, mark] = useState(false);
  const [choice, pick] = useState<string>();
  const [status, set] = useState<"idle" | "starting" | "speaking" | "paused" | "failed">("idle");
  const [saving, wait] = useState(false);
  const [error, fail] = useState("");
  const current = useRef<HTMLAudioElement>(undefined);
  const request = useRef(0);
  const voice = voices.find((v) => v.id === choice);
  /** 页面退出、切换、取消和播放完成都释放对象地址，避免在后台继续播放。 */
  function stop() {
    request.current++;
    const player = current.current;
    current.current = undefined;
    if (!player) return;
    player.onended = player.onerror = null;
    player.pause();
    URL.revokeObjectURL(player.src);
    player.removeAttribute("src");
    player.load();
  }
  useEffect(() => {
    let live = true;
    void window.hub
      .call({ op: "localVoices" })
      .then(
        (items) => {
          if (live) list(items);
        },
        () => {
          if (live) mark(true);
        },
      )
      .finally(() => {
        if (live) load(false);
      });
    return () => {
      live = false;
      stop();
    };
  }, []);
  /** 切换和关闭清理试听状态，不主动改动偏好。 */
  function select(id?: string) {
    stop();
    set("idle");
    pick(id);
    fail("");
  }
  /** 只播放当前所选音色。暂停保留进度，错误时允许用户切换后重试。 */
  async function preview() {
    if (!voice || status === "starting") return;
    if (status === "speaking" && current.current) {
      current.current.pause();
      set("paused");
      return;
    }
    set("starting");
    const seq = ++request.current;
    try {
      if (!current.current) {
        const data = await window.hub.call({ op: "voiceExample", id: voice.id });
        if (seq !== request.current) return;
        const wave = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
        const player = new Audio(URL.createObjectURL(new Blob([wave], { type: "audio/wav" })));
        current.current = player;
        player.onended = () => {
          if (current.current === player) {
            stop();
            set("idle");
          }
        };
        player.onerror = () => {
          if (current.current === player) {
            stop();
            set("failed");
          }
        };
      }
      await routeAudio(current.current, prefs.audioOutput);
      if (seq !== request.current || !current.current) return;
      await current.current.play();
      if (seq === request.current) set("speaking");
    } catch {
      if (seq === request.current) {
        stop();
        set("failed");
      }
    }
  }
  /** 核对音色仍已安装，目录失效和保存失败均保留原设置。 */
  async function save() {
    if (!voice || saving) return;
    stop();
    set("idle");
    wait(true);
    const seq = request.current;
    try {
      const available = await window.hub.call({ op: "localVoices" });
      if (seq !== request.current) return;
      if (!available.some((v) => v.id === choice)) return set("failed");
      if (await change({ voiceName: choice })) select();
      else fail("保存失败，原音色未更改。");
    } catch {
      if (seq === request.current) set("failed");
    } finally {
      wait(false);
    }
  }
  const saved = voices.find((v) => v.id === prefs.voiceName);
  return (
    <>
      <Option
        title="选择语音"
        hint={
          saved
            ? saved.name + " · " + saved.lang
            : prefs.voiceName
              ? "已保存音色在本机不可用"
              : "仅试听本机语音，不改变听写语言。"
        }
      >
        <button
          className="btn"
          disabled={loading}
          onClick={() => select(saved?.id ?? voices[0]?.id ?? "")}
        >
          选择音色
        </button>
      </Option>
      {choice !== undefined && (
        <Sheet
          center
          title="选择语音"
          close={() => !saving && select()}
          foot={(cancel) => (
            <>
              <button className="btn" disabled={saving} onClick={cancel}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={!voice || saving || status === "failed" || status === "starting"}
                onClick={save}
              >
                保存音色
              </button>
            </>
          )}
        >
          {!voices.length ? (
            <p role="status">
              {unavailable
                ? "音色载入失败，请检查系统语音包后重新进入语音页。"
                : "没有可用的本机语音。请检查系统语音包或当前宿主是否支持语音合成。"}
            </p>
          ) : (
            <Option title="本机音色">
              <NativeSelect
                aria-label="本机音色"
                value={choice}
                disabled={saving}
                onChange={(e) => select(e.target.value)}
              >
                {!voice && (
                  <option value="" disabled>
                    请选择音色
                  </option>
                )}
                {voices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} · {v.lang}
                  </option>
                ))}
              </NativeSelect>
              <button
                className="btn"
                disabled={!voice || saving || status === "starting"}
                onClick={preview}
              >
                {status === "speaking" ? <Pause size={14} /> : <Play size={14} />}
                {status === "starting"
                  ? "准备中…"
                  : status === "speaking"
                    ? "暂停"
                    : status === "paused"
                      ? "继续"
                      : "试听"}
              </button>
            </Option>
          )}
          {status === "failed" && <p role="alert">音色不可用，原设置未更改。请切换或重新试听。</p>}
          {error && <p role="alert">{error}</p>}
        </Sheet>
      )}
    </>
  );
}

type Recording = { id?: string; audio: File; transcript?: File };
/** 只保存经用户单独确认的本机副本，避免 IndexedDB 持有原磁盘路径或可失效的外部文件引用。 */
async function retainRecording(recording: Recording) {
  const { audio, transcript } = recording;
  if (!audio.size || audio.size > 32 * 1024 * 1024 || (transcript && transcript.size > 1024 * 1024))
    throw Error();
  /** 完整读入内容并解除文件来源绑定。 */
  const copy = async (file: File) =>
    new File([await file.arrayBuffer()], file.name, {
      type: file.type,
      lastModified: file.lastModified,
    });
  const saved = {
    id: recording.id ?? crypto.randomUUID(),
    audio: await copy(audio),
    transcript: transcript ? await copy(transcript) : undefined,
  };
  await audioStore("readwrite", (s) => s.put(saved, saved.id), "orbit-recordings");
  return saved;
}

/** 一次只访问用户选中的单条音频和同名转录文本。离开时立即释放本地播放地址。 */
function Playback({ recording }: { recording: Recording }) {
  const { audio, transcript } = recording;
  const locale = displayLocale(
    useContext(DesktopPrefs).appliedPreferences?.language,
    navigator.language,
  );
  const { audioOutput } = useContext(DesktopPrefs);
  const [url, set] = useState("");
  const [error, fail] = useState(false);
  const [text, show] = useState("");
  const [missing, invalid] = useState(false);
  const [time, position] = useState(0);
  const [duration, length] = useState(0);
  useEffect(() => {
    let live = true;
    const blob = URL.createObjectURL(audio);
    set(blob);
    if (transcript) {
      if (transcript.size > 1024 * 1024) invalid(true);
      else
        void transcript.text().then(
          (value) => {
            if (live) show(value);
          },
          () => {
            if (live) invalid(true);
          },
        );
    }
    return () => {
      live = false;
      URL.revokeObjectURL(blob);
    };
  }, [audio, transcript]);
  return (
    <>
      <Option
        title={audio.name}
        hint={
          (recording.id ? "已保存 · " : "临时 · ") +
          new Date(audio.lastModified).toLocaleString(locale)
        }
      >
        {duration > 0 && (
          <output>
            {clock(time)} / {clock(duration)}
          </output>
        )}
      </Option>
      {error ? (
        <p role="alert">文件不可用或格式不受支持，可返回选择其他录音。</p>
      ) : (
        url && (
          <audio
            aria-label="录音回放"
            onLoadedMetadata={(e) => void routeAudio(e.currentTarget, audioOutput)}
            style={{ width: "100%" }}
            src={url}
            preload="metadata"
            controls
            controlsList="nodownload noremoteplayback"
            onDurationChange={(e) =>
              length(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)
            }
            onTimeUpdate={(e) => position(e.currentTarget.currentTime)}
            onError={() => fail(true)}
          />
        )
      )}
      <Option
        title="转录文本"
        hint={
          missing
            ? "转录文本读取失败或超过 1 MB。"
            : text
              ? "仅复制当前录音的转录文本。"
              : "暂无转录文本。"
        }
      >
        {text && <CopyButton label="复制转录文本" text={text} />}
      </Option>
      {text && <pre className="license-body">{text}</pre>}
    </>
  );
}

/** 显示已播放和总时长，定位由原生音频进度条处理。 */
function clock(n: number) {
  return Math.floor(n / 60) + ":" + String(Math.floor(n % 60)).padStart(2, "0");
}

/** 仅回读用户明确保存的副本，默认不保存听写或手选文件。 */
export function RecentRecordings() {
  const locale = displayLocale(
    useContext(DesktopPrefs).appliedPreferences?.language,
    navigator.language,
  );
  const input = useRef<HTMLInputElement>(null);
  const [rows, list] = useState<Recording[]>([]);
  const [open, browse] = useState(false);
  const [selected, pick] = useState<Recording>();
  const [message, say] = useState("");
  useEffect(() => {
    let live = true;
    void audioStore<Recording[]>("readonly", (s) => s.getAll(), "orbit-recordings").then(
      (saved) => {
        if (live)
          list((current) =>
            [...current, ...saved].sort((a, b) => b.audio.lastModified - a.audio.lastModified),
          );
      },
      () => {
        if (live) say("未能读取已保存录音，请重新进入本页。");
      },
    );
    return () => {
      live = false;
    };
  }, []);
  /** 同名文件存在歧义时不自动配对，从而避免把相邻记录的文字放入剪贴板。 */
  function load(files: File[]) {
    if (!files.length) return;
    const audio = files.filter((f) => /\.(wav|mp3|m4a|ogg|webm|aac|flac)$/i.test(f.name));
    const match = (file: File) => file.name.replace(/\.[^.]+$/, "");
    const result = audio.map((file) => {
      const matches = files.filter((f) => /\.txt$/i.test(f.name) && match(f) === match(file));
      return {
        audio: file,
        transcript:
          matches.length === 1 && audio.filter((a) => match(a) === match(file)).length === 1
            ? matches[0]
            : undefined,
      };
    });
    pick(undefined);
    if (!result.length) return say("未选中支持的录音，请一并选择音频文件。");
    list((current) =>
      [...result, ...current.filter((r) => r.id)].sort(
        (a, b) => b.audio.lastModified - a.audio.lastModified,
      ),
    );
    say("");
  }
  return (
    <section className="pref-section" aria-label="最近录音">
      <h3>最近录音</h3>
      <p className="note">
        听写不留存录音。可选择已有音频和同名 .txt
        一起查看。离开本页释放临时文件，只有单独确认的副本会保存在本机。
      </p>
      <input
        type="file"
        ref={input}
        hidden
        multiple
        aria-label="选择录音与转录文本"
        accept=".wav,.mp3,.m4a,.ogg,.webm,.aac,.flac,.txt"
        onChange={(e) => {
          load(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <div className="pref-toolbar">
        <button className="btn" onClick={() => input.current?.click()}>
          打开本机录音
        </button>
        <button className="link" onClick={() => browse(true)}>
          查看全部录音（{rows.length}）
        </button>
      </div>
      {message && <p role="alert">{message}</p>}
      {rows.slice(0, 3).map(({ audio }, i) => (
        <Option
          key={i}
          title={audio.name}
          hint={
            (rows[i].id ? "已保存 · " : "临时 · ") +
            new Date(audio.lastModified).toLocaleString(locale)
          }
        >
          <button
            className="btn"
            onClick={() => {
              pick(rows[i]);
              browse(true);
            }}
          >
            回放
          </button>
        </Option>
      ))}
      {open && (
        <Sheet
          title={selected ? "录音详情" : "全部录音"}
          center
          close={() => {
            browse(false);
            pick(undefined);
          }}
          back={selected ? () => pick(undefined) : undefined}
        >
          {selected ? (
            <>
              <Playback recording={selected} />
              <RecordingReview
                file={selected.audio}
                saved={!!selected.id}
                save={async (text) => {
                  const next =
                    text === undefined
                      ? selected
                      : {
                          ...selected,
                          transcript: new File([text], "本机转录.txt", { type: "text/plain" }),
                        };
                  const stored =
                    selected.id || text === undefined ? await retainRecording(next) : next;
                  list((current) => current.map((row) => (row === selected ? stored : row)));
                  pick(stored);
                }}
                remove={async () => {
                  if (selected.id)
                    await audioStore(
                      "readwrite",
                      (s) => s.delete(selected.id!),
                      "orbit-recordings",
                    );
                  list((current) => current.filter((row) => row !== selected));
                  pick(undefined);
                  say(
                    selected.id
                      ? "已删除本机副本及其转录。原文件未改动。"
                      : "已从本页移除该录音与关联文本。原文件未改动。",
                  );
                }}
              />
            </>
          ) : !rows.length ? (
            <p>暂无录音。请返回语音页打开本机录音。</p>
          ) : (
            rows.map((row, i) => (
              <Option
                key={i}
                title={row.audio.name}
                hint={new Date(row.audio.lastModified).toLocaleString(locale)}
              >
                <button className="btn" onClick={() => pick(row)}>
                  回放
                </button>
              </Option>
            ))
          )}
        </Sheet>
      )}
    </section>
  );
}

/** 本机离线识别只接收用户明确选择并确认的单条音频。关闭详情后不替换其他记录。 */
function RecordingReview({
  file,
  remove,
  save,
  saved,
}: {
  file: File;
  saved: boolean;
  remove: () => Promise<void>;
  save: (text?: string) => Promise<void>;
}) {
  const [action, ask] = useState(""),
    [message, say] = useState(""),
    [ready, check] = useState(""),
    [busy, wait] = useState(false);
  const current = useRef<string | undefined>(undefined);
  useEffect(
    () => () => {
      if (current.current)
        void window.hub
          .call({ op: "dictation", id: current.current, action: "cancel" })
          .catch(() => {});
      current.current = undefined;
    },
    [file],
  );
  /** 先读取文件信息，取消时不将任何数据交给识别引擎。 */
  async function inspect() {
    try {
      const data = await file.slice(0, 16).arrayBuffer();
      check(data.byteLength ? "文件可读取。使用本机语音识别，最长 55 秒。" : "音频文件为空。");
    } catch {
      check("录音不可读，请重新选择。");
    }
  }
  /** 离线降采样至 16 kHz 单声道，仅在成功时更新内存转录。 */
  async function transcribe() {
    if (busy) return;
    const id = crypto.randomUUID();
    current.current = id;
    wait(true);
    try {
      if (file.size > 32 * 1024 * 1024) throw Error();
      const decoder = new OfflineAudioContext(1, 16000, 16000);
      const decoded = await decoder.decodeAudioData(await file.arrayBuffer());
      if (decoded.duration > 55 || decoded.length === 0) throw Error();
      const mono = new Float32Array(decoded.length);
      for (let c = 0; c < decoded.numberOfChannels; c++) {
        const samples = decoded.getChannelData(c);
        for (let i = 0; i < mono.length; i++) mono[i] += samples[i] / decoded.numberOfChannels;
      }
      if (current.current !== id) return;
      const text = await window.hub.call({
        op: "transcribeRecording",
        id,
        bytes: new Uint8Array(mono.buffer),
      });
      if (current.current !== id) return;
      await save(text);
      say(saved ? "已更新本机副本中的转录文本。" : "已更新本页的转录文本。原文件未改动。");
      ask("");
    } catch {
      if (current.current === id)
        check("未能转录，原文字保留。请核对 55 秒、32 MB 上限及本机语音识别权限。");
    } finally {
      if (current.current === id) {
        current.current = undefined;
        wait(false);
      }
    }
  }
  /** 仅在确认后改动 Orbit 保存的副本，失败时不修改当前列表。 */
  async function changeCopy() {
    if (busy) return;
    wait(true);
    try {
      if (action === "删除录音") await remove();
      else {
        await save();
        say("已保存到本机，不会同步或发送。");
      }
    } catch {
      say("操作失败，请核对可用空间与文件大小。");
    } finally {
      ask("");
      wait(false);
    }
  }
  /** 仅向主进程传入所选文件内容和格式，不接受页面指定写入位置。 */
  async function download() {
    if (busy) return;
    wait(true);
    try {
      const format = file.name.split(".").pop()?.toLowerCase() as
        "wav" | "mp3" | "m4a" | "ogg" | "webm" | "aac" | "flac";
      if (!file.size || file.size > 32 * 1024 * 1024) throw Error();
      const ok = await window.hub.call({
        op: "saveRecording",
        format,
        bytes: new Uint8Array(await file.arrayBuffer()),
      });
      say(ok ? "已保存录音副本。" : "已取消下载音频。");
    } catch {
      say("保存失败，请核对文件位置和 32 MB 大小限制。");
    } finally {
      ask("");
      wait(false);
    }
  }
  return (
    <>
      <div className="preference-actions">
        <button
          className="btn"
          onClick={() => {
            check("");
            ask("重新转录");
          }}
        >
          重新转录
        </button>
        {!saved && (
          <button className="btn" onClick={() => ask("保存本机副本")}>
            保存本机副本
          </button>
        )}
        <button className="btn" onClick={() => ask("下载音频")}>
          下载音频
        </button>
        <button className="btn preference-danger" onClick={() => ask("删除录音")}>
          删除录音
        </button>
      </div>
      {message && <p role="status">{message}</p>}
      {!!action && (
        <ScopeCheck
          title={action + "？"}
          close={() => {
            if (current.current) {
              const id = current.current;
              current.current = undefined;
              void window.hub.call({ op: "dictation", id, action: "cancel" }).catch(() => {});
              wait(false);
            }
            say("已取消" + action + "。");
            ask("");
          }}
          action={
            action === "保存本机副本"
              ? "确认保存副本"
              : action === "删除录音"
                ? saved
                  ? "确认删除本机副本"
                  : "仅从本页移除"
                : action === "下载音频"
                  ? "请求下载"
                  : busy
                    ? "转录中…"
                    : "本机重新转录"
          }
          confirm={
            busy
              ? undefined
              : ["删除录音", "保存本机副本"].includes(action)
                ? changeCopy
                : action === "下载音频"
                  ? download
                  : transcribe
          }
          reason={
            action === "重新转录"
              ? "仅 macOS 本机语音识别，不外发音频。成功后替换" +
                (saved ? "已保存副本的" : "本页") +
                "文字，不覆盖原文本文件。"
              : undefined
          }
        >
          <p>{file.name}</p>
          {action === "保存本机副本" ? (
            <p>
              将此录音（最大 32 MB）和配对文本（最大 1 MB）复制到本机 Orbit
              用户目录，重启后仍保留。此处可删除副本，不会同步或发送。
            </p>
          ) : action === "删除录音" ? (
            <p>
              {saved
                ? "永久删除 Orbit 本机副本和对应的转录文本，无法撤销。"
                : "移除本次列表中的录音及配对的转录文本。"}
              磁盘上的两个原文件均保留。
            </p>
          ) : action === "下载音频" ? (
            <p>选择新位置保存音频副本，不含转录文本。最大 32 MB。</p>
          ) : (
            <>
              <p>{ready || "请先核对本地文件与数据去向。"}</p>
              <button className="btn" onClick={() => void inspect()}>
                {ready ? "重试检查" : "检查录音"}
              </button>
            </>
          )}
        </ScopeCheck>
      )}
    </>
  );
}
