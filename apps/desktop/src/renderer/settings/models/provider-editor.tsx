import { Loading } from "../../shared/loading";
import { SearchInput } from "../../shared/search-input";
import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, Settings } from "lucide-react";
import {
  chatProtocols,
  codexEffortLabels,
  codexHost,
  catalogPath,
  enabledModels,
  modelDestination,
  modelHost,
  modelRoute,
  usesModelProxy,
  providerInput,
  type ModelAccess,
  type CodexAccount,
  type ModelProvider,
  type ProviderInput,
} from "@orbit/protocol";
import {
  Field,
  Icon,
  NativeSelect,
  Sheet,
  Toggle,
  type ExitGuard,
} from "../../shared/components";
import { ModelCatalog, ProviderIcon, type Probe } from "./model-catalog";
import { findProviderIcons } from "./provider-icons";

const { call } = window.hub;
const templates = [
  { label: "自定义兼容供应商", name: "", host: "", protocol: "chat" },
  {
    label: "OpenAI · Chat Completions",
    name: "OpenAI",
    host: "https://api.openai.com/v1",
    protocol: "chat",
  },
  {
    label: "OpenAI · Responses",
    name: "OpenAI",
    host: "https://api.openai.com/v1",
    protocol: "responses",
  },
  {
    label: "Anthropic · Messages",
    name: "Anthropic",
    host: "https://api.anthropic.com/v1",
    protocol: "messages",
  },
  {
    label: "本机 · Ollama",
    name: "Ollama",
    host: "http://127.0.0.1:11434/v1",
    protocol: "chat",
  },
  {
    label: "本地 Codex · ChatGPT",
    name: "本地 Codex",
    host: codexHost,
    protocol: "codex",
  },
] as const;
type Props = {
  provider?: ModelProvider;
  guard: ExitGuard;
  saved: () => Promise<void>;
  close: () => void;
};

/** 旧数据没有目录、权限或逐模型设置时，沿用原有默认值，不回填任何凭据。 */
function initialForm(provider?: ModelProvider): ProviderInput {
  if (!provider)
    return {
      name: "",
      host: "",
      protocol: "chat",
      enabled: true,
      models: [],
      catalogPath: "/models",
      allowProjects: true,
      useProxy: true,
    };
  const { hasKey, preferred, codexAuthName, ...fields } = provider;
  return {
    ...fields,
    catalogPath:
      fields.protocol === "codex"
        ? undefined
        : (fields.catalogPath ?? "/models"),
    allowProjects: fields.allowProjects ?? true,
  };
}

/** 位图经本机缩放后只保留小尺寸 PNG，不存路径、元数据或 SVG。 */
async function readIcon(file: File) {
  if (
    !["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
    file.size > 2 * 1024 * 1024
  )
    throw Error("请选择 2 MB 以内的 PNG、JPEG 或 WebP 图标");
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const scale = 64 / Math.max(bitmap.width, bitmap.height);
    const w = scale * bitmap.width,
      h = scale * bitmap.height;
    canvas
      .getContext("2d")!
      .drawImage(bitmap, (64 - w) / 2, (64 - h) / 2, w, h);
    return canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
  }
}

