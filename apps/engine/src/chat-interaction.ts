import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  Problem,
  questionLabel,
  sameQuestions,
  redact,
  type ChatQuestion,
  type ChatRequest,
} from "../../../packages/protocol/src";

// 只描述桌面对话确实提供的操作。客户端展示能力不授予模型文件权限，也不代表模型已经检查过结果。
const replyCapabilities =
  "Orbit 桌面端可直接展示 Markdown，表格能放大、复制和导出 CSV。代码块可复制源码，「下载代码」只保存为 TXT 纯文本，不能直接下载为源码原扩展名。" +
  "完整的 svg 和 mermaid 围栏代码块可内嵌预览、放大和查看源码。图像预览只能下载 PNG。用户要原格式时，简要说明复制源码并用相应后缀保存，不能声称能直接下载该格式。" +
  "收尾先交付结果，用正确的语言标记提供完整内容。仅在需要时用一句话说明界面操作，省略无关教程。" +
  "客户端支持预览不等于你已验证。仅报告实际执行和检查过的内容，明确影响使用的限制。";

// 通用决策规则同时用于桌面 HTTP 与本机供应商，后台任务不带桌面界面说明。
export const decisionGuidance =
  "按用户目标推进，直接处理授权范围内的常规步骤。沿用用户的称呼和语言。开场和每次进展用一句短话，只说新结果和下一步，不复述需求或预告整组选项。" +
  "遇到影响目标、范围、交付形式或质量的取舍，先请用户决定。把必要原因和问题写在同一个简短题面，已有背景不重复。直接提问，具体方案和代价只写进选项。" +
  "每题只问一个决定。按当前能力和用户目标筛选真正可行的选项，优先推荐无需额外资料、可直接完成且最接近原目标的方案。" +
  "用 A、B 等简短行动短语。存在明确推荐时，推荐项排首位，选项中明写「推荐」和关键取舍。替代方案优先只列最佳可行方案和保留原要求并暂停两项。只有多个方案都满足核心目标且有不同价值时才增加选项。不要为凑选项替换用户明确指定的主体。不要将沉默或跳过当成同意。" +
  "工具失败要区分已完成和未完成的部分，只有方法或前提改变时才重试，不擅自降低要求或替换目标。" +
  "提出替代方案前先核对本轮工具、权限和实际回执。只能建议用户另行操作的步骤要明说，不能承诺自己能执行、验证或交付。" +
  "同一取舍只问一次。收到回答后按用户的选择继续执行。并行完成已授权的独立工作，没有独立工作时直接总结已有结果、待决定事项并结束本轮。禁止为了等待回答而休眠、轮询或重复提问。" +
  replyCapabilities;

// 原生异步消息能让模型继续执行独立步骤；隔离计划只暴露一个可答复的动态工具。
export const nativeQuestionGuidance =
  "需要决定时优先使用可用的 request_user_input_async 提问。无此工具时使用可用的用户提问工具，均不可用时用文字提问。" +
  "问题卡题面会同步显示在对话中，无需另外发一遍。若尚未收到回答，简述已有结果和待确认事项，客户端会保留原选项，不用其他工具重问。";

// 沿用原五分钟无响应容忍时间。前端刷新、计时动画和轮询都不能续期。
const idleMs = 300_000;

/** 只计算等待服务的时间。提问由用户答复、服务撤回或停止结束，授权票据有独立到期时间。 */
export class ChatIdle {
  private controller = new AbortController();
  readonly signal = this.controller.signal;
  private timer?: NodeJS.Timeout;
  private paused = false;
  private closed = false;
  private approvalUntil?: number;
  // 信号触发后审批会被释放，应在中断时记录原因。
  expiredApproval = false;
  private idleUntil = 0;

  /** 从接入模型前开始保护，覆盖连接与上下文准备阶段。 */
  constructor() {
    this.touch();
  }

  /** 服务产生新进展时重新计时，等待授权时不能越过原票据的截止时间。 */
  touch() {
    if (this.closed || this.signal.aborted) return;
    this.idleUntil = Date.now() + idleMs;
    if (!this.timer) this.schedule();
  }

