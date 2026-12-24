import { Loading } from "./loading";
import {discussionAction, requestsCanvas} from "../../../../packages/protocol/src/discussion";
import { ChatDemandDock, openDemands } from "./demands";
import { openReviews } from "./reviews";
import { ToolApproval } from "./codex-tools";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArchiveRestore,
  ChevronLeft,
  Folder,
  GitBranch,
  PanelLeft,
  Settings2,
  X,
} from "lucide-react";
import {
  sameDestination,
  enabledModels,
  followUp,
  attachmentIssue,
  incompatibleHistory,
  modelDestination,
  type ChatStats,
  type ChatReplies,
  type ChatThread,
  type ChatTurn,
  type ModelProvider,
  type ChatChoice,
  type PromptInput,
} from "../../../../packages/protocol/src";
import { Icon, NativeSelect, Sheet } from "./components";
import { defaultModel, usable } from "./model-settings";
import { ChatHistory } from "./chat-history";
import { MessageQueue } from "./chat-queue";
import { ChatModelControls, Composer, type ChatDraft } from "./chat-composer";
import { questionText } from "./chat-mentions";
import { ImageDraft } from "./image-preview";
import { Timeline } from "./chat-content";
import "./chat.css";

const { call } = window.hub;
export type ChatSession = {
  // 仅在本窗口复用已经过滤的模型目录，后台按供应商配置重新校验。
  catalog?: { key: string; error?: never; models: ChatReplies["chatCodexEfforts"] };
  drafts: Map<string, ChatDraft>;
  active?: string;
  project?: string;
  archive?: boolean;
};
type Delivery = { choice: ChatChoice; input: PromptInput; retry?: ChatTurn };
type Props = { session: ChatSession; settings: () => void };
const blank: ChatDraft = { text: "", files: [] };

/** 重进页面先显示可用目录，后台刷新。令牌、账号与错误都不进入缓存。 */
function useCodexCatalog(session: ChatSession, provider?: ModelProvider) {
  const key =
    provider &&
    JSON.stringify([
      provider.id,
      provider.codexAuthId,
      provider.codexEffort,
      enabledModels(provider),
    ]);
  const id = provider?.id;
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    models?: ChatReplies["chatCodexEfforts"];
    error?: string;
  }>();
  useEffect(() => {
    if (!id || !key) return;
    let current = true;
    void call({ op: "chatCodexEfforts", id })
      .then((models) => {
        if (!current) return;
        session.catalog = { key, models };
        setResult(session.catalog);
      })
      .catch((error) => {
        if (!current) return;
        if (session.catalog?.key === key) delete session.catalog;
        setResult({ key, error: error.message });
      });
    return () => {
      current = false;
    };
  }, [session, provider, id, key, attempt]);
  return {
    catalog:
      key && result?.key === key
        ? result
        : key && session.catalog?.key === key
          ? session.catalog
          : undefined,
    reload: () => {
      setResult(undefined);
      retry((n) => n + 1);
    },
  };
}

/** 时间线和输入栏共用一次只读补查，切换会话时立即隔离旧结果。 */
function useHistoryStats(thread: string | undefined, turns: ChatTurn[]) {
  const [history, setHistory] = useState<{ id: string; stats: Map<string, ChatStats> }>();
  const missing = turns.some(
    (t) => t.stats?.contextTokens === undefined && t.status === "已完成" && t.choice.protocol === "codex",
  );
  useEffect(() => {
    if (!thread || !missing) return;
    let current = true;
    void window.hub
      .call({ op: "chatHistoryStats", id: thread })
      .then((rows) => {
        if (current) setHistory({id: thread, stats: new Map(rows.map((row) => [row.id, row.stats]))});
      })
      .catch(() => {
        // 本机文件不可用时保留原有计时。
      });
    return () => {
      current = false;
    };
  }, [thread, missing]);
  return history && history.id === thread ? history.stats : undefined;
}