/** 每次打开弹窗只初始化目标供应商，密钥输入、目录和探测结果随弹窗销毁。 */
export function ProviderEditor({ provider, guard, saved, close }: Props) {
  const [form, setForm] = useState(() => initialForm(provider));
  const local = form.protocol === "codex";
  const [accounts, setAccounts] = useState<CodexAccount[]>();
  useEffect(() => {
    if (!local) return;
    let active = true;
    void call({ op: "codexAccounts", action: { kind: "list" } })
      .then((rows) => {
        if (active) setAccounts(rows);
      })
      .catch(() => {
        if (active) setAccounts([]);
      });
    return () => {
      active = false;
    };
  }, [local]);
  const [manual, enter] = useState("");
  const [found, setFound] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  // 保存和删除已经提交给引擎，等待结果期间不允许误关弹窗。
  const persisting = busy === "save" || busy === "remove";
  const [error, report] = useState("");
  const [notice, notify] = useState("");
  const [visible, reveal] = useState(false);
  const [pricing, explain] = useState(false);
  const [results, record] = useState(new Map<string, Probe>());
  const [dialog, ask] = useState<"remove" | "probe">();
  const [iconQuery, searchIcons] = useState<string>();
  const iconButton = useRef<HTMLButtonElement>(null);
  const icon = useRef<HTMLInputElement>(null);
  // 退出编辑区后不再启动下一条可能收费的探测，已发出的单次请求由引擎超时处理。
  const stop = useRef(false);
  const dirty =
    !!manual.trim() ||
    JSON.stringify(form) !== JSON.stringify(initialForm(provider));
  const changed =
    provider &&
    !local &&
    (provider.host !== modelHost.safeParse(form.host).data ||
      provider.protocol !== form.protocol);
  const enabled = enabledModels(form);
  const template = templates.findIndex(
    (t) => t.host === form.host && t.protocol === form.protocol,
  );
  useEffect(
    () => () => {
      stop.current = true;
    },
    [],
  );

  /** 更换目标时丢弃刚输入的认证信息。仅在探测条件改变时清理对应结果。 */
  function patch(delta: Partial<ProviderInput>) {
    if ("host" in delta || "protocol" in delta) {
      delta.token = undefined;
      reveal(false);
    }
    if ("token" in delta || "catalogPath" in delta || "codexAuthId" in delta || "useProxy" in delta) {
      setFound([]);
      record(new Map());
    } else if (delta.models || delta.modelOptions) {
      const next = { ...form, ...delta };
      record(
        new Map(
          [...results].filter(([id]) => {
            const before = modelRoute(form, id),
              after = modelRoute(next, id);
            return (
              next.models.includes(id) &&
              before.protocol === after.protocol &&
              before.auth === after.auth &&
              usesModelProxy(form, id) === usesModelProxy(next, id)
            );
          }),
        ),
      );
    }
    report("");
    notify("");
    setForm({ ...form, ...delta });
  }
  /** HTTP 模板间保留模型。切换到本机登录或切回时清空另一种连接的草稿和测试状态。 */
  function applyTemplate(index: number) {
    const { name, host, protocol } = templates[index];
    const switching = local !== (protocol === "codex");
    if (switching) {
      enter("");
      explain(false);
    }
    patch({
      ...(switching
        ? {
            models: [],
            modelOptions: undefined,
            pricingUrl: undefined,
            codexEffort: undefined,
            codexAuthId: undefined,
          }
        : {}),
      name:
        !form.name || templates.some((t) => t.name === form.name)
          ? name
          : form.name,
      host,
      protocol,
      catalogPath: protocol === "codex" ? undefined : "/models",
    });
  }
  /** 收起图标库并把键盘焦点还给入口，避免跳到表单外。 */
  function closeIcons() {
    searchIcons(undefined);
    iconButton.current?.focus();
  }

  /** 读图时锁定表单，异步解码失败不替换原图标。 */
  async function upload(file: File) {
    setBusy("icon");
    try {
      patch({ icon: await readIcon(file) });
      searchIcons(undefined);
    } catch {
      report("请选择有效的 PNG、JPEG 或 WebP 图标，最大 2 MB");
    } finally {
      setBusy("");
    }
  }

  /** 校验实际请求的根地址，改址、改协议均不得隐式复用旧密钥。 */
  function access(): ModelAccess {
    if (local) {
      if (
        !accounts?.some(
          (a) => a.id === form.codexAuthId && a.status === "已登录",
        )
      )
        throw Error("请选择可用认证，或先到「认证管理」添加并验证 Codex 服务");
      return {
        id: form.id,
        useProxy: form.useProxy,
        protocol: "codex",
        host: codexHost,
        codexAuthId: form.codexAuthId,
      };
    }
    const host = modelHost.safeParse(form.host);
    if (!host.success)
      throw Error("请填写有效的 HTTP 或 HTTPS 服务地址，不含账号、参数或锚点");
    if (changed && provider.hasKey && form.token === undefined)
      throw Error("更改地址或协议后请重新填写密钥，或选择清除密钥");
    if (form.token && !/^[!-~]{1,4096}$/.test(form.token))
      throw Error("API Key 不能包含空格或换行");
    const path = catalogPath.safeParse(form.catalogPath);
    if (!path.success)
      throw Error(
        "模型目录路径请填写 /models 等站内路径，不含域名、参数或上级路径",
      );
    return {
      id: form.id,
      useProxy: form.useProxy,
      protocol: form.protocol,
      host: host.data,
      token: form.token,
      catalogPath: path.data,
    };
  }

  /** 只合并价格源中与本地编号完全相同的价格，不向价格源提交任何模型或连接参数。 */
  async function updatePrices() {
    const url = modelHost.safeParse(form.pricingUrl);
    if (!url.success)
      throw Error(
        "请填写有效的 HTTP 或 HTTPS 价格源地址，不含账号、参数或锚点",
      );
    const rates = new Map(
      (await call({ op: "chatPrices", url: url.data, useProxy: form.useProxy })).map((row) => [
        row.id,
        row,
      ]),
    );
    const options = new Map(form.modelOptions?.map((o) => [o.id, o]));
    const matched = form.models.filter((id) => rates.has(id));
    if (!matched.length) throw Error("价格表中没有匹配当前列表的模型 ID");
    for (const id of matched)
      options.set(id, { ...options.get(id), ...rates.get(id)! });
    patch({ modelOptions: [...options.values()] });
    notify("已更新 " + matched.length + " 个模型的单价，保存供应商后生效。");
  }

  /** 每个模型发送一次固定短句，区分本机事件、SSE 和普通文本。 */
  async function probe(data: ModelAccess, model?: string) {
    const targets = model ? [model] : enabled;
    if (!targets.length) throw Error("请先添加并启用模型");
    stop.current = false;
    const next = new Map(results);
    let success = 0,
      failed = 0;
    for (const id of targets) {
      if (stop.current) break;
      notify(
        "正在验证 " +
          (success + failed + 1) +
          " / " +
          targets.length +
          " · " +
          id,
      );
      const { protocol, auth } = modelRoute(form, id);
      try {
        const { streaming } = await call({
          op: "chatTest",
          data: { ...data, useProxy: usesModelProxy(form, id) },
          model: id,
          ...(protocol === "codex" ? {} : { modelProtocol: protocol, auth }),
        });
        next.set(id, {
          ok: true,
          detail:
            "文本请求成功 · " +
            (streaming
              ? local
                ? "收到 Codex 流式回复"
                : "收到 SSE 流式回复"
              : local
                ? "收到 Codex 完整回复"
                : "收到 JSON 回复，未观察到流式输出"),
        });
        success++;
      } catch (e) {
        const detail = (e as Error).message;
        next.set(id, { ok: false, detail });
        failed++;
        if (model) report(detail);
      }
      record(new Map(next));
    }
    if (model) notify(success ? model + " 连接成功" : "");
    else
      notify(
        (stop.current ? "已停止后续探测" : "能力探测完成") +
          " · " +
          success +
          " 个模型请求成功，" +
          failed +
          " 个失败。展开模型可查看结果。",
      );
  }

  /** 分开处理目录、价格、计费测试、保存和删除，避免正常保存触发联网。 */
  async function run(
    action: "models" | "prices" | "test" | "probe" | "save" | "remove",
    model?: string,
  ) {
    ask(undefined);
    report("");
    notify("");
    setBusy(action);
    reveal(false);
    try {
      if (action === "remove" && provider) {
        await call({ op: "chatRemoveProvider", id: provider.id });
        return await saved();
      }
      if (action === "prices") return await updatePrices();
      const data = access();
      if (action === "models") {
        const ids = await call({ op: "chatModels", data });
        setFound(ids);
        if (local && !form.models.length && ids.length) {
          patch({ models: [ids[0]] });
          notify(
            "已连接本地 Codex，已选中 " + ids[0] + "。保存后可在对话中选择。",
          );
        } else notify("已获取 " + ids.length + " 个模型，请在目录中选择。");
      }
      if (action === "test" || action === "probe") {
        await probe(
          data,
          action === "test" ? (model ?? enabled[0]) : undefined,
        );
      }
      if (action === "save") {
        if (manual.trim())
          throw Error("请先点击「添加」加入手工模型，或清空手工模型 ID");
        if (!form.name.trim()) throw Error("请填写供应商名称");
        if (!form.models.length) throw Error("请至少添加一个模型");
        if (form.pricingUrl && !modelHost.safeParse(form.pricingUrl).success)
          throw Error("请检查价格源地址");
        const checked = providerInput.safeParse(form);
        if (!checked.success)
          throw Error("请检查名称、模型 ID 和单价，单价应为非负数");
        await call({ op: "chatSaveProvider", data: checked.data });
        await saved();
      }
    } catch (e) {
      report((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  return (
    <Sheet
      center
      wide
      title={provider ? "编辑供应商 · " + provider.name : "新增供应商"}
      dirty={!persisting && dirty}
      exitGuard={guard}
      close={() => {
        if (!persisting) close();
      }}
      foot={(requestClose) => (
        <>
          {provider && (
            <button
              className="link danger provider-delete"
              disabled={!!busy}
              onClick={() => ask("remove")}
            >
              删除供应商
            </button>
          )}
          <div className="provider-feedback">
            {error && (
              <div role="alert" className="danger">
                {error}
              </div>
            )}
            {notice && (
              <div role="status">
                {busy === "probe" ? <Loading>{notice}</Loading> : notice}
                {busy === "probe" && (
                  <button
                    className="link"
                    onClick={() => {
                      stop.current = true;
                      notify("正在等待当前请求结束…");
                    }}
                  >
                    停止后续探测
                  </button>
                )}
              </div>
            )}
            {!notice &&
              !error &&
              (dirty
                ? "更改尚未保存"
                : !provider &&
                  (local ? "选择认证并获取模型" : "填写服务地址并添加模型"))}
          </div>
          <button className="btn" disabled={persisting} onClick={requestClose}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={!!busy || !dirty || (local && !form.models.length)}
            onClick={() => run("save")}
          >
            {busy === "save" ? <Loading>保存中…</Loading> : "保存供应商"}
          </button>
        </>
      )}
    >
      <div className="provider-editor">
        <fieldset className="provider-form" disabled={!!busy}>
          <section className="provider-config" aria-label="供应商设置">
            <div className="provider-header">
              <div
                className="provider-brand"
                role="group"
                aria-label="供应商图标"
              >
                <span className="provider-preview">
                  <ProviderIcon icon={form.icon} size={30} />
                </span>
                <input
                  hidden
                  ref={icon}
                  type="file"
                  aria-label="上传供应商图标"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void upload(file);
                  }}
                />
                <button
                  className="link"
                  ref={iconButton}
                  aria-expanded={iconQuery !== undefined}
                  onClick={() =>
                    searchIcons(iconQuery === undefined ? "" : undefined)
                  }
                >
                  {iconQuery === undefined ? "更换图标" : "收起图标"}
                </button>
                <button
                  className="link"
                  disabled={!form.icon}
                  onClick={() => {
                    patch({ icon: undefined });
                    closeIcons();
                  }}
                >
                  恢复默认
                </button>
              </div>
            </div>
            {iconQuery !== undefined && (
              <section
                className="provider-icon-picker"
                aria-label="供应商图标库"
                onKeyDown={(event) => {
                  if (
                    event.key === "Escape" &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    closeIcons();
                  }
                }}
              >
                <div>
                  <SearchInput
                    autoFocus
                    type="search"
                    aria-label="搜索供应商图标"
                    placeholder="搜索供应商图标"
                    value={iconQuery}
                    onChange={(event) => searchIcons(event.target.value)}
                  />
                  <button className="btn" onClick={() => icon.current?.click()}>
                    上传本地图标
                  </button>
                </div>
                <div className="provider-icon-options" key={iconQuery}>
                  {findProviderIcons(iconQuery).map((item) => (
                    <button
                      key={item.id}
                      title={item.name}
                      aria-pressed={item.src === form.icon}
                      onClick={() => {
                        patch({ icon: item.src });
                        closeIcons();
                      }}
                    >
                      <ProviderIcon icon={item.src} size={26} />
                      <span>{item.name}</span>
                    </button>
                  ))}
                </div>
                <p>未找到匹配图标，可换个关键词或上传本地图标。</p>
              </section>
            )}
            <div className="provider-grid">
              <Field title="供应商名称">
                <input
                  aria-label="供应商名称"
                  placeholder="例如，团队网关"
                  maxLength={100}
                  value={form.name}
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </Field>
              <Field title="快捷模板">
                <NativeSelect
                  aria-label="快捷模板"
                  disabled={!!provider && local}
                  value={Math.max(0, template)}
                  onChange={(e) => applyTemplate(Number(e.target.value))}
                >
                  {templates.map((t, i) => (
                    <option
                      key={t.label}
                      value={i}
                      disabled={
                        !!provider && (t.protocol === "codex") !== local
                      }
                    >
                      {t.label}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              {!local && (
                <>
                  <Field title="服务地址">
                    <input
                      aria-label="服务地址"
                      title={form.host}
                      spellCheck={false}
                      placeholder="https://api.example.com/v1"
                      value={form.host}
                      onChange={(e) => patch({ host: e.target.value })}
                    />
                  </Field>
                  <Field title="模型目录路径">
                    <input
                      aria-label="模型目录路径"
                      spellCheck={false}
                      placeholder="/models"
                      value={form.catalogPath}
                      onChange={(e) => patch({ catalogPath: e.target.value })}
                    />
                  </Field>
                  <Field title={provider?.hasKey ? "替换 API Key" : "API Key"}>
                    <div className="provider-input">
                      <input
                        aria-label="API Key"
                        type={visible ? "text" : "password"}
                        autoComplete="new-password"
                        spellCheck={false}
                        value={form.token ?? ""}
                        placeholder={
                          form.token === ""
                            ? "保存后将清除密钥"
                            : provider?.hasKey
                              ? changed
                                ? "地址或协议已改变，请重新填写"
                                : "已保存，留空保留现有密钥"
                              : "免认证服务可留空"
                        }
                        onChange={(e) =>
                          patch({ token: e.target.value || undefined })
                        }
                      />
                      <Icon
                        i={visible ? EyeOff : Eye}
                        label={visible ? "隐藏输入的密钥" : "查看输入的密钥"}
                        disabled={!form.token}
                        onClick={() => reveal(!visible)}
                      />
                    </div>
                  </Field>
                  <Field title="默认接口协议">
                    <NativeSelect
                      aria-label="默认接口协议"
                      value={form.protocol}
                      onChange={(e) =>
                        patch({
                          protocol: e.target.value as ModelAccess["protocol"],
                        })
                      }
                    >
                      {Object.entries(chatProtocols).map(([id, label]) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                  <div className="provider-pricing">
                    <Field title="价格源地址">
                      <div className="provider-input">
                        <input
                          aria-label="价格源地址"
                          title={form.pricingUrl}
                          placeholder="可选，JSON 地址"
                          spellCheck={false}
                          value={form.pricingUrl ?? ""}
                          onChange={(e) =>
                            patch({ pricingUrl: e.target.value || undefined })
                          }
                        />
                        <button
                          className="btn"
                          disabled={!form.pricingUrl || !form.models.length}
                          onClick={() => run("prices")}
                        >
                          更新价格
                        </button>
                        <Icon
                          i={Settings}
                          label="价格源格式说明"
                          aria-expanded={pricing}
                          onClick={() => explain(!pricing)}
                        />
                      </div>
                    </Field>
                  </div>
                </>
              )}
              {local && (
                <Field title="Codex 认证">
                  <NativeSelect
                    aria-label="Codex 认证"
                    loading={!accounts}
                    value={form.codexAuthId ?? ""}
                    disabled={!accounts?.length}
                    onChange={(e) => patch({ codexAuthId: e.target.value })}
                  >
                    <option value="" disabled>
                      {!accounts || accounts.length
                        ? "请选择认证"
                        : "请先到认证管理添加 Codex"}
                    </option>
                    {accounts?.map((a) => (
                      <option
                        key={a.id}
                        value={a.id}
                        disabled={a.status !== "已登录"}
                      >
                        {a.name} · {a.displayEmail} · {a.status}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>
              )}
              {local && (
                <Field title="默认推理强度">
                  <NativeSelect
                    aria-label="默认推理强度"
                    value={form.codexEffort ?? ""}
                    onChange={(e) =>
                      patch({ codexEffort: e.target.value || undefined })
                    }
                  >
                    <option value="">跟随本机 Codex</option>
                    {[...codexEffortLabels].map(([id, label]) =>
                      id === "auto" ? null : (
                        <option key={id} value={id}>
                          {label}（{id}）
                        </option>
                      ),
                    )}
                  </NativeSelect>
                </Field>
              )}
            </div>
            {local && (
              <p className="provider-note">
                {!form.codexAuthId &&
                  "可在「认证管理 → 添加服务」中添加 Codex。"}
                消息和附件将发送给 OpenAI，使用所选账号的额度。
                {provider &&
                  provider.codexAuthId !== form.codexAuthId &&
                  " 更换认证后，已有对话需重新选择模型并确认是否携带历史。"}
              </p>
            )}
            {pricing && (
              <p className="provider-note">
                匿名读取 JSON，按模型 ID 匹配。如{" "}
                <code>{'{"data":[{"id":"demo","input":1,"output":2}]}'}</code>
                ，单位为美元 / 百万 tokens。也可提供按单个 token 计价的
                pricing.prompt 和 pricing.completion。单价仅供参考。
              </p>
            )}
            {/^http:/i.test(form.host.trim()) && (
              <p>HTTP 会明文传输密钥和对话，建议使用 HTTPS。</p>
            )}

            <div className="provider-permissions">
              <label>
                启用供应商
                <Toggle
                  label="启用供应商"
                  on={form.enabled}
                  change={(enabled) => patch({ enabled })}
                />
              </label>
              <label title="未配置代理地址时沿用原连接方式。展开单个模型可关闭代理。">
                使用模型代理
                <Toggle
                  label="使用模型代理"
                  on={form.useProxy !== false}
                  change={(useProxy) => patch({ useProxy })}
                />
              </label>
              <label>
                允许项目使用此供应商
                <Toggle
                  label="允许项目使用此供应商"
                  on={form.allowProjects ?? true}
                  change={(allowProjects) => patch({ allowProjects })}
                />
              </label>
            </div>
            {!local && (
              <button
                className="link"
                disabled={!provider?.hasKey && !form.token}
                onClick={() => {
                  reveal(false);
                  patch({
                    token:
                      form.token === "" || !provider?.hasKey ? undefined : "",
                  });
                }}
              >
                {form.token === "" ? "撤销清除" : "清除密钥"}
              </button>
            )}
          </section>
          <section className="provider-models" aria-label="模型管理">
            <ModelCatalog
              key={local ? "codex" : "http"}
              form={form}
              found={found}
              manual={manual}
              enter={enter}
              patch={patch}
              results={results}
              verify={(id) => run("test", id)}
              fetching={busy === "models"}
              fetchModels={() => run("models")}
            />
            <p className="probe-hint">
              验证会向首个启用模型发送测试短句。能力探测会逐个验证，可能产生费用。
            </p>
            <div className="provider-actions">
              <button
                className="btn"
                disabled={!enabled.length}
                onClick={() => run("test")}
              >
                验证真实请求
              </button>
              <button
                className="btn"
                disabled={!enabled.length}
                onClick={() => ask("probe")}
              >
                能力探测
              </button>
            </div>
          </section>
        </fieldset>
      </div>
      {dialog && (
        <Sheet
          center
          title={dialog === "remove" ? "删除供应商？" : "探测模型能力？"}
          close={() => ask(undefined)}
          foot={
            <>
              <button className="btn" onClick={() => ask(undefined)}>
                取消
              </button>
              <button
                className={dialog === "remove" ? "btn danger" : "btn primary"}
                onClick={() => run(dialog)}
              >
                {dialog === "remove" ? "确认删除" : "开始探测"}
              </button>
            </>
          }
        >
          {dialog === "remove" ? (
            <p>
              将删除「{provider?.name}
              」的配置和密钥。已保存的对话保留，继续时需重新选择模型。
            </p>
          ) : (
            <p>
              将向 {modelDestination(form.host)} 的 {enabled.length}{" "}
              个已启用模型各发送一次「请只回复
              OK」，检查文本和流式回复。请求可能计费，不发送会话历史或附件。
            </p>
          )}
        </Sheet>
      )}
    </Sheet>
  );
}
