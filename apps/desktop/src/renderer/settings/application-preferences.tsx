import { useEffect, useRef, useState } from "react";
import {saveTone} from "../app/desktop-audio";
import { Logo, Option, Sheet } from "../shared/components";
import { DirectoryChoice, Flag, Group, Pick, usePreset } from "./preference-controls";
import type { SettingsSection } from "./settings";

type Navigate = { openSection: (section: SettingsSection) => void };

/** 入口反转只演示单条消息，不向引擎追加内容或改变队列。 */
function FollowUpExample() {
  const { prefs } = usePreset();
  const [sample, show] = useState(false);
  const other = prefs.followUpMode === "steer" ? "排队" : "优先引导";
  const combo = "Alt / ⌥ + Enter";
  return (
    <Option
      title="单次反转追加方式"
      hint={"按 " + combo + " 在生成中仅本条改为「" + other + "」。原来的发送按键保持不变。"}
    >
      <button className="btn" onClick={() => show(true)}>
        试用按键
      </button>
      {sample && (
        <Sheet center title="单次反转追加方式" close={() => show(false)}>
          <p>在下面按 {combo} 或点击反转。仅预览，不会发送消息。</p>
          <FollowUpKey other={other} />
        </Sheet>
      )}
    </Option>
  );
}

/** 仅在试用区处理指定组合，按一次后恢复原模式。 */
function FollowUpKey({ other }: { other: string }) {
  const [result, show] = useState(false);
  return (
    <button
      className="btn"
      autoFocus
      onClick={() => show(!result)}
      onKeyDown={(e) => {
        if (
          (e.altKey || e.metaKey || e.ctrlKey) &&
          e.key === "Enter" &&
          !e.nativeEvent.isComposing &&
          !e.repeat
        ) {
          e.preventDefault();
          show(true);
        }
      }}
    >
      {result ? "本条将" + other + " · 恢复默认" : "反转本条"}
    </button>
  );
}

/** 示例和系统音频分开。实时波形只保留最近的音量，不保留采样。 */
function WavePreview() {
  const [playing, start] = useState(false);
  const [live,listen]=useState(false),[levels,show]=useState<number[]>([]),[error,fail]=useState("");
  useEffect(()=>{
    if(!live)return;
    let closed=false,timer=0;
    /** 只接收单个音量值，切页和失焦时停止。 */
    async function poll(action:"start"|"read"){
      const level=await window.hub.call({op:"waveLevel",action}).catch(()=>-1);
      if(closed){if(action==="start")void window.hub.call({op:"waveLevel",action:"stop"}).catch(()=>{});return}
      if(level===-1){fail("采集已取消或系统未允许。请核对系统录制权限。");listen(false);return}
      if(level>=0)show(prev=>[...prev.slice(-14),level]);
      timer=window.setTimeout(()=>void poll("read"),100);
    }
    void poll("start");
    return()=>{closed=true;clearTimeout(timer);void window.hub.call({op:"waveLevel",action:"stop"}).catch(()=>{})};
  },[live]);
  return (
    <Option title="音频可视化" hint={error||"预览使用模拟音量。实时波形需单独授权，只分析本机系统音频，不采集图像、不保存声音。"}>
      {(playing||live) && (
        <span className="preference-wave" role="img" aria-label="波形预览">
          {Array.from({ length: 15 }, (_, i) => (
            <i
              key={i}
              style={{
                animationDelay: -i * 0.17 + "s",
                ...(live&&{animation:"none"}),
                height: 10 + (live?Math.sqrt(levels[i]??0):Math.abs(Math.sin(i * 2))) * 75 + "%",
              }}
            />
          ))}
        </span>
      )}
      {navigator.platform.includes("Mac")&&<button className="btn" onClick={()=>{fail("");start(false);show([]);listen(!live)}}>{live?"停止采集":"分析系统音量"}</button>}
      <button className="btn" disabled={live} onClick={() => start(!playing)}>
        {playing ? "停止预览" : "预览波形"}
      </button>
    </Option>
  );
}

