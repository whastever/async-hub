import { Loading, PageLoading } from "./loading";
import { useEffect, useState } from "react";
import { Circle, PenLine, Plus } from "lucide-react";
import {
  enabledModels,
  modelDestination,
  modelRoute,
  type ChatChoice,
  type ModelProvider,
} from "../../../../packages/protocol/src";
import { Badge, NativeSelect, type ExitGuard } from "./components";
import { ProviderEditor } from "./provider-editor";
import { ProviderIcon } from "./model-catalog";
import "./model-settings.css";

const { call } = window.hub;

/** 新建会话使用默认模型，历史会话即使供应商被删除也不自动改投。 */
export function defaultModel(
  providers: ModelProvider[],
): ChatChoice | undefined {
  const p = providers.find((p) => p.enabled && p.preferred);
  if (p?.preferred)
    return {
      providerId: p.id,
      ...(p.codexAuthId && { codexAuthId: p.codexAuthId }),
      model: p.preferred,
      mode: "chat",
      effort: "auto",
      host: p.host,
      protocol: modelRoute(p, p.preferred).protocol,
    };
}

/** 只匹配仍处于启用状态且与用户选择的地址一致的模型。 */
export function usable(providers: ModelProvider[], choice?: ChatChoice) {
  return providers.find(
    (p) =>
      p.enabled &&
      p.id === choice?.providerId &&
      p.codexAuthId === choice.codexAuthId &&
      p.host === choice.host &&
      modelRoute(p, choice.model).protocol === choice.protocol &&
      enabledModels(p).includes(choice.model),
  );
}

/** 仅保留新目标仍适用的请求参数，切换模型后速度重新跟随配置。 */
export function modelChoice(p: ModelProvider, model: string, choice?: ChatChoice): ChatChoice {
  const { protocol } = modelRoute(p, model);
  return {
    providerId: p.id,
    ...(p.codexAuthId && { codexAuthId: p.codexAuthId }),
    host: p.host,
    protocol,
    model,
    mode: choice?.mode ?? "chat",
    // 切换本地模型时使用新模型的默认档位，离开时不把专属档位带到网关。
    effort:
      protocol === "messages" ||
      protocol === "codex" ||
      choice?.protocol === "codex"
        ? "auto"
        : (choice?.effort ?? "auto"),
  };
}

/** 供应商和模型编号共同标识一个选项，允许多个网关提供同名模型。 */
export function ModelSelect({
  providers,
  choice,
  select,
  label,
  hint,
  disabled,
}: {
  providers: ModelProvider[];
  choice?: ChatChoice;
  select: (value: ChatChoice) => void;
  label: string;
  hint?: string;
  disabled?: boolean;
}) {
  const current = usable(providers, choice);
  const available = providers.filter(
    (p) => p.enabled && enabledModels(p).length,
  );
  return (
    <NativeSelect
      className="model-select"
      data-provider={current?.name}
      aria-label={label}
      title={
        current
          ? current.name +
            " · " +
            choice?.model +
            "\n" +
            modelDestination(current.host) +
            (hint ? " · " + hint : "")
          : "请选择模型"
      }
      value={current ? JSON.stringify([current.id, choice?.model]) : ""}
      disabled={disabled || !available.length}
      onChange={(e) => {
        const [id, model] = JSON.parse(e.target.value);
        const p = providers.find((p) => p.id === id)!;
        select(modelChoice(p, model, choice));
      }}
    >
      {!current && (
        <option value="" disabled>
          {choice ? "模型不可用，请重选" : "请选择模型"}
        </option>
      )}
      {available.map((p) => (
          <optgroup key={p.id} label={p.codexAuthName ? p.name+" · "+p.codexAuthName : p.name}>
          {enabledModels(p).map((model) => {
            // 分组已显示供应商名，辅助功能和悬停提示仍区分不同来源的同名模型。
            const name = modelRoute(p, model).name;
            const fullName = p.name + " · " + name;
            return (
              <option
                key={model}
                value={JSON.stringify([p.id, model])}
                aria-label={fullName}
                title={fullName}
              >
                {name}
              </option>
            );
          })}
        </optgroup>
      ))}
    </NativeSelect>
  );
}

