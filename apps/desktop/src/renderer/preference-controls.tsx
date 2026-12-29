import {desktopLabels,displayLocale} from "../desktop-language";
import { useEffect,createContext, useContext, useState, type ReactNode } from "react";
import { draftChoices, type DraftChoice, type DraftFlag } from "../../../../packages/protocol/src";
import { NativeSelect, Option, Sheet, Toggle } from "./components";
import type { PreferenceProps } from "./desktop-preferences";

// 同一设置窗口共用已回读的本机值。角色、密钥、授权与执行状态不能放在这个上下文中。
export const PreferenceControls = createContext<PreferenceProps | null>(null);

/** 必须在设置页内使用，保存失败时由原有偏好通道报告错误。 */
export function usePreset() {
  const state = useContext(PreferenceControls);
  if (!state) throw Error("需要设置页上下文");
  const values = state.prefs.appliedPreferences;
  return {
    ...state,
    flag: (key: DraftFlag, initial = false) =>
      values?.[key] === undefined ? initial : values[key] === true,
    choice: (key: DraftChoice) => String(values?.[key] ?? draftChoices[key][0]),
    save: (key: DraftChoice | DraftFlag, value: boolean | string) =>
      state.change({ preferenceDrafts: { [key]: value } }),
  };
}

/** 用简短的范围说明隔开已生效配置、本机预设和临时核对内容。 */
export function Group({
  title,
  children,
  scope,
  note,
  action,
}: {
  title: string;
  children: ReactNode;
  scope?: "local" | "draft";
  note?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className="preference-group" aria-label={title}>
      <h3>
        <span>{title}</span>
        {action ??
          (scope && (
            <small className="preference-tag">{scope === "local" ? "本机预设" : "仅预览"}</small>
          ))}
      </h3>
      {(note || scope) && (
        <p className="preference-hint">
          {note ??
            (scope === "local"
              ? "保存在本机。涉及额外权限的操作会另行确认。"
              : "仅在此页核对，不会更改实际配置。")}
        </p>
      )}
      {children}
    </section>
  );
}

/** 每个预设开关单独写入，支持上级选项的禁用和解释。 */
export function Flag({
  id,
  title,
  hint,
  initial,
  disabled,
}: {
  id: DraftFlag;
  title: string;
  hint?: ReactNode;
  initial?: boolean;
  disabled?: boolean;
}) {
  const { flag, save,prefs } = usePreset();
  const t=desktopLabels(displayLocale(prefs.appliedPreferences?.language,navigator.language));
  return (
    <Option title={t(title)} hint={hint}>
      <Toggle
        label={title}
        disabled={disabled}
        on={flag(id, initial)}
        change={(on) => void save(id, on)}
      />
    </Option>
  );
}

/** 缺少接入时只记录选择。禁用选项应在说明里明确原因。 */
export function Pick({
  id,
  title,
  hint,
  disabled,
  blocked = [],
  override,
}: {
  id: DraftChoice;
  title: string;
  hint?: ReactNode;
  disabled?: boolean;
  blocked?: string[];
  override?:{value:string;select:(v:string)=>void};
}) {
  const { choice, save,prefs } = usePreset();
  const t=desktopLabels(displayLocale(prefs.appliedPreferences?.language,navigator.language));
  return (
    <Option title={t(title)} hint={hint}>
      <NativeSelect
        disabled={disabled}
        aria-label={title}
        value={override?.value??(id==="language"&&!prefs.appliedPreferences?.language?"简体中文":choice(id))}
        onChange={(e) => override?override.select(e.target.value):void save(id, e.target.value)}
      >
        {draftChoices[id].map((v) => (
          <option key={v} value={v} disabled={blocked.includes(v)}>
            {t(v)}
          </option>
        ))}
      </NativeSelect>
    </Option>
  );
}

/** 无执行通道时允许逐步核对范围与取消，只读说明不能代替业务回执。 */
export function ScopeCheck({
  title,
  close,
  children,
  reason,
  action,
  confirm,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  reason?: string;
  action?: string;
  confirm?: () => void;
}) {
  return (
    <Sheet
      center
      title={title}
      close={close}
      foot={
        <>
          <button className="btn" onClick={close}>
            取消
          </button>
          {action && (
            <button className="btn primary" disabled={!confirm} title={reason} onClick={confirm}>
              {action}
            </button>
          )}
        </>
      }
    >
      <div className="preference-review">{children}</div>
      {reason && (
        <p className="preference-hint" role="status">
          {reason}
        </p>
      )}
    </Sheet>
  );
}

/** 原生选择器只返回经用户选择的路径，重置只丢弃本页输入。 */
export function DirectoryChoice({
  title,
  purpose,
}: {
  title: string;
  purpose: "chat" | "downloads" | "worktrees" | "mcp" | "companions";
}) {
  const [path, pick] = useState(""),
    [busy, wait] = useState(false),
    [reset, ask] = useState(false),
    [error, fail] = useState("");
  const [applied,setRoot]=useState("");
  useEffect(()=>{if(purpose==="chat")void window.hub.call({op:"standaloneChat",action:"read"}).then(v=>{setRoot(v);pick(old=>old||v)},()=>fail("无法读取聊天位置"))},[purpose]);
  /** 只由确认过的原生目录选择结果签发授权。 */
  async function apply(action:"apply"|"reset"){
    wait(true);fail("");
    try{const value=await window.hub.call({op:"standaloneChat",action});setRoot(value);pick(value);ask(false)}catch(e){fail((e as Error).message)}finally{wait(false)}
  }
  /** 取消原生选择时保留之前的预览路径。 */
  async function choose() {
    wait(true);
    fail("");
    try {
      const value = await window.hub.call({ op: "previewFolder", purpose });
      if (value) pick(value);
    } catch {
      fail("无法选择目录，请重试。");
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <Option
        title={title}
        hint={
          <>
            {path || "默认位置"} · {purpose==="chat"?(path===applied?"新对话使用此位置，重置不迁移旧记录。":"待确认，现有位置不变。"):"仅本页预览，不更改目录或授权。"}{error}
          </>
        }
      >
        <button
          className="btn"
          disabled={busy}
          aria-label={"更改" + title}
          onClick={() => void choose()}
        >
          更改
        </button>
        {purpose==="chat"&&path&&path!==applied&&<button className="btn" disabled={busy} onClick={()=>void apply("apply")}>应用此位置</button>}
        <button
          className="link"
          disabled={busy || !path}
          aria-label={"重置" + title}
          onClick={() => ask(true)}
        >
          重置
        </button>
      </Option>
      {reset && (
        <ScopeCheck
          title={"重置" + title + "？"}
          close={() => ask(false)}
          action="恢复默认"
          confirm={() => {
            if(purpose==="chat"&&applied)return void apply("reset");
            pick("");
            ask(false);
          }}
        >
          恢复默认位置。不会移动或删除已有文件。
        </ScopeCheck>
      )}
    </>
  );
}