/** 运行环境与供应商仍遵循已有配置。预设只持久化用户选定的菜单值。 */
export function ApplicationPreferences({ openSection }: Navigate) {
  const { flag, choice, prefs } = usePreset();
  const [dismissed, hide] = useState(false);
  const windows = navigator.platform.startsWith("Win");
  return (
    <>
      <Group
        title="常规"
        scope="local"
        note="在本机应用设置。语言影响导航、设置目录与部分控件，未翻译的内容仍显示中文。"
      >
        <Pick
          id="language"
          title="界面显示语言"
          hint="菜单和日期格式使用的语言，与回答语言分开。"
        />
        <Flag id="menuBar" title="在菜单栏中显示" initial hint="隐藏图标后，后台任务继续运行，可再次启动 Orbit 打开主窗口。" />
        <Flag
          id="plugins"
          title="启用插件"
          initial
          hint={
            flag("plugins", true)
              ? "统一管理已连接的插件。"
              : "停用后将影响插件和相关技能，阻止新调用，不会卸载。"
          }
        />
        <Pick
          id="launchView"
          title="启动界面"
          hint={
            choice("launchView") === "智能伙伴" && (!prefs.miniPet || prefs.miniPet === "none") ? (
              <button className="link" onClick={() => openSection("mini")}>
                先选择智能伙伴
              </button>
            ) : choice("launchView") === "上次打开的项目" ? (
              "项目不可用时回到首页，不恢复目录授权。"
            ) : (
              "选择应用启动时打开的内容。"
            )
          }
        />
      </Group>
      <Group title="编辑器与建议" scope="local">
        <Flag
          id="predictions" initial
          title="显示下一条消息预测"
          hint="根据当前对话建议下一条消息，按 Tab 接受。"
        />
        <FollowUpExample />
        <Flag
          id="suggestions"
          title="首页上下文建议"
          hint="显示可继续的项目或对话。可在下面预览忽略操作。"
        />
        {flag("suggestions") && (
          <Option title={dismissed ? "本次预览已忽略" : "预览 · 继续上次打开的项目"}>
            <button className="link" onClick={() => hide(!dismissed)}>
              {dismissed ? "撤销忽略" : "忽略建议"}
            </button>
          </Option>
        )}
      </Group>
      <Group
        title="文件与终端"
        scope="local"
        note="在聊天回复中定位仓库文件后可按偏好打开，打开前需确认。"
      >
        <Pick
          id="openFile"
          title="默认文件打开方式"
          hint={
            ["系统默认应用", "Orbit"].includes(choice("openFile"))
              ? "选择打开本机文件的应用。"
              : "尚未检测所选编辑器，应用不可用时请改选。"
          }
        />
        <Pick id="spaceFile" title="资料空间文件打开方式" hint="Google 文档、OneDrive 与 SharePoint 链接可在已连接的 Orbit 浏览器打开，需原站点权限。桌面应用仅支持 Office 文档直链。" />
        <DirectoryChoice title="项目外聊天文件夹" purpose="chat" />
        <Pick
          id="runtime"
          title="Windows 智能体环境"
          hint={
            windows
              ? "作用于集成终端。WSL 使用默认发行版的 bash，不迁移原生 Codex 登录。"
              : "仅适用于 Windows。此设备不支持切换 WSL。"
          }
          disabled={!windows}
        />
        <Pick
          id="shell"
          title="集成终端 Shell"
          hint="在本机执行单条命令，需要逐次确认。"
          blocked={windows ? ["zsh", "bash"] : ["PowerShell", "命令提示符"]}
        />
        <button className="btn" onClick={()=>window.dispatchEvent(new Event("orbit:open-terminal"))}>打开集成终端</button>
      </Group>
      <Group
        title="聊天管理"
        scope="local"
        note="新聊天按默认值选择。不会绕过项目授权或审批。"
      >
        <Pick
          id="access"
          title="默认权限"
          blocked={prefs.showFullAccess === false ? ["完全访问"] : []}
          hint="新项目聊天优先采用该审批档。完全访问需在输入框单独核对并授权，未授权时仍使用受限档。"
        />
        <Pick
          id="speed"
          title="速度"
          hint="用于支持快速模式的新 Codex 对话。快速模式可能增加消耗。"
        />
        <Flag
          id="persistent"
          title="持续模式"
          hint="项目外 Codex 对话可在发送前单独选择最多续跑 1、3 或 5 轮，每轮都可能消耗额度。计划完成、用户停止、待确认问题或达到额度上限时停止。"
        />
        <Pick
          id="archiveAfter"
          title="自动归档不活跃聊天"
          hint="选择无活动时长，运行中或受保护的聊天除外。"
        />
        <Flag id="compress" title="压缩本地聊天历史" hint="重启后新写入的本机聊天记录副本使用 gzip，保留旧记录回读。" />
        <Pick
          id="reviewTarget"
          title="审查结果呈现方式"
          hint="在当前聊天中显示审查，或单独打开一个审查聊天。"
        />
      </Group>
      <Group title="应用更新" scope="local">
        <Flag
          id="installIdle"
          title="空闲时更新应用"
          hint={
            flag("installIdle") ? "预设为等待空闲。关于页的检查和下载会等待任务结束和草稿处理完成，安装和重启仍需手动操作。" : "保留手动检查更新。"
          }
        />
        <Pick
          id="updateChannel"
          title="桌面更新通道"
          hint={
            choice("updateChannel") === "测试版"
              ? "测试版可能不稳定。下次检查读取公开预发布，安装后需要重启。"
              : "使用正式发布版本。"
          }
        />
      </Group>
      <Group
        title="实验性功能"
        scope="local"
        note="不同功能可能需要新建聊天或重启后才能应用。"
      >
        <Flag
          id="questions"
          title="计划模式外请求用户输入"
          initial
          hint="允许在普通对话中提出问题，适用于新聊天。审批要求独立保留。"
        />
        <WavePreview />
      </Group>
    </>
  );
}

