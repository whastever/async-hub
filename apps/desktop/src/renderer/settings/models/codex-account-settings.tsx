import { Loading, PageLoading } from "../../shared/loading";
import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import {
  codexService,
  serviceNames,
  label,
  type CodexAccount,
  type CodexAccountRequest,
} from "@orbit/protocol";
import {
  Badge,
  Field,
  Seg,
  Sheet,
  ServiceRow,
  KV,
  Icon,
  ServiceTypeField,
} from "../../shared/components";
import "./codex-account-settings.css";

type Action = Extract<CodexAccountRequest, { op: "codexAccounts" }>["action"];
const { call } = window.hub;

/** 从认证管理共用的添加服务表单进入，保存后定位到新认证。 */
export function CodexAuthEditor({
  change,
  close,
  done,
}: {
  change: (s: number) => void;
  close: () => void;
  done: (id?: string) => Promise<void>;
}) {
  const [canLink, setCanLink] = useState<boolean>();
  useEffect(() => {
    let active = true;
    void call({ op: "codexAccounts", action: { kind: "list" } })
      .then((rows) => {
        if (active) setCanLink(!rows.some((a) => a.source === "local"));
      })
      .catch(() => {
        if (active) setCanLink(true);
      });
    return () => {
      active = false;
    };
  }, []);
  if (canLink === undefined)
    return (
      <Sheet title="添加服务" center close={close}>
        <PageLoading variant="section" label="正在读取认证" />
      </Sheet>
    );
  return (
    <AccountEditor
      account={null}
      canLink={canLink}
      changeSource={change}
      close={close}
      saved={(rows, name) => void done(rows.find((a) => a.name === name)?.id)}
    />
  );
}