/** 只在用户主动检查时读取已保存连接的目录，避免把本地启用状态当成在线状态。 */
function Connection({
  p,
  guard,
  refresh,
}: ProviderActionProps & { p: ModelProvider }) {
  const [status, set] = useState("");
  const [busy, pending] = useState(false);
  const count = enabledModels(p).length;
  /** 目录不可读时手填的模型仍可能可用，分开报告目录和生成状态。 */
  async function check() {
    pending(true);
    try {
      const { id, host, protocol, catalogPath } = p;
      const ids = await call({
        op: "chatModels",
        data: { id, host, protocol, catalogPath, codexAuthId: p.codexAuthId, useProxy: p.useProxy },
      });
      set("目录可访问 · " + ids.length + " 个模型");
    } catch (e) {
      set("目录检查失败 · " + (e as Error).message);
    } finally {
      pending(false);
    }
  }
  return (
    <div className="connection-row" role="group" aria-label={p.name}>
      <div className="provider-tile">
        <ProviderIcon icon={p.icon} size={23} />
      </div>
      <div className="flex">
        <div className="line">
          <strong>{p.name}</strong>
          {p.preferred && <Badge tone="blue">默认</Badge>}
        </div>
        <p>
          <Circle
            size={7}
            fill="currentColor"
            aria-hidden
            className={p.enabled && count ? "positive" : ""}
          />
          {!p.enabled ? "已停用" : "已启用 " + count + " 个模型"} ·{" "}
          {p.protocol !== "codex" && (p.hasKey ? "密钥已保存 · " : "免认证 · ")}
          {modelDestination(p.host)}
          {p.protocol === "codex" && " · " + (p.codexAuthName ?? "旧版本机登录，编辑时请选择认证")}
        </p>
        {status && (
          <p
            role="status"
            className={status.includes("失败") ? "danger" : "positive"}
          >
            {status}
          </p>
        )}
      </div>
      <button
        className="btn"
        aria-label={"检查连接 " + p.name}
        disabled={busy}
        onClick={check}
      >
        {busy ? <Loading>检查中…</Loading> : "检查连接"}
      </button>
      <ProviderAction
        provider={p}
        guard={guard}
        refresh={async () => {
          set("");
          await refresh();
        }}
      />
    </div>
  );
}

type ProviderActionProps = {
  guard: ExitGuard;
  refresh: () => Promise<void>;
};

/** 新增入口和每个供应商行分别控制自己的弹窗，关闭即卸载整份草稿。 */
function ProviderAction({
  provider,
  guard,
  refresh,
}: ProviderActionProps & { provider?: ModelProvider }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className={provider ? "btn" : "btn primary"}
        aria-label={provider ? "编辑 " + provider.name : undefined}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {provider ? (
          <>
            <PenLine size={14} aria-hidden="true" /> 编辑
          </>
        ) : (
          <>
            <Plus size={15} aria-hidden="true" /> 新增供应商
          </>
        )}
      </button>
      {open && (
        <ProviderEditor
          provider={provider}
          guard={guard}
          close={() => setOpen(false)}
          saved={async () => {
            await refresh();
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

/** 设置页仅加载供应商公开信息，默认模型始终由引擎确定。 */
export function useModelSettings(guard: ExitGuard) {
  const [data, set] = useState<ModelProvider[]>();
  const [error, setError] = useState("");
  /** 保存、删除、切换默认值和引擎重连后获取最新配置。 */
  async function refresh(action?: () => Promise<unknown>) {
    try {
      setError("");
      await action?.();
      set(await call({ op: "chatProviders" }));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  useEffect(() => {
    void refresh();
    return window.hub.listen((e) => {
      if (e.kind === "online") void refresh();
    });
  }, []);
  const providers = data ?? [];
  const preferred = defaultModel(providers);
  return {
    hint: providers.length
      ? "已配置 " + providers.length + " 家，密钥由系统保护"
      : "支持 API Key、免认证服务或本地 Codex 登录",
    add: data ? (
      <ProviderAction guard={guard} refresh={refresh} />
    ) : (
      !error && <PageLoading variant="inline" label="正在读取模型供应商" />
    ),
    list: (
      <>
        {error && (
          <p role="alert" className="danger">
            {error}
          </p>
        )}
        {!!providers.length && (
          <div className="connection-list" role="group" aria-label="供应商列表">
            {providers.map((p) => (
              <Connection key={p.id} p={p} guard={guard} refresh={refresh} />
            ))}
          </div>
        )}
      </>
    ),
    select: preferred ? (
      <ModelSelect
        label="默认模型"
        providers={providers}
        choice={preferred}
        select={(c) =>
          refresh(() =>
            call({ op: "chatDefault", id: c.providerId, model: c.model }),
          )
        }
      />
    ) : (
      data && <Badge>未配置</Badge>
    ),
  };
}
