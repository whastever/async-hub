import type { CodexRuntime } from "../codex/codex";
import {
  chatSuggestion,
  operationLabels,
  operationCategory,
  redact,
  type ChatOperation,
  type ChatActivityEntry,
  type ChatImageTiming,
  type ChatStats,
  type ChatTurn,
  type ChatChoice,
} from "@orbit/protocol";

/** 只供引擎使用，保存原生线程、最近确认的节点和授权的本地资料轮次。 */
export type NativeBinding = {
  // 只有目录、快照内容、接收方和隔离策略都一致，才可再授权恢复。
  projectKey?: string;
  // 原生定位仅在产生它的独立目录有效。临时线程只保留接收方核对信息。
  homeKey?: string;
  /** 本机原生回执的身份见证，仅对本轮已验证的独立账号目录有效。 */
  identityKey?: string;
  temporary?: true;
  owner: string;
  account: string;
  threadId: string;
  turnId: string;
  attachments: boolean;
  references: string[];
  files: number;
  // 新线程在首轮完成前也须保留身份。空字符串表示尚未写入任何历史。
  pending?: { through: string; choice: ChatChoice; attempt?: string };
};

// 只在引擎中暂存已脱敏的标题，结束帧可能省略开始帧的搜索词或命令。
type OperationLine = ChatOperation & { detail: string; since?: number };

/** 搜索词和命令按单行纯文本展示。含凭据的整行隐藏，避免只遮住参数的一部分。 */
function publicDetail(value: unknown) {
  if (typeof value !== "string") return "";
  const line = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  if (
    redact(line) !== line ||
    /\bcurl\b.*\s-[uHb]/.test(line) ||
    /(?:^|\s)(?:--?(?:password|passwd|token|api[-_]?key|secret|auth|user|cookie|header|data(?:-raw)?)\b|\w+=)|:\/\/[^\s/]*@/i.test(
      line,
    )
  )
    return "[已隐藏]";
  return line.length > 1800 ? line.slice(0, 1799) + "…" : line;
}

/** 只读取搜索动作的公开查询词，忽略网页正文、来源和其他工具参数。 */
function searchDetail(item: Record<string, unknown>) {
  const action =
    item.action && typeof item.action === "object"
      ? (item.action as Record<string, unknown>)
      : {};
  // 打开网页或在页内查找时仅显示站点，不保存可能含签名的路径和参数。
  if (
    typeof action.type === "string" &&
    ["openPage", "open_page", "findInPage", "find_in_page"].includes(
      action.type,
    )
  ) {
    const url = typeof action.url === "string" ? URL.parse(action.url) : null;
    const host =
      url && /^https?:$/.test(url.protocol) ? " · " + url.hostname : "";
    const pattern = publicDetail(action.pattern);
    return (
      (action.type.startsWith("open")
        ? "打开网页"
        : "页内查找" + (pattern ? " " + pattern : "")) + host
    );
  }
  const list = action.queries ?? item.queries;
  if (Array.isArray(list)) {
    const queries = list.slice(0, 24).map(publicDetail).filter(Boolean);
    if (queries.length) return queries.join("、");
  }
  return publicDetail(action.query) || publicDetail(item.query);
}

/** 一次执行可以包含多个动作。只按服务解析结果归类，不从命令文本推断行为。 */
function commandCounts(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length) return;
  const counts = { read: 0, search: 0, other: 0 };
  for (const action of raw) {
    if (action?.type === "read") counts.read++;
    else if (action?.type === "search") counts.search++;
    else counts.other++;
  }
  return counts;
}

/** 原始事件标识只留在引擎。快照携带本轮稳定位置，行号可以随淘汰或撤回改变。 */
export class ChatUpdates {
  // 仅在本轮内存中绑定补充请求的本机账号，不写入对话或渲染进程。
  account?: string;
  // 按来源条目合并流式片段和最终全文，防止长对话随每个 token 反复传输全部过程。
  private characters = 0;
  private lines = new Map<
    string,
    { text: string; operation?: OperationLine; entry: ChatActivityEntry }
  >();
  private sequence = 0;
  // 当前边界用首次出现的位置表示。旧快照里的段号只参与同轮的相等比较。
  private section = 0;
  // 允许晚到的公开类型回到首次出现的位置，已淘汰的永久条目不会因重复定稿重新出现。
  private positions = new Map<string, number>();
  private omitted = new Set<string>();
  private omittedRunning = new Set<string>();
  private overflow = { running: 0, done: 0, failed: 0, lines: 0 };