/** 只更新运行中的 Orbit 窗口和 Dock，不修改系统设置。 */
export function AppearancePreferences() {
  const { choice, save } = usePreset();
  const [preview, show] = useState(false);
  const mac = navigator.platform.includes("Mac");
  return (
    <Group
      title="窗口和输入"
      scope="local"
      note="更改应用于本机窗口，不更改系统主题。"
    >
      <Flag
        id="smooth"
        title="macOS 字体平滑" initial
        hint={mac ? "调整界面文字的平滑效果。" : "仅适用于 macOS。"}
        disabled={!mac}
      />
      <Flag id="translucent" title="半透明侧栏" hint="窗口不支持透明效果时使用实色。" />
      <Flag id="spelling" initial title="拼写检查" hint="检查可编辑文字的拼写，依赖系统词典。" />
      <Option title="Dock 图标" hint={mac ? "选择运行中的应用图标。" : "仅 macOS 可应用图标。"}>
        <span className="pref-logo-swatch" data-icon={choice("icon")}>
          <Logo size={26} />
        </span>
        <button className="btn" aria-label="选择 Dock 图标" onClick={() => show(true)}>
          {choice("icon")}
        </button>
      </Option>
      {preview && (
        <Sheet center title="Dock 图标" close={() => show(false)}>
          <div className="preference-actions">
            {["默认", "浅色", "深色"].map((v) => (
              <button
                className="btn pref-logo-choice"
                key={v}
                aria-pressed={choice("icon") === v}
                onClick={() => void save("icon", v)}
              >
                <span className="pref-logo-swatch" data-icon={v}>
                  <Logo size={38} />
                </span>
                {v}
              </button>
            ))}
          </div>
          <p>选择默认可恢复原始图标。仅 macOS Dock 支持更改。</p>
        </Sheet>
      )}
    </Group>
  );
}

/** 只打开预定义的目标面板，返回时读取通知或语音权限，不主动申请。 */
export function SystemLink({
  target,
  label,
}: {
  target: "notifications" | "microphone" | "input";
  label: string;
}) {
  const [status, show] = useState("");
  const pending = useRef(false);
  useEffect(() => {
    let live = true;
    /** 面板打开不代表已获权限，只有返回时重新查询。 */
    async function refresh() {
      if (!pending.current) return;
      pending.current = false;
      try {
        const text =
          target === "notifications"
            ? "通知权限 · " + (await window.hub.call({ op: "permission" })).permission
            : target === "microphone"
              ? "语音权限 · " + (await window.hub.call({ op: "voiceAccess", action: "status" }))
              : "请以系统输入权限为准";
        if (live) show(text);
      } catch {
        if (live) show("无法读取系统权限，请在系统设置中核对。");
      }
    }
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      window.removeEventListener("focus", refresh);
    };
  }, [target]);
  /** 明确打开目标，不自动写入系统设置。 */
  async function open() {
    pending.current = true;
    try {
      const ok = await window.hub.call({ op: "showSystemSettings", target });
      if (!ok) pending.current = false;
      show(ok ? "返回后重新核对权限。" : "请手动前往系统设置。");
    } catch {
      pending.current = false;
      show("无法打开面板，请手动前往系统设置。");
    }
  }
  return (
    <Option title={label} hint={status || "查看或调整系统授权。"}>
      <button className="btn" aria-label={label} onClick={() => void open()}>
        打开系统设置
      </button>
    </Option>
  );
}

