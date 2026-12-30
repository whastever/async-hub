import { randomUUID } from "node:crypto";
import {
  redact,
  type ChatChoice,
  type UsageEntry,
  type UsagePurpose,
  type ModelOption,
  type RequestUnits,
} from "@orbit/protocol";
import { fingerprint } from "../agent/agent-access";
import type { StoredProvider } from "../store";

export type UsageLink = {
  purpose: UsagePurpose;
  attempt?: string;
  action?: string;
  thread?: string;
  turn?: string;
  submission?: string;
  project?: string;
};
export type PriceSource = Pick<
  StoredProvider,
  | "id"
  | "host"
  | "protocol"
  | "cipher"
  | "pricingUrl"
  | "modelOptions"
  | "codexAuthId"
>;
type RecordData = Record<string, unknown>;

/** 计量的本机指纹包含连接、计价目录与身份，任何一项变化都不能跨界补价。 */
export function priceKey(source: PriceSource) {
  return fingerprint([
    source.id,
    source.host,
    source.protocol,
    source.cipher ?? null,
    source.pricingUrl ?? null,
    source.codexAuthId ?? null,
  ]);
}
/** 匿名显示本机账号，永不存放输入令牌、登录名或供应商原始响应。 */
export function accountLabel(identity: string) {
  return fingerprint(["usage", identity]).slice(0, 12);
}
/** 只有本连接明确保存的同模型价格可计费，价格和估算一起冻结。 */
export function rate(
  row: UsageEntry,
  options: ModelOption[] | undefined,
  key: string,
  filled?: number,
) {
  if (row.source !== "HTTP" || row.usd !== undefined) return;
  if (!row.price) {
    const model = row.reported ?? row.requested;
    const option = options?.find((x) => x.id === model);
    if (option?.inputPrice === undefined || option.outputPrice === undefined)
      return;
    row.price = {
      input: option.inputPrice,
      output: option.outputPrice,
      version: fingerprint([
        key,
        model,
        option.inputPrice,
        option.outputPrice,
      ]).slice(0, 12),
      filled,
    };
  }
  if (row.input === undefined || row.output === undefined) return;
  const cost =
    (row.input * row.price.input + row.output * row.price.output) / 1e6;
  if (Number.isFinite(cost)) row.usd = cost;
}
/** 过滤掉可疑的响应字段，实际模型缺失时仍可分别看到请求值。 */
export function metricName(value: unknown, secret?: string) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 256 ||
    !/^[-\p{L}\p{N}_.:/@+]+$/u.test(value) ||
    value.includes("://") ||
    redact(value) !== value ||
    (secret && value.includes(secret))
  )
    return;
  return value;
}
/** 只有可信的非负整数会进入用量，显式零与缺失分开表示。 */
export function tokens(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}
/** 只认对象里的白名单字段，拒绝数组、字符串和 null。 */
function fields(value: unknown): RecordData {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordData)
    : {};
}
/** 兼容原生和 HTTP 两种 Token 字段名称。 */
function units(data: RecordData): RequestUnits {
  return {
    input: tokens(data.inputTokens ?? data.input_tokens ?? data.prompt_tokens),
    output: tokens(
      data.outputTokens ?? data.output_tokens ?? data.completion_tokens,
    ),
    cacheRead: tokens(
      data.cachedInputTokens ??
        data.cache_read_input_tokens ??
        fields(data.input_tokens_details ?? data.prompt_tokens_details)
          .cached_tokens,
    ),
    cacheWrite: tokens(
      data.cacheWriteInputTokens ?? data.cache_creation_input_tokens,
    ),
    reasoning: tokens(
      data.reasoningOutputTokens ??
        fields(data.output_tokens_details ?? data.completion_tokens_details)
          .reasoning_tokens,
    ),
    total: tokens(data.totalTokens ?? data.total_tokens),
  };
}
/** 缺失分项保留同次请求已知值，累计用量以最新可确认的快照为准。 */
function merge(row: UsageEntry, next: RequestUnits) {
  for (const key of [
    "input",
    "output",
    "cacheRead",
    "cacheWrite",
    "reasoning",
    "total",
  ] as const) {
    // HTTP 回执可以下调先前的累计值。原生双通道仍按编号和累计游标合并。
    if (next[key] !== undefined)
      row[key] = row.source==="HTTP" ? next[key] : Math.max(row[key] ?? 0, next[key]);
  }
  if (row.input !== undefined && row.output !== undefined)
    row.total = tokens(row.input + row.output) ?? row.total;
}
/** 只把服务实际声明的档位作为回执，无法取得时不假定同请求值。 */
function tier(value: unknown) {
  if (value === null || value === "default" || value === "standard")
    return "标准";
  if (value === "fast" || value === "priority") return "快速";
  return metricName(value)?.slice(0, 40);
}