  /** 未知阶段的助手增量先占位，尚未确认时不展示空说明。 */
  reserve(key: string) {
    if (!this.positions.has(key)) this.positions.set(key, ++this.sequence);
    return this.positions.get(key)!;
  }

  /** 只显示服务端明确报告的重连，不产生新的请求，也不为等待续期。 */
  reconnecting(active: boolean) {
    if (!!this.turn.recovering === active) return;
    if (active) this.turn.recovering = true;
    else delete this.turn.recovering;
    this.changed(false);
  }

  /** 等待协议确认消息用途，正式正文到达后才允许自动收起已结束的操作。 */
  replyPhase(final: boolean) {
    const phase = final ? "final" : "draft";
    if (this.turn.replyPhase === phase) return;
    this.turn.replyPhase = phase;
    this.changed(false);
  }

  /** 仅当协议明确报告到达输出上限时显示截断，网络中断仍由失败通道处理。 */
  truncated() {
    this.turn.truncated = true;
  }

  /** 与正文共用本轮的变更通知和停止条件。 */
  constructor(
    private turn: ChatTurn,
    private changed: (activity?: boolean) => void,
    readonly runtime?: CodexRuntime,
    readonly owner?: string,
    readonly restore?: (account: string, homeKey?: string, changedHome?: boolean) => (NativeBinding & { through: string }) | undefined,
    private now: () => number = Date.now,
    readonly checkpoint?: (binding: NativeBinding) => void,
    private readonly imageHistory?: () => number[],
  ) {}

  // 只在本轮原生输入通道就绪期间接受补充消息。
  steer?: (text: string, done: (accepted:boolean,rejected?:boolean)=>void, beforeWrite?:()=>void) => void;
  // 与聚合后的公开进度分离。只有对应连接和请求的适配器能提交派发证据。
  delivery?: (stage:import("./chat-delivery").Receipt)=>void;
  // 仅在持有开发目录锁的当前尝试连接，不进入活动日志或模型请求。
  fileEvent?:(method:string,p:Record<string,unknown>)=>void;
  identify?: (account?:string)=>void;
  binding?: NativeBinding;
  // 工作流也会记录过程，但不得附加桌面协作指令或等待用户回答。
  interactive = false;
  // 原生提问仅供桌面 Codex 使用。其他协议也可通过不展示的有效增量续期。
  questions?: import("./chat-interaction").ChatQuestions;
  touch?: () => void;

  // 只在终态复制数值到本轮。原生线程累计值和工具标识不随历史保存。
  private stats: ChatStats = { toolCalls: 0, toolMs: 0 };
  private lastTotal = -1;
  private activeTools = new Set<string>();
  private seenTools = new Set<string>();
  private toolStart = 0;

  /** 仅统计实际提交的普通对话，不含目录探测及后台追问。 */
  httpRequest() {
    this.stats.requests = 1;
  }