/** 导入前仅使用临时地址试听，主动应用后才保存本机副本。 */
function SoundFile() {
  const {prefs,change}=usePreset();
  const [candidate,pick]=useState<File>(), [loaded,mark]=useState(false), [busy,wait]=useState(false);
  /** 新的音频完成保存后才替换旧提示音。 */
  async function apply(file?:File){
    wait(true);fail("");
    try{await saveTone(file,prefs,change);update("");pick(undefined)}
    catch{fail("无法保存提示音，请检查本机存储。")}finally{wait(false)}
  }
  const [url, update] = useState(""),
    [error, fail] = useState("");
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  /** 浏览器解码前限制容器和大小，不自动播放。 */
  function load(file?: File) {
    if (!file) return;
    fail("");
    update("");
    if (!/\.(wav|mp3|flac|ogg)$/i.test(file.name) || !file.size || file.size > 10 * 1024 * 1024)
      return fail("请选择不超过 10 MB 的 MP3、WAV、FLAC 或 Ogg 文件。已保留原提示音。");
    mark(false);pick(file);update(URL.createObjectURL(file));
  }
  return (
    <>
      <Option
        title="导入自定义提示音"
        hint="选择后可试听并应用到本机通知。MP3、WAV、FLAC 或 Ogg，最长 30 秒，最大 10 MB。"
      >
        <label className="btn pref-file">
          导入音频
          <input
            type="file"
            aria-label="导入音频"
            accept=".wav,.mp3,.flac,.ogg"
            onChange={(e) => {
              load(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </label>
      </Option>
      {prefs.noticeAudio&&<Option title={prefs.noticeAudio.name} hint={prefs.useNoticeAudio?"通知使用此音频，播放失败时回退经典提示音。":"已保存，当前未使用。"}>
        {!prefs.useNoticeAudio&&<button className="btn" onClick={()=>void change({useNoticeAudio:true})}>启用自定义提示音</button>}
        <button className="link" disabled={busy} onClick={()=>void apply()}>移除自定义提示音</button>
      </Option>}
      {url && (
        <div className="preference-actions">
          <audio
            key={url}
            controls
            src={url}
            onLoadedMetadata={(e) => {
              if (!Number.isFinite(e.currentTarget.duration) || e.currentTarget.duration > 30) {
                update("");
                fail("音频过长，已保留原提示音。");
              } else mark(true);
            }}
            onError={() => {
              update("");
              fail("无法解码音频，已保留原提示音。");
            }}
          />
          <button className="btn" disabled={!loaded||busy||!candidate} onClick={()=>void apply(candidate)}>应用提示音</button>
          <button className="link" onClick={() => update("")}>
            移除试听
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}

/** 本机通知预设与系统权限分别展示。 */
export function NotificationPreferences() {
  const {flag}=usePreset();
  const [state,report]=useState("");
  useEffect(()=>{
    let live=true;
    /** 提示只读取系统状态，不触发授权申请。 */
    function inspect(){if(flag("requestNotice"))void window.hub.call({op:"permission"}).then(v=>{if(live)report(v.permission)},()=>{})}
    inspect();window.addEventListener("focus",inspect);
    return ()=>{live=false;window.removeEventListener("focus",inspect)};
  },[flag("requestNotice")]);
  return (
    <Group
      title="其他通知"
      scope="local"
      note="伙伴与聊天提醒共用系统通知总开关。同一次事件只投递一次。"
    >
      <Pick id="answerNotice" title="等待用户回答" hint="当对话等待你回答问题时提醒。" />
      <Flag id="requestNotice" title="请求通知权限" hint="允许应用提示你前往系统授权。" />
      {flag("requestNotice")&&["已拒绝","尚未询问","未知"].includes(state)&&<p role="status">通知权限 · {state}，请前往系统设置检查通知权限。</p>}
      <SoundFile />
      <SystemLink target="notifications" label="打开系统通知设置" />
      <Pick id="petNotice" title="伙伴消息" hint="启用伙伴时提醒对话生成完成。" />
      <Pick id="pendingNotice" title="伙伴待处理事项" hint="启用伙伴时提醒待审批和待答对话。" />
    </Group>
  );
}