/** 一个发送尝试的短期观察器。HTTP 每次发送一行，Codex 优先采用真实响应编号。 */
export class RequestMeter {
  private rows: UsageEntry[] = [];
  private raw = new Map<string, UsageEntry>();
  private cursors = new Set<number>();
  // 单请求场合可把无编号的唯一 last 补回同轮唯一编号，多个请求不猜测对应顺序。
  private single?: RequestUnits;
  private settings: Pick<UsageEntry, "reported" | "appliedTier"> = {};
  private stopped = false;
  private seen = false;
  private account?: string;
  private selected?: string;
  private lastSaved = new Map<string, string>();
  private readonly key: string;
  private readonly attempt: string;
  /** 调用方只传内部关联键，存储层不接收正文和文件。 */
  constructor(
    private source: PriceSource,
    private choice: ChatChoice,
    private link: UsageLink,
    private now: () => number,
    private save: (row: UsageEntry, key: string) => void,
    private discard: (id: string) => void,
  ) {
    this.key = priceKey(source);
    this.attempt = link.attempt ?? randomUUID();
  }
  /** 只在真正写出之前登记。准备、授权、选择目录失败不会新增请求。 */
  start(identity?: string, speed?: string) {
    if (this.rows.length || this.stopped) return;
    this.account = identity
      ? accountLabel(identity)
      : this.choice.protocol === "codex"
        ? undefined
        : accountLabel(
            fingerprint([
              this.source.id,
              this.source.host,
              this.source.cipher ?? null,
            ]),
          );
    this.selected = tier(speed);
    this.persist(this.create());
  }
  /** 配置数据只存编号，实际接收方由同次调用的握手信息确认。 */
  private create() {
    const row: UsageEntry = {
      id: randomUUID(),
      provider: this.source.id,
      account: this.account,
      attempt: this.attempt,
      purpose: this.link.purpose,
      project: this.link.project,
      protocol: this.choice.protocol,
      requested: this.choice.model,
      selectedTier: this.selected,
      start: this.now(),
      state: "请求中",
      source: this.choice.protocol === "codex" ? "Codex" : "HTTP",
    };
    this.rows.push(row);
    return row;
  }
  /** 流式文本不触发数据库更新，只在计量或终态变化时写入。 */
  private persist(row: UsageEntry) {
    if (this.stopped) return;
    if (row.selectedTier === "快速" && row.appliedTier === "标准")
      row.tierNote = "供应商回执采用标准档";
    else delete row.tierNote;
    const content = JSON.stringify(row);
    if (this.lastSaved.get(row.id) === content) return;
    this.save(row, this.key);
    this.lastSaved.set(row.id, content);
  }
  /** 预先记下远端请求号的指纹，不保存可关联外部日志的原文。 */
  header(id: string | null) {
    if (this.rows[0] && id) this.rows[0].remote = fingerprint(id).slice(0, 16);
  }
  /** 读取各协议公开元数据，兼容只有首帧模型及独立尾帧用量。 */
  http(frame: RecordData, input: unknown, output: unknown, secret?: string) {
    const row = this.rows[0];
    if (!row || this.stopped) return;
    const body = fields(
      this.choice.protocol === "messages" ? frame.message : frame.response,
    );
    const usage = fields(body.usage ?? frame.usage);
    const external = body.id ?? frame.id;
    const model = metricName(body.model ?? frame.model, secret);
    if (
      !model &&
      !external &&
      !Object.keys(usage).length &&
      body.service_tier === undefined &&
      frame.service_tier === undefined
    )
      return;
    if (typeof external === "string" && external && !row.remote)
      this.header(external);
    const applied = tier(body.service_tier ?? frame.service_tier);
    if (model && row.reported !== model) {
      row.reported = model;
      delete row.price;
      delete row.usd;
    }
    if (applied && (!secret || !applied.includes(secret)))
      row.appliedTier = applied;
    if (Object.keys(usage).length) {
      merge(row, {
        ...units(usage),
        input: tokens(input),
        output: tokens(output),
      });
      delete row.usd;
    }
    rate(row, this.source.modelOptions, this.key);
    this.persist(row);
  }
  /** 模型设置通知只能影响本轮尚未归属的请求。 */
  nativeSettings(data: RecordData) {
    const model = metricName(data.model),
      speed = tier(data.serviceTier);
    if (model) this.settings.reported = model;
    if (speed) this.settings.appliedTier = speed;
    const row = this.rows.at(-1);
    if (row && !this.seen) {
      Object.assign(row, this.settings);
      this.persist(row);
    }
  }
  /** 以响应 ID 归并重放，缺 ID 时用本轮 last 和单调累计游标。两类通知不相加。 */
  native(data: RecordData, raw: boolean) {
    if (this.stopped || !this.rows.length) return;
    const event = raw ? data : fields(data.tokenUsage);
    const identity = data.responseId ?? event.responseId ?? event.requestId;
    const values = units(fields(raw ? event.usage : event.last));
    const cursor = tokens(fields(event.total).totalTokens);
    let row = this.rows[0];
    const key =
      typeof identity === "string" && identity
        ? fingerprint(identity)
        : undefined;
    if (raw && !key) return;
    if (key) {
      const prior = this.raw.get(key);
      if (prior) row = prior;
      else {
        if (!this.raw.size && this.seen) {
          // 无法只靠相同的 Token 数把两个通知配对，回执编号优先，撤销无编号的临时投影。
          for (const old of this.rows.splice(1)) this.discard(old.id);
          const { id, start } = row;
          this.rows = [];
          row = this.create();
          Object.assign(row, { id, start });
        } else if (this.raw.size) row = this.create();
        row.remote = key.slice(0, 16);
        this.raw.set(key, row);
      }
    } else {
      if (values.input === undefined && values.output === undefined) return;
      if (cursor !== undefined) {
        if (this.cursors.has(cursor) || cursor < (this.lastCursor ?? -1))
          return;
        this.lastCursor = cursor;
        this.cursors.add(cursor);
        if (this.cursors.size === 1) this.single = values;
        else this.single = undefined;
      }
      if (this.raw.size) return;
      if (cursor !== undefined && this.cursors.size > 1) row = this.create();
      else if (cursor === undefined && this.cursors.size) return;
      else if (cursor === undefined) row.uncertain = true;
      if (!key && this.seen && this.rows.length === 1) {
        for (const name of [
          "input",
          "output",
          "total",
          "reasoning",
          "cacheRead",
          "cacheWrite",
        ] as const)
          delete row[name];
      }
    }
    this.seen = true;
    row.reported =
      metricName(event.model) ?? row.reported ?? this.settings.reported;
    row.appliedTier =
      tier(event.serviceTier) ?? row.appliedTier ?? this.settings.appliedTier;
    if (tokens(event.durationMs) !== undefined) {
      row.duration = Number(event.durationMs);
      row.timing = "回执";
    }
    merge(row, values);
    this.persist(row);
  }
  private lastCursor?: number;
  /** 即使连接失败、用户停止或未返回用量，也保留已发出的记录。 */
  async track<T>(
    signal: AbortSignal,
    work: (meter: RequestMeter) => Promise<T>,
  ) {
    let state: UsageEntry["state"] = "失败";
    try {
      const result = await work(this);
      state = "已完成";
      return result;
    } finally {
      const end = this.now();
      for (const row of this.rows) {
        row.state = signal.aborted ? "已停止" : state;
        if (row.source === "HTTP") {
          row.duration = Math.max(0, end - row.start);
          row.timing = "请求";
          rate(row, this.source.modelOptions, this.key);
        } else {
          if (
            this.single &&
            this.raw.size === 1 &&
            row.input === undefined &&
            row.output === undefined
          )
            merge(row, this.single);
          if (
            !this.seen ||
            (this.raw.size && this.cursors.size > this.raw.size)
          )
            row.uncertain = true;
          if (this.rows.length === 1 && row.duration === undefined) {
            row.duration = Math.max(0, end - row.start);
            row.timing = "轮次";
          }
        }
        this.persist(row);
      }
      this.stopped = true;
    }
  }
}
