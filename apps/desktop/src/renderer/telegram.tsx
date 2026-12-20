import { useEffect, useState } from "react";
import { Send, Trash2 } from "lucide-react";
import { defaultModel, ModelSelect, usable } from "./model-settings";
import {
  Badge,
  ServiceRow,
  Field,
  Icon,
  KV,
  Option,
  Select,
  Sheet,
  Toggle,
} from "./components";
import {
  botToken,
  telegram,
  serviceNames,
  type ChatChoice,
  type DwsAuth,
  type TelegramState,
  type Replies,
  type Request,
} from "../../../../packages/protocol/src";
const { call } = window.hub;

/** 添加与改名共用同一名称输入，留空时显示原有的服务类型。 */
function TelegramName({
  value,
  change,
}: {
  value: string;
  change: (value: string) => void;
}) {
  return (
    <Field title="服务名称">
      <input
        aria-label="服务名称"
        maxLength={64}
        placeholder={"留空使用 " + serviceNames[telegram]}
        value={value}
        onChange={(e) => change(e.target.value)}
      />
    </Field>
  );
}

/** 两步配对。只在当前弹窗暂存输入，切换服务或关闭时销毁。 */
export function TelegramEditor({
  close,
  done,
  change,
}: {
  close: () => void;
  done: (id: string) => Promise<void>;
  change: (s: number) => void;
}) {
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [pair, setPair] = useState<Replies["telegramPrepare"]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** 先核验机器人，用户在自己的私聊发送命令后再核对归属。 */
  async function submit(save: boolean) {
    setError("");
    if (!botToken.safeParse(token).success) {
      setError("请填写 BotFather 返回的完整 Bot Token");
      return;
    }
    setBusy(true);
    try {
      if (save && pair) {
        const { id } = await call({
          op: "telegramBind",
          name: name.trim() || undefined,
          code: pair.code,
          token,
        });
        setToken("");
        await done(id);
      } else {
        setPair(undefined);
        setPair(await call({ op: "telegramPrepare", token }));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "绑定失败");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Sheet
      center
      title="添加服务"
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
            disabled={busy || !token.trim()}
            onClick={() => submit(!!pair)}
          >
            {busy ? "正在验证…" : pair ? "验证并绑定" : "生成配对口令"}
          </button>
        </>
      }
    >
      <div className="note">
        可添加多个机器人，每个机器人单独配对一个私聊。令牌由系统加密保存，新机器人默认关闭转发。
      </div>
      <fieldset disabled={busy}>
        <Field title="服务类型">
          <Select
            label="服务类型"
            options={[...serviceNames]}
            v={telegram}
            set={change}
          />
        </Field>
        <TelegramName value={name} change={setName} />
        <Field title="Bot Token">
          <input
            aria-label="Bot Token"
            type="password"
            autoComplete="new-password"
            value={token}
            placeholder="粘贴 BotFather 签发的令牌"
            onChange={(e) => {
              setPair(undefined);
              setError("");
              setToken(e.target.value);
            }}
          />
        </Field>
        {pair ? (
          <Field title={"在 Telegram 私聊 @" + pair.username}>
            <p>用接收消息的账号发送以下完整命令，再点击「验证并绑定」。</p>
            <input
              aria-label="配对命令"
              readOnly
              className="font-mono"
              value={"/start " + pair.code}
              onFocus={(e) => e.target.select()}
            />
            <div className="between">
              <small className="muted">10 分钟内有效，请勿转发</small>
              <button className="link" onClick={() => submit(false)}>
                重新生成
              </button>
            </div>
          </Field>
        ) : (
          <p>
            绑定会读取机器人收到的更新。请勿与其他接收程序共用，已有 Webhook
            时会停止配对。
          </p>
        )}
        {error && (
          <p role="alert" className="danger">
            {error}
          </p>
        )}
      </fieldset>
    </Sheet>
  );
}

