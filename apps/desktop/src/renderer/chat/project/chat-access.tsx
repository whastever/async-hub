import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronLeft, FolderLock } from "lucide-react";
import {
  approvalLabels,
  type DirectApproval,
  attachmentIssue,
  type NativeReview,
  type ChatChoice,
  type ChatFile,
  type ChatReadAccess,
  type ChatSnapshot,
  type ChatTurn,
  type FolderProject,
  type Request,
} from "@orbit/protocol";
import { accessLabels, accessMode, type AccessMode } from "./chat-access-mode";
import { WorktreePicker } from "./chat-worktree";
import { DevelopmentDiff } from "../../development/development-diff";
import { MentionPreview } from "../composer/chat-mentions";
import type { ChatDraft } from "../composer/chat-composer";
import { ApprovalPicker } from "./chat-approval-picker";
import { ApprovalIcon } from "./chat-approval-icon";

const modeHints: Record<AccessMode, string> = {
  direct: "直接修改源文件夹或独立工作树中的文件",
  read: "只读分析项目快照，不修改原文件",
  develop: "在副本中编辑，确认后再写回原项目",
  review: "只读查看本对话已保存的副本和差异",
};

type Panel = "modes" | "approval" | "details" | "draft";

/** 选项用对勾表示当前值，说明文字不参与按钮名称。 */
function MenuOption({
  label,
  hint,
  selected,
  disabled,
  choose,
}: {
  label: string;
  hint: string;
  selected: boolean;
  disabled?: boolean;
  choose: () => void;
}) {
  const description = useId();
  return (
    <button
      role="menuitemradio"
      aria-checked={selected}
      aria-label={label}
      aria-describedby={description}
      disabled={disabled}
      onClick={choose}
    >
      <span>
        <strong>{label}</strong>
        <small id={description}>{hint}</small>
      </span>
      {selected && <Check size={16} aria-hidden="true" />}
    </button>
  );
}

