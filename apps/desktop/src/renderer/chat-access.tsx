import { useEffect, useState } from "react";
import { ChevronDown, FolderLock, ShieldCheck } from "lucide-react";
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
} from "../../../../packages/protocol/src";
import { WorktreePicker } from "./chat-worktree";
import { DevelopmentDiff } from "./development-diff";
import { Sheet } from "./components";
import { MentionPreview } from "./chat-mentions";
import type { ChatDraft } from "./chat-composer";

const approvalHints: Record<DirectApproval, string> = {
  user: "常规操作自动执行。需要额外权限时，由你在系统窗口核对。",
  auto_review: "Codex 自动评审额外权限，可能允许在沙箱外执行命令。",
  full: "解除工作区沙箱限制，可读写电脑上的其他文件并联网，无需逐次批准。",
};

/** 选择只保存在弹窗内。首次可选目录，换档沿用当前目录。 */
function ApprovalPicker({
  value,
  stage,
  disabled,
  blocked,
  path,
  confirm,
}: {
  value: DirectApproval;
  stage: "start" | "draft" | "change";
  disabled: boolean;
  blocked?: string;
  path?: string;
  confirm: (value: DirectApproval) => void;
}) {
  const [pending, setPending] = useState<DirectApproval>();
  const draft = stage === "draft";
  return (
    <>
      <button
        className={
          draft ? "btn chat-approval-trigger" : "chat-plan chat-approval-button"
        }
        title={
          stage === "start"
            ? "选择 Codex 审批方式"
            : "Codex 审批方式"
        }
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setPending(value)}
      >
        <ShieldCheck size={15} />
        {draft && "审批方式 · "}
        {approvalLabels[value]}
        <ChevronDown size={13} />
      </button>
      {pending && (
        <Sheet
          center
          title="如何批准 Codex 操作？"
          close={() => setPending(undefined)}
          foot={
            <>
              <button className="btn" onClick={() => setPending(undefined)}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={
                  disabled ||
                  !!blocked ||
                  (stage === "change" && value === pending)
                }
                onClick={() => {
                  setPending(undefined);
                  confirm(pending);
                }}
              >
                {stage === "change"
                  ? "重新授权"
                  : draft
                    ? "确定"
                    : "选择开发位置"}
              </button>
            </>
          }
        >
          <div className="chat-access-options chat-approval-options">
            {path ? (
              <div>
                <p>当前目录</p>
                <small>{path}</small>
              </div>
            ) : (
              <p>适用于当前工作区和 Worktree。</p>
            )}
            {(["user", "auto_review", "full"] as const).map((item) => (
              <label key={item}>
                <input
                  type="radio"
                  name="codex-approval"
                  checked={pending === item}
                  onChange={() => setPending(item)}
                />
                <span>
                  <strong>{approvalLabels[item]}</strong>
                  <small
                    className={
                      item === "full" ? "chat-full-warning" : undefined
                    }
                  >
                    {approvalHints[item]}
                  </small>
                </span>
              </label>
            ))}
            {blocked && <p role="alert">{blocked}</p>}
          </div>
        </Sheet>
      )}
    </>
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
  choosePlain: () => void;
  choice?: ChatChoice;
  disabled: boolean;
  blocked: string;
  refresh: () => Promise<void>;
  submit: (pending: boolean) => void;
  manage: () => void;
  report: (error: string) => void;
}) {
  const [opened, open] = useState(false),
    [project, setProject] = useState<FolderProject>(),
    [selected, select] = useState("");
  const [error, fail] = useState("");
  const [mode, setMode] = useState<"read" | "develop" | "review" | "direct">(
    "direct",
  );
  const [treeMode, setTreeMode] = useState(false);
  const [tree, setTree] = useState("");
  const [setup, setSetup] = useState("");
  const [managing, setManaging] = useState(false);
  const [approval, setApproval] = useState<DirectApproval>("auto_review");
  const [preparing, prepare] = useState(false);
  const [deps, setDeps] = useState(false);
  const folder = project?.folders.find((f) => f.available && f.id === selected);
  const active = !!access || !!previous;
  const initialApproval =
    access?.direct ?? (previous?.direct === "user" ? "user" : "auto_review");
  const target = { id, projectId, version: access?.version };
  /** 旧目录与主目录都不可用时，要求显式选择，不能替换成第一个可用项。 */
  async function show(preselected = initialApproval) {
    open(true);
    const last = access ?? previous;
    const kind = last?.development?.kind;
    setTreeMode(!!last?.worktree);
    setTree(last?.worktree ?? "");
    setSetup("");
    setApproval(preselected);
    setMode(
      !last || last.direct
        ? "direct"
        : kind === "edit"
          ? "develop"
          : kind === "review"
            ? "review"
            : "read",
    );
    setDeps(!!access?.dependencies);
    setProject(undefined);
    fail("");
    select("");
    try {
      const group = (
        await window.hub.call({ op: "chatFolders", projectId })
      ).find((p) => p.id === projectId);
      if (!group) throw Error("项目不存在");
      const preferred =
        access?.folderId ?? previous?.folderId ?? group.primaryFolderId;
      if (group.folders.some((f) => f.available && f.id === preferred))
        select(preferred!);
      setProject(group);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  /** 更换执行目录必须重新选择完全访问，初始化命令不能带到另一个工作树。 */
  function changeTree(id: string) {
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
      folderId: folder.id,
      choice,
    });
  }
  /** 工具栏换档只使用生效中的目录和版本，不能重放面板中取消的工作树或初始化命令。 */
  function chooseApproval(next: DirectApproval) {
    if (!access) return void show(next);
    if (!access.direct || !choice || blocked || choice.mode === "plan") return;
    void apply({
      op: "chatAccessSet",
      ...target,
      mode: "direct",
      folderId: access.folderId,
      worktree: access.worktree,
      approval: next,
      choice,
    });
  }
  /** 确认取消时原权限和草稿均保留。只有新授权返回后才刷新状态。 */
  async function apply(
    command: Extract<Request, { op: "chatAccessSet" | "chatAccessRevoke" }>,
  ) {
    // 尚未授权的草稿只需切换本地选择，无需等待引擎刷新。
    if (command.op === "chatAccessRevoke" && !active) {
      open(false);
      choosePlain();
      return;
    }
    prepare(command.op === "chatAccessSet" && command.mode === "develop");
    submit(true);
    report("");
    open(false);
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
      <button
        className="chat-plan"
        aria-pressed={!!access || defaultDirect}
        disabled={disabled}
        aria-haspopup="dialog"
        title="对话权限与源文件夹"
        onClick={() => void show()}
      >
        {preparing
          ? "准备开发副本…"
          : access
            ? access.direct
              ? access.worktree
                ? "Worktree"
                : "直接开发"
              : access.development?.kind === "edit"
                ? "受控副本"
                : access.development
                  ? "只读审阅"
                  : "项目只读"
            : defaultDirect
              ? "直接开发"
              : previous
                ? "待授权"
                : "普通对话"}
        <ChevronDown size={13} />
      </button>
      {(access?.direct ||
        (!access &&
          (!previous || previous.direct) &&
          choice?.protocol === "codex")) && (
        <ApprovalPicker
          key={access?.version ?? "start"}
          stage={access ? "change" : "start"}
          value={initialApproval}
          disabled={disabled || !choice}
          blocked={
            blocked || (choice?.mode === "plan" ? "请先退出计划模式。" : "")
          }
          path={access?.path}
          confirm={chooseApproval}
        />
      )}
      {opened && (
        <Sheet
          center
          title="对话权限"
          close={() => open(false)}
          foot={
            <>
              <button className="btn" onClick={() => open(false)}>
                取消
              </button>
              {(active || defaultDirect) && (
                <button
                  className="btn"
                  onClick={() =>
                    void apply({ op: "chatAccessRevoke", ...target })
                  }
                >
                  {active ? "撤销并切回普通对话" : "切换到普通对话"}
                </button>
              )}
              <button
                className="btn primary"
                disabled={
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
                {mode === "direct"
                  ? treeMode
                    ? "确认 Worktree 开发"
                    : "确认直接开发"
                  : mode === "develop"
                    ? "确认副本开发"
                    : mode === "review"
                      ? "确认只读审阅"
                      : folder &&
                          access?.folderId === folder.id &&
                          !access.development &&
                          !access.direct
                        ? "更新快照"
                        : "确认项目只读"}
              </button>
            </>
          }
        >
          <div className="chat-access-options">
            <strong>工作方式</strong>
            <div className="chat-access-modes">
              <button
                className="btn"
                aria-pressed={mode === "direct" && !treeMode}
                onClick={() => {
                  setMode("direct");
                  if (treeMode) changeTree("");
                  setTreeMode(false);
                }}
              >
                当前工作区
              </button>
              <button
                className="btn"
                aria-pressed={mode === "direct" && treeMode}
                onClick={() => {
                  setMode("direct");
                  if (!treeMode) changeTree("");
                  setTreeMode(true);
                }}
              >
                Worktree
              </button>
              <button
                className="btn"
                aria-pressed={mode === "read"}
                onClick={() => setMode("read")}
              >
                项目只读
              </button>
              <button
                className="btn"
                aria-pressed={mode === "develop"}
                onClick={() => setMode("develop")}
              >
                受控副本
              </button>
              {id && (
                <button
                  className="btn"
                  aria-pressed={mode === "review"}
                  onClick={() => setMode("review")}
                >
                  只读审阅
                </button>
              )}
            </div>
            {mode === "direct" ? (
              <>
                {treeMode ? (
                  <>
                    <p>
                      独立工作目录，共享 Git
                      元数据。切回本地不会移交修改，撤权不会删除文件。分离 HEAD
                      上的提交请先用分支保留。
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
                    直接开发会修改原文件，停止或失败不会回滚。Codex 可读取项目外文件并写入部分临时目录。
                  </p>
                )}
                {previous?.development && <p>副本成果仍保留，不会自动回写。</p>}
                <ApprovalPicker
                  stage="draft"
                  value={approval}
                  disabled={managing}
                  confirm={setApproval}
                />
                {approval === "full" && (
                  <p className="chat-full-warning">{approvalHints.full}</p>
                )}
                {choice?.mode === "plan" && (
                  <p role="alert">请先退出计划模式。</p>
                )}
              </>
            ) : mode === "develop" ? (
              <>
                <p>
                  在独立副本中自动编辑、运行离线命令。成功后在本机保留最新源码，停止或失败会放弃本轮修改。同一对话和账号重新授权原目录可继续开发。查看差异时在本机核对原件。只有勾选文件并另行系统确认后才写回原项目。请保留对话和目录绑定，删除后无法在此恢复。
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
              <button className="link" onClick={manage}>
                前往项目绑定源文件夹
              </button>
            )}
            {(error || blocked) && <p role="alert">{error || blocked}</p>}
            {!project && !error && <small>正在核对源文件夹…</small>}
          </div>
        </Sheet>
      )}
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
      <span
        title={access?.path}
        className={access?.direct === "full" ? "chat-full-warning" : undefined}
      >
        {access?.direct
          ? [
              access.name,
              approvalLabels[access.direct],
              access.worktree ? "独立目录 · 未自动合并" : "修改立即生效",
              access.account,
            ].join(" · ")
          : access?.development
            ? [
                access.name,
                "v" + access.development.revision,
                access.development.kind === "edit"
                  ? verify
                    ? "本轮仅验证 · 临时修改不保留"
                    : "本机副本 · 回写需确认"
                  : "只读审阅",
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
                ? (previous.direct
                    ? previous.worktree
                      ? "上次为 "
                      : "上次为当前工作区 · "
                    : previous.development
                      ? "上次开发版本 v" + previous.development.revision + " · "
                      : "上次为项目只读 · ") +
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
        {requests[0]?.direct ? "当前工作区" : "依赖副本"}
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
