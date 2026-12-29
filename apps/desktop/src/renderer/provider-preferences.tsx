import { useState, useEffect } from "react";
import type {
  ModelProvider,
  NativeProviderView,
  NativeProviderCommand,
  CodexAccount,
  BedrockSource,
} from "../../../../packages/protocol/src";
import { NativeSelect, Option } from "./components";
import { Group, ScopeCheck } from "./preference-controls";

type Update = NativeProviderCommand["action"];
type Manager = {
  entry?: NativeProviderView["entries"][number];
  revision: string;
  busy: boolean;
  run: (action: Update) => void;
};
/** 用户只填写引用名称，不向渲染进程暴露真实系统环境或服务密钥。 */
function VariableName({
  label,
  manager,
}: {
  label: string;
  manager?: Manager;
}) {
  const [feedback, tell] = useState("");
  const [name, write] = useState("");
  return (
    <div className="preference-form">
      <label>
        {label}
        <input
          className="input"
          autoComplete="off"
          value={name}
          maxLength={128}
          placeholder="例如 MODEL_API_KEY"
          onChange={(e) => {
            write(e.target.value);
            tell("");
          }}
        />
      </label>
      <p role="status">
        {!name
          ? "请填写环境变量名，不要粘贴凭据。"
          : /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
            ? "名称格式有效，未读取变量值，可用性未知。"
            : "变量名无效，不能以数字开头。"}
      </p>
      {/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) && (
        <div className="preference-actions">
          <button
            className="btn"
            onClick={() =>
              void window.hub
                .call({
                  op: "nativeProvider",
                  host: "local",
                  action: { kind: "variable", name },
                })
                .then(
                  (v) => tell(v.message || ""),
                  (e) => tell(e.message),
                )
            }
          >
            检查{name}是否可用
          </button>
          {manager?.entry?.writable &&
            manager.entry.type === "customGateway" && (
              <button
                className="btn"
                title="使用专用模型变量（_API_KEY、_API_TOKEN 或 _ACCESS_TOKEN），不支持内置服务或应用保留变量。"
                disabled={manager.busy}
                onClick={() =>
                  manager.run({
                    kind: "gateway",
                    providerId: manager.entry!.id,
                    name,
                    revision: manager.revision,
                  })
                }
              >
                绑定到 {manager.entry.origin}
              </button>
            )}
        </div>
      )}
      {feedback && <p role="status">{feedback}</p>}
    </div>
  );
}

/** 仅将原生支持的区域和配置身份提交至独立目录。环境变量不经渲染层传值。 */
function Bedrock({ manager }: { manager: Manager }) {
  const [region, choose] = useState(""),
    [profile, name] = useState("default"),
    [auth, select] = useState("配置文件");
  return (
    <Group
      title="AWS Bedrock"
      note="独立登录只支持原生区域和配置身份写入。其他模式仅对本次目录检查使用标准环境变量，不能代办临时授权。示例区域不代表账号有访问权。"
    >
      <div className="preference-form">
        <label>
          AWS 区域
          <input
            className="input"
            placeholder="us-east-1"
            aria-label="AWS 区域"
            list="aws-region-examples"
            value={region}
            maxLength={60}
            onChange={(e) => choose(e.target.value)}
          />
        </label>
        <datalist id="aws-region-examples">
          <option>us-east-1</option>
          <option>us-west-2</option>
          <option>ap-northeast-1</option>
        </datalist>
        {!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region) && (
          <p>请输入区域标识，如 us-east-1。</p>
        )}
        <Option title="凭据来源">
          <NativeSelect
            aria-label="Bedrock 凭据来源"
            value={auth}
            onChange={(e) => select(e.target.value)}
          >
            {[
              "配置文件",
              "自动",
              "环境变量",
              "服务密钥",
              "访问密钥",
              "临时授权",
            ].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </NativeSelect>
        </Option>
        {auth === "配置文件" && (
          <>
            <label>
              AWS 配置身份
              <input
                className="input"
                list="aws-profiles"
                value={profile}
                maxLength={64}
                onChange={(e) => name(e.target.value)}
              />
            </label>
            <datalist id="aws-profiles">
              <option>default</option>
            </datalist>
            <p role="status">
              {/^[\w.-]+$/.test(profile)
                ? "仅记录名称预览，配置身份未验证。"
                : "请输入有效配置名称。"}
            </p>
          </>
        )}
        {auth === "自动" && (
          <p>
            由运行环境选择 Bedrock API 密钥或 AWS 身份，本页不读取系统凭据。
          </p>
        )}
        {auth === "环境变量" && <VariableName label="AWS 访问密钥变量名" />}
        {auth === "服务密钥" && <VariableName label="Bedrock 服务密钥变量名" />}
        {(auth === "访问密钥" || auth === "临时授权") && (
          <div key={auth}>
            <VariableName label="AWS 访问密钥 ID 变量名" />
            <VariableName label="AWS 秘密访问密钥变量名" />
            {auth === "临时授权" && (
              <>
                <VariableName label="AWS 会话令牌变量名" />
                <p>
                  临时凭据需要会话令牌及有效期检查。
                  <button disabled className="btn">
                    请求临时授权
                  </button>
                </p>
              </>
            )}
          </div>
        )}
        {manager.entry?.type === "bedrock" &&
          manager.entry.writable &&
          !["配置文件", "自动"].includes(auth) && (
            <>
              <p>
                下方检查使用标准变量{" "}
                {auth === "服务密钥"
                  ? "AWS_BEARER_TOKEN_BEDROCK"
                  : "AWS_ACCESS_KEY_ID、AWS_SECRET_ACCESS_KEY" +
                    (auth === "临时授权" ? "、AWS_SESSION_TOKEN" : "")}
                。上方自填变量仅检查是否存在，不会替换标准变量。
              </p>
              <button
                className="btn"
                disabled={manager.busy}
                onClick={() =>
                  manager.run({
                    kind: "directory",
                    providerId: manager.entry!.id,
                    revision: manager.revision,
                    aws: auth as BedrockSource,
                  })
                }
              >
                按所选身份核对当前目录
              </button>
            </>
          )}
        {manager.entry?.type === "bedrock" && manager.entry.writable && (
          <button
            className="btn"
            disabled={
              manager.busy ||
              !["配置文件", "自动"].includes(auth) ||
              !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region) ||
              (auth === "配置文件" && !/^[\w.-]{1,64}$/.test(profile))
            }
            onClick={() =>
              manager.run({
                kind: "bedrock",
                revision: manager.revision,
                providerId: manager.entry!.id,
                region,
                profile: auth === "配置文件" ? profile : null,
              })
            }
          >
            保存区域和身份至 {manager.entry.name}
          </button>
        )}
      </div>
    </Group>
  );
}