/** 只在展开已开启的机器人时读取绑定。失效的选择不能用全局默认模型替代。 */
function TelegramModel({
  id,
  disabled,
  change,
}: {
  id: string;
  disabled: boolean;
  change: (choice: ChatChoice) => Promise<boolean>;
}) {
  const [binding, setBinding] = useState<{
    providers: Replies["chatProviders"];
    choice: ChatChoice;
  }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    void Promise.all([
      call({ op: "telegramChatChoice", id }),
      call({ op: "chatProviders" }),
    ])
      .then(([choice, providers]) => {
        if (!active) return;
        if (!choice) throw Error("对话模式已关闭");
        setBinding({ choice, providers });
      })
      .catch((e) => {
        if (active)
          setError(e instanceof Error ? e.message : "无法读取对话模型");
      });
    return () => {
      active = false;
    };
  }, [id, attempt]);

  if (error)
    return (
      <p role="alert" className="warn">
        {error}
        <button className="link" onClick={() => setAttempt(attempt + 1)}>
          重试
        </button>
      </p>
    );
  if (!binding) return <p role="status">正在读取当前模型…</p>;
  const { providers, choice } = binding;
  return (
    <Field title="当前模型">
      <ModelSelect
        label="当前模型"
        providers={providers}
        choice={choice}
        disabled={disabled}
        select={async (next) => {
          // 保存成功后才替换显示值，失败时重新核对可选模型和原绑定。
          if (await change(next)) setBinding({ providers, choice: next });
          else setAttempt(attempt + 1);
        }}
      />
      {usable(providers, choice) ? (
        <p>切换会停止当前回复并开始新对话，原记录保留。</p>
      ) : (
        <p role="alert" className="danger wrap-anywhere">
          {choice.model} 已不可用，请重新选择或在「模型与集成」中启用。
        </p>
      )}
    </Field>
  );
}