/** 会话索引和正文独立加载，快速切换时只展示当前会话的最新结果。 */
export default function ChatPage({ session, settings }: Props) {
  const [list, setList] = useState<ChatReplies["chatList"]>({
    projects: [],
    threads: [],
    running: [],
  });
  const [configured, setProviders] = useState<ModelProvider[]>([]);
  const [read, setRead] = useState<ChatReplies["chatRead"]>();
  const [ready, setReady] = useState(false);
  const [active, setActive] = useState(session.active);
  const [project, setProject] = useState(session.project);
  const [archive, setArchive] = useState(!!session.archive);
  const [dockThread, dock] = useState<string>();
  const [composerHost, mountComposer] = useState<HTMLDivElement | null>(null);
  const [hidden, hide] = useState(false);
  const [error, report] = useState("");
  const [busy, submit] = useState(false);
  const [pending, confirm] = useState<Delivery>();
  const [, renderDraft] = useState(0);
  const latest = useRef(0);
  const selected = list.threads.find((t) => t.id === active);
  const thread = read?.thread.id === active ? read?.thread : undefined;
  const turns = thread ? read!.turns : [];
  const historyStats = useHistoryStats(thread?.id, turns);
  const last = turns.at(-1);
  // 图片版本跟随已提交到界面的轮次，不能用通知顺序推测上一批已成功绘制。
  const knownImages = useRef<{ turnId: string; revision: number }>(undefined);
  useEffect(() => {
    knownImages.current = last?.imageRevision
      ? { turnId: last.id, revision: last.imageRevision }
      : undefined;
  }, [last?.id, last?.imageRevision]);
  const running = last?.status === "生成中";
  const suggestion = useMemo(() => followUp(last), [last]);
  const key = active ?? "new:" + (project ?? "");
  const draft = session.drafts.get(key) ?? blank;
  // 项目对话仅显示获准使用的供应商，旧选择失效后必须由用户重选。
  const inProject = active
    ? (thread?.projectId ?? selected?.projectId)
    : project;
  const providers = inProject
    ? configured.filter((p) => p.allowProjects !== false)
    : configured;
  const [hiddenHints,hideHint]=useState<Set<string>>(()=>new Set());
  const saved = draft.choice ?? thread?.choice ?? defaultModel(providers);
  const local =
    !archive && (!active || thread) && saved?.protocol === "codex"
      ? usable(providers, saved)
      : undefined;
  const { catalog, reload } = useCodexCatalog(session, local);
  const codexModel = catalog?.models?.find((m) => m.model === saved?.model);
  const catalogError =
    catalog?.error ??
    (catalog?.models && !codexModel
      ? "本机 Codex 目录中没有该模型，请重新选择"
      : undefined);
  // 历史记录只恢复仍受支持的档位。新模型和失效档位使用引擎按本机偏好解析的默认值。
  const choice =
    saved &&
    codexModel &&
    (saved.effort === "auto" || !codexModel.efforts.includes(saved.effort))
      ? { ...saved, effort: codexModel.defaultEffort ?? "auto" }
      : saved;
  const parent = list.threads.find((t) => t.id === thread?.parentId);
  const group = list.projects.find(
    (p) => p.id === (active ? thread?.projectId : project),
  );

  /** 只持久化显式提交的消息，未提交草稿按项目或对话在当前窗口隔离。 */
  function update(value: ChatDraft) {
    session.drafts.set(key, value);
    renderDraft((n) => n + 1);
  }

  /** 切换会话时清理上一条错误提示和旧正文，保留会话各自的草稿。 */
  const select = useCallback(
    (id?: string, projectId?: string, archived = false) => {
      if (id !== active || archived) dock(undefined);
      session.archive = archived;
      session.project = projectId;
      session.active = id;
      setArchive(archived);
      setProject(projectId);
      setActive(id);
      report("");
      confirm(undefined);
      if (id !== active) setRead(undefined);
    },
    [active, session],
  );

  /** 从输入区指定项目时带上草稿，若两边都有未发送内容则保留各自草稿。 */
  function assignProject(id?: string) {
    const destination = "new:" + (id ?? "");
    const saved = session.drafts.get(destination);
    if (
      (draft.text || draft.files.length) &&
      !saved?.text &&
      !saved?.files.length
    ) {
      session.drafts.set(destination, draft);
      session.drafts.delete(key);
    }
    select(undefined, id);
  }

  /** 归档或删除选中项时回到列表，移除项目时保留该项目的新对话草稿。 */
  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const next = await call({ op: "chatList" });
      if (ticket !== latest.current) return;
      setList(next);
      if (project && !next.projects.some((p) => p.id === project)) {
        const old = session.drafts.get("new:" + project);
        if (old && !session.drafts.has("new:")) session.drafts.set("new:", old);
        session.project = undefined;
        setProject(undefined);
      }
      if (active) {
        const target = next.threads.find((t) => t.id === active);
        if (!target || target.archived !== archive) {
          if (!target) session.drafts.delete(active);
          select(undefined, undefined, archive);
          return;
        }
        const content = await call({ op: "chatRead", id: active });
        if (ticket === latest.current)
          setRead((prior) => {
            // 读取审批状态期间可能已收到更新的摘要，终态则始终以引擎落库结果为准。
            if (
              content.revision !== undefined &&
              prior?.thread.id === active &&
              prior.turns.at(-1)?.id === content.turns.at(-1)?.id &&
              (prior.revision ?? 0) > content.revision
            )
              return {
                ...content,
                turns: prior.turns,
                revision: prior.revision,
              };
            return content;
          });
      }
    } catch (e) {
      if (ticket === latest.current) report((e as Error).message);
    }
  }, [active, archive, project, select, session]);

  useEffect(() => {
    let mounted = true;
    /** 首次进入或引擎恢复后重新读取可用模型，避免借用过期默认值。 */
    function init() {
      void call({ op: "chatProviders" })
        .then((v) => {
          if (mounted) {
            setProviders(v);
            setReady(true);
          }
        })
        .catch((e) => {
          if (mounted) report(e.message);
        });
    }
    init();
    const off = window.hub.listen((e) => {
      if (e.kind === "online") init();
    });
    return () => {
      mounted = false;
      off();
    };
  }, []);

  useEffect(() => {
    void refresh();
    const off = window.hub.listen((e) => {
      if (e.kind === "chat" || e.kind === "online") void refresh();
      if (e.kind !== "chatProgress" || !active || e.id !== active) return;
      void call({ op: "chatProgress", id: active, knownImages: knownImages.current })
        .then((delta) => {
          if (!delta) return;
          setRead((prior) => {
            const last = prior?.turns.at(-1);
            if (
              !prior ||
              prior.thread.id !== active ||
              last?.id !== delta.id ||
              last.status !== "生成中" ||
              (prior.revision ?? 0) >= delta.revision
            )
              return prior;
            return {
              ...prior,
              revision: delta.revision,
              turns: [
                ...prior.turns.slice(0, -1),
                {
                  ...last, reply: delta.reply, activity: delta.activity, operations: delta.operations,
                  toolActivity: delta.toolActivity, imageGeneration: delta.imageGeneration, progress: delta.progress,
                  ...(delta.imageRevision !== last.imageRevision && {
                    imageRevision: delta.imageRevision, imageSlots: delta.imageSlots,
                    generatedImages: delta.generatedImages, activityImages: delta.activityImages,
                  }),
                },
              ],
            };
          });
        })
        .catch((e) => report(e.message));
    });
    return () => {
      off();
      latest.current++;
    };
  }, [active, refresh]);

  useEffect(() => {
    /** 保留原工作台的全局搜索，对话内单独提供新建和查找快捷键。 */
    function hot(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || document.querySelector("dialog[open]"))
        return;
      if (e.key.toLowerCase() === "f") {
        e.preventDefault();
        hide(false);
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLInputElement>(".chat-search input")
            ?.select(),
        );
      } else if (e.key.toLowerCase() === "n" && !e.shiftKey) {
        e.preventDefault();
        select();
      }
    }
    document.addEventListener("keydown", hot);
    return () => document.removeEventListener("keydown", hot);
  }, [select]);

  /** 打开分支来源时连同归档视图一起切换。 */
  function open(t: ChatThread) {
    select(t.id, undefined, t.archived);
  }

  /** 编辑历史提问只在新分支预填草稿，不覆盖原会话，也不自动向外发送。 */
  async function fork(turn: ChatTurn, edit: boolean) {
    if (!active) return;
    try {
      const id = await call({
        op: "chatFork",
        id: active,
        turnId: turn.id,
        before: edit,
      });
      if (edit) session.drafts.set(id, {
        ...turn.input,
        text: questionText(turn.input),
        files: turn.input.files.map(file => file.slot ? { ...file, chip: true } : file),
        choice: turn.choice,
      });
      select(id);
    } catch (e) {
      report((e as Error).message);
    }
  }

  /** 成功轮重新生成走独立分支，失败或中断只重试最后一轮，不重复拼接用户问题。 */
  async function deliver(
    { choice, input, retry }: Delivery,
    confirmHistory = false,
  ) {
    submit(true);
    report("");
    confirm(undefined);
    try {
      let id = active;
      const regenerate = retry?.status === "已完成";
      if (id && regenerate) {
        id = await call({ op: "chatFork", id, turnId: retry.id, before: true });
        select(id);
      }
      const sent = await call({
        op: "chatSend",
        suggest: true,
        queueAfter: running ? last?.id : undefined,
        id,
        projectId: !id ? project : undefined,
        choice,
        input,
        retry: regenerate ? undefined : retry?.id,
        confirmHistory,
      });
      if (!retry) {
        // 发送回填内容后仍保留浏览前暂存的草稿，失败时继续显示待发内容。
        if (draft.recall) session.drafts.set(key, draft.recall.original);
        else session.drafts.delete(key);
      }
      if (running) {
        // 入队后保留用户当前会话，不因上一条提交返回而跳转。
        renderDraft(n => n + 1);
        return;
      }
      select(sent);
      if (sent === active) await refresh();
    } catch (e) {
      report((e as Error).message);
    } finally {
      submit(false);
    }
  }

  const docked = !!thread && !archive && dockThread === thread.id;
  // 只有单一、显式引用的画布或节点能作为投递目标。普通回车仍按只读引用发送。
  const mention = !draft.tool && !draft.skills?.length && draft.files.length === 1
    ? draft.files[0].mention : undefined;
  const canvasTarget = mention?.source.kind === "画布" || mention?.source.kind === "子任务"
    ? mention.source : undefined;
  const sourceTurns = turns.filter(t=>t.status==="已完成" && t.input.text.trim()).slice(-256);
  /** 快速入口只在本地处理按钮标明的问答范围，保留原始来源校验和提交票据。 */
  async function buildCanvas(command = false) {
    if (!thread || archive || busy || running || !sourceTurns.length) return;
    submit(true);
    report("");
    try {
      const local = await call({
        op:"draftManual", thread:thread.id, requestId:crypto.randomUUID(),
        goal:sourceTurns[0].input.text.trim().slice(0,180),
        localTurns:sourceTurns.map(t=>t.id),
      });
      const request = {canvas:crypto.randomUUID(),revision:0,requestId:crypto.randomUUID(),action:discussionAction(local)};
      const data = await call({...request,op:"demandPreview"});
      if (data.previewOnly) throw new Error(data.previewOnly);
      if (session.active !== thread.id) return;
      const result = await call({...request,op:"demandDecide",ticket:data.ticket,accept:true});
      if (result.status !== "已采纳") throw new Error(result.status);
      if (command && session.drafts.get(key) === draft) session.drafts.delete(key);
      if (session.active === thread.id) openDemands({canvas:result.canvas});
    } catch(e) {
      report((e as Error).message);
    } finally {
      submit(false);
    }
  }
  /** 普通对话保留原始消息和未发送输入，空对话仍可进入独立画布。 */
  function organize() {
    if (!thread || archive) return openDemands({ text: draft.text });
    if (!turns.some(t => t.status === "已完成")) return report("请先完成一轮问答再整理需求");
    dock(thread.id);
  }

  /** 只有本轮确实会带上旧消息时，才询问是否跨供应商发送历史。 */
  function send(retry?: ChatTurn, outgoing = draft) {
    if (busy || (running && retry)) return;
    if(!running&&!retry&&thread&&!archive&&!outgoing.files.length&&!draft.tool&&!draft.skills?.length&&requestsCanvas(draft.text)){
      if (sourceTurns.length && /^(?:请|帮我|请帮我)?(?:生成|创建)(?:一张)?需求画布[。！!]?$/.test(draft.text.trim()))
        void buildCanvas(true);
      else organize();
      return;
    }
    if (!choice || !usable(providers, choice))
      return report("请先选择可用模型");
    if (local && !codexModel)
      return report(catalogError ?? "正在读取本机 Codex 推理强度，请稍后重试");
    const { text, files, skills, codexMode, tool } = retry?.input ?? outgoing;
    // 编辑重发只继承所选提问之前的历史，在创建分支前就报告不兼容附件。
    const history = retry ? turns.slice(0, turns.findIndex((t) => t.id === retry.id)) : turns;
    const issue = attachmentIssue(files, !!local) || (!local && incompatibleHistory(history));
    if (issue) return report(issue);
    if (skills?.length && !local)
      return report("请切回本地 Codex，或编辑提问并移除本机技能");
    const delivery = {
      choice,
      input: {
        text,
        files,
        skills,
        tool,
        codexMode:
          local && (!retry || retry.choice.mode === choice.mode)
            ? codexMode
            : undefined,
      },
      retry,
    };
    const prior = running ? last : turns.findLast(
      (t) => t.status === "已完成" && t.id !== retry?.id,
    );
    if (running && prior && !sameDestination(prior.choice, choice))
      return report("排队时请使用当前供应商，切换供应商需等待本轮结束");
    if (
      (prior && !sameDestination(prior.choice, choice)) ||
      (retry && !sameDestination(retry.choice, choice))
    )
      confirm(delivery);
    else void deliver(delivery);
  }

  /** 停止请求带轮次标识，防止用户双击时停止下一次生成。 */
  function stop() {
    const current = turns.at(-1);
    if (active && current)
      void call({ op: "chatStop", id: active, turnId: current.id }).catch((e) =>
        report(e.message),
      );
  }

  /** 已归档的内容只读，恢复后直接回到该对话继续输入。 */
  async function restore() {
    if (!active) return;
    try {
      await call({ op: "chatUpdate", id: active, data: { archived: false } });
      select(active);
    } catch (e) {
      report((e as Error).message);
    }
  }

  return (
    <div className="chat-workspace">
      {!hidden && !docked && (
        <ChatHistory
          list={list}
          active={active}
          archive={archive}
          open={open}
          start={(id) => select(undefined, id)}
          showArchive={(v) => select(undefined, undefined, v)}
          refresh={refresh}
          report={report}
        />
      )}
      <div className="chat-main">
        <div className="chat-toolbar">
          <Icon
            i={PanelLeft}
            size={16}
            label={docked || hidden ? "展开对话列表" : "收起对话列表"}
            onClick={() => { if(docked) dock(undefined); hide(docked ? false : !hidden); }}
          />
          {parent && (
            <button
              className="chat-source"
              title={"来源 · " + parent.title}
              onClick={() => open(parent)}
            >
              <GitBranch size={14} />
              原对话
            </button>
          )}
          <strong>
            {selected?.title ?? (archive ? "已归档的对话" : "新对话")}
          </strong>
          {group && active && (
            <span className="chat-project-name">
              <Folder size={14} />
              {group.name}
            </span>
          )}
          {!active && !archive && !!list.projects.length && (
            <NativeSelect
              aria-label="对话项目"
              value={project ?? ""}
              onChange={(e) => assignProject(e.target.value || undefined)}
            >
              <option value="">无项目</option>
              {list.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </NativeSelect>
          )}
          {!docked && <>
            {!archive && !!sourceTurns.length && <button className="link"
              title="仅在本机整理当前对话最近的完整问答，不含附件。要指定范围请点「整理为需求」"
              disabled={busy||running} onClick={()=>void buildCanvas()}>
              生成需求画布 · {sourceTurns.length} 轮
            </button>}
            <button className="link" onClick={organize}>
              {thread && !archive ? "整理为需求" : "需求画布"}
            </button>
            <button className="link" onClick={() => openReviews({ source: "chat", turns })}>分配评审</button>
          </>}
          <Icon i={Settings2} label="模型与集成" size={16} onClick={settings} />
        </div>
        {error && (
          <div className="chat-warning" role="alert">
            {error}
            <Icon label="关闭提示" i={X} size={14} onClick={() => report("")} />
          </div>
        )}
        {!docked&&thread&&!archive&&turns.length>=2&&!hiddenHints.has(thread.id)&&turns.some(t=>t.status==="已完成"&&/我想做|需求范围|需要实现|验收条件/.test(t.input.text))&&
          <div className="chat-restore">
            <button className="link" disabled={busy||running||!sourceTurns.length} onClick={()=>void buildCanvas()}>用最近 {sourceTurns.length} 轮完整问答在本机生成画布</button>
            <Icon label="不再提示整理" i={X} size={14} onClick={()=>hideHint(old=>new Set(old).add(thread.id))}/>
          </div>}
        {!ready || (active && !thread) ? (
          <p className="chat-placeholder"><Loading>正在读取对话…</Loading></p>
        ) : archive && !thread ? (
          <div className="chat-placeholder">
            <p>从列表中选择已归档的对话</p>
            <button className="link" onClick={() => select()}>
              <ChevronLeft size={15} />
              返回全部对话
            </button>
          </div>
        ) : (
          <ImageDraft.Provider value={archive || busy ? undefined : {
            files: draft.files,
            controls: (fail) => <ChatModelControls draft={{...draft, choice}} {...{providers, update, turns, codexModel, busy, fail}} history={historyStats} />,
            stop: running ? stop : undefined,
            // 有其他未显示的草稿材料时，先回填主输入框，避免用户在预览中误发。
            canSend: (original) => !!usable(providers, choice) && (!local || !!codexModel) &&
              !draft.text && !draft.skills?.length && !draft.tool && !draft.codexMode &&
              draft.files.every(f => f === original),
            /** 复用当前接口的容量限制，把图片和说明一次性写入本会话草稿。 */
            apply(image, note, original, sendNow) {
              // 编辑未发附件时保留引用的序号。历史图片始终作为新的普通附件加入。
              const files = original
                ? draft.files.map(f => f === original ? { ...f, ...image } : f)
                : [...draft.files, image];
              const issue = attachmentIssue(files, !!local);
              if (issue) throw Error(issue);
              const text = [draft.text, note].filter(Boolean).join("\n");
              if (text.length > 100000) throw Error("消息过长，请缩短说明");
              const next = { ...draft, text, files, choice };
              update(next);
              if (sendNow) return send(undefined, next);
              requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")?.focus());
            },
          }}>
            {turns.length > 0 ? (
              <Timeline
                history={historyStats}
                thread={active}
                key={"timeline:" + active}
                turns={turns}
                archived={archive}
                fork={fork}
                retry={send}
                adopt={() => {
                  if (!choice) return;
                  update({
                    ...draft,
                    codexMode: undefined,
                    choice: { ...choice, mode: "chat" },
                    text: draft.text || "请按上面的计划继续。",
                  });
                  document
                    .querySelector<HTMLTextAreaElement>(
                      ".chat-composer textarea",
                    )
                    ?.focus();
                }}
              />
            ) : (
              <div className="chat-intro">
                <h2>
                  {choice?.mode === "plan"
                    ? "一起制定计划"
                    : group
                      ? "在 " + group.name + " 中开始对话"
                      : "今天想聊点什么？"}
                </h2>
              </div>
            )}
            {thread && read?.review && (
              <ToolApproval
                key={read.review.nonce}
                id={thread.id}
                review={read.review}
              />
            )}
            {!archive && !docked && canvasTarget && mention && (
              <div className="chat-restore">
                <button className="link" disabled={busy || running || !draft.text.trim() || choice?.mode === "plan"}
                  title="将这条文字发到所选节点，可调整画布。普通对话的历史与草稿留在这里。"
                  onClick={() => openDemands({
                    canvas: canvasTarget.id,
                    fromChat: {
                      room: canvasTarget.kind === "子任务" ? canvasTarget.node : canvasTarget.id,
                      question: questionText(draft), choice, projectId: inProject ?? undefined, mention,
                    },
                  })}>发送到画布</button>
                <small>　{choice?.mode === "plan" ? "切回对话模式后可调整画布" : "可调整画布 · 普通发送只引用"}</small>
              </div>
            )}
            {archive ? (
              <div className="chat-restore">
                <button className="btn" onClick={restore}>
                  <ArchiveRestore size={16} />
                  恢复对话
                </button>
              </div>
            ) : (
              <Composer
                history={historyStats}
                key={"composer:" + key}
                turns={turns}
                projectId={inProject ?? undefined}
                draft={{ ...draft, choice }}
                queue={thread && read?.queue && (
                  <MessageQueue id={thread.id} queue={read.queue} turnId={running ? last?.id : undefined} />
                )}
                suggestion={read?.queue ? undefined : suggestion}
                turnId={last?.id}
                codexModel={codexModel}
                models={catalog?.models}
                catalogError={catalogError}
                reloadCatalog={reload}
                providers={providers}
                projectRestricted={providers.length < configured.length}
                running={running}
                busy={busy}
                settings={settings}
                send={() => send()}
                start={() => select()}
                stop={stop}
                update={update}
              />
            )}
            <div className="draft-composer-host" ref={mountComposer} />
            {!turns.length && <div className="chat-spacer" />}
          </ImageDraft.Provider>
        )}
      </div>
      {docked && <ChatDemandDock key={thread.id} thread={thread.id} turns={turns}
        recipient={choice} host={composerHost} close={() => dock(undefined)} />}
      {pending && (
        <Sheet
          center
          title={pending.choice.codexAuthId ? "切换对话接收方？" : "切换对话供应商？"}
          close={() => confirm(undefined)}
          foot={
            <>
              <button className="btn" onClick={() => confirm(undefined)}>
                取消
              </button>
              <button
                className="btn primary"
                onClick={() => deliver(pending, true)}
              >
                确认并发送
              </button>
            </>
          }
        >
          <p>
            继续会把这次提问和本对话中已完成的消息及附件发送给「
            {usable(providers, pending.choice)?.name}
            」。如需隔离历史，请新建对话。
          </p>
          <p className="chat-endpoint">
            {modelDestination(pending.choice.host)}
            {pending.choice.codexAuthId && " · 认证 " + usable(providers, pending.choice)?.codexAuthName}
          </p>
        </Sheet>
      )}
    </div>
  );
}
