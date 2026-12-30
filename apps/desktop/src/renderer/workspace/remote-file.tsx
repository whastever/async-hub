import { useEffect, useState } from "react";
import {
  label,
  remoteFileLimit,
  type FileAccess,
  type RemoteFileList,
  type RemoteFileRef,
  type RemoteFileRequest,
} from "@orbit/protocol";
import { Sheet } from "../shared/components";
import { reason } from "../connections/auth";
import "./remote-file.css";

type Mode = { kind: "pin" } | { kind: "preview"; ref: RemoteFileRef };

/** 本次选择使用的授权随表单销毁，切换来源或提交即清空，不写入视图偏好。 */
function AccessForm({
  mode,
  busy,
  confirm,
  cancel,
}: {
  mode: Mode;
  busy: boolean;
  confirm: (access: FileAccess) => void;
  cancel: () => void;
}) {
  const prior = mode.kind === "preview" ? mode.ref : undefined;
  const [kind, choose] = useState<FileAccess["kind"]>(prior?.kind ?? "OSS");
  const [address, setAddress] = useState(
      prior?.kind === "WebDAV" ? prior.address : "",
    ),
    [user, setUser] = useState(""),
    [password, setPassword] = useState("");
  /** OSS 地址本身携带短期许可，切换来源后不能混用。 */
  function switchTo(value: FileAccess["kind"]) {
    setPassword("");
    setAddress("");
    setUser("");
    choose(value);
  }
  /** 确认交给主进程。授权在返回后不允许沿用。 */
  function submit() {
    if (busy) return;
    const access: FileAccess =
      kind === "WebDAV" ? { kind, address, user, password } : { kind, address };
    setPassword("");
    if (kind === "OSS") setAddress("");
    confirm(access);
  }
  return (
    <section
      className="remote-form desk-form dev-form"
      aria-label="本次文件授权"
    >
      {prior ? (
        <div>
          <strong>核对 {prior.kind} 文件</strong>
          <p>{prior.address}</p>
          <small>已固定 SHA-256 · {prior.digest}</small>
        </div>
      ) : (
        <div className="remote-row" role="group" aria-label="文件来源">
          {(["OSS", "WebDAV"] as const).map((value) => (
            <button
              key={value}
              className={"btn" + (value === kind ? " primary" : "")}
              disabled={busy}
              aria-pressed={value === kind}
              onClick={() => switchTo(value)}
            >
              {value}
            </button>
          ))}
        </div>
      )}
      {kind === "OSS" ? (
        <label>
          OSS 临时 GET 链接
          <input
            autoFocus
            type="password"
            autoComplete="off"
            value={address}
            disabled={busy}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="粘贴 V4 签名的当前文件链接"
          />
          <small>
            请使用同一签发账号。查询参数仅用于本次读取，不能指定旧版或处理方式。
          </small>
        </label>
      ) : (
        <>
          {!prior && (
            <label>
              WebDAV 文件地址
              <input
                autoFocus
                type="url"
                autoComplete="off"
                placeholder="https://…/交付说明.txt"
                value={address}
                disabled={busy}
                onChange={(e) => setAddress(e.target.value)}
              />
            </label>
          )}
          <div className="dev-pair">
            <label>
              WebDAV 账号
              <input
                autoComplete="off"
                value={user}
                disabled={busy}
                onChange={(e) => setUser(e.target.value)}
              />
            </label>
            <label>
              应用密码
              <input
                type="password"
                autoComplete="off"
                value={password}
                disabled={busy}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
          </div>
        </>
      )}
      <div className="remote-row">
        <button
          className="btn primary"
          onClick={submit}
          disabled={
            busy ||
            !address.trim() ||
            (kind === "WebDAV" && (!user || !password))
          }
        >
          {prior ? "核对并预览" : "读取并固定版本"}
        </button>
        <button className="btn" onClick={cancel} disabled={busy}>
          取消
        </button>
      </div>
    </section>
  );
}

