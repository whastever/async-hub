import { randomUUID } from "node:crypto";
import {
  Problem,
  enabledModels,
  modelRoute,
  promptInput,
  sameDestination,
  type ChatChoice,
  type ModelAccess,
  type ModelProvider,
  type ChatRequest,
  type ChatThread,
  type ChatTurn,
  type ProviderInput,
} from "../../../packages/protocol/src";
import type { Store, StoredProvider } from "./store";
import type { Host } from "./engine";
import { discoverModels, fetchPrices, generate } from "./model-api";
import { codexEfforts } from "./codex";

type Job = {
  turn: ChatTurn;
  controller: AbortController;
  timer?: NodeJS.Timeout;
  // 只有 Telegram 发起的轮次才将终态交还给发起私聊。
  onFinish?: (turn: ChatTurn) => void;
};
type Send = Extract<ChatRequest, { op: "chatSend" }>;

/** 只向渲染进程报告可处理的错误，原始异常可能包含请求地址、凭据或响应片段。 */
function failure(e: unknown, signal: AbortSignal) {
  if (signal.aborted) return "请求超时，请检查网络或更换模型";
  return e instanceof Problem
    ? e.message
    : "无法连接模型服务，请检查网络和 API 根地址";
}

/** 对话独立于任务调度和工作台快照。每个会话串行生成，切换页面不打断其他会话。 */
export class Chat {
  private jobs = new Map<string, Job>();
  // 终态写入失败时保留当前回复供复制，避免后台异常中断任务引擎或重复扣费。
  private unsaved = new Map<string, ChatTurn>();
  private stopped = new AbortController();

  /** 数据库和系统凭据通道由所属引擎提供。 */
  constructor(
    private db: Store,
    private host: Host,
    private now: () => number,
  ) {}

  /** 窗口只可知道密钥是否存在。 */
  private providers(): ModelProvider[] {
    return this.db
      .chatProviders()
      .map(({ cipher, ...p }) => ({ ...p, hasKey: !!cipher }));
  }

  /** 旧窗口不能引用已被移除的供应商。 */
  private provider(id: string) {
    const found = this.db.chatProviders().find((p) => p.id === id);
    if (!found) throw new Problem("供应商已移除，请重新选择模型");
    return found;
  }

  /** 本机登录和 HTTP 凭据不能通过编辑或旧窗口的测试命令相互替换。 */
  private original(data: ModelAccess) {
    if (!data.id) return;
    const old = this.provider(data.id);
    if ((old.protocol === "codex") !== (data.protocol === "codex"))
      throw new Problem("请新建供应商以切换本地 Codex 和 HTTP 服务");
    return old;
  }

  /** 将密钥同时绑定到本地编号、完整地址和接口协议。 */
  private vault(
    action: "seal" | "unlock",
    id: string,
    data: ModelAccess,
    value: string,
  ) {
    if (!this.host.chatVault) throw new Problem("本机凭据保护不可用");
    return this.host.chatVault(
      action,
      JSON.stringify([id, data.protocol, data.host]),
      value,
    );
  }

  /** 编辑时省略密钥仅能复用原端点的凭据。 */
  private retained(old: StoredProvider | undefined, data: ModelAccess) {
    if (data.token !== undefined || !old?.cipher) return;
    if (data.protocol !== old.protocol || data.host !== old.host)
      throw new Problem("地址或协议已改变，请重新输入密钥或选择清除密钥");
    return old.cipher;
  }

  /** 只在连接测试、拉取目录和发送时解密，不向窗口回传令牌。 */
  private async access(data: ModelAccess, anonymous = false) {
    const old = this.original(data);
    if (data.protocol === "codex")
      return { host: data.host, protocol: data.protocol };
    const cipher = this.retained(old, data);
    const token = anonymous
      ? undefined
      : cipher
        ? await this.vault("unlock", old!.id, data, cipher)
        : data.token;
    return {
      host: data.host,
      protocol: data.protocol,
      catalogPath: data.catalogPath,
      token,
    };
  }

  /** 模型生成时保留当轮使用的供应商，避免编辑操作与在途凭据请求发生竞争。 */
  private editable(id: string) {
    if ([...this.jobs.values()].some((j) => j.turn.choice.providerId === id))
      throw new Problem("该供应商仍有对话正在生成，请先停止生成");
  }

