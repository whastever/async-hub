import { useState } from "react";
import { Send, Trash2 } from "lucide-react";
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
  type DwsAuth,
  type TelegramState,
  type Replies,
  type Request,
} from "../../../../packages/protocol/src";
const { call } = window.hub;

/** 两步配对。只在当前弹窗暂存输入，切换服务或关闭时销毁。 */
export function TelegramEditor({
  close,
  done,
  change,
}: {
  close: () => void;
  done: () => Promise<void>;
  change: (s: number) => void;
}) {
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
        await call({ op: "telegramBind", code: pair.code, token });
        setToken("");
        await done();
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
        使用一个专属机器人接收指令。令牌由系统加密保存，配对后默认关闭所有转发。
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
  const [removing, remove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, feedback] = useState("");
  const [error, setError] = useState("");
  /** 只展示主进程返回的业务信息。 */
  async function run(
    cmd: Extract<
      Request,
      { op: "telegramRemove" | "telegramTest" | "telegramRoute" }
    >,
  ) {
    setBusy(true);
    feedback("");
    setError("");
    try {
      await call(cmd);
      await sync();
      if (cmd.op === "telegramTest") feedback("Telegram 已接收测试消息");
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }
  const forwarding = accounts.filter(
    (a) => a.relay?.bot === bot.id && (a.relay.direct || a.relay.mention),
  ).length;
  return (
    <ServiceRow
      id={bot.id}
      icon={<Send size={23} color="var(--accent)" />}
      name="Telegram Bot"
      account={bot.username ? "@" + bot.username : "—"}
      usage={
        bot.deliveryError ? (
          <span className="danger">转发异常</span>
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
        {!!bot.owner && (
          <p className="note">
            开启后会向该私聊发送账号名称、发送人和最多 160
            字的消息预览。请先确认允许外发。
          </p>
        )}
      </div>
      {!!bot.owner && (
        <div className="service-options">
          {!accounts.length && <p>请先添加本机 DWS 并开启私聊或 @我。</p>}
          {accounts.map((a) => {
            const options =
              a.relay?.bot === bot.id
                ? a.relay
                : { bot: bot.id, direct: false, mention: false, reply: false };
            /** 没有转发来源时同步撤销回复权限。 */
            function set(key: "direct" | "mention" | "reply", value: boolean) {
              const data = { ...options, [key]: value };
              if (!data.direct && !data.mention) data.reply = false;
              void run({ op: "telegramRoute", id: a.id, data });
            }
            return (
              <fieldset key={a.id} className="inbox-options" disabled={busy}>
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
      {error && !removing && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      <div className="line">
        <button
          className="btn"
          disabled={busy || !bot.owner}
          onClick={() => run({ op: "telegramTest", id: bot.id })}
        >
          发送测试消息
        </button>
        <Icon
          i={Trash2}
          label="移除 Telegram"
          disabled={busy}
          onClick={() => {
            setError("");
            remove(true);
          }}
        />
      </div>
      {removing && (
        <Sheet
          center
          title="移除 Telegram"
          close={() => {
            if (!busy) remove(false);
          }}
          foot={
            <>
              <button
                className="btn"
                disabled={busy}
                onClick={() => remove(false)}
              >
                取消
              </button>
              <button
                className="btn danger"
                disabled={busy}
                onClick={() => run({ op: "telegramRemove", id: bot.id })}
              >
                确认移除
              </button>
            </>
          }
        >
          <p>
            将停止轮询、移除本机令牌和转发授权，所有待确认的回复会失效。已发到
            Telegram 的消息仍会保留。
          </p>
          {error && (
            <p role="alert" className="danger">
              {error}
            </p>
          )}
        </Sheet>
      )}
    </ServiceRow>
  );
}