/** 打开时只读本机清单。正文只保留在当前弹窗，切换行、刷新、错误或离开时立即丢弃。 */
function RemoteFileSheet({ id, close }: { id: string; close: () => void }) {
  const [view, set] = useState<RemoteFileList>(),
    [mode, select] = useState<Mode>(),
    [busy, wait] = useState(false),
    [error, fail] = useState(""),
    [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    set(undefined);
    void window.hub
      .call({ op: "remoteFile", id, action: { kind: "list" } })
      .then(
        (v) => {
          if (active) set(v);
        },
        (e) => {
          if (active) fail(reason(e));
        },
      );
    return () => {
      active = false;
    };
  }, [id, revision]);
  /** 放弃上一条正文和凭据，始终从已登记身份开始下一次核对。 */
  function open(next?: Mode) {
    fail("");
    if (view) set({ ...view, preview: undefined });
    select(next);
  }
  /** 失败后只刷新本机错误信息。重新读取远端仍需单独授权。 */
  async function apply(action: RemoteFileRequest["action"]) {
    if (busy || !view) return;
    wait(true);
    fail("");
    set({ ...view, preview: undefined });
    try {
      const v = await window.hub.call({ op: "remoteFile", id, action });
      select(undefined);
      set(v);
    } catch (e) {
      fail(reason(e));
      select(undefined);
      refresh((i) => i + 1);
    } finally {
      wait(false);
    }
  }
  const prior = view?.files.find((x) => x.id === view.preview?.ref);
  return (
    <Sheet title="远端交付文件" close={close} wide>
      <div className="remote-files">
        <div className="remote-row">
          <strong>本需求的只读引用 {view?.files.length ?? ""}</strong>
          {!mode && (
            <button
              className="btn primary"
              disabled={busy || !view}
              onClick={() => open({ kind: "pin" })}
            >
              引用文件
            </button>
          )}
          <button
            className="link"
            disabled={busy}
            onClick={() => {
              open();
              refresh((i) => i + 1);
            }}
          >
            刷新本机清单
          </button>
        </div>
        <p className="note">
          只读单个 UTF-8 文本，最多 {remoteFileLimit / 1024}{" "}
          KiB。每次重新授权。地址、版本和核对结果保存在本机，不存密码、签名或正文，不会把文件交给模型。
        </p>
        {error && (
          <p role="alert" className="warn">
            {error}
          </p>
        )}
        {mode && view && (
          <AccessForm
            mode={mode}
            busy={busy}
            cancel={() => open()}
            confirm={(access) =>
              void apply(
                mode.kind === "pin"
                  ? { kind: "pin", revision: view.revision, access }
                  : {
                      kind: "preview",
                      revision: view.revision,
                      ref: mode.ref.id,
                      access,
                    },
              )
            }
          />
        )}
        {busy && <p role="status">正在等待确认或核对文件…</p>}
        {view?.preview && prior && (
          <section aria-label="本次文本预览" className="remote-body">
            <div className="remote-row">
              <strong>版本一致 · 本次预览</strong>
              <button className="link" onClick={() => open()}>
                收起并清空
              </button>
            </div>
            <p>{prior.address}</p>
            <pre tabIndex={0}>{view.preview.text}</pre>
          </section>
        )}
        {view && !mode && !view.files.length && (
          <p className="note">
            尚未引用文件。选择 OSS 临时链接或 WebDAV 文件，核对来源后固定版本。
          </p>
        )}
        {!mode &&
          view?.files.map((r) => (
            <article key={r.id}>
              <div className="remote-row">
                <strong>{r.kind}</strong>
                <span>
                  {r.size} 字节 · {label(r.created)} 固定
                </span>
                <button
                  className="btn"
                  onClick={() => open({ kind: "preview", ref: r })}
                  disabled={busy}
                >
                  重新授权预览
                </button>
                <button
                  className="link"
                  onClick={() =>
                    void apply({
                      kind: "remove",
                      revision: view.revision,
                      ref: r.id,
                    })
                  }
                  disabled={busy}
                >
                  解除引用
                </button>
              </div>
              <p>{r.address}</p>
              <small>
                ETag {r.etag}
                {r.version && " · OSS 版本 " + r.version}
              </small>
              <small>SHA-256 · {r.digest}</small>
              <small className={r.problem ? "warn" : ""}>
                上次核对 · {label(r.checked)} · {r.problem ?? "版本一致"}
              </small>
            </article>
          ))}
      </div>
    </Sheet>
  );
}

/** 交付文件和普通链接分开管理，收起时没有远端读取或后台轮询。 */
export function RemoteFilesButton({ id }: { id: string }) {
  const [open, show] = useState(false);
  return (
    <>
      <button className="btn" onClick={() => show(true)}>
        远端交付文件
      </button>
      {open && <RemoteFileSheet id={id} close={() => show(false)} />}
    </>
  );
}