  /** 首个可用模型作为初始默认值，删除、停用和移除模型后重新检查。 */
  private ensureDefault() {
    const providers = this.db.chatProviders();
    if (providers.some((p) => p.preferred)) return;
    const first = providers.find((p) => p.enabled && enabledModels(p).length);
    if (first)
      this.db.putChatProvider({ ...first, preferred: enabledModels(first)[0] });
  }

  /** 保存不隐式调用计费端点，测试由用户显式发起。 */
  private async save(data: ProviderInput) {
    const { id = randomUUID(), token, ...config } = data;
    const old = this.original(data);
    const cipher = token
      ? await this.vault("seal", id, data, token)
      : this.retained(old, data);
    this.stopped.signal.throwIfAborted();
    this.editable(id);
    if (old && JSON.stringify(old) !== JSON.stringify(this.provider(id)))
      throw new Problem("供应商配置已变化，请重新打开");
    if (
      this.db.chatProviders().some((p) => p.id !== id && p.name === data.name)
    )
      throw new Problem("供应商名称已存在");
    const preferred =
      old?.preferred &&
      data.enabled &&
      enabledModels(data).includes(old.preferred)
        ? old.preferred
        : undefined;
    this.db.tx(() => {
      this.db.putChatProvider({ ...config, id, cipher, preferred });
      this.ensureDefault();
    });
    return id;
  }

  /** 列出模型使用只读目录，测试对话只发送固定短句，不附带真实上下文或写入历史。 */
  private async probe(
    m: Extract<
      ChatRequest,
      { op: "chatModels" | "chatCodexEfforts" | "chatTest" | "chatPrices" }
    >,
  ) {
    const signal = AbortSignal.any([
      AbortSignal.timeout(30000),
      this.stopped.signal,
    ]);
    try {
      if (m.op === "chatPrices") return await fetchPrices(m.url, signal);
      if (m.op === "chatCodexEfforts") {
        const provider = this.provider(m.id);
        if (provider.protocol !== "codex" || !provider.enabled)
          throw new Problem("请选择已启用的本地 Codex 供应商");
        const enabled = new Set(enabledModels(provider));
        return (await codexEfforts(signal)).filter((m) => enabled.has(m.model));
      }
      const access = await this.access(
        m.data,
        m.op === "chatTest" && m.auth === "none",
      );
      if (m.op === "chatModels") return await discoverModels(access, signal);
      const protocol = m.modelProtocol ?? access.protocol;
      return await generate(
        { ...access, protocol, auth: m.auth },
        {
          providerId: m.data.id ?? randomUUID(),
          model: m.model,
          host: access.host,
          protocol,
          mode: "chat",
          effort: "auto",
        },
        [],
        { text: "请只回复 OK", files: [] },
        signal,
        () => {},
      );
    } catch (e) {
      throw new Problem(failure(e, signal));
    }
  }

  /** 对话不能误归到已被移除的分组。 */
  private project(id: string) {
    const p = this.db.chatProjects().find((p) => p.id === id);
    if (!p) throw new Problem("项目已移除");
    return p;
  }

  /** 生成期间禁止改变历史或删除会话，其他会话仍可独立操作。 */
  private idle(id: string) {
    if (this.jobs.has(id)) throw new Problem("请先停止该对话的生成");
  }

  /** 从指定轮次前后创建独立副本，不共享后续追加、归档和删除操作。 */
  private fork(m: Extract<ChatRequest, { op: "chatFork" }>) {
    const source = this.db.chatThread(m.id);
    const turns = this.db.chatTurns(m.id);
    const index = turns.findIndex((t) => t.id === m.turnId);
    if (index < 0 || (!m.before && turns[index].status === "生成中"))
      throw new Problem("该消息暂时不能创建分支");
    const id = randomUUID();
    this.db.tx(() => {
      this.db.putChatThread({
        ...source,
        id,
        title: ("分支 · " + source.title).slice(0, 100),
        pinned: false,
        archived: false,
        updated: this.now(),
        parentId: source.id,
        choice: turns[index].choice,
      });
      for (const t of turns.slice(0, index + (m.before ? 0 : 1)))
        this.db.putChatTurn(id, t);
    });
    return id;
  }

  /** 绑定与每次实际发送都校验目标。已失效的模型不能自动回退到其他供应商。 */
  checkChoice(choice: ChatChoice) {
    const p = this.provider(choice.providerId);
    if (
      !p.enabled ||
      p.host !== choice.host ||
      modelRoute(p, choice.model).protocol !== choice.protocol ||
      !enabledModels(p).includes(choice.model)
    )
      throw new Problem("模型配置已变化，请重新选择可用模型");
    if (choice.protocol === "messages" && choice.effort !== "auto")
      throw new Problem("该接口只支持自动推理强度");
    return p;
  }

