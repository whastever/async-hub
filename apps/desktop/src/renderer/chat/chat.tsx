import {
  catalogKey,
  conversationDraftKey,
  resolvedChoice,
  suggestedDirect,
} from "./project/chat-access-mode";
import {ChatHandoff} from "./composer/chat-handoff";
import {MaterialSheet} from "./composer/chat-materials";
import {SourceContext,SourceLauncher} from "../development/source-browser";
import { DesktopPrefs, useShortcuts } from "../settings/desktop-preferences";
import {RecoveryInbox} from "./project/chat-recovery";
import { PageLoading } from "../shared/loading";
import {discussionAction, requestsCanvas} from "@orbit/protocol/discussion/discussion";
import { ChatDemandDock, openDemands } from "../demand/demands";
import { openReviews } from "../review/reviews";
import { ToolApproval } from "../settings/extensions/codex-tools";
import { useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArchiveRestore,
  ChevronLeft,
  Folder,
  GitBranch,
  ArrowRightLeft,
  PanelLeft,
  ListChecks,
  Settings2,
  X,
} from "lucide-react";
import {
  modelCapabilities,modelRequestIssue,projectCondition,
  sameDestination,requiresHandoff,
  followUp,
  attachmentIssue,
  incompatibleHistory,
  type ChatFile,
  type ChatStats,
  type ChatReplies,
  type ChatRequest,
  type ChatThread,
  type ChatTurn,
  type ModelProvider,
  type ChatChoice,
  type PromptInput,
} from "@orbit/protocol";
import { Icon, NativeSelect } from "../shared/components";
import { defaultModel, loadModelProviders, usable } from "../settings/models/model-settings";
import { QuestionCard, useQuestionCard, type QuestionDrafts, type QuestionRecovery } from "./chat-question";
import { ChatHistory } from "./chat-history";
import { AccessMenu, AccessStatus, NativeApproval } from "./project/chat-access";
import { ChatProjectPage,initialProjectView,type ProjectViewState } from "./project/chat-project";
import { MessageQueue } from "./chat-queue";
import { ChatModelControls, Composer, type ChatDraft } from "./composer/chat-composer";
import { questionText } from "./composer/chat-mentions";
import { ImageDraft } from "./images/image-preview";
import { Timeline, type ReadingPosition } from "./chat-content";
import { useChatFeed, useChatView, resumeHistory } from "./chat-sync";
import { completeInput } from "./chat-parts";
import { completeConversation, prependHistory, refreshHead, useConversationHistory } from "./chat-pages";
import { ChatSummary } from "./chat-summary";
import { PlanProgress } from "./chat-plan-progress";
import "./chat.css";

import {rememberProject} from "../app/startup";
const { call } = window.hub;
export type ChatSession = {
  // 仅在本窗口复用已经过滤的模型目录，后台按供应商配置重新校验。
  catalog?: { key: string; error?: never; models: ChatReplies["chatCodexEfforts"] };
  drafts: Map<string, ChatDraft>;
  // 已选择核对的草稿在实际发送前始终重开清单，不跨窗口或会话沿用凭据。
  reviewDrafts?:Set<string>;
  questionDrafts?: QuestionDrafts;
  // 仅在对话页挂载期间使用，避免为一张图片重建页面和中断正在准备的发送。
  revealDraft?: (key: string) => boolean;
  // 未发送时的普通对话选择按草稿隔离，发送后由会话记录接管。
  plainDrafts?: Set<string>;
  active?: string;
  project?: string;
  archive?: boolean;
  projectView?: string;
  projectViews?: Map<string,ProjectViewState>;
};
// 只在窗口里展示待提交的提问，历史、引用和统计始终从真实轮次读取。
type Preparing = {
  turn: ChatTurn;
  previousId?: string;
  retryId?: string;
  stop: () => void;
  // 离开对话页时清理还没交给引擎的草稿，已提交的轮次继续运行。
  abandon: () => void;
};
type Delivery = { materials?:string; choice: ChatChoice; input: PromptInput; retry?: ChatTurn };
type Props = {
  session: ChatSession;
  settings: () => void;
  voiceSettings: () => void;
  projectSettings: (section: "personal" | "git", project: string) => void;
  now: number;
};
const blank: ChatDraft = { text: "", files: [] };
/** 重进页面先显示可用目录，后台刷新。令牌、账号与错误都不进入缓存。 */
function useCodexCatalog(session: ChatSession, provider?: ModelProvider) {
  const key = catalogKey(provider);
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
    void call({ op: "chatCodexEfforts", id, details:{account:provider?.codexAuthId??null} })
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
      retry((n) => n + 1);
    },
  };
}