  /** 流式输出只更新期限，已有定时器唤醒后按剩余时长复核，避免逐字重建。 */
  private schedule() {
    if (
      this.closed ||
      this.signal.aborted ||
      (this.paused && !this.approvalUntil)
    )
      return;
    const delay = (this.approvalUntil ?? this.idleUntil) - Date.now();
    if (delay <= 0) {
      this.expiredApproval = this.approvalUntil !== undefined;
      this.controller.abort();
    } else
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.schedule();
      }, delay);
  }

  /** 非阻塞请求也可能一直等到用户回应。挂起只暂停超时判断，不阻碍并行事件。 */
  wait(pending: boolean) {
    this.paused = pending;
    if (pending && this.approvalUntil === undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.touch();
  }

  /** 单次审批沿用原来的有效期，不因模型并行输出被动延长。 */
  approval(deadline?: number) {
    if (this.approvalUntil === deadline) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.approvalUntil = deadline;
    this.touch();
  }

  /** 每张新票据从发起审批时独立计时。 */
  get deadline() {
    return Date.now() + idleMs;
  }

  /** 终态、退出和主动停止都清理定时器，忽略迟到通知。 */
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}

const label = z.string().trim().min(1).max(2000);
const question = z.object({
  id: label,
  header: z.string().max(500).optional(),
  question: z.string().trim().min(1).max(8000),
  isOther: z.boolean().optional(),
  isSecret: z.boolean().optional(),
  options: z
    .array(
      z.object({
        label,
        description: z.string().max(4000).optional(),
      }),
    )
    .max(64)
    .nullish(),
});
const request = z.object({
  threadId: z.string(),
  turnId: z.string(),
  itemId: label,
  isBlocking: z.boolean().optional(),
  questions: z.array(question).min(1).max(32),
});
// 异步消息与原生反向请求是两种协议，前者没有 RPC 编号，也没有选项 id。
const messageQuestions = z
  .array(
    z.object({
      title: question.shape.question,
      options: z.array(label).max(64).nullish(),
      isSecret: z.boolean().optional(),
    }),
  )
  .min(1)
  .max(32);

// 本机 CLI 在隔离工具模式下不提供内置提问。只声明问题字段，不允许传入会话、权限或执行参数。
const isolatedQuestions = z.strictObject({
  questions: z.array(question.strict()).min(1).max(32),
});
export const questionTool = {
  type: "function",
  name: "orbit_ask_user",
  description:
    "需要用户决定时提出一组问题。每题使用唯一 id、简短标题 header、问题 question 和可选的 options（label、description）。等待用户答复。空答案表示跳过，不能视为确认。不得索取密钥、密码或申请系统授权。",
  inputSchema: z.toJSONSchema(isolatedQuestions, { target: "draft-7" }),
};

// 按线程开启普通模式提问，保持全局 CLI 配置以及后台连接不变。
export const questionConfig = {
  "features.default_mode_request_user_input": true,
};

type Answer = Extract<ChatRequest, { op: "chatAnswer" }>;
type RpcId = number | string;
type Response = { answers: Record<string, { answers: string[] }> };
type Steer = (text: string, done: (ok: boolean) => void) => void;
type Ticket = {
  view: ChatQuestion;
  // 中断、断线或自然结束时也要结清正在等待引导回执的调用。
  cancel?: () => void;
} & ({ ids: string[]; reply: (response: Response) => void } | { steer: Steer });
type TicketKey = RpcId | symbol;

