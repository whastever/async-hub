import { ContentButton,ContentImage } from "./chat-parts";
import { EditionButton } from "../workspace/delivery-edition";
import { GitReview } from "../settings/development/git-review";
import { DesktopPrefs } from "../settings/desktop-preferences";
import { useEffect, useState, useContext, type ReactNode } from "react";
import {
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleDashed,
  FileText,
  GitBranch,
  Globe,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type {
  ChatFile,
  ChatReadAccess,
  ChatReplies,
  ChatTurn,
} from "@orbit/protocol";
import { Icon } from "../shared/components";
import {
  MentionPreview,
  mentionIcon,
  mentionTitle,
  questionText,
} from "./composer/chat-mentions";
import { ReplyImage, ReplyLink } from "./reply/reply-tools";
import { DevelopmentDiff } from "../development/development-diff";
import "./chat-summary.css";

/** 只汇总正文已经解析和允许展示的链接，代码块、未完成的 Markdown 与隐藏字段不另做猜测。 */
function useReplyLinks(turns: ChatTurn[]) {
  const [links, setLinks] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    const next = new Map<string, string>();
    for (const el of document.querySelectorAll<HTMLElement>(
      ".chat-transcript .chat-answer .chat-url[title]",
    )) {
      const href = el.title;
      if (/^(?:#|\/\/)/.test(href)) continue;
      if (
        /^[a-z][a-z\d+.-]*:/i.test(href) &&
        !/^(?:https?:\/\/|[a-z]:[\\/])/i.test(href)
      )
        continue;
      next.set(href, el.textContent?.trim() || href);
    }
    setLinks(next);
  }, [turns]);
  return links;
}

/** 切换会话时重新展开，流式更新时保留用户自己的折叠选择。 */
function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: string | number;
  children: ReactNode;
}) {
  return (
    <details className="cs-section" open>
      <summary>
        <ChevronRight size={14} />
        {title}
        <span>{count}</span>
      </summary>
      <div>{children}</div>
    </details>
  );
}

/** 只有当前会话的有效直接开发授权可用。切走、撤权或手动刷新后丢弃旧回执。 */
function GitSummary({
  id,
  access,
  revision,
}: {
  id: string;
  access: ChatReadAccess;
  revision: string;
}) {
  const enabled=useContext(DesktopPrefs).appliedPreferences?.gitReview;
  const [result, setResult] = useState<ChatReplies["chatGitSummary"]>();
  const [error, report] = useState("");
  const [attempt, refresh] = useState(0);
  const { projectId, version } = access;
  useEffect(() => {
    let current = true;
    setResult(undefined);
    report("");
    void window.hub
      .call({ op: "chatGitSummary", id, version, projectId })
      .then((data) => {
        if (current) setResult(data);
      })
      .catch((e) => {
        if (current) report(e.message);
      });
    return () => {
      current = false;
    };
  }, [id, projectId, version, revision, attempt]);
  if (result === null) return null;
  return (
    <Section title="Git" count={result && result.total + " 项未提交"}>
      <div className="cs-row">
        <GitBranch size={15} />
        <span>{error || (result ? result.branch : "正在读取…")}</span>
        <Icon
          i={RefreshCw}
          size={14}
          label="刷新 Git 状态"
          onClick={() => refresh((n) => n + 1)}
        />
      </div>
      {result&&<EditionButton key={id} thread={id}/>}
      {result&&enabled&&<GitReview key={id+version+revision} id={id} version={version} projectId={projectId}/>}
      {result?.files.map((file) => (
        <div key={file.path} className="cs-row cs-file" title={file.path}>
          <span>{file.path}</span>
          <code>{file.status}</code>
        </div>
      ))}
      {result && result.files.length < result.total && (
        <small>仅显示前 {result.files.length} 项</small>
      )}
    </Section>
  );
}

/** 用提问与回答的首段作本地摘录，保留原文跳转，不另发总结请求。 */
function excerpt(text: string) {
  return text
    .slice(0, 2000)
    .trim()
    .split("\n", 1)[0]
    .replace(/^#+\s+/, "")
    .replaceAll("**", "")
    .replace(/\[([^\]\n]{1,300})\]\([^)\n]+\)/g, "$1")
    .slice(0, 240);
}