  /** Telegram 只能从本机授权中取得模型和专属会话，不能附加文件或读取指定对话。 */
  fromTelegram(bot: string, label: string, text: string, signal: AbortSignal) {
    const link = this.db.telegramChat(bot);
    if (!link) throw new Problem("对话模式已关闭");
    signal.throwIfAborted();
    return new Promise<ChatTurn>((resolve) => {
      this.send(
        {
          op: "chatSend",
          id: link.thread,
          choice: link.choice,
          input: promptInput.parse({ text, files: [] }),
        },
        { bot, label, signal, resolve },
      );
    });
  }

  /** 桌面和私聊共用发送、上下文校验与生成流程，只有新建的私聊对话会绑定机器人。 */
  private send(
    m: Send,
    telegram?: {
      bot: string;
      label: string;
      signal: AbortSignal;
      resolve: (turn: ChatTurn) => void;
    },
  ) {
    const { choice, input } = m;
    const p = this.checkChoice(choice);
    const id = m.id ?? randomUUID();
    this.idle(id);
    const now = this.now();
    const thread: ChatThread = m.id
      ? this.db.chatThread(id)
      : {
          id,
          projectId: m.projectId,
          updated: now,
          pinned: false,
          archived: false,
          choice,
          title: (
            (telegram ? "Telegram · " + telegram.label + " · " : "") +
            (input.text.trim().replace(/\s+/g, " ") || input.files[0].name)
          ).slice(0, 64),
        };
    if (thread.archived) throw new Problem("请先恢复归档对话");
    if (thread.projectId && p.allowProjects === false)
      throw new Problem("此供应商未允许项目使用，请选择其他模型");
    if (thread.projectId) this.project(thread.projectId);
    const history = m.id ? this.db.chatTurns(id) : [];
    const last = history.at(-1);
    if (m.retry && (last?.id !== m.retry || last.status === "已完成"))
      throw new Problem("该消息已变化，请重新打开对话");
    const prior = history.findLast((t) => t.status === "已完成");
    if (
      !m.confirmHistory &&
      ((prior && !sameDestination(prior.choice, choice)) ||
        (m.retry && last && !sameDestination(last.choice, choice)))
    )
      throw new Problem("请确认将本对话历史发送给新的供应商");
    const turn: ChatTurn = {
      id: randomUUID(),
      time: now,
      providerName: p.name,
      choice,
      input,
      reply: "",
      status: "生成中",
    };
    this.db.tx(() => {
      // 上次本地写入失败时，先补存失败状态，不能让它永远显示为生成中。
      const previous = this.unsaved.get(id);
      if (previous && !m.retry) this.db.putChatTurn(id, previous);
      this.db.putChatThread({ ...thread, choice, updated: now });
      if (telegram && !m.id) this.db.setTelegramThread(telegram.bot, id);
      if (!telegram && m.id) this.db.detachTelegramThread(id);
      if (m.retry) this.db.removeChatTurn(id, m.retry);
      this.db.putChatTurn(id, turn);
    });
    this.unsaved.delete(id);
    const job: Job = { controller: new AbortController(), turn };
    if (telegram) {
      /** 解绑或关闭对话模式时，只停止该私聊当前发起的轮次。 */
      const cancel = () => this.stop(id, turn.id);
      telegram.signal.addEventListener("abort", cancel, { once: true });
      job.onFinish = (result) => {
        telegram.signal.removeEventListener("abort", cancel);
        telegram.resolve(result);
      };
    }
    this.jobs.set(id, job);
    this.host.chatChanged?.("chat", id);
    void this.run(id, job, history, p);
    return id;
  }