/** 凭据文件选择只反馈文件名与格式，内容不读取、不上传。 */
function GoogleCloud({ manager }: { manager: Manager }) {
  const [project, write] = useState(""),
    [region, choose] = useState(""),
    [auth, select] = useState("默认凭据"),
    [file, pick] = useState("");
  const valid =
    /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) &&
    /^(?:global|[a-z]+-[a-z]+\d+)$/.test(region);
  return (
    <Group
      title="Google Cloud"
      note="选择项目和区域。独立目录仅写入系统选择器确认的文件路径，预览文件不会用作授权。"
    >
      <div className="preference-form">
        <label>
          云项目 ID
          <input
            className="input"
            value={project}
            maxLength={30}
            placeholder="project-id"
            onChange={(e) => write(e.target.value)}
          />
        </label>
        <label>
          云区域
          <input
            className="input"
            value={region}
            maxLength={50}
            placeholder="us-central1"
            onChange={(e) => choose(e.target.value)}
          />
        </label>
        <p role="status">
          {valid
            ? project + " · " + region + " · 目标未验证"
            : "请填写项目 ID 和区域，确认格式。"}
        </p>
        <Option title="云凭据">
          <NativeSelect
            aria-label="Google Cloud 凭据"
            value={auth}
            onChange={(e) => {
              select(e.target.value);
              pick("");
            }}
          >
            <option>默认凭据</option>
            <option>凭据文件</option>
          </NativeSelect>
        </Option>
        {auth === "凭据文件" ? (
          <>
            <label className="btn pref-file">
              选择凭据文件
              <input
                aria-label="选择云凭据文件"
                type="file"
                accept=".json"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f)
                    pick(
                      /\.json$/i.test(f.name)
                        ? f.name + " · 未读取或验证内容"
                        : "请选择 JSON 文件。",
                    );
                }}
              />
            </label>
            <p>{file || "尚未选择"}</p>
          </>
        ) : (
          <p>应用默认凭据 · 尚未读取，可用性未知。</p>
        )}
        {manager.entry?.type === "gcp" && manager.entry.writable && (
          <button
            className="btn"
            disabled={!valid || manager.busy}
            onClick={() =>
              manager.run({
                kind: "gcp",
                projectId: project,
                location: region,
                revision: manager.revision,
                providerId: manager.entry!.id,
                file: auth === "凭据文件",
              })
            }
          >
            {auth === "凭据文件" ? "选择授权文件并保存" : "保存默认凭据来源"}至{" "}
            {manager.entry.name}
          </button>
        )}
      </div>
    </Group>
  );
}