/** 在 Telegram 服务行展示接收目标与各账号独立的消息外发权限。 */
export function TelegramCard({
  bot,
  accounts,
  sync,
}: {
  bot: TelegramState;
  accounts: DwsAuth[];
  sync: () => Promise<void>;
}) {
  const [action, setAction] = useState<"rename" | "remove" | "chat">();
  const [expanded, setExpanded] = useState(false);
  const [providers, setProviders] = useState<Replies["chatProviders"]>([]);
  const [choice, setChoice] = useState<ChatChoice>();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, feedback] = useState("");
  const [error, setError] = useState("");
  /** 只展示主进程返回的业务信息。 */
  async function run(
    cmd: Extract<
      Request,
      {
        op:
          | "telegramRemove"
          | "telegramTest"
          | "telegramRoute"
          | "telegramChat"
          | "telegramSwitchModel"
          | "telegramRename";
      }
    >,
  ) {
    setBusy(true);
    feedback("");
    setError("");
    try {
      await call(cmd);
      await sync();
      if (cmd.op === "telegramRename" || cmd.op === "telegramChat")
        setAction(undefined);
      if (cmd.op === "telegramTest") feedback("Telegram 已接收测试消息");
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
      return false;
    } finally {
      setBusy(false);
    }
  }
  /** 首次开启仍需确认默认选择，关闭立即中止本次绑定的生成。 */
  async function toggleChat(enabled: boolean) {
    if (!enabled) return run({ op: "telegramChat", id: bot.id, choice: null });
    setBusy(true);
    setError("");
    feedback("");
    try {
      const models = await call({ op: "chatProviders" });
      setProviders(models);
      setChoice(defaultModel(models));
      setAction("chat");
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法读取模型配置");
    } finally {
      setBusy(false);
    }
  }
  /** 同一账号可向多个私聊转发，每张卡片仅读写自己的授权。 */
  function relay(account: DwsAuth) {
    return account.relays?.find((r) => r.bot === bot.id);
  }
  /** 关闭时清除当前操作的错误，取消改名不会改变列表名称。 */
  function close() {
    if (busy) return;
    setAction(undefined);
    setProviders([]);
    setChoice(undefined);
    setError("");
  }
  const renaming = action === "rename";
  const forwarding = accounts.filter((a) => {
    const route = relay(a);
    return route?.direct || route?.mention;
  }).length;
  const destination = bot.username
    ? "@" + bot.username
    : "绑定 " + bot.id.slice(0, 8);
  return (
    <ServiceRow
      id={bot.id}
      onOpenChange={setExpanded}
      icon={<Send size={23} color="var(--accent)" />}
      name={bot.name || serviceNames[telegram]}
      account={destination}
      usage={
        bot.deliveryError ? (
          <span className="danger">投递异常</span>
        ) : bot.chatEnabled ? (
          forwarding ? (
            "对话 · " + forwarding + " 个账号转发"
          ) : (
            "对话模式"
          )
        ) : forwarding ? (
          forwarding + " 个账号已启用转发"
        ) : (
          "未开启转发"
        )
      }
      status={
        <Badge tone={bot.status === "在线" ? "green" : "orange"}>
          {bot.status}
        </Badge>
      }
    >
      <div className="service-info">
        {bot.owner && (
          <KV
            data={[
              ["机器人", "@" + bot.username],
              ["机器人 ID", String(bot.botId)],
              ["接收私聊 ID", String(bot.owner)],
            ]}
          />
        )}
        {bot.error && (
          <div role="alert" className="warn">
            {bot.error}
          </div>
        )}
        {bot.deliveryError && (
          <div role="alert" className="warn">
            {bot.deliveryError}
          </div>
        )}
        {!!bot.owner && !!accounts.length && (
          <p className="note">
            开启钉钉转发后会向此私聊发送账号名称、发送人和最多 160
            字的消息预览。
            同一账号在多个机器人开启转发时，每个机器人都会收到一份。
          </p>
        )}
      </div>
      {(!!bot.owner || bot.chatEnabled) && (
        <div className="service-options">
          <fieldset className="inbox-options" disabled={busy}>
            <Option
              title="对话模式"
              hint={
                bot.chatEnabled
                  ? "直接发文字提问，/new 新建对话，/stop 停止回复。"
                  : "让配对私聊直接调用大模型，引用钉钉消息仍需确认。"
              }
            >
              <Toggle
                label={destination + " 对话模式"}
                on={!!bot.chatEnabled}
                change={toggleChat}
              />
            </Option>
            {expanded && bot.chatEnabled && (
              <TelegramModel
                id={bot.id}
                disabled={busy || !bot.owner}
                change={(choice) =>
                  run({ op: "telegramSwitchModel", id: bot.id, choice })
                }
              />
            )}
          </fieldset>
          {!accounts.length && <p>如需转发钉钉消息，请先添加本机 DWS。</p>}
          {!!bot.owner &&
            accounts.map((a) => {
              const options = relay(a) ?? {
                bot: bot.id,
                direct: false,
                mention: false,
                reply: false,
              };
              /** 没有转发来源时同步撤销回复权限。 */
              function set(
                key: "direct" | "mention" | "reply",
                value: boolean,
              ) {
                const data = { ...options, [key]: value };
                if (!data.direct && !data.mention) data.reply = false;
                void run({ op: "telegramRoute", id: a.id, data });
              }
              return (
                <fieldset
                  key={a.id}
                  aria-label={destination + " · " + a.name}
                  className="inbox-options"
                  disabled={busy}
                >
                  <b>{a.name}</b>
                  {!a.inbox?.direct && !a.inbox?.mention && (
                    <p>请先在该 DWS 账号开启消息接收。</p>
                  )}
                  {a.inbox?.direct && (
                    <Option title="转发私聊">
                      <Toggle
                        label={a.name + " 转发私聊"}
                        on={options.direct}
                        change={(v) => set("direct", v)}
                      />
                    </Option>
                  )}
                  {a.inbox?.mention && (
                    <Option title="转发 @我">
                      <Toggle
                        label={a.name + " 转发 @我"}
                        on={options.mention}
                        change={(v) => set("mention", v)}
                      />
                    </Option>
                  )}
                  {(options.direct || options.mention) && (
                    <Option
                      title="允许引用回复"
                      hint="在 Telegram 逐条确认后，以本人身份发回钉钉"
                    >
                      <Toggle
                        label={a.name + " 允许引用回复"}
                        on={options.reply}
                        change={(v) => set("reply", v)}
                      />
                    </Option>
                  )}
                </fieldset>
              );
            })}
        </div>
      )}
      {note && <p role="status">{note}</p>}
      {error && !action && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      <div className="line">
        <button
          className="btn"
          disabled={busy}
          onClick={() => {
            setError("");
            setName(bot.name ?? "");
            setAction("rename");
          }}
        >
          修改名称
        </button>
        <button
          className="btn"
          disabled={busy || !bot.owner}
          onClick={() => run({ op: "telegramTest", id: bot.id })}
        >
          发送测试消息
        </button>
        <Icon
          i={Trash2}
          label={"移除 Telegram " + destination}
          disabled={busy}
          onClick={() => {
            setError("");
            setAction("remove");
          }}
        />
      </div>
      {action === "chat" ? (
        <Sheet
          center
          title="开启对话模式"
          close={close}
          foot={
            <>
              <button className="btn" disabled={busy} onClick={close}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={busy || !usable(providers, choice)}
                onClick={() =>
                  choice && run({ op: "telegramChat", id: bot.id, choice })
                }
              >
                确认开启
              </button>
            </>
          }
        >
          <p className="lead">
            {destination} · 机器人 ID {bot.botId}
          </p>
          <Field title="对话模型">
            <ModelSelect
              providers={providers}
              choice={choice}
              select={setChoice}
              label="对话模型"
              disabled={busy}
            />
          </Field>
          {choice ? (
            <p className="note">
              仅接收已配对账号直接发送的文字。提问和本段对话历史会发给所选模型，可能产生费用。回答会发回该私聊，并在
              Orbit「对话」中保存。钉钉转发和引用回复不会发给模型。
            </p>
          ) : (
            <p className="warn">请先在「设置 → 模型与集成」启用一个模型。</p>
          )}
          {error && (
            <p role="alert" className="danger">
              {error}
            </p>
          )}
        </Sheet>
      ) : (
        action && (
          <Sheet
            center
            title={renaming ? "修改服务名称" : "移除 Telegram"}
            close={close}
            foot={
              <>
                <button className="btn" disabled={busy} onClick={close}>
                  取消
                </button>
                {renaming ? (
                  <button
                    className="btn primary"
                    form={"telegram-name-" + bot.id}
                    disabled={busy || name.trim() === (bot.name ?? "")}
                  >
                    保存
                  </button>
                ) : (
                  <button
                    className="btn danger"
                    disabled={busy}
                    onClick={() => run({ op: "telegramRemove", id: bot.id })}
                  >
                    确认移除
                  </button>
                )}
              </>
            }
          >
            {renaming ? (
              <form
                id={"telegram-name-" + bot.id}
                onSubmit={(e) => {
                  e.preventDefault();
                  void run({
                    op: "telegramRename",
                    id: bot.id,
                    name: name.trim() || null,
                  });
                }}
              >
                <p className="muted">仅修改 {destination} 在本机的显示名称。</p>
                <fieldset disabled={busy}>
                  <TelegramName value={name} change={setName} />
                </fieldset>
              </form>
            ) : (
              <p>
                将移除 {destination}{" "}
                的本机令牌和转发授权，该机器人的待确认回复会失效。
                其他机器人不受影响，已发到 Telegram 的消息仍会保留。
              </p>
            )}
            {error && (
              <p role="alert" className="danger">
                {error}
              </p>
            )}
          </Sheet>
        )
      )}
    </ServiceRow>
  );
}
