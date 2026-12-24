import { Loading } from "./loading";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { TelegramEditor } from "./telegram";
import { CodexAuthEditor } from "./codex-account-settings";
import {
  Activity,
  CircleAlert,
  CircleCheck,
  Globe,
  Info,
  KeyRound,
  PlugZap,
  Plus,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  Badge,
  ServiceRow,
  Icon,
  Field,
  KV,
  NativeSelect,
  ServiceTypeField,
  Sheet,
  Option,
  Toggle,
} from "./components";
import {
  jenkins,
  codexService,
  telegram,
  serviceCredential,
  dwsState,
  type DwsAccount,
  type DwsAuth,
  type DwsOptions,
  type DwsStatus,
  type Authentication,
  type Connection,
} from "../../../../packages/protocol/src";

const { call } = window.hub;
/** 仅呈现从桥接层返回的业务错误。 */
export function reason(e: unknown) {
  return e instanceof Error ? e.message : "操作未完成";
}
/** 统一处理第三方令牌，编辑时不回填密钥。 */
export function AuthEditor({
  fixed,
  create,
  onStandaloneSaved,
  references = 0,
  initial,
  edit,
  close,
  done,
}: {
  fixed?: boolean;
  create?: (connection: Connection) => Promise<void>;
  onStandaloneSaved?: (botId?: string) => Promise<void>;
  references?: number;
  initial: number;
  edit?: Authentication;
  close: () => void;
  done: (c: Authentication) => Promise<void>;
}) {
  const [name, setName] = useState(edit?.name || ""),
    [s, setSource] = useState(initial),
    [host, setHost] = useState(edit?.host || ""),
    [user, setUser] = useState(edit?.s === jenkins ? edit.user : ""),
    [token, setToken] = useState("");
  const isJenkins = s === jenkins;
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [checked, setVerified] = useState<Authentication>();
  // 切回令牌表单时 Sheet 会重新打开。等待弹窗显示后再聚焦，保留同一表单内切换类型的键盘操作。
  const nameInput = useRef<HTMLInputElement>(null);
  const tokenForm = s === 0 || s === 1 || isJenkins;
  useLayoutEffect(() => {
    if (tokenForm) nameInput.current?.focus();
  }, [tokenForm]);
  /** 修改任意参数后先前的测试结果作废。 */
  function invalidate() {
    setVerified(undefined);
    setError("");
  }
  /** 切换服务时清除凭据及测试结果，避免将令牌发给其他服务。 */
  function changeSource(next: number) {
    if (next === s) return;
    if (isJenkins || next === jenkins) {
      setHost("");
      setUser("");
    }
    setSource(next);
    setToken("");
    invalidate();
  }
  /** 保存前重新验证，防止用其他地址冒用现有凭据。 */
  async function send(save: boolean) {
    const d = serviceCredential.safeParse({
      s,
      name,
      host,
      token,
      id: edit?.id,
      ...(isJenkins ? { user } : {}),
    });
    if (!d.success) {
      setError(
        isJenkins
          ? "请核对名称、Jenkins 根地址、用户名和 API Token"
          : "请核对名称、内网服务根地址和访问令牌",
      );
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (save && create && d.data.s !== jenkins) {
        const { name, s, host, token } = d.data;
        const connection = await call({
          op: "addService",
          data: { name, s, host, token },
        });
        setToken("");
        await create(connection);
        return;
      }
      const c = await call({ op: "authenticate", data: d.data, save });
      if (save) {
        setToken("");
        await done(c);
      } else setVerified(c);
    } catch (e) {
      setError(reason(e));
      setVerified(undefined);
    } finally {
      setBusy(false);
    }
  }
  if (s === codexService && onStandaloneSaved)
    return <CodexAuthEditor close={close} done={onStandaloneSaved} change={changeSource}/>;
  if (s === telegram && onStandaloneSaved)
    return (
      <TelegramEditor
        close={close}
        done={onStandaloneSaved}
        change={changeSource}
      />
    );
  if (s === 2 && onStandaloneSaved)
    return (
      <DwsEditor close={close} done={onStandaloneSaved} change={changeSource} />
    );
  const title = create ? "添加服务" : edit ? "更新认证" : "添加认证";
  return (
    <Sheet
      center
      title={title}
      heading={
        <div className="auth-heading">
          <PlugZap size={40} aria-hidden="true" />
          <div>
            <h2>{title}</h2>
            <p>
              {isJenkins
                ? "仅验证 Jenkins 身份。保存后可在「构建管理」浏览任务和手动提交构建。"
                : "请先接入公司内网或 VPN，并使用只读访问令牌。"}
            </p>
          </div>
        </div>
      }
      close={() => {
        if (!busy) close();
      }}
      foot={
        <>
          {error ? (
            <div className="auth-feedback danger" role="alert">
              <CircleAlert size={16} aria-hidden="true" />
              {error}
            </div>
          ) : checked ? (
            <div className="auth-feedback positive" role="status">
              <CircleCheck size={16} aria-hidden="true" />
              {isJenkins ? "已验证身份" : "已验证读取权限"} · {checked.user}
            </div>
          ) : null}
          <button
            className="btn auth-test"
            disabled={busy}
            onClick={() => send(false)}
          >
            {busy ? <Loading /> : <Activity size={16} aria-hidden="true" />}
            {busy ? "正在验证…" : "测试认证"}
          </button>
          <button className="btn" disabled={busy} onClick={close}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={!checked || busy}
            onClick={() => send(true)}
          >
            {create ? "保存服务" : "保存认证"}
          </button>
        </>
      }
    >
      <fieldset className="auth-form" disabled={busy} onChange={invalidate}>
        <div className="auth-identity">
          <ServiceTypeField
            value={s}
            change={edit || fixed ? undefined : changeSource}
            taskOnly={!onStandaloneSaved}
          />
          <Field title={create ? "服务名称" : "认证名称"}>
            <input
              aria-label={create ? "服务名称" : "认证名称"}
              ref={nameInput}
              maxLength={64}
              placeholder={
                isJenkins ? "研发 Jenkins" : s ? "禅道项目管理" : "研发 GitLab"
              }
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
        </div>
        <Field title="内网服务根地址">
          <div className="auth-control">
            <Globe size={16} aria-hidden="true" />
            <input
              aria-label="内网服务根地址"
              aria-describedby="connection-address-hint"
              placeholder={
                isJenkins
                  ? "https://ci.corp.example/jenkins"
                  : s
                    ? "https://zentao.corp.example"
                    : "http://192.168.1.10:8080"
              }
              readOnly={!!edit}
              value={host}
              onChange={(e) => {
                setHost(e.target.value);
                setToken("");
              }}
            />
          </div>
          <small id="connection-address-hint">
            建议使用 HTTPS。私有 IP 可用 HTTP，但令牌会明文传输。
          </small>
        </Field>
        {isJenkins && (
          <Field title="Jenkins 用户名">
            <input
              aria-label="Jenkins 用户名"
              autoComplete="off"
              placeholder="登录用户名，非显示名称"
              value={user}
              maxLength={256}
              onChange={(e) => {
                setUser(e.target.value);
                setToken("");
              }}
            />
          </Field>
        )}
        <Field
          title={
            isJenkins ? (
              "API Token"
            ) : s ? (
              "禅道 REST v1 令牌"
            ) : (
              <>
                GitLab 访问令牌 <code id="auth-scope">read_api</code>
              </>
            )
          }
        >
          <div className="auth-control">
            <KeyRound size={16} aria-hidden="true" />
            <input
              aria-label={isJenkins ? "API Token" : "访问令牌"}
              aria-describedby={
                s === 0 ? "auth-scope auth-token-hint" : "auth-token-hint"
              }
              type="password"
              autoComplete="new-password"
              value={token}
              placeholder={
                edit
                  ? "输入新令牌，原令牌不会回显"
                  : isJenkins
                    ? "输入 API Token，请勿使用登录密码"
                    : "输入只读访问令牌"
              }
              onChange={(e) => setToken(e.target.value)}
            />
          </div>
          <small id="auth-token-hint">
            <ShieldCheck size={14} aria-hidden="true" />
            令牌由系统保护，不随配置导出。
          </small>
        </Field>
        {edit && isJenkins && (
          <p>当前账号为 {edit.user}，更换服务地址请另建服务。</p>
        )}
        {edit &&
          !isJenkins &&
          (checked &&
          (checked.uid !== edit.uid || checked.user !== edit.user) ? (
            <div className="warn">
              账号将由 {edit.user} 切换为 {checked.user}，引用此认证的{" "}
              {references} 个连接将同步切换，关联任务会重新建立基准。
            </div>
          ) : (
            <p>
              当前账号为 {edit.user}，更新将应用到 {references}{" "}
              个连接。更换服务地址请另建认证。
            </p>
          ))}
      </fieldset>
    </Sheet>
  );
}
/** 连接编辑器只提交名称与认证引用。内嵌新增沿用统一认证表单，返回后保留连接草稿。 */
export function Connect({
  reuse,
  initial,
  edit,
  auths,
  close,
  done,
  sync,
}: {
  reuse?: Authentication;
  initial: number;
  edit?: Connection;
  auths: Authentication[];
  close: () => void;
  done: (c: Connection) => Promise<void>;
  sync: () => Promise<void>;
}) {
  const [name, setName] = useState(edit?.name ?? reuse?.name ?? "");
  const [s, setSource] = useState(initial);
  const [authId, choose] = useState(edit?.authId ?? reuse?.id ?? "");
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const options = auths.filter((a) => a.s === s);
  const selected = options.find((a) => a.id === authId);
  /** 引用已验证的认证，服务地址只能取自认证记录。 */
  async function save() {
    if (!selected || selected.s === jenkins) return;
    setBusy(true);
    try {
      const c = await call({
        op: "connect",
        data: { id: edit?.id, name, s: selected.s, authId: selected.id },
      });
      await done(c);
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Sheet
        center
        title={edit ? "配置连接" : "添加连接"}
        close={() => {
          if (!busy) close();
        }}
        foot={
          <>
            <button className="btn" disabled={busy} onClick={close}>
              取消
            </button>
            <button
              className="btn primary"
              disabled={busy || !name.trim() || !selected}
              onClick={save}
            >
              保存连接
            </button>
          </>
        }
      >
        <fieldset disabled={busy} onChange={() => setError("")}>
          <ServiceTypeField
            value={s}
            taskOnly
            change={
              edit
                ? undefined
                : (i) => {
                    if (i === s) return;
                    setSource(i);
                    choose("");
                    setError("");
                  }
            }
          />
          <Field title="连接名称">
            <input
              aria-label="连接名称"
              autoFocus
              maxLength={64}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={s ? "禅道项目管理" : "研发 GitLab"}
            />
          </Field>
          <Field title="引用认证">
            <div className="line">
              <NativeSelect
                aria-label="引用认证"
                value={authId}
                onChange={(e) => choose(e.target.value)}
              >
                <option value="">
                  {options.length ? "选择已验证的认证" : "暂无可用认证"}
                </option>
                {options.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} · {a.user} · {a.host}
                  </option>
                ))}
              </NativeSelect>
              <button className="btn" onClick={() => setAdding(true)}>
                <Plus size={15} />
                添加认证
              </button>
            </div>
          </Field>
          {selected ? (
            <KV
              data={[
                ["服务地址", selected.host],
                ["验证账号", selected.user],
              ]}
            />
          ) : (
            <p>
              {edit
                ? "原服务地址 · " + edit.host
                : "可选择已有认证，或新增一份供多个连接复用。"}
            </p>
          )}
          {edit &&
            selected &&
            (edit.host !== selected.host ||
              (edit.active &&
                (edit.uid !== selected.uid ||
                  edit.user !== selected.user))) && (
              <div className="warn">
                将从 {edit.host}（{edit.user || "待绑定"}
                ）切换至新地址或账号，关联任务会重新建立基准。
              </div>
            )}
          {error && (
            <p role="alert" className="danger">
              {error}
            </p>
          )}
        </fieldset>
      </Sheet>
      {adding && (
        <AuthEditor
          fixed
          initial={s}
          close={() => setAdding(false)}
          done={async (a) => {
            await sync();
            choose(a.id);
            setAdding(false);
            setError("");
            if (!name.trim()) setName(a.name);
          }}
        />
      )}
    </>
  );
}