/** 共享目录只读。用户必须主动加载指定主机，确认后只在可编辑的独立目录调用配置接口。 */
export function ProviderPreferences({
  providers,
}: {
  providers: ModelProvider[];
}) {
  const [host, choose] = useState("local"),
    [hosts, offer] = useState<CodexAccount[]>([]),
    [view, set] = useState<NativeProviderView>(),
    [busy, wait] = useState(false),
    [message, say] = useState("");
  useEffect(() => {
    let active = true;
    void window.hub.call({ op: "state" }).then(
      (s) => {
        if (active)
          offer(
            s.codexAccounts?.filter(
              (a) => a.source === "managed" && a.status === "已登录",
            ) ?? [],
          );
      },
      () => {
        if (active) say("无法读取独立登录列表");
      },
    );
    return () => {
      active = false;
    };
  }, []);
  const [target, select] = useState(""),
    [status, tell] = useState(""),
    [review, ask] = useState(false);
  const options = view?.entries ?? [
    ...providers.map((p) => ({ id: p.id, name: p.name })),
    { id: "aws", name: "AWS Bedrock" },
    { id: "google", name: "Google Cloud" },
  ];
  const choice = options.find((p) => p.id === target);
  /** 展示服务端回读后的状态，不能以成功发送 RPC 代替切换验证。 */
  async function run(action: Update) {
    wait(true);
    say("");
    try {
      const next = await window.hub.call({
        op: "nativeProvider",
        host,
        action,
      });
      set(next);
      select(action.kind === "read" ? next.current : target);
      say(next.message ?? "已读取主机配置");
    } catch (e) {
      say((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const entry = view?.entries.find((p) => p.id === target);
  const manager = { entry, run, busy, revision: view?.revision ?? "" };
  return (
    <>
      <Group
        title="原生模型提供商"
        note="读取所选主机后才可操作。共享主机始终只读。切换只改变独立登录的原生默认值，不修改现有对话或 Orbit 默认模型。"
      >
        <Option
          title="原生主机"
          hint={view?.target || "主动读取前只可预览配置项。"}
        >
          <NativeSelect
            aria-label="提供商主机"
            disabled={busy}
            value={host}
            onChange={(e) => {
              choose(e.target.value);
              set(undefined);
              select("");
              say("");
            }}
          >
            <option value="local">本地主机 · 只读</option>
            {hosts.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </NativeSelect>
          <button
            className="btn"
            disabled={busy}
            onClick={() => void run({ kind: "read" })}
          >
            {busy ? "核对中…" : "读取原生提供商"}
          </button>
        </Option>
        {message && <p role="status">{message}</p>}
        <Option
          title="当前提供商"
          hint={
            view
              ? "当前默认 · " +
                view.current +
                " · 运行中 " +
                view.running +
                " 条"
              : "外部状态未知，选择后可核对切换影响。"
          }
        >
          <NativeSelect
            aria-label="原生当前提供商"
            disabled={busy}
            value={choice?.id ?? ""}
            onChange={(e) => select(e.target.value)}
          >
            <option value="">选择提供商</option>
            {options.map((p) => (
              <option value={p.id} key={p.id}>
                {p.name}
              </option>
            ))}
          </NativeSelect>
          <button
            className="btn"
            disabled={!choice || busy}
            onClick={() => {
              ask(true);
              tell("正在读取会话…");
              void window.hub.call({ op: "chatList" }).then(
                (r) => tell("Orbit 当前运行中 " + r.running.length + " 条。"),
                () => tell("无法核对运行中会话。"),
              );
            }}
          >
            核对切换
          </button>
        </Option>
        {entry && view && (
          <Option
            title={entry.name}
            hint={
              entry.summary +
              " · " +
              (entry.writable
                ? "可在下方更改"
                : "只读，外部管理请联系对应管理员或在 " + view.target + " 核对")
            }
          >
            {view.managed && (
              <button
                className="btn"
                disabled={busy}
                onClick={() =>
                  void run({
                    kind: "directory",
                    revision: view.revision,
                    providerId: entry.id,
                  })
                }
              >
                检查模型目录
              </button>
            )}
          </Option>
        )}
        <details>
          <summary>外部只读配置</summary>
          <p>
            本机 Codex ·
            ~/.codex/config.toml。独立登录目录请在「当前配置」选择对应主机查看。受管值请联系管理员，Orbit
            不补写外部文件。
          </p>
          <button className="btn" disabled>
            编辑外部配置
          </button>
        </details>
        {review && choice && (
          <ScopeCheck
            title="切换原生提供商？"
            close={() => ask(false)}
            action={view ? "切换原生默认值" : "切换并重启"}
            confirm={
              view?.changeable && entry && entry.id !== view.current && !busy
                ? () => {
                    ask(false);
                    void run({
                      kind: "switch",
                      providerId: entry.id,
                      revision: view.revision,
                    });
                  }
                : undefined
            }
            reason={
              view?.changeable
                ? "只重建该主机空闲连接，原有对话接收方不变。"
                : "请先选择允许切换的独立登录并读取原生提供商。"
            }
          >
            目标 · {choice.name}。{status}请先结束相关会话，核对重启影响。
          </ScopeCheck>
        )}
      </Group>
      <Bedrock key={host + "-aws"} manager={manager} />
      <GoogleCloud key={host + "-google"} manager={manager} />
      <Group
        title="环境变量认证"
        note="仅支持向已配置的 HTTPS 网关绑定专用变量名，不传递或展示变量内容。"
      >
        <VariableName
          key={host + "-variable"}
          manager={manager}
          label="凭据环境变量名"
        />
      </Group>
    </>
  );
}