/** 缺少独立结语时用公开题面保留选择，避免把模型的选项解释成 Markdown 链接或指令。 */
function plainQuestion(value: string) {
  return value.replace(/\s+/g, " ").replace(/[\\`*_[\]<>#|!~]/g, "\\$&");
}

/** 将本轮原生问题投递给当前会话。过期请求和跨轮回答不能进入新的连接。 */
export class ChatQuestions {
  private tickets = new Map<TicketKey, Ticket>();
  private messages = new Set<string>();
  private seen = new Set<RpcId>();
  private items = new Set<string>();
  private closed = false;

  /** 每个桌面作业独占一个收件箱，页面只能通过随机票据作答。 */
  constructor(
    private turnId: string,
    private changed: (pending: boolean) => void,
    private record: (key: string, text: string, pending?: boolean) => void,
  ) {}

  /** 阻塞问题优先显示，同类按收到的顺序处理。 */
  views() {
    return [...this.tickets.values()]
      .map((t) => (t.cancel ? { ...t.view, sending: true } : t.view))
      .sort((a, b) => Number(b.blocking) - Number(a.blocking));
  }

  /** 新增、回答或释放请求后一次性更新挂起状态和页面。 */
  private publish() {
    // 全部提交后等待的是服务回执，应重新启用超时，断线不能永远卡在“正在发送”。
    this.changed([...this.tickets.values()].some((ticket) => !ticket.cancel));
  }

  /** 同轮异步问题直接进入卡片。原始条目标识只用于去重，不传给桌面或写入历史。 */
  message(itemId: string, raw: unknown, steer: Steer) {
    if (this.closed || !itemId || this.messages.has(itemId)) return;
    this.messages.add(itemId);
    const data = messageQuestions.safeParse(raw).data;
    const nonce = randomUUID();
    if (!data) {
      this.record(nonce, "未能读取本轮问题，请让模型重新说明。");
      return;
    }
    if (
      data.some((q) => q.isSecret || q.options?.some((o) => redact(o) !== o))
    ) {
      this.record(nonce, "已跳过敏感问题，请勿通过对话提供密钥或口令。");
      return;
    }
    const questions = data.map((q) => ({
      header: "",
      question: redact(q.title),
      options: (q.options ?? []).map((label) => ({ label, description: "" })),
    }));
    if (
      [...this.tickets.values()].some((t) =>
        sameQuestions(t.view.questions, questions),
      )
    )
      return;
    this.tickets.set(Symbol(), {
      view: { nonce, turnId: this.turnId, blocking: false, questions },
      steer,
    });
    this.record(nonce, questions.map((q) => q.question).join("\n"), true);
    this.publish();
  }

  /** 在服务自然结束且未给出正式结语时保留全部公开选项，不生成或回传答案。 */
  summary() {
    return this.views()
      .flatMap(({ questions }) =>
        questions.map((q) =>
          [
            plainQuestion(q.question),
            ...q.options.map(
              (o) =>
                "- " +
                plainQuestion(questionLabel(o.label)) +
                (o.description ? "　" + plainQuestion(o.description) : ""),
            ),
          ].join("\n"),
        ),
      )
      .join("\n\n");
  }

  /** 只接纳本线程本轮的问题。普通对话不采集口令，遇到敏感问题整组跳过。 */
  receive(
    id: RpcId,
    params: unknown,
    thread: string,
    turn: string,
    reply: (response: Response) => void,
  ) {
    const data = request.safeParse(params).data;
    if (
      this.closed ||
      !data ||
      data.threadId !== thread ||
      data.turnId !== turn ||
      this.seen.has(id) ||
      this.items.has(data.itemId) ||
      new Set(data.questions.map((q) => q.id)).size !== data.questions.length
    )
      throw new Problem("Codex 问题已失效或与当前轮次不匹配");
    this.seen.add(id);
    this.items.add(data.itemId);
    let nonce: string = randomUUID();
    if (
      data.questions.some(
        (q) =>
          q.isSecret || q.options?.some((o) => redact(o.label) !== o.label),
      )
    ) {
      reply({ answers: {} });
      this.record(nonce, "已跳过敏感问题，请勿通过对话提供密钥或口令。");
      return;
    }
    const questions = data.questions.map((q) => ({
      header: redact(q.header ?? ""),
      question: redact(q.question),
      options: (q.options ?? []).map((o) => ({
        label: o.label,
        description: redact(o.description ?? ""),
      })),
    }));
    // 同一问题后来附带了可直接回答的请求，复用草稿并只答复该请求，不能再注入一次引导。
    for (const [key, ticket] of this.tickets) {
      if (
        "steer" in ticket &&
        !ticket.cancel &&
        sameQuestions(ticket.view.questions, questions)
      ) {
        nonce = ticket.view.nonce;
        this.tickets.delete(key);
        break;
      }
    }
    this.tickets.set(id, {
      view: {
        nonce,
        turnId: this.turnId,
        blocking: data.isBlocking ?? true,
        questions,
      },
      ids: data.questions.map((q) => q.id),
      reply,
    });
    this.record(nonce, questions.map((q) => q.question).join("\n"), true);
    this.publish();
  }

  /** 动态工具无法异步返回，按阻塞问题处理。所有路由信息由引擎填写，模型不能指定。 */
  isolated(
    id: RpcId,
    args: unknown,
    itemId: string,
    thread: string,
    turn: string,
    reply: (response: Response) => void,
  ) {
    const input = isolatedQuestions.safeParse(args);
    if (!input.success) return false;
    this.receive(
      id,
      {
        threadId: thread,
        turnId: turn,
        itemId,
        questions: input.data.questions,
        isBlocking: true,
      },
      thread,
      turn,
      reply,
    );
    return true;
  }

  /** 空数组仅表示跳过，不推断答案。每个选项按原顺序映射回模型提供的标签。 */
  answer(m: Answer) {
    const found = [...this.tickets].find(([, t]) => t.view.nonce === m.nonce);
    if (this.closed || !found || m.turnId !== this.turnId)
      throw new Problem("问题已结束，请查看最新回复");
    const [id, ticket] = found;
    const { view } = ticket;
    if (ticket.cancel) throw new Problem("回答正在发送，请勿重复提交");
    if (m.answers.length && m.answers.length !== view.questions.length)
      throw new Problem("请回答所有问题");
    const values = m.answers.map((answer, i) => {
      const text =
        "text" in answer
          ? answer.text
          : view.questions[i].options[answer.option]?.label;
      if (!text || redact(text) !== text)
        throw new Problem("选项已失效或回答包含敏感信息");
      return text;
    });
    // 推荐标记只在显示原选项时翻译，不改动用户自己输入的文字。
    const display = values.map((value, i) =>
      "option" in m.answers[i] ? questionLabel(value) : value,
    );
    if ("steer" in ticket) {
      // 异步消息不接收伪造的 RPC 回执。只发送用户确认的值，不把模型题目提升为用户指令。
      const text = values.length
        ? "本轮问题的回答\n" +
          values.map((value, i) => i + 1 + ". " + value).join("\n")
        : "已跳过本组问题，未选择或授权任何方案。";
      return new Promise<void>((resolve, reject) => {
        /** 一次提交只接收一次结果，不允许上次失败的迟到回执误确认重试。 */
        const cancel = () => {
          ticket.cancel = undefined;
          if (!this.closed) this.publish();
          reject(new Problem("未确认本轮收到回答，请先核对最新回复。"));
        };
        ticket.cancel = cancel;
        this.publish();
        try {
          ticket.steer(text, (accepted) => {
            if (ticket.cancel !== cancel) return;
            if (!accepted || this.closed || this.tickets.get(id) !== ticket) {
              return cancel();
            }
            ticket.cancel = undefined;
            this.answered(id, view, display);
            resolve();
          });
        } catch (error) {
          ticket.cancel = undefined;
          this.publish();
          reject(error);
        }
      });
    }
    ticket.reply({
      answers: Object.fromEntries(
        values.map((text, i) => [ticket.ids[i], { answers: [text] }]),
      ),
    });
    this.answered(id, view, display);
  }

  /** 仅已确认的回答替换原先预留的位置，跳过保留为明确的独立操作。 */
  private answered(id: TicketKey, view: ChatQuestion, values: string[]) {
    this.tickets.delete(id);
    this.record(
      view.nonce,
      view.questions
        .map(
          (q, i) =>
            q.question +
            "\n" +
            (values[i] ? "你的回答 · " + values[i] : "已跳过"),
        )
        .join("\n"),
    );
    this.publish();
  }

  /** 服务端撤回或自行结束后让旧卡片立即失效。 */
  resolve(id: unknown) {
    if (typeof id !== "number" && typeof id !== "string") return false;
    if (!this.seen.has(id)) return false;
    const ticket = this.tickets.get(id);
    if (ticket) {
      this.tickets.delete(id);
      this.record(ticket.view.nonce, "");
      this.publish();
    }
    return true;
  }

  /** 断线、停止和整轮完成均释放原生回调，不向下一轮重发。 */
  close(completed = false) {
    this.closed = true;
    if (this.tickets.size) {
      for (const { view, cancel } of this.tickets.values()) {
        cancel?.();
        // 正常收尾已有专门的待确认区，移除临时题面。失败或停止保留未回答的事实。
        if (completed) this.record(view.nonce, "");
        else
          this.record(
            view.nonce,
            view.questions.map((q) => q.question).join("\n") + "\n未回答",
          );
      }
      this.tickets.clear();
      this.publish();
    }
  }
}