/** 进入本机 DWS 选项才读取本机账号，避免普通任务运行时启动 CLI。 */
function DwsEditor({
  close,
  done,
  change,
}: {
  close: () => void;
  done: () => Promise<void>;
  change: (s: number) => void;
}) {
  const [accounts, setAccounts] = useState<DwsAccount[]>([]);
  const [name, setName] = useState("");
  const [profile, choose] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [revision, reload] = useState(0);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    setAccounts([]);
    choose("");
    void call({ op: "dwsAccounts" })
      .then((list) => {
        if (!current) return;
        setAccounts(list);
        if (list.length === 1) choose(list[0].profile);
      })
      .catch((e) => {
        if (current) setError(reason(e));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [revision]);
  const selected = accounts.find((a) => a.profile === profile);
  const suggested = selected
    ? ("DWS · " + selected.org + " · " + selected.user).slice(0, 64)
    : "";
  /** 提交选择并再次检查明确指定的身份，不提交任何令牌。 */
  async function bind() {
    if (!selected) return;
    setSaving(true);
    setError("");
    try {
      await call({
        op: "bindDws",
        profile: selected.profile,
        name: name.trim() || suggested,
      });
      await done();
    } catch (e) {
      setError(reason(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Sheet
      center
      title="添加服务"
      close={() => {
        if (!saving) close();
      }}
      foot={
        <>
          <button className="btn" disabled={saving} onClick={close}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={!selected || saving}
            onClick={bind}
          >
            {saving ? <Loading>正在检查…</Loading> : "检查并保存"}
          </button>
        </>
      }
    >
      <div className="note">
        <Info size={16} className="shrink-0" />
        引用本机钉钉 CLI 的登录账号。令牌由 DWS 管理，不会复制到 Orbit。
      </div>
      <fieldset disabled={saving}>
        <ServiceTypeField value={2} change={change} />
        <Field title="组织与账号">
          <div className="line">
            <NativeSelect
              aria-label="组织与账号"
              loading={loading}
              disabled={loading || !accounts.length}
              value={profile}
              onChange={(e) => {
                choose(e.target.value);
                setError("");
              }}
            >
              <option value="">
                {loading
                  ? "正在读取本机 DWS…"
                  : accounts.length
                    ? "选择组织与账号"
                    : "暂无可选账号"}
              </option>
              {accounts.map((a) => (
                <option key={a.profile} value={a.profile}>
                  {a.org} · {a.user}
                </option>
              ))}
            </NativeSelect>
            <button
              className="btn"
              disabled={loading}
              onClick={() => reload((n) => n + 1)}
            >
              重新检测
            </button>
          </div>
        </Field>
        <Field title="服务名称">
          <input
            aria-label="服务名称"
            maxLength={64}
            value={name}
            placeholder={suggested || "默认使用组织和账号名称"}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        {error && (
          <p className="danger" role="alert">
            {error}
          </p>
        )}
        <p>
          如需登录或更换账号，请在终端运行 <code>dws auth login</code>
          ，完成后点击「重新检测」。
        </p>
      </fieldset>
    </Sheet>
  );
}

/** 本地登录态不代表已验证远端业务权限，分开显示访问和续期截止时间。 */
export function DwsCard({
  status,
  alerts,
  auth,
  now,
  remove,
  sync,
}: {
  auth: DwsAuth;
  status?: DwsStatus;
  alerts: boolean;
  now: number;
  remove: () => void;
  sync: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const state = dwsState(auth, now);
  const options = auth.inbox ?? {
    direct: false,
    mention: false,
    notify: false,
  };
  const enabled = options.direct || options.mention;
  const [feedback, setFeedback] = useState("");
  /** 各账号独立启停，修改接收范围时不影响同机其他应用的订阅。 */
  async function configure(change: Partial<DwsOptions>) {
    setBusy(true);
    setFeedback("");
    try {
      await call({
        op: "dwsOptions",
        id: auth.id,
        data: { ...options, ...change },
      });
      await sync();
    } catch (e) {
      setFeedback(reason(e));
    } finally {
      setBusy(false);
    }
  }
  /** 测试只提交固定的本机提醒，无需等待真实聊天消息。 */
  async function testNotice() {
    setBusy(true);
    try {
      setFeedback(await call({ op: "dwsNoticeTest" }));
    } catch (e) {
      setFeedback(reason(e));
    } finally {
      setBusy(false);
    }
  }
  /** 主动检查时由 DWS 按需续期，执行异常时保留上次确认的记录。 */
  async function inspect() {
    setBusy(true);
    setError("");
    try {
      await call({ op: "testDws", id: auth.id });
      await sync();
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }
  /** 截止日期保留年份，避免跨年误读。 */
  function date(ts: number) {
    return ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "—";
  }
  return (
    <ServiceRow
      id={auth.id}
      service={2}
      name={auth.name}
      account={auth.user}
      usage={
        <span className={enabled && status !== "监听中" ? "danger" : undefined}>
          {status ?? "未开启监听"}
        </span>
      }
      status={
        <Badge tone={!error && state === "已认证" ? "green" : "orange"}>
          {error ? "检查失败" : state}
        </Badge>
      }
    >
      <div className="service-info">
        <KV
          data={[
            ["服务类型", "本机 DWS · 钉钉"],
            ["组织", auth.org],
            ["账号", auth.user],
            ["访问有效期至", date(auth.expires)],
            [
              "续期有效期至",
              auth.refreshable ? date(auth.refreshUntil) : "不可续期",
            ],
            ["上次检查", date(auth.tested)],
          ]}
        />
        {error ? (
          <div className="warn" role="alert">
            {error}。以上为上次检查结果。若续期失败，请运行 dws auth login
            重新登录。
          </div>
        ) : (
          state !== "已认证" && (
            <div className="note">
              {state === "待续期"
                ? "点击「检查登录状态」将自动尝试续期。"
                : "请在终端运行 dws auth login 重新登录，再检查登录状态。"}
            </div>
          )
        )}
      </div>
      <fieldset className="inbox-options service-options" disabled={busy}>
        <div className="between">
          <b>工作台 · 钉钉消息</b>
          <Badge tone={status === "监听中" ? "green" : enabled ? "orange" : ""}>
            {status ?? "未开启"}
          </Badge>
        </div>
        <p>
          启动时静默恢复未读，重连和运行期间自动补查。正文预览只保留在内存中，关闭对应类型后清除。
        </p>
        <Option title="私聊">
          <Toggle
            label="接收私聊"
            on={options.direct}
            change={(direct) => configure({ direct })}
          />
        </Option>
        <Option title="@我">
          <Toggle
            label="接收 @我"
            on={options.mention}
            change={(mention) => configure({ mention })}
          />
        </Option>
        <Option
          title="系统提醒"
          hint={
            !alerts
              ? "全局系统通知已关闭"
              : !enabled
                ? "先开启私聊或 @我"
                : "只显示发送人和类型，不显示正文"
          }
        >
          <Toggle
            label="钉钉系统提醒"
            on={options.notify}
            change={(notify) => configure({ notify })}
          />
        </Option>
        {status === "连接失败" && (
          <button className="link" onClick={() => configure({})}>
            重新连接
          </button>
        )}
        {feedback && <p role="status">{feedback}</p>}
      </fieldset>
      <div className="line flex-wrap">
        <button className="btn" disabled={busy} onClick={inspect}>
          {busy ? <Loading>正在检查…</Loading> : "检查登录状态"}
        </button>
        <button className="btn" disabled={busy || !alerts} onClick={testNotice}>
          测试提醒
        </button>
        <Icon i={Trash2} label="移除服务" disabled={busy} onClick={remove} />
      </div>
    </ServiceRow>
  );
}