/** 只从当前会话已展示的结果、引用副本和公开步骤组织侧栏。 */
export function ChatSummary({
  id,
  turns,
  jumpTo,
  access,
  close,
}: {
  id: string;
  turns: ChatTurn[];
  jumpTo: (turn:ChatTurn)=>void;
  access?: ChatReadAccess;
  close: () => void;
}) {
  const gitReview=useContext(DesktopPrefs).appliedPreferences?.gitReview;
  const [preview, inspect] = useState<ChatFile>();
  const links = useReplyLinks(turns);
  const last = turns.at(-1)!;
  const running = last.status === "生成中";
  const planTurn = turns.findLast(
    (t) =>
      t.segment === last.segment &&
      (t.plan !== undefined || t.choice.mode === "plan"),
  );
  const steps = planTurn?.plan ?? [];
  const done = steps.filter((item) => item.status === "completed").length;
  const sources: ReactNode[] = [];
  const outputs: ReactNode[] = [];
  const searches = new Set<string>();
  const images: ReactNode[] = [];
  /** 跳回原轮次；窄窗下先收起覆盖在对话上的侧栏。 */
  function jump(turn: ChatTurn) {
    const panel = document.querySelector(".chat-summary");
    if (panel && getComputedStyle(panel).position === "absolute") close();
    jumpTo(turn);
  }
  for (const turn of turns) {
    turn.input.files.forEach((file, index) => {
      const Source = mentionIcon(file);
      const part=turn.content?.find(ref=>ref.kind==="file"&&ref.index===index);
      if(part){
        sources.push(<ContentButton className="cs-row" key={part.key} part={part} thread={id} turn={turn.id}
          label={"预览 "+mentionTitle(file)} apply={data=>inspect({...file,data})}>
          <Source size={15}/><span>{mentionTitle(file)}</span><ArrowUpRight size={14}/>
        </ContentButton>);
        return;
      }
      sources.push(
        <button
          key={turn.id + "-" + index}
          className="cs-row"
          title={mentionTitle(file)}
          onClick={() => inspect(file)}
        >
          <Source size={15} />
          <span>{mentionTitle(file)}</span>
          <ArrowUpRight size={14} />
        </button>,
      );
    });
    for (const [index, op] of Object.entries(turn.operations ?? {})) {
      const line = turn.activity?.[Number(index)];
      if (op.kind === "search" && op.state === "done" && line)
        searches.add(line.replace(/^已搜索网页：/, ""));
    }
    for(const ref of turn.content??[])if(ref.kind==="image")
      images.push(<ContentImage key={ref.key} thread={id} turn={turn.id} part={ref} label={"生成图片 "+(images.length+1)}/>);
    turn.generatedImages?.forEach((src, index) =>
      images.push(
        <ReplyImage
          key={turn.id + "-" + index}
          src={src}
          alt={"生成图片 " + (images.length + 1)}
        />,
      ),
    );
  }
  for (const [href, label] of links) {
    const web = /^https?:\/\//i.test(href);
    const Symbol = web ? Globe : FileText;
    (web ? sources : outputs).push(
      <div className="cs-row" key={href}>
        <Symbol size={15} />
        <ReplyLink href={href}>
          <span>{label}</span>
        </ReplyLink>
      </div>,
    );
  }
  const dev = access?.development;
  const result = running
    ? last.progress?.stage
    : last.error || (last.choice.mode !== "plan" && excerpt(last.reply));
  return (
    <>
      <button className="cs-backdrop" aria-label="收起摘要" onClick={close} />
      <aside className="chat-summary" aria-label="对话摘要">
        <header>
          <strong>摘要</strong>
          <Icon i={X} label="关闭摘要" onClick={close} />
        </header>
        <div className="cs-scroll">
          <button
            className="cs-overview"
            onClick={() => jump(last)}
            title="定位到最近一轮"
          >
            <small data-state={last.status}>
              {last.status}
              <ArrowUpRight size={14} />
            </small>
            <strong>
              {excerpt(questionText(last.input)) ||
                last.input.files[0]?.name ||
                "最近一轮"}
            </strong>
            {result && <span>{result}</span>}
          </button>
          {planTurn &&
            (steps.length > 0 || planTurn.choice.mode === "plan") && (
              <Section
                title="计划"
                count={steps.length ? done + " / " + steps.length : undefined}
              >
                {steps.map(({ step, status }, index) => {
                  const active =
                    status === "inProgress" && planTurn.status === "生成中";
                  const Mark =
                    status === "completed"
                      ? CheckCircle2
                      : active
                        ? CircleDashed
                        : Circle;
                  return (
                    <button
                      className="cs-row cs-step"
                      key={index}
                      data-active={active}
                      onClick={() => jump(planTurn)}
                    >
                      <Mark
                        size={15}
                        aria-label={
                          status === "completed"
                            ? "已完成"
                            : active
                              ? "进行中"
                              : "未完成"
                        }
                      />
                      <span>{step}</span>
                    </button>
                  );
                })}
                {planTurn.choice.mode === "plan" && planTurn.reply && (
                  <button className="cs-row" onClick={() => jump(planTurn)}>
                    <FileText size={15} />
                    <span>{excerpt(planTurn.reply)}</span>
                    <ArrowUpRight size={14} />
                  </button>
                )}
                {!steps.length && !planTurn.reply && (
                  <small>{planTurn.status}</small>
                )}
              </Section>
            )}
          {access?.direct && gitReview!==false && (
            <GitSummary
              key={access.version}
              id={id}
              access={access}
              revision={last.id + last.status}
            />
          )}
          {access && dev && (
            <Section title="开发副本" count={"v" + dev.revision}>
              <DevelopmentDiff
                target={{
                  id,
                  projectId: access.projectId,
                  version: access.version,
                  revision: dev.revision,
                }}
                folder={access.name}
                disabled={running}
              />
            </Section>
          )}
          {!!(outputs.length + images.length) && (
            <Section title="输出内容" count={outputs.length + images.length}>
              {outputs}
              {!!images.length && <div className="cs-images">{images}</div>}
            </Section>
          )}
          {!!sources.length && (
            <Section title="来源" count={sources.length}>
              {sources}
            </Section>
          )}
          {!!searches.size && (
            <Section title="网页搜索" count={searches.size}>
              {[...searches].map((query) => (
                <div key={query} className="cs-row" title={query}>
                  <Search size={15} />
                  <span>{query}</span>
                </div>
              ))}
            </Section>
          )}
        </div>
        {preview && (
          <MentionPreview file={preview} close={() => inspect(undefined)} />
        )}
      </aside>
    </>
  );
}