type Scope = {
  id?: string;
  projectId: string;
  access?: ChatReadAccess;
  previous?: ChatSnapshot;
};
/** 只在展开时查询本项目已登记的目录。确认按钮向主进程提交编号，不提交路径。 */
export function AccessMenu({
  id,
  projectId,
  access,
  previous,
  defaultDirect,
  draftApproval,
  preferFull,
  setDraftApproval,
  choosePlain,
  choice,
  disabled,
  blocked,
  refresh,
  submit,
  manage,
  report,
}: Scope & {
  defaultDirect: boolean;
  draftApproval?: ChatDraft["approval"];
  preferFull?:boolean;
  setDraftApproval: (approval: "user" | "auto_review") => void;
  choosePlain: () => void;
  choice?: ChatChoice;
  disabled: boolean;
  blocked: string;
  refresh: () => Promise<void>;
  submit: (pending: boolean) => void;
  manage: () => void;
  report: (error: string) => void;
}) {
  const popupId = useId();
  const popup = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<Panel>(),
    [project, setProject] = useState<FolderProject>(),
    [selected, select] = useState("");
  const [error, fail] = useState("");
  const [mode, setMode] = useState<AccessMode>("direct");
  const [treeMode, setTreeMode] = useState(false);
  const [tree, setTree] = useState("");
  const [setup, setSetup] = useState("");
  const [managing, setManaging] = useState(false);
  const [approval, setApproval] = useState<DirectApproval>("auto_review");
  const [preparing, prepare] = useState(false);
  const [deps, setDeps] = useState(false);
  const [keepChanges,setKeepChanges]=useState(false);
  const folder = project?.folders.find((f) => f.available && f.id === selected);
  const active = !!access || !!previous;
  const canPreselect = defaultDirect && !previous;
  const initialApproval =
    access?.direct ??
    (canPreselect && draftApproval
      ? draftApproval
      : previous?.direct === "user"
        ? "user"
        : "auto_review");
  const target = { id, projectId, version: access?.version };
  const approvalTitle = `审批方式 · ${approvalLabels[initialApproval]}`;
  const draftTitle = `审批方式 · ${approvalLabels[approval]}`;
  const currentMode = access
    ? accessMode(access)
    : defaultDirect
      ? "direct"
      : undefined;
  const approvalBlock =
    blocked || (choice?.mode === "plan" ? "请先退出计划模式。" : "");
  const configuring = panel === "details" || panel === "draft";

  /** 两个按钮共用一个原生菜单，换入口时先解除原来的定位锚点。 */
  function start(button: HTMLButtonElement, next: "modes" | "approval") {
    if (popup.current?.matches(":popover-open")) {
      if (trigger.current === button) return;
      popup.current.hidePopover();
    }
    trigger.current = button;
    setPanel(next);
  }
  /** 首次展开由原生 toggle 通知，菜单内换页由 React 提交后恢复焦点。 */
  function focusPanel() {
    const box = popup.current;
    if (!box?.matches(":popover-open")) return;
    box.scrollTop = 0;
    const selected = box.querySelector<HTMLButtonElement>(
      '[role="menuitemradio"][aria-checked="true"]:enabled',
    );
    (selected ?? box.querySelector<HTMLButtonElement>("button:enabled"))?.focus(
      { preventScroll: true },
    );
  }
  useLayoutEffect(focusPanel, [panel]);

  /** 进入设置时从实际授权恢复选项，不复用已取消的命令和审批。 */
  function configure(next: AccessMode, preselected = initialApproval) {
    const last = access ?? previous;
    setMode(next);
    setTreeMode(!!last?.worktree);
    setTree(last?.worktree ?? "");
    setSetup("");
    setApproval(preselected);
    setDeps(!!access?.dependencies);
    setKeepChanges(!!access?.keepChanges && next===currentMode);
    setProject(undefined);
    fail("");
    select("");
    setPanel("details");
  }

  // 菜单关闭后忽略迟到的目录结果，不能覆盖下次选择或替换失效的历史目录。
  const preferred = access?.folderId ?? previous?.folderId;
  useEffect(() => {
    if (!configuring) return;
    let live = true;
    window.hub
      .call({ op: "chatFolders", projectId })
      .then((groups) => {
        if (!live) return;
        const group = groups.find((p) => p.id === projectId);
        if (!group) throw Error("项目不存在");
        const id = preferred ?? group.primaryFolderId;
        if (group.folders.some((f) => f.available && f.id === id)) select(id!);
        setProject(group);
      })
      .catch((e) => {
        if (live) fail(e.message);
      });
    return () => {
      live = false;
    };
  }, [configuring, projectId, preferred]);

  /** 更换执行目录必须重新选择完全访问，初始化命令不能带到另一个工作树。 */
  function changeTree(id: string) {
    setKeepChanges(false);
    setTree(id);
    setSetup("");
    setApproval((current) => (current === "full" ? "auto_review" : current));
  }
  /** 仅提交权限面板中核对过的目录及本次初始化命令。 */
  function authorize() {
    if (!folder || !choice) return;
    void apply({
      op: "chatAccessSet",
      ...target,
      ...(mode !== "read" && { mode }),
      ...(mode === "direct" && { approval }),
      ...(mode === "direct" &&
        treeMode && { worktree: tree, setup: setup.trim() || undefined }),
      ...(mode === "develop" && deps && { dependencies: true }),
      ...((mode==="direct"||mode==="develop")&&keepChanges&&{keepChanges:true}),
      folderId: folder.id,
      choice,
    });
  }
  /** 工具栏换档只使用生效中的目录和版本，不能重放面板中取消的工作树或初始化命令。 */
  function chooseApproval(next: DirectApproval) {
    if (panel === "draft") {
      setApproval(next);
      setPanel("details");
      return;
    }
    if (approvalBlock || !choice || disabled) return;
    if (defaultDirect && next === initialApproval)
      return popup.current?.hidePopover();
    if (!access) {
      // 默认主目录只预选受限档。完全访问和待授权会话必须先核对位置。
      if (!canPreselect || next === "full") return configure("direct", next);
      setDraftApproval(next);
      popup.current?.hidePopover();
      return;
    }
    if (!access.direct) return;
    if (next === access.direct) return popup.current?.hidePopover();
    void apply({
      op: "chatAccessSet",
      ...target,
      mode: "direct",
      folderId: access.folderId,
      worktree: access.worktree,
      approval: next,
      ...(access.keepChanges&&{keepChanges:true}),
      choice,
    });
  }
  /** 确认取消时原权限和草稿均保留。只有新授权返回后才刷新状态。 */
  async function apply(
    command: Extract<Request, { op: "chatAccessSet" | "chatAccessRevoke" }>,
  ) {
    popup.current?.hidePopover();
    // 尚未授权的草稿只需切换本地选择，无需等待引擎刷新。
    if (command.op === "chatAccessRevoke" && !active) {
      choosePlain();
      return;
    }
    prepare(command.op === "chatAccessSet" && command.mode === "develop");
    submit(true);
    report("");
    try {
      await window.hub.call(command);
      if (command.op === "chatAccessRevoke") choosePlain();
    } catch (e) {
      report((e as Error).message);
    } finally {
      await refresh();
      prepare(false);
      submit(false);
    }
  }
  return (
    <>
      {preferFull&&canPreselect&&!access&&!draftApproval&&<button className="chat-plan" disabled={disabled||!!approvalBlock||!choice}
        title="完全访问尚未授权，不确认时沿用当前受限档" onClick={()=>configure("direct","full")}>核对完全访问…</button>}
      <button
        className="chat-plan"
        aria-pressed={!!access || defaultDirect}
        disabled={disabled}
        aria-haspopup="menu"
        popoverTarget={popupId}
        title="对话权限与源文件夹"
        onClick={(e) => start(e.currentTarget, "modes")}
      >
        {preparing
          ? "准备开发副本…"
          : access
            ? accessLabels[accessMode(access)]
            : defaultDirect
              ? accessLabels.direct
              : previous
                ? "待授权"
                : "普通对话"}
        <ChevronDown size={13} />
      </button>
      {(access?.direct ||
        (!access &&
          (!previous || previous.direct) &&
          choice?.protocol === "codex")) && (
        <button
          className="chat-plan chat-approval-button"
          aria-label={approvalLabels[initialApproval]}
          title={
            access?.path ? `${approvalTitle}\n${access.path}` : approvalTitle
          }
          aria-haspopup="menu"
          popoverTarget={popupId}
          disabled={disabled || !choice}
          onClick={(e) => start(e.currentTarget, "approval")}
        >
          <ApprovalIcon approval={initialApproval} />
          <ChevronDown size={13} />
        </button>
      )}
      <div
        id={popupId}
        ref={popup}
        popover="auto"
        className="chat-access-popup"
        onToggle={(e) => {
          if (e.newState === "open") focusPanel();
        }}
        onBeforeToggle={(e) => {
          if (e.newState === "closed") setPanel(undefined);
        }}
        onKeyDown={(e) => {
          const horizontal = panel === "approval" || panel === "draft";
          if (
            panel === "details" ||
            (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key) &&
              !(horizontal && ["ArrowLeft", "ArrowRight"].includes(e.key)))
          )
            return;
          const items = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>(
              horizontal
                ? "[role=menuitemradio]:enabled"
                : "[role=menu] button:enabled",
            ),
          );
          if (!items.length) return;
          e.preventDefault();
          const current = items.indexOf(e.target as HTMLButtonElement);
          const forward = e.key === "ArrowDown" || e.key === "ArrowRight";
          const index =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? items.length - 1
                : (current + (forward ? 1 : -1) + items.length) % items.length;
          items[index].focus();
        }}
      >
        {panel === "modes" && (
          <div role="menu" aria-label="工作方式" className="chat-access-list">
            <div className="chat-menu-heading">工作方式</div>
            {(Object.keys(accessLabels) as AccessMode[]).map((item) =>
              item === "review" && !id ? null : (
                <MenuOption
                  key={item}
                  label={accessLabels[item]}
                  hint={modeHints[item]}
                  selected={currentMode === item}
                  choose={() => configure(item)}
                />
              ),
            )}
            {(active || defaultDirect) && (
              <button
                role="menuitem"
                className="chat-plain-action"
                onClick={() =>
                  void apply({ op: "chatAccessRevoke", ...target })
                }
              >
                {active ? "撤销并切回普通对话" : "切换到普通对话"}
              </button>
            )}
          </div>
        )}
        {(panel === "approval" || panel === "draft") && (
          <ApprovalPicker
            host={choice?.codexAuthId ?? "local"}
            value={panel === "draft" ? approval : initialApproval}
            disabled={disabled}
            blocked={panel === "approval" ? approvalBlock : ""}
            back={panel === "draft" ? () => setPanel("details") : undefined}
            choose={chooseApproval}
          />
        )}
        {configuring && (
          <div hidden={panel !== "details"}>
            <div
              className="chat-access-options"
              role="group"
              aria-label={accessLabels[mode] + "设置"}
            >
              <button
                className="chat-access-back"
                disabled={managing}
                onClick={() => setPanel("modes")}
                aria-label="返回工作方式"
              >
                <ChevronLeft size={16} />
                {accessLabels[mode]}
              </button>
              <strong>源文件夹</strong>
              {access && (
                <small>
                  {access.path} · {access.account} ·{" "}
                  {access.direct
                    ? approvalLabels[access.direct]
                    : new Date(access.captured).toLocaleString() +
                      " · 已复制 " +
                      access.files +
                      " 个文件，排除 " +
                      access.excluded +
                      " 项"}
                </small>
              )}
              {project?.folders.map((f) => (
                <label key={f.id}>
                  <input
                    type="radio"
                    name="project-root"
                    checked={selected === f.id}
                    disabled={!f.available || !!blocked}
                    onChange={() => {
                      select(f.id);
                      changeTree("");
                    }}
                  />
                  <span>
                    {f.name}
                    {f.id === project.primaryFolderId ? " · 主目录" : ""}
                    {f.available ? "" : " · 不可用"}
                    <small>{f.path}</small>
                  </span>
                </label>
              ))}
              {project && !project.folders.some((f) => f.available) && (
                <button
                  className="link"
                  onClick={() => {
                    popup.current?.hidePopover();
                    manage();
                  }}
                >
                  前往项目绑定源文件夹
                </button>
              )}
              {(error || blocked) && <p role="alert">{error || blocked}</p>}
              {!project && !error && <small>正在核对源文件夹…</small>}
              {mode === "direct" ? (
                <>
                  <label>
                    <input
                      type="checkbox"
                      checked={treeMode}
                      disabled={managing}
                      onChange={(e) => {
                        changeTree("");
                        setTreeMode(e.target.checked);
                      }}
                    />
                    使用独立工作树
                  </label>
                  {treeMode ? (
                    <>
                      <p>
                        共享 Git 数据，不自动合并。撤权保留文件，分离 HEAD
                        的提交请先用分支保留。
                      </p>
                      {folder && (
                        <WorktreePicker
                          key={folder.id}
                          projectId={projectId}
                          folderId={folder.id}
                          value={tree}
                          choose={changeTree}
                          setup={setup}
                          setSetup={setSetup}
                          busy={managing}
                          setBusy={setManaging}
                          active={access?.worktree}
                          blocked={!!blocked}
                        />
                      )}
                    </>
                  ) : (
                    <p>
                      直接修改源文件夹中的文件，停止或失败不会回滚。Codex
                      可读取项目外文件并写入部分临时目录。
                    </p>
                  )}
                  {previous?.development && (
                    <p>副本成果仍保留，不会自动回写。</p>
                  )}
                  <button
                    className="btn chat-approval-trigger"
                    aria-label={draftTitle}
                    title={draftTitle}
                    aria-haspopup="menu"
                    disabled={managing}
                    onClick={() => setPanel("draft")}
                  >
                    <ApprovalIcon approval={approval} />
                    <ChevronDown size={13} />
                  </button>
                  {approval === "full" && (
                    <p className="chat-full-warning">
                      可读写电脑上的所有文件并联网，无需逐次批准
                    </p>
                  )}
                  {choice?.mode === "plan" && (
                    <p role="alert">请先退出计划模式。</p>
                  )}
                </>
              ) : mode === "develop" ? (
                <>
                  <p>
                    在副本中编辑并运行离线命令。成功后保存，停止或失败会丢弃本轮修改。写回原项目需逐项选择并另行确认。请保留对话和目录绑定以便恢复。
                  </p>
                  <label>
                    <input
                      type="checkbox"
                      checked={deps}
                      onChange={(e) => setDeps(e.target.checked)}
                    />
                    <span>
                      为验证副本复制本地依赖
                      <small>
                        可选，仅复制根目录
                        node_modules，须为独立安装且不含硬链接。最多 512
                        MiB。不会安装依赖。编辑时，模型可申请本轮只读一个包清单或类型声明，由你逐次确认。
                      </small>
                    </span>
                  </label>
                  {choice?.mode === "plan" && (
                    <p role="alert">请先退出计划模式。</p>
                  )}
                </>
              ) : mode === "review" ? (
                <p>
                  以只读权限查看此对话在所选目录最后保存的开发版本，可进入计划。查看差异时会在本机读取对应原件，不会修改开发成果。
                </p>
              ) : (
                <p>
                  本地 Codex
                  可自动在快照中搜索、读取和运行分析命令。文件片段与命令结果可能发给模型。原目录变化后需手动更新。
                </p>
              )}
              {(mode==="direct"||mode==="develop")&&<label>
                <input type="checkbox" checked={keepChanges} disabled={managing||!!blocked} onChange={e=>setKeepChanges(e.target.checked)}/>
                <span>保留本轮变更快照
                  <small>本次授权期间，逐轮在本机保存可审阅的文本，包括你已有的修改。随原消息删除。未勾选时仅临时缓存。</small>
                </span>
              </label>}
              <button
                className="btn primary"
                disabled={
                  disabled ||
                  managing ||
                  (mode === "direct" && treeMode && !tree) ||
                  !folder ||
                  !choice ||
                  !!blocked ||
                  ((mode === "direct" || mode === "develop") &&
                    choice.mode === "plan")
                }
                onClick={authorize}
              >
                {mode === "read" &&
                folder &&
                access?.folderId === folder.id &&
                accessMode(access) === "read"
                  ? "更新快照"
                  : "确认" + accessLabels[mode]}
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

/** 跨段引用由用户选取文字，借用既有问答预览与发送前复核，不递归添加附件。 */
export function AccessStatus({
  access,
  previous,
  id,
  projectId,
  prior,
  draft,
  update,
  report,
  busy,
  verify,
  running,
  toggle,
}: Scope & {
  verify: boolean;
  running: boolean;
  toggle: () => void;
  prior?: ChatTurn;
  draft: ChatDraft;
  update: (draft: ChatDraft) => void;
  report: (error: string) => void;
  busy: boolean;
}) {
  const [file, preview] = useState<ChatFile>(),
    [error, fail] = useState("");
  /** 重新从引擎读取所选已完成问答。 */
  async function quote() {
    if (!id || !prior) return;
    fail("");
    try {
      preview(
        await window.hub.call({
          op: "chatMentionRead",
          projectId,
          source: { kind: "对话", thread: id, turn: prior.id },
        }),
      );
    } catch (e) {
      report((e as Error).message);
    }
  }
  /** 确认后才放入草稿，由用户检查并发送。 */
  function choose(item: ChatFile) {
    const files = draft.files;
    const issue = attachmentIssue(
      [...files, item],
      draft.choice?.protocol === "codex",
    );
    if (issue) return fail(issue);
    let slot = 1;
    while (files.some((f) => f.slot === slot)) slot++;
    update({ ...draft, files: [...files, { ...item, slot, chip: true }] });
    preview(undefined);
  }
  if (!access && !previous && !prior) return null;
  return (
    <div className="chat-access-status">
      {access && <FolderLock size={14} />}
      <span title={access?.direct ? [access.path, access.account].join("\n") : access?.path}>
        {access?.direct
          ? <>
              {access.direct === "full"
                ? <span className="chat-full-warning">完全访问</span>
                : approvalLabels[access.direct]}
              {access.worktree ? " · 独立目录 · 未自动合并" : " · 修改立即生效"}
            </>
          : access?.development
            ? [
                access.name,
                "v" + access.development.revision,
                access.development.kind === "edit"
                  ? verify
                    ? "本轮仅验证 · 临时修改不保留"
                    : "本机副本 · 回写需确认"
                  : accessLabels.review,
                access.toolchain,
                access.dependencies && "含验证依赖",
              ]
                .filter(Boolean)
                .join(" · ")
            : access
              ? access.name +
                " · " +
                new Date(access.captured).toLocaleString() +
                " 快照 · " +
                access.files +
                " 个文件 · 排除 " +
                access.excluded +
                " 项 · " +
                access.account
              : previous
                ? "上次为" +
                  accessLabels[accessMode(previous)] +
                  (previous.development
                    ? " v" + previous.development.revision
                    : "") +
                  " · " +
                  previous.name +
                  "，请重新授权或切回普通对话"
                : "已切回普通对话 · 新段不自动携带上文"}
      </span>
      {id && access?.development && !running && (
        <DevelopmentDiff
          key={[id, access.version, access.development.revision].join("/")}
          target={{
            id,
            projectId,
            version: access.version,
            revision: access.development.revision,
          }}
          folder={access.name}
          disabled={busy}
        />
      )}
      {access?.development?.kind === "edit" && (
        <button
          className="link"
          aria-pressed={verify}
          disabled={busy}
          onClick={toggle}
          title="下一条消息使用单独的验证副本，构建和测试结果不改开发版本"
        >
          {verify ? "取消仅验证" : "本轮仅验证"}
        </button>
      )}
      {prior && (
        <button className="link" disabled={busy} onClick={() => void quote()}>
          引用上一轮
        </button>
      )}
      {file && (
        <MentionPreview
          file={file}
          choose={choose}
          error={error}
          close={() => preview(undefined)}
        />
      )}
    </div>
  );
}

/** 只展示引擎返回的候选项。允许读取必须再经过系统确认，不在页面直接授权。 */
export function NativeApproval({
  id,
  requests,
  folder,
}: {
  id: string;
  requests: NativeReview[];
  folder: string;
}) {
  const [time, setTime] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setTime(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <section className="chat-native" aria-label="原生审批">
      <strong>
        待审批 {requests.length} · {folder} ·{" "}
        {requests[0]?.direct ? accessLabels.direct : "依赖副本"}
      </strong>
      {requests.map((request, index) => (
        <NativePrompt key={request.nonce} {...{ id, request, time, index }} />
      ))}
    </section>
  );
}

/** 同一轮可收到多笔独立申请。选择、忙碌与错误提示只属于当前随机编号。 */
function NativePrompt({
  id,
  request,
  time,
  index,
}: {
  id: string;
  request: NativeReview;
  time: number;
  index: number;
}) {
  const [file, choose] = useState(0),
    [busy, submit] = useState(false),
    [error, fail] = useState("");
  const seconds = Math.max(0, Math.ceil((request.deadline - time) / 1000));
  const disabled = busy || request.checking || !seconds;
  /** 只有取消选项的原生请求在拒绝时会中断该轮，停止始终绑定当前轮次。 */
  async function decide(action: "allow" | "deny" | "stop") {
    submit(true);
    fail("");
    try {
      const turnId = request.turnId;
      if (action === "stop")
        await window.hub.call({ op: "chatStop", id, turnId });
      else
        await window.hub.call({
          op: "chatNativeDecision",
          id,
          turnId,
          nonce: request.nonce,
          ...(action === "allow" && { file }),
        });
    } catch (e) {
      fail((e as Error).message);
    } finally {
      submit(false);
    }
  }
  return (
    <div className="chat-native-request">
      <span>
        申请 {index + 1} ·{" "}
        {request.direct
          ? "请在系统窗口核对权限。拒绝有时会结束本轮。"
          : "仅本轮可读，内容可能发送给模型。"}
        剩余 {seconds} 秒
      </span>
      {request.files.map((name, i) => (
        <label key={name}>
          <input
            type="radio"
            name={request.nonce}
            disabled={disabled}
            checked={i === file}
            onChange={() => choose(i)}
          />
          <bdi>{name}</bdi>
        </label>
      ))}
      <div className="chat-access-modes">
        <button
          className="btn"
          disabled={disabled}
          onClick={() => void decide("deny")}
        >
          拒绝本次
        </button>
        <button
          className="btn"
          disabled={disabled}
          onClick={() => void decide("allow")}
        >
          {request.checking
            ? "复核权限中…"
            : request.direct
              ? "核对请求"
              : "核对所选文件"}
        </button>
        <button
          className="btn"
          disabled={busy}
          onClick={() => void decide("stop")}
        >
          停止本轮
        </button>
      </div>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
