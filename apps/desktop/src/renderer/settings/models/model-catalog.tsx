import { Loading } from "../../shared/loading";
import { SearchInput } from "../../shared/search-input";
import { useState } from "react";
import { Check, ChevronDown, ChevronUp, Orbit, X } from "lucide-react";
import {
  chatProtocols,
  enabledModels,
  modelRoute,
  modelId,
  type ModelOption,
  type ProviderInput,
} from "@orbit/protocol";
import { Field, Icon, NativeSelect, Toggle } from "../../shared/components";

/** 只展示本机处理过的位图，缺省使用同一套供应商标识。 */
export function ProviderIcon({
  icon,
  size = 19,
}: {
  icon?: string;
  size?: number;
}) {
  return icon ? (
    <img src={icon} width={size} height={size} alt="" />
  ) : (
    <Orbit aria-hidden size={size} color="var(--accent)" />
  );
}
export type Probe = { ok: boolean; detail: string };
type CatalogProps = {
  form: ProviderInput;
  found: string[];
  manual: string;
  enter: (value: string) => void;
  results: Map<string, Probe>;
  patch: (data: Partial<ProviderInput>) => void;
  verify: (model: string) => void;
  fetching: boolean;
  fetchModels: () => void;
};
const authTypes = {
  bearer: "Authorization: Bearer",
  "x-api-key": "x-api-key",
  none: "免认证",
};