  /** HTTP 的多次用量报告是同一请求的累计快照，缺失字段不能覆盖已知数据。 */
  usageSnapshot(input: unknown, output: unknown, limit?: unknown) {
    if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0)
      this.stats.inputTokens = input;
    if (
      typeof output === "number" &&
      Number.isSafeInteger(output) &&
      output >= 0
    )
      this.stats.outputTokens = output;
    this.context(this.stats.inputTokens, this.stats.outputTokens, limit);
  }

  /** 只使用同一次请求的输入与输出，缺少窗口大小时不推算百分比。 */
  private context(input?: number, output?: number, limit?: unknown) {
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0)
      this.stats.contextWindow = limit;
    if (input !== undefined && output !== undefined && Number.isSafeInteger(input + output))
      this.stats.contextTokens = input + output;
  }

  /** 线程累计值仅用于去重。逐次累加本轮 last，不能把历史轮次算进来。 */
  codexUsage(input: number, output: number, total?: number, limit?: number) {
    if (total === undefined) {
      // 旧版没有累计游标，无法区分重复通知，只保留最近一次用量。
      if (this.lastTotal < 0) this.usageSnapshot(input, output, limit);
      return;
    }
    if (total <= this.lastTotal) return;
    const nextInput =
      (this.lastTotal < 0 ? 0 : (this.stats.inputTokens ?? 0)) + input;
    const nextOutput =
      (this.lastTotal < 0 ? 0 : (this.stats.outputTokens ?? 0)) + output;
    if (!Number.isSafeInteger(nextInput + nextOutput)) return;
    this.context(input, output, limit);
    this.lastTotal = total;
    this.stats.inputTokens = nextInput;
    this.stats.outputTokens = nextOutput;
    this.stats.requests = (this.stats.requests ?? 0) + 1;
  }

  /** 仅 Codex 的公开助手消息计时，不将工具回执、推理或本地等待状态算作首句。 */
  firstMessage() {
    this.stats.firstMessageMs ??= Math.max(0, this.now() - this.turn.time);
  }

  /** 首次收到可见正文时计时，公开推理、工具消息和空分片不计入。 */
  firstText() {
    this.stats.firstTextMs ??= Math.max(0, this.now() - this.turn.time);
  }

  /** 并行工具按时间区间的并集计时，重复结束通知不重复计数。 */
  tool(key: string, started: boolean) {
    if (!this.seenTools.has(key)) {
      this.seenTools.add(key);
      this.stats.toolCalls++;
      if (!started) delete this.stats.toolMs;
    } else if (started || !this.activeTools.has(key)) return;
    if (started) {
      if (!this.activeTools.size) this.toolStart = this.now();
      this.activeTools.add(key);
    } else if (
      this.activeTools.delete(key) &&
      !this.activeTools.size &&
      this.stats.toolMs !== undefined
    ) {
      this.stats.toolMs += Math.max(0, this.now() - this.toolStart);
    }
  }

  /** Codex 与 HTTP 的准备顺序不同，按当前阶段计时，不从首段正文的延迟反推。 */
  private recordPreparation(stats: ChatStats, end: number) {
    const progress = this.turn.progress;
    if (!progress) return;
    const ms = Math.max(0, end - progress.since);
    if (progress.stage === "连接服务")
      stats.connectionMs = (stats.connectionMs ?? 0) + ms;
    if (progress.stage === "准备上下文")
      stats.contextPrepMs = (stats.contextPrepMs ?? 0) + ms;
  }

  /** 停止或失败时截断当前准备阶段和工具，晚到事件不修改已保存的统计。 */
  finishStats(elapsed: number): ChatStats {
    const stats = { ...this.stats };
    this.recordPreparation(stats, this.turn.time + elapsed);
    if (stats.toolMs !== undefined) {
      const pending = this.activeTools.size
        ? this.turn.time + elapsed - this.toolStart
        : 0;
      stats.toolMs = Math.min(elapsed, stats.toolMs + Math.max(0, pending));
    }
    return stats;
  }

  /** 按事件划分阶段，未收到推理开始事件时不猜测推理耗时。 */
  stage(stage: NonNullable<ChatTurn["progress"]>["stage"]) {
    const previous = this.turn.progress;
    if (previous?.stage === stage) return;
    const now = this.now();
    this.recordPreparation(this.stats, now);
    const reasoningMs =
      (previous?.reasoningMs ?? 0) +
      (previous?.stage === "推理中" ? Math.max(0, now - previous.since) : 0);
    const firstTextMs =
      previous?.firstTextMs ??
      (stage === "生成回复" ? Math.max(0, now - this.turn.time) : undefined);
    // 只有真实事件推进阶段才确认上一步，停止、超时和失败不会补勾。
    const finished = previous?.stage;
    let completed = previous?.completed;
    if ((finished === "连接服务" || finished === "准备上下文" || finished === "等待响应") &&
        !completed?.includes(finished)) {
      completed = [...(completed ?? []), finished];
    }
    this.turn.progress = {
      stage, since: now, reasoningMs,
      ...(firstTextMs !== undefined && { firstTextMs }),
      ...(completed && { completed }),
    };
    this.changed();
  }

  /** 保存原生定位，只有事务完成的轮次才可被复用。 */
  remember(binding: NativeBinding) {
    this.binding = binding;
    if (this.turn.input.files.some((f) => f.slot || f.mention)) {
      binding.references.push(this.turn.id);
      this.turn.retainedReferences = true;
    }
  }

  // Map 保持开始顺序。条目标识只在引擎内使用，完成回执不会改变卡片位置。
  private drawings = new Map<
    string,
    { frame: number; preview?: string; timing: ChatImageTiming; observedStart: boolean } | { result?: string }
  >();

  // 只收集明确收到开始和有效成图的样本，整轮成功后由引擎统一保存。
  readonly imageDurations: number[] = [];

  /** 以近期中位数降低异常慢请求的影响，首轮参考本机海报实测的 41～44 秒。 */
  private imageTiming(): ChatImageTiming {
    const samples = (this.imageHistory?.() ?? []).slice().sort((a, b) => a - b);
    const middle = Math.floor(samples.length / 2);
    const estimateMs = samples.length
      ? (samples[middle] + samples[Math.floor((samples.length - 1) / 2)]) / 2
      : 45_000;
    return { since: this.now(), estimateMs, historical: samples.length > 0 };
  }

  /** 仅在图片内容或占位变化时推进版本，避免每个正文分片重复携带大图。 */
  private imageChanged() {
    this.turn.imageRevision = (this.turn.imageRevision ?? 0) + 1;
    this.changed();
  }

  /** 每张图原位更新。相同成图在进度中只传输一份，停止时仅保留已完成的图片。 */
  private publishDrawings() {
    const images: string[] = [];
    const slots: NonNullable<ChatTurn["imageSlots"]> = [];
    const timings: NonNullable<ChatTurn["imageTimings"]> = [];
    for (const item of this.drawings.values()) {
      if ("frame" in item) {
        slots.push(item.preview ?? null);
        timings.push(item.timing);
      } else if (item.result) {
        slots.push(images.push(item.result) - 1);
        timings.push(null);
      }
    }
    this.turn.generatedImages = images.length ? images : undefined;
    // 多张图并行时，从第一个真实占位计时，最后一个结束才退出绘制阶段。
    const drawing = slots.length > images.length;
    if (drawing && !this.turn.imageGeneration) this.stage("生成图片");
    if (!drawing && this.turn.progress?.stage === "生成图片") this.stage("等待响应");
    this.turn.imageGeneration = drawing;
    this.turn.imageSlots = drawing ? slots : undefined;
    this.turn.imageTimings = drawing ? timings : undefined;
    this.imageChanged();
  }

  /** 错误可能晚于失败占位或早于正文，单独通知界面，不重置阶段和计时。 */
  reportImageError(message?: string, id?: string) {
    if (!message || this.turn.status !== "生成中") return;
    const key = "draw:" + id;
    const line = id ? this.lines.get(key) : undefined;
    const changed = this.turn.imageError !== message;
    this.turn.imageError = message;
    if (line?.operation?.state === "failed" && line.operation.error !== message)
      this.step(key, line.text, false, { ...line.operation, error: message });
    else if (changed) this.changed();
  }

  /** 每个真实开始事件对应一个占位。重复回执不重新计数或覆盖成图。 */
  imageStep(id: string, start: boolean | "reading", failed = false, url?: string) {
    // 仅收到成图引用时仍需占位等待本机读取，读取时间不能当作绘制样本。
    const started = start !== false;
    const prior = this.drawings.get(id);
    if (!id || (prior && (started || !("frame" in prior)))) return;
    if (!started && !failed && url && prior && "frame" in prior && prior.observedStart) {
      const duration = this.now() - prior.timing.since;
      if (duration > 0) this.imageDurations.push(duration);
    }
    this.drawings.set(
      id,
      started
        ? { frame: -1, timing: this.imageTiming(), observedStart: start === true }
        : { result: failed ? undefined : url },
    );
    if (!started && !failed && url) this.removeDrawingEcho(url);
    this.operation("draw", id, started, failed ? { status: "failed" } : {});
    this.publishDrawings();
  }

  /** 成图可能晚于工具回显到达。只移除回显，保留独立的查看操作和同批其他截图。 */
  private removeDrawingEcho(url: string) {
    const images = this.turn.activityImages;
    if (!images) return;
    const index = images.indexOf(url);
    if (index < 0) return;
    let referenced = false;
    for (const [key, line] of this.lines) {
      const op = line.operation;
      if (!op?.previewIndexes?.includes(index)) continue;
      // 真实的 imageView 自带操作回执，工具单独返回的位图才会生成额外的查看行。
      if (this.seenTools.has(key)) {
        referenced = true;
        continue;
      }
      op.previewIndexes = op.previewIndexes.filter((i) => i !== index);
      if (!op.previewIndexes.length) {
        this.characters -= line.text.length;
        this.lines.delete(key);
      }
    }
    if (referenced) return;
    // 下一个 draw 操作会重建可见行和索引，图片版本随成图一起发布。
    this.turn.activityImages = images.filter((_, i) => i !== index);
    if (!this.turn.activityImages.length) delete this.turn.activityImages;
    for (const { operation } of this.lines.values()) {
      if (operation?.previewIndexes)
        operation.previewIndexes = operation.previewIndexes.map((i) =>
          i > index ? i - 1 : i,
        );
    }
  }

  /** 首张预览也能证明绘制已开始。乱序或迟到的中间帧不回退或重开卡片。 */
  partialImage(id: string, index: number, src: string) {
    if (!id || !Number.isSafeInteger(index) || index < 0) return;
    const item = this.drawings.get(id);
    if (item && (!("frame" in item) || index <= item.frame)) return;
    if (!item) this.operation("draw", id, true, {});
    // 首帧可启动估算，但缺少开始回执时不能用预览到成图的耗时估计后续进度。
    this.drawings.set(id, {
      frame: index, preview: src,
      timing: item?.timing ?? this.imageTiming(),
      observedStart: item?.observedStart ?? false,
    });
    this.publishDrawings();
  }

  /** 终态复用已公开的失败原因，无需再次读取原始响应。 */
  get imageError() {
    return this.turn.imageError;
  }

  /** 仅已校验的成图可以独立构成一次有效回答。 */
  get hasImages() {
    return !!this.turn.generatedImages?.length;
  }

  /** 同一查看操作的路径提示和图片可能分两次到达，按调用编号更新原行。 */
  preview(id: string, urls: string[]) {
    if (!id || !urls.length) return;
    const key = "view:" + id;
    const prior = this.lines.get(key);
    const images = [...(this.turn.activityImages ?? [])];
    const indexes = [...(prior?.operation?.previewIndexes ?? [])];
    // 限制一轮过程图的总量。重复回执只复用既有副本，超限仍可阅读文字。
    let size = images.reduce((total, url) => total + url.length, 0);
    for (const url of urls) {
      // Codex 会在另一个调用编号下再次返回同一成图，按本轮位图内容识别回显。
      if (!this.seenTools.has(key) && this.turn.generatedImages?.includes(url))
        continue;
      let index = images.indexOf(url);
      if (index < 0) {
        if (images.length >= 24 || size + url.length > 8 * 1024 * 1024)
          continue;
        size += url.length;
        index = images.push(url) - 1;
      }
      if (!indexes.includes(index)) indexes.push(index);
    }
    if (indexes.length === (prior?.operation?.previewIndexes?.length ?? 0))
      return;
    this.turn.activityImages = images;
    this.step(key, prior?.text ?? "已查看图像", false, {
      ...prior?.operation,
      kind: "view",
      state: "done",
      detail: prior?.operation?.detail ?? "",
      previewIndexes: indexes,
    });
    this.imageChanged();
  }

  // 步骤重新进入是新事件，和计划表中的当前位置分开记录。
  private visitedSteps = new Set<string>();

  /** 同一活动步骤内的补充只更新清单。回退、换位及离开步骤打断相邻操作。 */
  plan(steps: NonNullable<ChatTurn["plan"]>) {
    const previous = this.turn.plan ?? [];
    const plan = steps.map(({ step, status }) => ({ step: publicDetail(step), status }));
    if (this.turn.plan && previous.length === plan.length && plan.every((p,i) =>
      p.step === previous[i].step && p.status === previous[i].status)) return;
    this.turn.plan = plan;
    /** 提取完整的有序活动步骤，保留重名步骤各自的位置。 */
    const active = (list:typeof plan) => list.flatMap(({status,step},index)=>
      status==="inProgress" ? [{index,step}] : []);
    const now=active(plan);
    const before=active(previous);
    if (before.length===now.length && before.every((s,i)=>s.index===now[i].index && s.step===now[i].step) &&
        (now.length || (!!previous.length===!!plan.length &&
         previous.every(s=>s.status==="completed")===plan.every(s=>s.status==="completed"))))
      return this.changed();
    const key = "plan:" + (this.sequence + 1);
    if (!now.length) {
      const text = !plan.length ? "计划已清空" : plan.every(s => s.status === "completed")
        ? "计划步骤均已完成" : "计划已更新，暂无进行中的步骤";
      this.step(key, text, false, undefined, {kind:"plan"});
      return;
    }
    const identity = JSON.stringify(now);
    if(now.length>1){
      const title=now.map(({index,step})=>"第 "+(index+1)+" 步 · "+step).join("、");
      this.step(key,(this.visitedSteps.has(identity)?"已回到":"并行进行：")+title,false,undefined,{kind:"plan"});
      this.visitedSteps.add(identity);
      return;
    }
    const [{index:current,step}]=now;
    const returned = this.visitedSteps.has(identity) ||
      (previous[current]?.step === step && previous[current].status === "completed");
    this.visitedSteps.add(identity);
    this.step(key, step, false, undefined, { kind: "plan", step: current + 1, returned });
  }

  /** 确认收到补充才划段。原文已经在提问中，不在过程里复制用户输入。 */
  guided() {
    this.step("guide:" + (this.sequence + 1), "已收到你的引导", false, undefined, {kind:"guide"});
  }

  /** 只接纳本轮已返回的预测，完成前不作为草稿展示。 */
  predict(value: unknown) {
    this.turn.prediction = chatSuggestion(value);
  }

  /** 已审批的单次工具保留原来的公开名称和位置，失败回执也归属于同一次调用。 */
  selectedTool(id: string, name: string, state: ChatOperation["state"], error?: string) {
    const key = "selected:" + id;
    if (this.seenTools.has(key) && (!this.activeTools.has(key) || state === "running")) return;
    this.tool(key, state === "running");
    const detail = publicDetail(name);
    const prefix = state === "done" ? "已收到工具返回" : operationLabels.tool[state];
    this.step(key, prefix + " · " + detail, false, {kind:"tool",state,detail,error});
  }

  /** 合并本轮工具的开始与结束事件。已完成或已滚出窗口的事件不重复插入。 */
  operation(
    kind: Exclude<ChatOperation["kind"], "note">,
    id: string,
    started: boolean,
    item: Record<string, unknown>,
  ) {
    if (!id) return;
    const key = kind + ":" + id;
    const prior = this.lines.get(key)?.operation;
    if (started && this.seenTools.has(key)) return;
    const name =
      kind === "view" && typeof item.path === "string"
        ? item.path.split(/[\\/]/).pop()
        : kind === "tool" || kind === "read" || kind === "view" ? item.name : undefined;
    const value =
      kind === "search" || kind === "fileSearch"
        ? searchDetail(item)
        : publicDetail(kind === "command" ? item.command : name);
    if (this.seenTools.has(key) && !this.activeTools.has(key)) {
      // 整轮定稿可能同时补充搜索词和错误详情。只填空缺，不重开操作或重复计时。
      if (started || !prior) return;
      const error = prior.state === "failed" && !prior.error && typeof item.publicError === "string"
        ? item.publicError : undefined;
      const query = (kind === "search" || kind === "fileSearch") && !prior.detail ? value : "";
      if (query || error)
        this.step(key, this.lines.get(key)!.text + (query ? "：" + query : ""), false, {
          ...prior,
          detail: query || prior.detail,
          error: error || prior.error,
        });
      return;
    }
    this.tool(key, started);
    // 原生端和 HTTP 都按实际搜索/命令回执计时，并行时优先显示仍在执行的操作。
    if (kind === "search" || kind === "command") {
      const active = [...this.activeTools].findLast(
        (key) => key.startsWith("command:") || key.startsWith("search:"),
      );
      this.stage(
        !active
          ? "等待响应"
          : active.startsWith("command:")
            ? "运行命令"
            : "联网搜索",
      );
    }
    const detail = value || prior?.detail || "";
    const since = prior?.since ?? (started ? this.now() : undefined);
    const failed =
      item.status === "failed" ||
      item.status === "declined" ||
      item.status === "incomplete" ||
      item.status === "cancelled" ||
      (typeof item.exitCode === "number" && item.exitCode !== 0);
    const state = started ? "running" : failed ? "failed" : "done";
    let text = operationLabels[kind][state];
    if (detail) text += (kind === "search" ? "：" : " ") + detail;
    else if (kind === "command") text += "命令";
    if (!started && kind === "command") {
      const ms =
        typeof item.durationMs === "number" &&
        Number.isSafeInteger(item.durationMs) &&
        item.durationMs >= 0
          ? item.durationMs
          : since === undefined
            ? undefined
            : Math.max(0, this.now() - since);
      if (ms !== undefined)
        text +=
          " · " +
          (ms < 1000 ? ms + " 毫秒" : Number((ms / 1000).toFixed(1)) + " 秒");
    }
    const operation: OperationLine = { kind, state, detail, since };
    if (failed && typeof item.publicError === "string" && item.publicError)
      operation.error = item.publicError;
    else if (failed && kind === "command" && Number.isSafeInteger(item.exitCode) && item.exitCode !== 0)
      operation.error = "命令退出码 " + item.exitCode;
    else if (item.status === "declined") operation.error = "本次操作未获批准";
    else if (item.status === "cancelled") operation.error = "本次操作已取消";
    else if (item.status === "incomplete") operation.error = "服务未返回完整结果";
    if (prior?.previewIndexes) operation.previewIndexes = prior.previewIndexes;
    if (kind === "command")
      operation.actions = commandCounts(item.commandActions) ?? prior?.actions;
    if (
      kind === "view" &&
      state === "done" &&
      detail &&
      detail !== "[已隐藏]"
    ) {
      // 文件名只能匹配本轮唯一的已上传副本。重名、未上传或历史文件仅显示文字。
      const matches = this.turn.input.files.flatMap((file, index) =>
        file.type.startsWith("image/") && file.name === detail ? [index] : [],
      );
      if (matches.length === 1) operation.imageIndex = matches[0];
    }
    this.step(key, text, false, operation);
  }

  /** 待答题面与进展共用顺序。回执原位更新，撤回或移交到待确认区时删除临时行。 */
  question(key: string, text: string, pending = false) {
    const id = "question:" + key;
    if (!text) return this.removeLine(id);
    // 问题可能紧接着正文到达。只有后续真实正文或工具事件才能恢复对应的忙碌指示。
    if (pending && this.turn.progress?.stage === "生成回复") this.stage("等待响应");
    this.step(id, text, false, undefined, {kind: pending ? "question" : "answer"});
  }

  /** 原生线程自然结束后只保留公开待答信息，避免排队消息或追问预测代答。 */
  awaitingReply() {
    const groups = this.questions?.views().map(view => view.questions);
    if (!groups?.length) return;
    this.turn.awaitingReply = groups;
    delete this.turn.prediction;
  }

  /** 同一条目增量追加，定稿原位替换。只保留最近的步骤，以免进度挤占回答空间。 */
  step(key: string, text: unknown, append = false, operation?: OperationLine,
    tag?: Pick<ChatActivityEntry, "kind" | "step" | "returned">) {
    if (typeof text !== "string" || !text) return;
    if (this.omitted.has(key)) {
      // 只有超过整个窗口容量的并行操作才会在执行中被淘汰。回执更新原统计，不挪到新阶段。
      if (operation && operation.state !== "running" && this.omittedRunning.delete(key)) {
        this.overflow.running--;
        this.overflow[operation.state]++;
        this.publishActivity();
      }
      return;
    }
    const prior = this.lines.get(key);
    const previous = prior?.text;
    const full = (append ? (previous ?? "") : "") + text;
    const next = full.length > 2000 ? full.slice(0, 1999) + "…" : full;
    if (previous === next && !operation && (!tag || tag.kind === prior?.entry.kind)) return;
    // 公开说明或只发完成帧的工具可能先于正文到达，不能继续显示为等待首次响应。
    const progress = this.turn.progress;
    if (progress?.stage === "等待响应" && next.trim() && !progress.completed?.includes("等待响应")) {
      this.turn.progress = {
        ...progress, since: this.now(), completed: [...(progress.completed ?? []), "等待响应"],
      };
    }
    const kind = tag?.kind ?? (operation ? "operation" : key.startsWith("summary:") ? "summary" :
      key.startsWith("plan:") ? "plan" : "message");
    const order = this.reserve(key);
    if (!prior && !operation) {
      // 协议可能在数项操作后才把较早的正文定性为公开说明。只从原位置切到下一处
      // 已知边界，不拆开较新的计划段，也不能改写流式追赶还在使用的上一个快照。
      this.section = Math.max(this.section, order);
      if (order < this.sequence) {
        for (const row of this.lines.values()) {
          if (row.operation && row.entry.order > order && row.entry.section < order)
            row.entry = { ...row.entry, section: order };
        }
      }
    } else if (prior?.entry.kind === "question" && kind === "answer") {
      // 答案原位更新，实际答题时刻之后的操作才另组。
      this.section = this.sequence + 1;
    }
    const entry: ChatActivityEntry = prior
      ? { ...prior.entry, kind }
      : { order, section: operation ? this.section : order, kind, ...tag };
    if(!prior && operation){
      const last=[...this.lines.values()].at(-1);
      entry.group=last?.operation && last.entry.section===entry.section &&
        operationCategory(last.operation.kind)===operationCategory(operation.kind)
          ? last.entry.group ?? last.entry.order : order;
    }
    this.lines.set(key, { text: next, operation, entry });
    if (!prior && order < this.sequence)
      this.lines = new Map([...this.lines].sort((a, b) => a[1].entry.order - b[1].entry.order));
    // 保留原有 48,000 字符预算，短操作较多时也能保留前面各环节的说明。
    this.characters += next.length - (previous?.length ?? 0);
    while (this.lines.size > 120 || this.characters > 48000) {
      const rows = [...this.lines];
      const [oldest, row] = rows.find(([, r]) =>
        r.entry.kind !== "question" && (!r.operation || r.operation.state === "done")) ??
        rows.find(([, r]) => r.operation?.state === "failed") ?? rows[0];
      this.characters -= row.text.length;
      this.omitted.add(oldest);
      if (row.operation?.state === "running") this.omittedRunning.add(oldest);
      this.overflow.lines++;
      if (row.operation) this.overflow[row.operation.state]++;
      this.lines.delete(oldest);
    }
    this.publishActivity();
  }

  /** 只有该条目的结束帧改成异步投递时，才撤掉作为普通进度显示过的临时增量。 */
  removeCommentary(item: string) {
    this.removeLine("message:" + item);
  }

  /** 只移除该条公开事件，重新对齐其后的工具下标和字符预算。 */
  private removeLine(key: string) {
    const row = this.lines.get(key);
    if (!row) return;
    this.characters -= row.text.length;
    this.lines.delete(key);
    this.publishActivity();
  }

  /** 公开行插入或撤回后，按同一份快照重新定位错误、缩略图和工具下标。 */
  private publishActivity() {
    const visible = [...this.lines].filter(([, line]) => line.text.trim());
    this.turn.activity = visible.map(([, line]) => line.text);
    this.turn.activityEntries = visible.map(([, line]) => line.entry);
    if (this.overflow.lines) this.turn.omittedActivity = { ...this.overflow };
    // 窗口淘汰旧行或空摘要变为可见时，按同一份快照重新定位操作。
    delete this.turn.operations;
    visible.forEach(([id, { operation }], index) => {
      if (operation) {
        const { kind, state, actions, imageIndex, previewIndexes } = operation;
        (this.turn.operations ??= {})[index] = {
          kind,
          state,
          ...(operation.error && { error: operation.error }),
          ...(actions && { actions }),
          ...(previewIndexes && { previewIndexes }),
          ...(imageIndex !== undefined && { imageIndex }),
        };
      } else if (id.startsWith("plan:") || id.startsWith("summary:")) {
        (this.turn.operations ??= {})[index] = { kind: "note", state: "done" };
      }
    });
    const tool = visible.findIndex(([id]) => id.startsWith("selected:"));
    if (tool < 0) delete this.turn.toolActivity;
    else this.turn.toolActivity = tool;
    this.changed();
  }

  /** 只解析协议明确标为公开摘要的片段，索引在每个独立条目中重新计数。 */
  summary(item: unknown, index: unknown, text: unknown, append = false) {
    if (
      typeof item === "string" &&
      item &&
      typeof index === "number" &&
      Number.isSafeInteger(index) &&
      index >= 0
    )
      this.step("summary:" + item + ":" + index, text, append);
  }

  /** 部分 Codex 版本直到消息完成才标注 commentary，须从已经流出的正文中移出。 */
  replaceReply(text: string) {
    if (!text.trim()) {
      delete this.stats.firstTextMs;
      delete this.turn.replyPhase;
      if (this.turn.progress) delete this.turn.progress.firstTextMs;
      if (this.turn.progress?.stage === "生成回复") this.stage("等待响应");
    }
    this.turn.reply = text;
    this.changed();
  }
}