/** 时间线和输入栏共用一次只读补查，切换会话时立即隔离旧结果。 */
function useHistoryStats(thread: string | undefined, turns: ChatTurn[]) {
  const [history, setHistory] = useState<{ id: string; stats: Map<string, ChatStats> }>();
  const missing = turns.filter(
    (t) => t.stats?.contextTokens === undefined && t.status === "已完成" && t.choice.protocol === "codex",
  ).map(t=>t.id).join(",");
  useEffect(() => {
    if (!thread || !missing) return;
    let current = true;
    const ids = missing.split(",");
    const batches = Array.from({length:Math.ceil(ids.length/128)},(_,index)=>ids.slice(index*128,index*128+128));
    void Promise.all(batches.map(turns=>window.hub.call({op:"chatHistoryStats",id:thread,turns})))
      .then((groups) => {
        const rows=groups.flat();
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
export default function ChatPage({ session, settings, voiceSettings, projectSettings, now }: Props) {
  const desktopPrefs=useContext(DesktopPrefs);
  const livePreferences=desktopPrefs.appliedPreferences;
  const [list, setList] = useState<ChatReplies["chatList"]>({
    projects: [],
    threads: [],
    running: [],meta: [],
  });
  const [check,openCheck]=useState<{key:string;query:Extract<ChatRequest,{op:"chatMaterials"}>;draft:ChatDraft}>();
  const [configured, setProviders] = useState<ModelProvider[]>([]);
  const {read,setRead,current} = useChatView();
  // 分支可能复用原始轮次编号。开合选择只归属当前窗口、会话和轮次。
  const disclosures = useRef(new Map<string,Map<string,boolean>>());
  const reading = useRef(new Map<string,ReadingPosition>());
  // 只在当前会话主动发送成功时恢复跟随。排队和其他窗口新增轮次不打断回看。
  const [submission, followSubmission] = useState(0);
  const [ready, setReady] = useState(false);
  const [offline, disconnected] = useState(false);
  const [active, setActive] = useState(session.active);
  const [reviewNote,noteReview]=useState<{key:string;text:string}>();
  const [project, setProject] = useState(session.project);
  const [projectView,setProjectView]=useState(session.projectView);
  // 同一项目从行菜单跳转时，重新读取已指定的初始页签。
  const [projectRevision, reloadProject] = useState(0);
  const [archive, setArchive] = useState(!!session.archive);
  const [summaryOpen, showSummary] = useState(false);
  const [loadingPage, loadingEarlier] = useState<string>();
  const [jumpTo, locate] = useState<{thread:string; turn:string}>();
  const [dockThread, dock] = useState<string>();
  const [composerHost, mountComposer] = useState<HTMLDivElement | null>(null);
  const [hidden, hide] = useState(false);
  const [error, report] = useState("");
  const [submitting, submit] = useState(false);
  // 每个草稿独立等待，切换到别的会话仍可正常发送和停止。
  const preparing = useRef(new Map<string, Preparing>());
  useEffect(() => {
    const requests = preparing.current;
    return () => {
      for (const request of requests.values()) request.abandon();
    };
  }, []);
  const [pending, confirm] = useState<{choice?:ChatChoice;draft:ChatDraft;key:string}>();
  // 当前窗口切换对话时保留待答内容，不能让它进入主输入框或持久化历史。
  const [questionDrafts] = useState<QuestionDrafts>(() => session.questionDrafts ?? new Map());
  useEffect(() => { session.questionDrafts = questionDrafts; }, [session, questionDrafts]);
  const [, renderDraft] = useState(0);
  const latest = useRef(0);
  const selected = list.threads.find((t) => t.id === active);
  const thread = read?.thread.id === active ? read?.thread : undefined;
  const memory = useMemo(() => {
    const values = disclosures.current.get(active ?? "") ?? new Map<string,boolean>();
    if (active) disclosures.current.set(active, values);
    return values;
  },[active]);
  const turns = thread ? read!.turns : [];
  const historyStats = useHistoryStats(thread?.id, turns);
  const last = turns.at(-1);
  const running = last?.status === "生成中";
  // 仅同会话、同轮次的卡片可影响输入框。非阻塞表示还能继续独立工作，用户仍需知道有问题待答。
  const inquiry = !offline && thread && running && read?.questions?.[0]?.turnId === last.id
    ? read.questions[0] : undefined;
  const suggestion = useMemo(() => followUp(last), [last]);
  // 索引是当前归属的依据，移动时旧正文不会把另一项目的草稿带入新项目。
  const inProject=active?(selected?selected.projectId??undefined:thread?.projectId??undefined):project;
  const access = list.readAccess?.find(
    (g) => g.id === active && g.projectId === inProject,
  );
  const [verifyVersion, setVerifyVersion] = useState<string>();
  const verify = !!access && verifyVersion === access.version;
  const segment = access?.segment ?? thread?.segment;
  const context = turns.filter((t) => t.segment === segment);
  const priorTurn = !context.length
    ? turns.findLast((t) => t.status === "已完成")
    : undefined;
  const key=active?conversationDraftKey(active,inProject):"new:"+(project??"");
  const draft=session.drafts.get(key)??blank;
  const preparation = preparing.current.get(key);
  const busy = submitting || !!preparation || offline;
  // 已有会话可能先收到引擎的变更通知，再收到发送回执。真实消息到达即替换临时气泡。
  const preview = preparation && last?.id === preparation.previousId ? preparation : undefined;
  const visibleTurns = preview
    ? [...(preview.retryId ? turns.filter(t => t.id !== preview.retryId) : turns), preview.turn]
    : turns;
  const viewedProject=list.projects.find(p=>p.id===projectView);
  // 项目对话仅显示获准使用的供应商，旧选择失效后必须由用户重选。
  const providers = inProject
    ? configured.filter((p) => p.allowProjects !== false)
    : configured;
  const [hiddenHints,hideHint]=useState<Set<string>>(()=>new Set());
  const saved = draft.choice ?? thread?.choice ?? defaultModel(providers);
  const local =
    !projectView && !archive && (!active || thread) && saved?.protocol === "codex"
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
  const resolved=resolvedChoice(saved,codexModel);
  const speed=livePreferences?.speed;
  const choice=resolved&&!thread&&!draft.choice&&codexModel?.fastTier&&(speed==="快速"||speed==="标准")
    ? {...resolved,speed:(speed==="快速"?"fast":"standard") as "fast"|"standard"} : resolved;
  // 完全访问始终走原有原生确认，不因储存偏好获得权限。
  const preferredApproval=draft.approval??(!thread&&livePreferences?.access==="用户审批"?"user":undefined);
  const parent = list.threads.find((t) => t.id === thread?.parentId);
  const group = list.projects.find(
    (p) => p.id === (active ? thread?.projectId : project),
  );

  useEffect(()=>{
    const id=viewedProject?.id??group?.id;
    if(id&&!archive)rememberProject(id);
  },[viewedProject?.id,group?.id,archive]);
  // 只在用户发送时建立授权。重开仅沿用同一主目录的受限审批，不替换其他工作方式。
  const previous = thread?.snapshot;
  const plainChat = session.plainDrafts?.has(key) || thread?.plainChat;
  const defaultDirect = suggestedDirect(
    group?.primaryFolderId,
    thread,
    choice,
    draft,
    !!access || !!plainChat || !local || running || !!read?.queue,
  );
  const suspended = !!previous && !access && !defaultDirect;
  // 只在当前选中的真实授权段计算能力，默认开发仍须经过发送时的授权流程。
  const conditions={
    model:codexModel, catalogRead:!!catalog?.models,accountIssue:catalogError,
    allowProjects:usable(providers,choice)?.allowProjects,
    project:choice?projectCondition(choice,access,suspended):undefined,
    scoped:!!(draft.skills?.length||draft.codexMode),tool:!!draft.tool,
    questions:livePreferences?.questions!==false,plugins:livePreferences?.plugins!==false
  };
  const capabilities=choice?modelCapabilities(choice,conditions):undefined;
  // 撤权后仍可再次确认，只以连接与平台条件限制发起授权的入口。
  const eligibility=choice&&inProject?modelCapabilities(choice,{...conditions,project:undefined}).project:undefined;
  const projectIssue=eligibility?.state==="不可用"?eligibility.reason:"";

  /** 即使尚未发送项目首轮，也允许主动保留普通对话。 */
  function choosePlain() {
    (session.plainDrafts ??= new Set()).add(key);
    renderDraft(n => n + 1);
    report("");
  }

  /** 只持久化显式提交的消息，未提交草稿按项目或对话在当前窗口隔离。 */
  function update(value: ChatDraft) {
    if (
      (access?.direct || access?.development?.kind === "edit") &&
      (value.choice?.mode === "plan" || value.codexMode)
    )
      return report("请先切换至项目只读或副本只读，再进入计划");
    if (
      access &&
      ((choice && value.choice && !sameDestination(choice, value.choice)) ||
        value.tool ||
        value.skills?.length ||
        (value.codexMode && value.codexMode !== "plan"))
    )
      return report("切换供应商、技能、外部工具或协作模式前，请先切回普通对话");
    if(!value.text.trim()&&!value.files.length)session.reviewDrafts?.delete(key);
    session.drafts.set(key, value);
    renderDraft((n) => n + 1);
  }

  /** 项目行引用沿用已有附件编号和收件人校验。异步读取后不覆盖草稿的其他编辑。 */
  function addSource(file:ChatFile){
    if(busy||session.active!==active||(session.drafts.get(key)??blank)!==draft||preparing.current.has(key))throw new Error("草稿已变化，请重新选择");
    const issue=attachmentIssue([...draft.files,file],!!local);
    if(issue)throw new Error(issue);
    if(draft.files.some(f=>f.name===file.name&&f.data===file.data&&f.folderId===file.folderId))throw new Error("该片段已在草稿中");
    const used=new Set(draft.files.map(f=>f.slot));
    let slot=1;
    while(used.has(slot))slot++;
    update({...draft,files:[...draft.files,{...file,chip:true,slot,sourceSegment:access?.direct?access.segment:undefined}]});
  }

  /** 切换会话时清理上一条错误提示和旧正文，保留会话各自的草稿。 */
  const select = useCallback(
    (id?: string, projectId?: string, archived = false, detail?:string) => {
      if (id !== active || archived) dock(undefined);
      // 在 React 尚未提交新选择时让旧通知失效，尤其是恢复归档后的同一会话。
      if (id !== session.active || archived !== !!session.archive || projectId !== session.project || detail !== session.projectView)
        latest.current++;
      session.archive = archived;
      session.project = projectId;
      session.active = id;
      session.projectView=detail;
      setProjectView(detail);
      setArchive(archived);
      setProject(projectId);
      setActive(id);
      report("");
      confirm(undefined);
      if (id !== active) {
        setRead(undefined);
        locate(undefined);
      }
    },
    [active, session],
  );

  useEffect(() => {
    session.revealDraft = (target) => {
      if (submitting || preparing.current.has(target)) return false;
      if (target === "new:") select();
      else if (target !== key || archive || projectView) return false;
      renderDraft((n) => n + 1);
      return true;
    };
    return () => {
      delete session.revealDraft;
    };
  }, [archive, key, projectView, select, session, submitting]);

  /** 切换项目只改变当前输入区，不拷贝另一个项目未发送的草稿。 */
  function assignProject(id?:string){
    select(undefined,id);
  }
  /** 从菜单直达指定页签时保留项目原筛选，已在当前项目也要切到目标页。 */
  function openProject(id: string, tab?: "设置" | "源文件夹") {
    if (tab) {
      const views = (session.projectViews ??= new Map());
      const current = views.get(id) ?? initialProjectView;
      if (current.tab !== tab) {
        views.set(id, { ...current, tab, scroll: 0 });
        if (projectView === id) reloadProject((n) => n + 1);
      }
    }
    select(undefined, id, false, id);
  }

  // 领取回执可能晚于切换会话、编辑或权限变更。只允许最新挂载的输入区接收。
  const receiver = useRef<{ key:string; draft:ChatDraft; update:typeof update } | undefined>(undefined);
  const receipt = useRef<{id:string; item:string; version:number; value:ChatDraft} | undefined>(undefined);
  useLayoutEffect(() => {
    receiver.current = {key,draft,update};
    const pending=receipt.current;
    if(pending){
      receipt.current=undefined;
      if(pending.id===active && pending.value===draft && !archive && !projectView){
        void call({op:"chatQueue",action:"remove",id:pending.id,item:pending.item,version:pending.version})
          .catch(()=>report("取回移除未确认，请核对待发消息与草稿，避免重复发送"))
          .finally(()=>submit(false));
      }else submit(false);
    }
    return ()=>{receiver.current=undefined};
  });

  /** 仅取回用户选定的待发内容，不恢复授权，也不自动提交。 */
  async function recover(item: string) {
    if (!active || busy || !read?.queue) return;
    submit(true);
    try {
      const { choice, input, queueVersion } = await call({ op: "chatQueueTake", id: active, item, version:read.queue.version });
      const current=receiver.current;
      if(session.active!==active || session.archive || session.projectView || current?.key!==key ||
          current.draft!==draft || (session.drafts.get(key)??blank)!==draft)
        throw new Error("输入区已变化，原消息仍在待发队列");
      const value={ ...input, choice };
      current.update(value);
      if(session.drafts.get(key)===value){
        receipt.current={id:active,item,version:queueVersion,value};
        return;
      }
    } catch (e) {
      if(session.active===active)report((e as Error).message);
    }
    submit(false);
  }

  /** 归档或删除选中项时回到列表；移除项目时不将旧草稿移入独立对话。 */
  const refresh = useCallback(async () => {
    if (session.active !== active || !!session.archive !== archive || session.project !== project) return;
    const ticket = ++latest.current;
    try {
      const next = await call({ op: "chatList" });
      if (ticket !== latest.current) return;
      setList(next);
      for (const id of disclosures.current.keys()) {
        if (next.threads.some(t => t.id === id)) continue;
        disclosures.current.delete(id);
        reading.current.delete(id);
      }
      for (const [nonce, draft] of questionDrafts) {
        if (!next.threads.some(t => t.id === draft.id)) questionDrafts.delete(nonce);
      }
      if(project&&!next.projects.some(p=>p.id===project)){
        // 删除分组不把旧项目未发资料移入无项目草稿。
        session.project=undefined;setProject(undefined);
        if(session.projectView===project){session.projectView=undefined;setProjectView(undefined)}
        session.projectViews?.delete(project);
      }
      if (active) {
        const target = next.threads.find((t) => t.id === active);
        if (!target || target.archived !== archive) {
          if(!target) for(const draftKey of session.drafts.keys()) if(draftKey.startsWith("thread:"+active+":"))session.drafts.delete(draftKey);
          select(undefined, undefined, archive);
          return;
        }
        const last=current.current?.thread.id===active?current.current.turns.at(-1):undefined;
        const finishing=last?.status==="生成中"?last.id:undefined;
        let content = await call({ op: "chatRead", id: active, page:{finishing} });
        const saved=reading.current.get(active);
        if(ticket===latest.current && saved && !last){
          content=await resumeHistory(content,saved,()=>ticket===latest.current);
          if(ticket===latest.current && !content.turns.some(t=>"chat-turn-"+t.id===saved.turn))
            reading.current.delete(active);
        }
        if (ticket !== latest.current) return;
        disconnected(false);
        for (const [nonce, draft] of questionDrafts) {
          if (draft.id !== active || content.questions?.some(q => q.nonce === nonce)) continue;
          const latestTurn = content.turns.at(-1);
          if (!latestTurn?.awaitingReply || latestTurn.id !== draft.turnId) questionDrafts.delete(nonce);
        }
        setRead(prior=>refreshHead(prior,content));
      }
    } catch (e) {
      if (ticket === latest.current) report((e as Error).message);
    }
  }, [active, archive, project, select, session, questionDrafts, current, setRead]);

  useEffect(() => {
    let mounted = true;
    /** 首次进入或引擎恢复后重新读取可用模型，避免借用过期默认值。 */
    function init() {
      void loadModelProviders()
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

  useChatFeed({active,current,latest,setRead,refresh,report,disconnected});

  useShortcuts({
    newChat: () => select(),
    findChat: () => {
      hide(false);
      requestAnimationFrame(() =>
        document.querySelector<HTMLInputElement>(".chat-search input")?.select(),
      );
    },
  });

  /** 打开分支来源时连同归档视图一起切换。 */
  function open(t: ChatThread) {
    select(t.id, undefined, t.archived);
  }

  /** 编辑历史提问只在新分支预填草稿，不覆盖原会话，也不自动向外发送。 */
  async function fork(turn: ChatTurn, edit: boolean) {
    if (!active || submitting) return;
    submit(true);
    try {
      if(edit && turn.content)turn=await completeInput(active,turn);
      if(session.active!==active)return;
      const id = await call({
        op: "chatFork",
        id: active,
        turnId: turn.id,
        before: edit,
      });
      if (edit) session.drafts.set(conversationDraftKey(id,inProject), {
        ...turn.input,
        text: questionText(turn.input),
        files: turn.input.files.map(file => file.slot ? { ...file, chip: true } : file),
        choice: turn.choice,
      });
      if(session.active===active)select(id);
    } catch (e) {
      if(session.active===active)report((e as Error).message);
    } finally {
      submit(false);
    }
  }

  /** 预览不能用于生成。读取期间切换了会话就终止操作。 */
  async function retryTurn(turn:ChatTurn) {
    if(!active||busy)return;
    if(!turn.content?.some(r=>r.kind==="file"||r.kind==="question"))return send(turn);
    submit(true);
    try{
      const complete=await completeInput(active,turn);
      if(session.active===active)send(complete);
    }catch(error){
      if(session.active===active)report((error as Error).message);
    }finally{
      submit(false);
    }
  }

  /** 成功轮重新生成走独立分支，失败或中断只重试最后一轮，不重复拼接用户问题。 */
  async function deliver(
    { choice, input, retry,materials }: Delivery,
  ) {
    if (preparing.current.has(key)) return;
    const requestId = defaultDirect && group ? crypto.randomUUID() : undefined;
    if (!requestId) submit(true);
    report("");
    confirm(undefined);
    try {
      let id = active;
      const regenerate = retry?.status === "已完成";
      if (id && regenerate) {
        id = await call({ op: "chatFork", id, turnId: retry.id, before: true });
        select(id);
      }
      let grant = access;
      if (requestId && defaultDirect && group) {
        const time = Date.now();
        const projectId = group.id;
        let submitted = false;
        /** 发出正文前先在本窗口作废请求。即使引擎暂时无响应，也能取回原草稿。 */
        const cancel = () => {
          if (preparing.current.get(key)?.turn.id !== requestId) return;
          if (!submitted) {
            window.clearTimeout(timer);
            preparing.current.delete(key);
            renderDraft(n => n + 1);
          }
          void call({ op: "chatAccessCancel", id, projectId, requestId })
            .catch(e => report(e.message));
        };
        preparing.current.set(key, {
          previousId: last?.id,
          retryId: retry?.id,
          turn: {
            id: requestId, time, choice, input, segment: last?.segment,
            providerName: local?.name ?? "", reply: "", status: "生成中",
            progress: { stage: "准备上下文", since: time, reasoningMs: 0 },
          },
          stop: cancel,
          abandon: () => { if (!submitted) cancel(); },
        });
        renderDraft(n => n + 1);
        // 与引擎单次授权时限一致。只给发送前的检查计时，正文提交后不可误报未发送。
        const timer = window.setTimeout(() => {
          if (preparing.current.get(key)?.turn.id !== requestId) return;
          cancel();
          if (session.active === active && session.project === project && !session.projectView)
            report("项目权限检查超时，消息未发送，请重试");
        }, 120000);
        try {
          const selected = await call({
            op: "chatAccessSet", id, projectId, folderId: defaultDirect, requestId,
            primaryOnly: true, mode: "direct", approval: previous?.direct ?? preferredApproval ?? "auto_review", choice,
          });
          if (preparing.current.get(key)?.turn.id !== requestId) return;
          if (!selected) throw new Error("当前工作区未启用");
          grant = selected;
          submitted = true;
        } finally {
          window.clearTimeout(timer);
        }
      }
      const sent = grant
        ? await call({
            op: "chatProjectSend",
            materials,requestId,
            id,
            projectId: grant.projectId,
            version: grant.version,
            ...(grant.development?.kind === "edit" && {
              verify: retry ? retry.snapshot?.development?.kind === "verify" : verify,
            }),
            choice,
            input,
            // 切入新权限段时按新提问发送，保留原普通对话的失败记录。
            retry: defaultDirect && retry?.segment !== grant.segment ? undefined : retry?.id,
            queueAfter: running ? last?.id : undefined,
          })
        : await call({
            op: "chatSend",
            materials,
            suggest: livePreferences?.predictions!==false,
            plainChat: plainChat ? true : undefined,
            queueAfter: running ? last?.id : undefined,
            id,
            projectId: !id ? project : undefined,
            choice,
            input,
            retry: regenerate ? undefined : retry?.id,
          });
      if(!retry)session.reviewDrafts?.delete(key);
      session.plainDrafts?.delete(key);
      if (verify) setVerifyVersion(undefined);
      if (!retry) {
        // 发送回填内容后仍保留浏览前暂存的草稿，失败时继续显示待发内容。
        if (draft.recall) session.drafts.set(key, draft.recall.original);
        else session.drafts.delete(key);
      }
      if(running||session.active!==active||session.project!==project||session.projectView){
        // 入队或提交期间已切换页面，不将返回结果强制带进另一项目。
        renderDraft(n=>n+1);
        return;
      }
      if (sent === active) followSubmission(value => value + 1);
      if (requestId && sent !== active) {
        // 首轮取得真实消息后再切换会话，避免准备气泡和正式轮次之间闪回新建页。
        const content = await call({ op: "chatRead", id: sent, page:{} });
        if (session.active !== active || session.project !== project || session.projectView) return;
        select(sent);
        setRead(content);
      } else {
        select(sent);
        if (sent === active) await refresh();
      }
    } catch (e) {
      if (requestId && (preparing.current.get(key)?.turn.id !== requestId ||
          session.active !== active || session.project !== project || session.projectView)) return;
      report((e as Error).message);
    } finally {
      if (!requestId) submit(false);
      else if (preparing.current.get(key)?.turn.id === requestId) {
        preparing.current.delete(key);
        renderDraft(n => n + 1);
      }
    }
  }

  const docked = !!thread && !archive && dockThread === thread.id;
  const whole = useConversationHistory(thread && (docked || summaryOpen) ? read : undefined,report,docked);
  /** 用户按需向前翻页，补页不替换正在变化的本轮状态。 */
  async function loadEarlier() {
    const before=read?.page?.before;
    if(!active||!before||loadingPage===active)return;
    loadingEarlier(active);
    try{
      const more=await call({op:"chatRead",id:active,page:{before}});
      if(session.active===active)setRead(prior=>prependHistory(prior,more,before));
    }catch(error){
      if(session.active===active)report((error as Error).message);
    }finally{
      loadingEarlier(id=>id===active?undefined:id);
    }
  }
  /** 从完整摘要回看较早的来源时，先补齐缺失的历史，再定位目标轮次。 */
  function jumpToSource(turn:ChatTurn) {
    if(!thread||!whole)return;
    if(!turns.some(t=>t.id===turn.id))setRead(prior=>{
      const index=whole.findIndex(t=>t.id===prior?.turns[0]?.id);
      return prior?.thread.id===thread.id&&prior.page&&index>0
        ? {...prior,page:{...prior.page,before:undefined},turns:[...whole.slice(0,index),...prior.turns]}
        : prior;
    });
    locate({thread:thread.id,turn:turn.id});
  }
  // 保持卡片输入与主草稿分离，只有明确点击才向当前轮次的主草稿追加。
  const recovery: QuestionRecovery | undefined =
    thread && last?.awaitingReply && last === context.at(-1) && !archive && !docked && !preview
      ? {
          id: thread.id, drafts: questionDrafts, disabled: busy || running,
          space: 100000 - draft.text.length - (draft.text ? 2 : 0),
          insert: value => {
            update({ ...draft, choice, text: [draft.text, value].filter(Boolean).join("\n\n") });
            requestAnimationFrame(() => {
              if (session.active === thread.id)
                document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")?.focus();
            });
          },
        } : undefined;
  const { request: card, handoff } = useQuestionCard(thread?.id, last, inquiry, recovery);
  // 只有单一、显式引用的画布或节点能作为投递目标。普通回车仍按只读引用发送。
  const mention = !draft.tool && !draft.skills?.length && draft.files.length === 1
    ? draft.files[0].mention : undefined;
  const canvasTarget = mention?.source.kind === "画布" || mention?.source.kind === "子任务"
    ? mention.source : undefined;
  const sourceCount = thread ? read?.page?.sources ?? Math.min(256,turns.filter(t=>t.status==="已完成" && t.input.text.trim()).length) : 0;
  /** 快速入口只在本地处理按钮标明的问答范围，保留原始来源校验和提交票据。 */
  async function buildCanvas(command = false) {
    if (!thread || archive || busy || running || !sourceCount) return;
    submit(true);
    report("");
    try {
      const sourceTurns=(await completeConversation(read)).filter(t=>t.status==="已完成"&&t.input.text.trim()).slice(-256);
      if(session.active!==thread.id||!sourceTurns.length)return;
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
    if (!(read?.page?.completed ?? turns.some(t => t.status === "已完成"))) return report("请先完成一轮问答再整理需求");
    dock(thread.id);
  }

  /** 只有本轮确实会带上旧消息时，才询问是否跨供应商发送历史。 */
  function send(retry?: ChatTurn, outgoing = draft,review?:true|string) {
    if (busy || (running && retry)) return;
    if (suspended) return report("请重新确认项目权限或切回普通对话");
    if(defaultDirect&&projectIssue)return report(projectIssue);
    if (retry && (retry.segment !== segment || ((access || previous) && retry.status==="已完成")))
      return void fork(retry,true);
    if(!review&&!access&&!running&&!retry&&thread&&!archive&&!outgoing.files.length&&!draft.tool&&!draft.skills?.length&&requestsCanvas(draft.text)){
      if (sourceCount && /^(?:请|帮我|请帮我)?(?:生成|创建)(?:一张)?需求画布[。！!]?$/.test(draft.text.trim()))
        void buildCanvas(true);
      else organize();
      return;
    }
    if (!choice || !usable(providers, choice))
      return report("请先选择可用模型");
    if (local && !codexModel)
      return report(catalogError ?? "正在读取本机 Codex 推理强度，请稍后重试");
    const { text, files, skills, codexMode, tool, skipPreference,memory,reverseQueue } = retry?.input ?? outgoing;
    // 编辑重发只继承所选提问之前的历史，在创建分支前就报告不兼容附件。
    if (
      (access || defaultDirect) &&
      (!local ||
        (access && choice.providerId !== access.providerId) ||
        skills?.length ||
        tool ||
        ((defaultDirect || access?.direct || access?.development?.kind==="edit") && (codexMode || choice.mode==="plan")) ||
        (codexMode && codexMode !== "plan"))
    )
      return report("当前选择需要普通对话，请先切换权限");
    const history = retry
      ? context.slice(
          0,
          context.findIndex((t) => t.id === retry.id),
        )
      : context;
    // 同一账号、权限段内继续优先复用原生线程。新接收方只接收用户预览过的交接正文。
    const prior=running?last:context.findLast(t=>t.status==="已完成"&&t.id!==retry?.id);
    const changed=prior&&requiresHandoff(prior.choice,choice);
    if((changed||retry&&requiresHandoff(retry.choice,choice))&&thread){
      if(running)return report("请等本轮结束后再切换接收方");
      if(retry)return report("重试不能更换接收方。请通过顶部的文字交接另起一段");
      confirm({choice,draft:outgoing,key});
      return;
    }
    const issue = modelRequestIssue(choice,conditions,files.some(f=>f.type.startsWith("image/"))) ||
      attachmentIssue(files, !!local) || (!local && incompatibleHistory(history));
    if (issue&&review!==true) return report(issue);
    if (skills?.length && !local)
      return report("请切回本地 Codex，或编辑提问并移除本机技能");
    const delivery:Delivery = {
      choice,materials:typeof review==="string"?review:undefined,
      input: {
        text,
        files,
        skills,
        tool,
        ...(skipPreference && { skipPreference }),
        ...(local && memory && {memory}),
        ...(running&&reverseQueue&&{reverseQueue}),
        ...(!retry&&!running&&local&&!inProject&&livePreferences?.persistent&&choice.mode==="chat"&&!tool&&!skills?.length&&!codexMode&&outgoing.continueWith===JSON.stringify(choice)&&{continuePlan: outgoing.extraTurns ?? true as const}),
        codexMode:
          local && (!retry || retry.choice.mode === choice.mode)
            ? codexMode
            : undefined,
      },
      retry,
    };
    if(!retry&&!running&&!delivery.materials&&(review===true||session.reviewDrafts?.has(key))){
      if(!text.trim()&&!files.length)return;
      if(/^\/(plan|chat|new|confetti)$/.test(text.trim()))return report("这是本地命令，请先在输入框执行");
      if(!access&&thread&&!files.length&&!tool&&!skills?.length&&requestsCanvas(text))
        return report("这是本机画布操作，请通过需求画布核对材料");
      (session.reviewDrafts??=new Set()).add(key);
      openCheck({key,draft:outgoing,query:{op:"chatMaterials",id:active,projectId:inProject,version:access?.version,
        verify:!!access&&verify,choice,input:delivery.input}});
      return;
    }
    void deliver(delivery);
  }

  /** 停止请求带轮次标识，防止用户双击时停止下一次生成。 */
  function stop() {
    if (preview) return preview.stop();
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
      if (session.active === active || (!session.active && session.archive)) select(active);
    } catch (e) {
      report((e as Error).message);
    }
  }

  return (
    <SourceContext.Provider value={inProject&&!archive&&!offline&&!projectView?{projectId:inProject,thread:active,access,add:busy?undefined:addSource}:undefined}>
    <div className="chat-workspace">
      {!hidden && !docked && (
        <ChatHistory
          list={list}
          now={now}
          active={active}
          activeProject={projectView}
          archive={archive}
          open={open}
          openProject={openProject}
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
            {projectView?"项目详情":selected?.title??(archive?"已归档的对话":"新对话")}
          </strong>
          {!projectView&&group&&active&&<button className="chat-project-name" title={"返回项目 "+group.name} aria-label={"返回项目 "+group.name}
            onClick={()=>openProject(group.id)}><Folder size={14}/>{group.name}</button>}
          {!projectView && !active && !archive && !!list.projects.length && (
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
          {!docked&&<SourceLauncher/>}
          {!projectView && !docked && <>
            {!archive && !!sourceCount && <button className="link"
              title="仅在本机整理当前对话最近的完整问答，不含附件。要指定范围请点「整理为需求」"
              disabled={busy||running} onClick={()=>void buildCanvas()}>
              生成需求画布 · {sourceCount} 轮
            </button>}
            <button className="link" onClick={organize}>
              {thread && !archive ? "整理为需求" : "需求画布"}
            </button>
            <button className="link" onClick={() => void completeConversation(read).then(turns=>{
              if(session.active!==active)return;
              openReviews({ source:"chat",turns,separate:livePreferences?.reviewTarget==="独立审查聊天",publish:text=>{
              if(livePreferences?.reviewTarget==="独立审查聊天"){
                const old=session.drafts.get("new:");
                if(old&&(old.text||old.files.length||old.skills?.length||old.tool||old.recall)){
                  report("新聊天有未发送草稿，请先处理再打开独立审查聊天。");return true
                }
                session.drafts.set("new:",{text:"请协助复核以下审查结论。\n\n"+text,files:[]});
                select();noteReview({key:"new:",text:"审查结论已放入新聊天草稿，请核对内容与接收方后发送。"});
              }else noteReview({key,text});
              return true
            }})}).catch(error=>report(error.message))}>分配评审</button>
          </>}
          {thread&&!archive&&!projectView&&!docked&&!!context.length&&<Icon i={ArrowRightLeft} label="文字交接"
            disabled={busy||running||!!read?.queue||suspended} onClick={()=>confirm({choice,draft,key})}/>}
          {thread && !!turns.length && !projectView && !docked && (
            <Icon i={ListChecks} label="切换摘要" aria-pressed={summaryOpen} onClick={() => showSummary(!summaryOpen)} />
          )}
          <Icon i={Settings2} label="模型与集成" size={16} onClick={settings} />
        </div>
        {reviewNote?.key===key&&<details open style={{maxHeight:"30vh",overflow:"auto",padding:"0 16px"}}><summary>审查结果</summary><pre style={{whiteSpace:"pre-wrap"}}>{reviewNote.text}</pre><button className="link" onClick={()=>noteReview(undefined)}>收起审查结果</button></details>}
        <RecoveryInbox count={list.recoveryCount??0} reminders={list.reminderCount}/>
        {error && (
          <div className="chat-warning" role="alert">
            {error}
            <Icon label="关闭提示" i={X} size={14} onClick={() => report("")} />
          </div>
        )}
        {!docked&&thread&&!archive&&turns.length>=2&&!hiddenHints.has(thread.id)&&turns.some(t=>t.status==="已完成"&&/我想做|需求范围|需要实现|验收条件/.test(t.input.text))&&
          <div className="chat-restore">
            <button className="link" disabled={busy||running||!sourceCount} onClick={()=>void buildCanvas()}>用最近 {sourceCount} 轮完整问答在本机生成画布</button>
            <Icon label="不再提示整理" i={X} size={14} onClick={()=>hideHint(old=>new Set(old).add(thread.id))}/>
          </div>}
        {projectView ? (
          viewedProject ? (
            <ChatProjectPage
              key={viewedProject.id + ":" + projectRevision}
              project={viewedProject}
              templates={(section) => projectSettings(section, viewedProject.id)}
              list={list}
              initial={session.projectViews?.get(viewedProject.id) ?? initialProjectView}
              save={(value) => {
                session.projectViews ??= new Map();
                session.projectViews.set(viewedProject.id, value);
              }}
              start={() => select(undefined, viewedProject.id)}
              open={open}
              refresh={refresh}
              report={report}
            />
          ) : (
            <PageLoading label="正在读取项目" />
          )
        ) : !ready || (active && !thread) ? (
          <PageLoading label="正在读取对话" />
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
            controls: (fail) => <ChatModelControls threadId={active} draft={{...draft, choice}} turns={context} {...{providers, update, codexModel, capabilities, busy, fail}} reloadCatalog={reload} history={historyStats} />,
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
            {visibleTurns.length > 0 ? (
              <Timeline
                access={archive||offline?undefined:access}
                memory={memory}
                reading={reading.current}
                earlier={thread && read?.page?.before ? loadEarlier : undefined}
                loading={loadingPage===active}
                jump={jumpTo}
                submission={submission}
                history={historyStats}
                thread={active}
                key={"timeline:" + active}
                turns={visibleTurns}
                preparingId={preview?.turn.id}
                waitingFor={thread && running ? {
                  offline,
                  question: inquiry,
                  approval: read?.nativeReviews?.some(r => r.turnId === last.id) ? "原生审批" :
                    read?.review?.turnId === last.id ? "工具审批" : undefined,
                  checking: read?.nativeReviews?.some(r => r.turnId === last.id && r.checking),
                } : undefined}
                recovery={recovery && { ...recovery, editingGroup: handoff?.group }}
                archived={archive}
                fork={fork}
                retry={retryTurn}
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
            {thread && running && !preview && last.plan?.length ? (
              <PlanProgress key={last.id} turn={last} />
            ) : null}
            {!offline && thread && card && (
                <QuestionCard key={card.nonce} id={thread.id} handoff={handoff}
                  request={card} pending={read?.questions?.length ?? 1} drafts={questionDrafts}
                  voiceSettings={voiceSettings} />
              )}
            {!offline && thread && read?.thread.id===thread.id && !!read.nativeReviews?.length && (
              <NativeApproval id={thread.id} requests={read.nativeReviews} folder={thread.snapshot?.name??"开发副本"} />
            )}
            {!offline && thread && read?.review && (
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
                threadId={active}
                history={historyStats}
                key={"composer:" + key}
                turns={context}
                hasEarlier={!!read?.page?.before}
                projectId={inProject ?? undefined}
                sourceDraft={preview && !preview.retryId ? blank : draft}
                draft={{ ...(preview && !preview.retryId ? blank : draft), choice }}
                suspended={suspended}
                projectRead={!!access || suspended}
                accessAccount={access?.direct && access.providerId === choice?.providerId ? access.account : undefined}
                permissions={
                  inProject ? (
                    <AccessMenu
                      id={active}
                      projectId={inProject}
                      access={access}
                      previous={previous}
                      defaultDirect={!!defaultDirect}
                      preferFull={livePreferences?.access==="完全访问"&&desktopPrefs.showFullAccess!==false}
                      draftApproval={preferredApproval}
                      setDraftApproval={(approval) => update({ ...draft, approval })}
                      choosePlain={choosePlain}
                      choice={choice}
                      disabled={busy}
                      blocked={
                        running || read?.queue
                          ? "结束当前生成并处理排队消息后，才可重新授权"
                          : !local
                            ? "请先选择允许项目使用的本地 Codex"
                            : draft.tool ||
                                draft.skills?.length ||
                                (draft.codexMode && draft.codexMode !== "plan")
                              ? "请先移除指定技能、外部工具或其他协作模式"
                              : projectIssue
                      }
                      {...{ refresh, submit, report }}
                      manage={() => openProject(inProject, "源文件夹")}
                    />
                  ) : (
                    <button
                      className="chat-plan"
                      title="查看项目只读和开发的使用条件"
                      onClick={() =>
                        report(
                          !list.projects.length
                            ? "要使用项目只读或开发，请先在对话列表新建项目并绑定源文件夹"
                            : active
                              ? "要使用项目只读或开发，请先在此对话的更多菜单里选择「移动到项目」"
                              : "要使用项目只读或开发，请先在顶部选择对话项目",
                        )
                      }
                    >
                      普通对话
                    </button>
                  )
                }
                queue={
                  <>
                    {thread && read?.queue && (
                      <MessageQueue
                        recovering={submitting}
                        id={thread.id}
                        queue={read.queue}
                        turnId={running ? last?.id : undefined}
                        recover={
                          busy || draft.text || draft.files.length || draft.tool || draft.skills?.length
                            ? undefined
                            : recover
                        }
                      />
                    )}
                    {inProject && !defaultDirect && (
                      <AccessStatus
                        id={active}
                        projectId={inProject}
                        access={access}
                        previous={thread?.snapshot}
                        prior={priorTurn}
                        running={running}
                        verify={verify}
                        toggle={()=>setVerifyVersion(verify?undefined:access?.version)}
                        draft={{ ...draft, choice }}
                        {...{ update, report, busy }}
                      />
                    )}
                  </>
                }
                suggestion={
                  livePreferences?.predictions===false||read?.queue || access || suspended || !context.length ? undefined : suggestion
                }
                turnId={context.at(-1)?.id}
                codexModel={codexModel}
                models={catalog?.models}
                capabilities={capabilities}
                catalogError={catalogError}
                reloadCatalog={reload}
                providers={providers}
                projectRestricted={providers.length < configured.length}
                running={running || !!preview}
                answering={!!inquiry}
                preparing={!!preview}
                steerReady={!!read?.steerReady && !preview}
                busy={busy}
                settings={settings}
                inspectMaterials={()=>send(undefined,draft,true)}
                send={reverse=>send(undefined,reverse?{...draft,reverseQueue:true}:draft)}
                start={() => select()}
                stop={stop}
                update={update}
              />
            )}
            <div className="draft-composer-host" ref={mountComposer} />
            {!visibleTurns.length && <div className="chat-spacer" />}
          </ImageDraft.Provider>
        )}
      </div>
      {summaryOpen && thread && !!turns.length && !projectView && !docked && (
        whole ? <ChatSummary key={thread.id} id={thread.id} turns={whole} jumpTo={jumpToSource} access={archive ? undefined : access}
          close={() => showSummary(false)} /> : <span role="status">正在加载完整摘要…</span>
      )}
      {docked && !whole && <span role="status">正在加载可选问答…</span>}
      {docked && whole && <ChatDemandDock key={thread.id} thread={thread.id} turns={whole}
        recipient={choice} host={composerHost} close={() => dock(undefined)} />}
      {check&&check.key===key&&!archive&&!projectView&&<MaterialSheet
        query={check.query} needsGrant={!!defaultDirect}
        blocked={busy||running||check.draft!==draft||check.query.version!==access?.version||
          JSON.stringify(check.query.choice)!==JSON.stringify(choice)?"草稿、连接或授权已变化，请返回重新核对":undefined}
        close={()=>openCheck(undefined)}
        change={files=>{
          if(check.draft!==draft||(session.drafts.get(key)??blank)!==draft)return report("草稿已更新，请重新核对");
          const next={...draft,files};
          update(next);
          if(!next.text.trim()&&!files.length)openCheck(undefined);
          else openCheck({...check,draft:next,query:{...check.query,input:{...check.query.input,files}}});
        }}
        send={stamp=>{openCheck(undefined);send(undefined,check.draft,stamp)}}/>}
      {pending&&thread&&pending.key===key&&!archive&&!projectView&&<ChatHandoff
        id={thread.id} version={access?.version} providers={providers} target={pending.choice}
        text={pending.draft.text} close={()=>confirm(undefined)}
        blocked={pending.draft!==draft||running||!!read?.queue||busy?"当前会话或草稿已改变，请返回重新选择":
          draft.files.length||draft.tool||draft.skills?.length||draft.codexMode||draft.continuePlan?
            "交接只接受纯文字，请先在原草稿处理附件、工具、技能或续跑选项。":undefined}
        sent={id=>{
          if(session.drafts.get(key)===pending.draft)session.drafts.delete(key);
          session.reviewDrafts?.delete(key);
          session.plainDrafts?.delete(key);
          if(session.active!==id||session.projectView)return;
          confirm(undefined);report("");setVerifyVersion(undefined);
          followSubmission(n=>n+1);
          void refresh();
        }}
      />}
    </div>
    </SourceContext.Provider>
  );
}