  /** 单独合并生成信号，长回复不会让托盘和全局快照反复刷新。 */
  private async run(
    id: string,
    job: Job,
    history: ChatTurn[],
    provider: StoredProvider,
  ) {
    const { turn, controller } = job;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(300000),
    ]);
    try {
      // 用已保存的供应商绑定解密，逐模型覆盖仅改变该地址下的请求编码与认证头。
      const { protocol, auth } = modelRoute(provider, turn.choice.model);
      const access = await this.access(provider, auth === "none");
      signal.throwIfAborted();
      await generate(
        { ...access, protocol, auth },
        turn.choice,
        history,
        turn.input,
        signal,
        (text) => {
          if (signal.aborted) return;
          turn.reply += text;
          job.timer ??= setTimeout(() => {
            job.timer = undefined;
            this.host.chatChanged?.("chatProgress", id);
          }, 60);
        },
      );
      turn.status = "已完成";
    } catch (e) {
      turn.status = "失败";
      turn.error = failure(e, signal);
    }
    // 主动停止已同步保存结果，晚到的旧请求不得覆盖重试或已关闭的库。
    if (this.jobs.get(id) === job) this.finish(id, job);
  }

  /** 终态写入后再通知界面加载最后一次结果。 */
  private finish(id: string, job: Job) {
    clearTimeout(job.timer);
    try {
      this.db.putChatTurn(id, job.turn);
    } catch {
      this.unsaved.set(id, {
        ...job.turn,
        status: "失败",
        error:
          "回复未能写入本机，请先复制内容并检查存储空间。重试会重新请求模型。",
      });
    }
    this.jobs.delete(id);
    job.onFinish?.(this.unsaved.get(id) ?? job.turn);
    this.host.chatChanged?.("chat", id);
  }

  /** 停止只影响指定轮次，保留已显示的文本。 */
  private stop(id: string, turnId: string) {
    const job = this.jobs.get(id);
    if (!job || job.turn.id !== turnId) return;
    job.controller.abort();
    job.turn.status = "已停止";
    this.finish(id, job);
  }

  /** 退出引擎前取消网络请求，在数据库关闭前完成本机收尾。 */
  close() {
    this.stopped.abort();
    for (const [id, job] of this.jobs) this.stop(id, job.turn.id);
  }

  /** 所有操作均使用主进程和引擎双重校验后的业务字段。 */
  handle(m: ChatRequest) {
    switch (m.op) {
      case "chatProviders":
        return this.providers();
      case "chatModels":
      case "chatCodexEfforts":
      case "chatPrices":
      case "chatTest":
        return this.probe(m);
      case "chatSaveProvider":
        return this.save(m.data);
      case "chatRemoveProvider":
        this.editable(m.id);
        return this.db.tx(() => {
          this.db.removeChatProvider(m.id);
          this.ensureDefault();
        });
      case "chatDefault": {
        const selected = this.provider(m.id);
        if (!selected.enabled || !enabledModels(selected).includes(m.model))
          throw new Problem("请选择可用模型");
        return this.db.tx(() => {
          for (const p of this.db.chatProviders())
            if (p.preferred || p.id === m.id)
              this.db.putChatProvider({
                ...p,
                preferred: p.id === m.id ? m.model : undefined,
              });
        });
      }
      case "chatList":
        return {
          threads: this.db.chatThreads(),
          projects: this.db.chatProjects(),
          running: [...this.jobs.keys()],
        };
      case "chatSearch":
        return this.db.searchChats(m.query);
      case "chatProgress": {
        const turn = this.jobs.get(m.id)?.turn;
        return turn ? { id: turn.id, reply: turn.reply } : null;
      }
      case "chatRead": {
        const thread = this.db.chatThread(m.id);
        const pending = this.jobs.get(m.id)?.turn ?? this.unsaved.get(m.id);
        const turns = this.db
          .chatTurns(m.id)
          .map((t) => (t.id === pending?.id ? pending : t));
        return { thread, turns };
      }
      case "chatProject": {
        if (m.id) this.project(m.id);
        if (
          this.db.chatProjects().some((p) => p.id !== m.id && p.name === m.name)
        )
          throw new Problem("项目名称已存在");
        const id = m.id ?? randomUUID();
        this.db.putChatProject({ id, name: m.name, pinned: m.pinned });
        return id;
      }
      case "chatRemoveProject":
        return this.db.removeChatProject(m.id);
      case "chatArchiveProject":
        return this.db.tx(() => {
          for (const t of this.db.chatThreads())
            if (t.projectId === m.id && !t.archived) {
              this.idle(t.id);
              this.db.putChatThread({ ...t, archived: true, pinned: false });
            }
        });
      case "chatUpdate": {
        const t = this.db.chatThread(m.id);
        if (m.data.projectId) this.project(m.data.projectId);
        if (m.data.archived) this.idle(m.id);
        const updated = { ...t, ...m.data };
        if (updated.archived) updated.pinned = false;
        return this.db.putChatThread(updated);
      }
      case "chatDelete":
        this.idle(m.id);
        this.db.removeChatThread(m.id);
        this.unsaved.delete(m.id);
        return;
      case "chatFork":
        return this.fork(m);
      case "chatSend":
        return this.send(m);
      case "chatStop":
        return this.stop(m.id, m.turnId);
    }
  }
}