/** 已配置和目录候选分开管理，搜索、折叠与获取目录都不改变启用状态。 */
export function ModelCatalog({
  form,
  found,
  manual,
  enter,
  results,
  patch,
  verify,
  fetching,
  fetchModels,
}: CatalogProps) {
  const [search, filter] = useState("");
  const [error, report] = useState("");
  const [expanded, expand] = useState(new Set<string>());
  const [scope, show] = useState("all");
  // 大目录分批显示，搜索始终匹配完整目录。
  const [limit, more] = useState(100);
  const { models, modelOptions = [] } = form;
  const local = form.protocol === "codex";
  const options = new Map(modelOptions.map((o) => [o.id, o]));
  const enabled = enabledModels(form);
  const active = new Set(enabled);
  const term = search.trim().toLowerCase();
  const visible = models.filter(
    (id) =>
      (scope === "all" || active.has(id) === (scope === "enabled")) &&
      (id.toLowerCase().includes(term) ||
        options.get(id)?.name?.toLowerCase().includes(term)),
  );
  const allOpen = !!visible.length && visible.every((id) => expanded.has(id));
  const matches = found.filter((id) => id.toLowerCase().includes(term));

  /** 单项编辑保留原有覆盖字段，避免更新价格等操作重置模型开关。 */
  function update(id: string, delta: Partial<ModelOption>) {
    options.set(id, { id, ...options.get(id), ...delta });
    patch({ modelOptions: [...options.values()] });
  }
  /** 支持粘贴一组编号，任意项无效时保留原输入并且整组不添加。 */
  function add(value?: string) {
    const ids = value
      ? [value]
      : [...new Set(manual.split(/[\s,，]+/).filter(Boolean))];
    if (!ids.length || ids.some((id) => !modelId.safeParse(id).success))
      return report("请填写有效的模型 ID");
    const merged = [...new Set([...models, ...ids])];
    if (merged.length > 500) return report("每个供应商最多配置 500 个模型");
    if (ids.every((id) => active.has(id))) return report("该模型已经启用");
    for (const id of ids)
      if (options.get(id)?.disabled)
        options.set(id, { ...options.get(id)!, disabled: false });
    patch({ models: merged, modelOptions: [...options.values()] });
    show("all");
    report("");
    if (!value) {
      enter("");
      filter("");
    }
  }
  /** 移除配置和对应覆盖项，用户可以在保存前撤销整个表单。 */
  function remove(id: string) {
    options.delete(id);
    patch({
      models: models.filter((m) => m !== id),
      modelOptions: [...options.values()],
    });
    report("");
  }
  return (
    <section className="model-catalog">
      <div className="model-heading">
        <strong>模型管理</strong>
        <small>
          已启用 {enabled.length} / {models.length}
        </small>
        <button className="btn" onClick={fetchModels}>
          {local
            ? fetching
              ? <Loading>连接中…</Loading>
              : found.length
                ? "刷新模型"
                : "连接并获取模型"
            : fetching
              ? <Loading>获取中…</Loading>
              : "获取模型"}
        </button>
      </div>
      <div className="model-tools">
        <div className="model-scope">
          <NativeSelect
            aria-label="筛选模型状态"
            value={scope}
            onChange={(e) => show(e.target.value)}
          >
            <option value="all">全部 {models.length} 个模型</option>
            <option value="enabled">已启用 {enabled.length} 个模型</option>
            <option value="disabled">
              未启用 {models.length - enabled.length} 个模型
            </option>
          </NativeSelect>
        </div>
        <SearchInput
          type="search"
          aria-label="搜索模型名称"
          placeholder="搜索模型名称"
          value={search}
          onChange={(e) => filter(e.target.value)}
        />
        <button
          className="btn"
          disabled={!visible.length}
          onClick={() => expand(new Set(allOpen ? [] : visible))}
        >
          {allOpen ? "全部收起" : "全部展开"}
        </button>
        {!local && (
          <div className="model-manual">
            <div>
              <ProviderIcon size={17} icon={form.icon} />
              <input
                aria-label="手工模型 ID"
                placeholder="手工模型 ID"
                spellCheck={false}
                value={manual}
                onChange={(e) => {
                  enter(e.target.value);
                  report("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) add();
                }}
              />
            </div>
            <button
              className="btn"
              disabled={!manual.trim()}
              onClick={() => add()}
            >
              添加
            </button>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      {!!found.length && (
        <div className="model-found">
          <div className="between">
            <strong>模型目录 · {matches.length}</strong>
            <small>选择模型加入下方列表</small>
          </div>
          <div className="model-options" role="group" aria-label="模型目录">
            {matches.slice(0, limit).map((id) => (
              <button
                key={id}
                aria-pressed={active.has(id)}
                onClick={() =>
                  active.has(id) ? update(id, { disabled: true }) : add(id)
                }
              >
                {active.has(id) && <Check size={13} />}
                {id}
              </button>
            ))}
            {matches.length > limit && (
              <button onClick={() => more(limit + 100)}>显示更多</button>
            )}
            {!matches.length && <p>目录中没有匹配的模型</p>}
          </div>
        </div>
      )}
      <div className="model-rows">
        {!visible.length && (
          <p>
            {models.length
              ? "没有符合条件的模型"
              : local
                ? "连接本地 Codex 后，在模型目录中选择要使用的模型。"
                : "获取供应商的模型目录，或手动添加模型 ID。"}
          </p>
        )}
        {visible.map((id) => {
          const option = options.get(id);
          const route = modelRoute(form, id);
          const open = expanded.has(id);
          const result = results.get(id);
          return (
            <div className="model-item" key={id}>
              <div className="model-summary">
                <button
                  className="model-status"
                  aria-label={"启用 " + id}
                  aria-pressed={active.has(id)}
                  onClick={() => update(id, { disabled: active.has(id) })}
                >
                  {active.has(id) ? "已启用" : "未启用"}
                </button>
                <button
                  className="model-name"
                  aria-label={(open ? "收起 " : "展开 ") + id}
                  aria-expanded={open}
                  onClick={() => {
                    const next = new Set(expanded);
                    if (open) next.delete(id);
                    else next.add(id);
                    expand(next);
                  }}
                >
                  <span className="flex">
                    <span>
                      <ProviderIcon icon={form.icon} />
                      <strong>{route.name}</strong>
                      {result && (
                        <small className={result.ok ? "positive" : "danger"}>
                          {result.ok ? "通过" : "失败"}
                        </small>
                      )}
                    </span>
                    <small>
                      {route.name !== id && id + " · "}
                      {route.protocol === "codex" ? (
                        "本地 Codex · ChatGPT 登录"
                      ) : (
                        <>
                          {chatProtocols[route.protocol]} ·{" "}
                          <span>
                            {authTypes[route.auth]}
                            {!option?.auth && "（默认）"}
                          </span>
                        </>
                      )}
                    </small>
                  </span>
                  {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>
                <Icon
                  i={X}
                  label={"移除模型 " + id}
                  onClick={() => remove(id)}
                />
              </div>
              {open && (
                <div className="model-detail">
                  <div className="provider-grid">
                    <Field title="显示名称">
                      <input
                        aria-label={"显示名称 " + id}
                        placeholder={id}
                        value={option?.name ?? ""}
                        maxLength={100}
                        onChange={(e) =>
                          update(id, { name: e.target.value || undefined })
                        }
                      />
                    </Field>
                    {!local && (
                      <>
                        <Field title="认证方式">
                          <NativeSelect
                            aria-label={"认证方式 " + id}
                            value={option?.auth ?? ""}
                            onChange={(e) =>
                              update(id, {
                                auth: (e.target.value ||
                                  undefined) as ModelOption["auth"],
                              })
                            }
                          >
                            <option value="">跟随协议</option>
                            {Object.entries(authTypes).map(([key, label]) => (
                              <option key={key} value={key}>
                                {label}
                              </option>
                            ))}
                          </NativeSelect>
                        </Field>
                        <Field title="接口协议">
                          <NativeSelect
                            aria-label={"接口协议 " + id}
                            value={option?.protocol ?? ""}
                            onChange={(e) =>
                              update(id, {
                                protocol: (e.target.value ||
                                  undefined) as ModelOption["protocol"],
                              })
                            }
                          >
                            <option value="">跟随供应商</option>
                            {Object.entries(chatProtocols).map(
                              ([key, label]) => (
                                <option key={key} value={key}>
                                  {label}
                                </option>
                              ),
                            )}
                          </NativeSelect>
                        </Field>
                        <Field title="输入 / 输出单价（美元 / 百万 tokens）">
                          <div className="model-rates">
                            {(["inputPrice", "outputPrice"] as const).map(
                              (key) => (
                                <input
                                  key={key}
                                  type="number"
                                  min={0}
                                  step="any"
                                  placeholder="未设置"
                                  value={option?.[key] ?? ""}
                                  aria-label={
                                    (key === "inputPrice"
                                      ? "输入单价 "
                                      : "输出单价 ") + id
                                  }
                                  onChange={(e) =>
                                    update(id, {
                                      [key]: e.target.value
                                        ? Number(e.target.value)
                                        : undefined,
                                    })
                                  }
                                />
                              ),
                            )}
                          </div>
                        </Field>
                      </>
                    )}
                  </div>
                  <div className="between">
                    <span>能力探测</span>
                    <button
                      className="btn"
                      aria-label={"验证 " + id}
                      onClick={() => verify(id)}
                    >
                      验证此模型
                    </button>
                  </div>
                  <p className={result && (result.ok ? "positive" : "danger")}>
                    {result?.detail ??
                      "尚未探测。验证会发送固定短句，可能产生费用。"}
                  </p>
                  <div className="between">
                    {form.useProxy === false ? "供应商已关闭代理" : (
                      <>
                        使用模型代理
                        <Toggle
                          label={"使用模型代理 " + id}
                          on={option?.useProxy !== false}
                          change={(useProxy) => update(id, { useProxy })}
                        />
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