/** 与其他服务共用认证行、引用统计和分页，关联供应商时禁止直接删除。 */
export function CodexAuthRow({
  account: a,
  sync,
}: {
  account: CodexAccount;
  sync: () => Promise<void>;
}) {
  const [edit, setEdit] = useState<"edit" | "remove">();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refs = a.providers ?? [];
  /** 主动检查身份，失败时一并更新认证状态。 */
  async function verify() {
    setBusy(true);
    setError("");
    try {
      await call({
        op: "codexAccounts",
        action: { kind: "refresh", id: a.id },
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      await sync();
      setBusy(false);
    }
  }
  return (
    <ServiceRow
      id={a.id}
      name={a.name}
      service={codexService}
      account={a.displayEmail}
      usage={refs.length + " 个模型供应商"}
      status={
        <Badge tone={a.status === "已登录" ? "green" : "orange"}>
          {a.status}
        </Badge>
      }
    >
      <KV
        data={[
          ["服务类型", serviceNames[codexService]],
          ["认证方式", a.source === "local" ? "关联本机 Codex" : "独立登录"],
          ["账号套餐", a.plan],
          ["上次检查", label(a.checkedAt)],
          ["关联供应商", refs.join("、") || "未关联"],
        ]}
      />
      {a.status === "身份变化" && (
        <p className="danger">
          用户或工作区已变化，请恢复原身份，或在模型与集成中重新选择认证。
        </p>
      )}
      {a.status === "身份待核实" && (
        <p>缺少用户或工作区标识，请更新 Codex 并重新关联。</p>
      )}
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      <div className="line">
        <button className="btn" disabled={busy} onClick={verify}>
          {busy ? <Loading>检查中…</Loading> : "测试认证"}
        </button>
        <button className="btn" disabled={busy} onClick={() => setEdit("edit")}>
          更新认证
        </button>
        <Icon
          i={Trash2}
          label="删除认证"
          disabled={busy || !!refs.length}
          title={
            refs.length ? "请先更换或移除引用此认证的模型供应商" : "删除认证"
          }
          onClick={() => setEdit("remove")}
        />
      </div>
      {edit && (
        <AccountEditor
          account={a}
          canLink={false}
          removing={edit === "remove"}
          close={() => setEdit(undefined)}
          saved={() => {
            setEdit(undefined);
            setError("");
            void sync();
          }}
        />
      )}
    </ServiceRow>
  );
}

/** 授权只在弹窗存活期间等待。取消、关闭或重新连接时丢弃迟到的结果。 */
function AccountEditor({
  account,
  canLink,
  close,
  saved,
  changeSource,
  removing = false,
}: {
  account: CodexAccount | null;
  canLink: boolean;
  close: () => void;
  saved: (rows: CodexAccount[], name: string) => void;
  changeSource?: (index: number) => void;
  removing?: boolean;
}) {
  const [name, setName] = useState(account?.name ?? "");
  const [source, setSource] = useState(1);
  const [device, setDevice] = useState(0);
  const [busy, setBusy] = useState("");
  const [confirm, setConfirm] = useState<"remove" | "logout" | undefined>(
    removing ? "remove" : undefined,
  );
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const ticket = useRef<string>(undefined);
  const local = account ? account.source === "local" : source === 0;
  const login = busy === "login";
  const title = removing
    ? "删除认证"
    : account
      ? "更新认证 · " + account.name
      : "添加服务";
  /** 对应一次授权的唯一编号，避免旧弹窗取消新请求。 */
  function cancel() {
    const id = ticket.current;
    ticket.current = undefined;
    if (id)
      void call({
        op: "codexAccounts",
        action: { kind: "cancel", ticket: id },
      }).catch(() => {});
  }
  useEffect(() => cancel, []);
  /** 等待系统浏览器或设备授权，主进程独占登录链接。 */
  async function authorize() {
    const id = (ticket.current = crypto.randomUUID());
    setBusy("login");
    setError("");
    setCode("");
    try {
      const result = await call({
        op: "codexLogin",
        ticket: id,
        target: account ? { id: account.id } : { name },
        method: device ? "device" : "browser",
      });
      if (ticket.current !== id) {
        await call({
          op: "codexAccounts",
          action: { kind: "cancel", ticket: id },
        });
        return;
      }
      setCode(result.code ?? "");
      const rows = await call({
        op: "codexAccounts",
        action: { kind: "wait", ticket: id },
      });
      if (ticket.current === id) saved(rows, name.trim());
    } catch (e) {
      if (ticket.current === id) setError((e as Error).message);
    } finally {
      if (ticket.current === id) {
        ticket.current = undefined;
        setBusy("");
        setCode("");
      }
    }
  }
  /** 修改备注、关联、退出及移除均使用引擎校验后的结果。 */
  async function change(action: Action) {
    setBusy("saving");
    setError("");
    try {
      saved(await call({ op: "codexAccounts", action }), name.trim());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  /** 关闭授权窗口同时请求取消，保存中的同步操作等待回执。 */
  function dismiss() {
    if (busy === "saving") return;
    cancel();
    close();
  }
  return (
    <Sheet
      center
      title={title}
      close={dismiss}
      foot={
        <>
          <button
            className="btn"
            disabled={busy === "saving"}
            onClick={() => {
              if (confirm && !removing) {
                setConfirm(undefined);
                setError("");
              } else dismiss();
            }}
          >
            {login ? "取消登录" : confirm && !removing ? "返回" : "取消"}
          </button>
          {!login &&
            (confirm && account ? (
              <button
                className="btn danger"
                disabled={!!busy}
                onClick={() => change({ kind: confirm, id: account.id })}
              >
                {confirm === "logout" ? "确认退出" : "确认移除"}
              </button>
            ) : (
              <button
                className="btn primary"
                disabled={
                  !!busy || !name.trim() || name.trim() === account?.name
                }
                onClick={() =>
                  account
                    ? change({ kind: "rename", id: account.id, name })
                    : local
                      ? change({ kind: "link", name })
                      : authorize()
                }
              >
                {busy
                  ? <Loading>处理中…</Loading>
                  : account
                    ? "保存备注"
                    : local
                      ? "关联本机账号"
                      : "开始登录"}
              </button>
            ))}
        </>
      }
    >
      <div className="codex-accounts">
        {login ? (
          <div role="status">
            <strong>请在浏览器中完成 ChatGPT 授权</strong>
            {code && (
              <p>
                仅在官方设备登录页输入 <code>{code}</code>，不要分享此码。
              </p>
            )}
            <p>
              请核对用户和工作区。完成后会自动更新列表，关闭此窗口将取消登录。
            </p>
          </div>
        ) : confirm ? (
          <p>
            {confirm === "logout"
              ? "退出此账号的独立登录，保留认证名称和对话。"
              : local
                ? "只移除 Orbit 关联，本机 Codex 保持登录。"
                : "将移除关联并清除该独立目录的本地登录凭据，保留历史对话。此操作不会撤销服务端会话。"}
          </p>
        ) : (
          <>
            {changeSource && (
              <ServiceTypeField value={codexService} change={changeSource} />
            )}
            {!account && (
              <Seg
                list={[
                  canLink ? "关联本机 Codex" : "关联本机 Codex（已关联）",
                  "独立登录",
                ]}
                disabledIndex={canLink ? undefined : 0}
                v={source}
                set={setSource}
              />
            )}
            <Field title="认证名称">
              <input
                aria-label="认证名称"
                maxLength={48}
                disabled={!!busy}
                value={name}
                placeholder="例如，工作账号"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            {local && (
              <p>本机关联仅支持临时线程，聊天保存在 Orbit。项目只读与开发需要独立登录。</p>
            )}
            {(!local || account) && (
              <>
                <p>
                  {account
                    ? local
                      ? "转换时请选择原用户和工作区。保留供应商和历史记录，项目需重新授权，不影响本机 Codex 登录。"
                      : "重新登录时请选择原用户和工作区。"
                    : "Codex 会在独立目录中保存新账号的登录凭据，不影响本机和其他账号的登录状态。"}
                </p>
                <Seg
                  list={["浏览器授权", "设备码登录"]}
                  v={device}
                  set={setDevice}
                />
                {!!device && (
                  <p>需要先在 ChatGPT 安全设置或工作区中允许设备码登录。</p>
                )}
              </>
            )}
            {account && local && (
              <div className="codex-account-actions">
                <button className="btn" disabled={!!busy} onClick={authorize}>
                  转为独立登录
                </button>
              </div>
            )}
            {account && !local && (
              <div className="codex-account-actions">
                <button className="btn" disabled={!!busy} onClick={authorize}>
                  重新登录
                </button>
                <button
                  className="btn"
                  disabled={!!busy || account.status === "未登录"}
                  onClick={() => setConfirm("logout")}
                >
                  退出登录
                </button>
              </div>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="danger">
            {error}
          </p>
        )}
      </div>
    </Sheet>
  );
}
