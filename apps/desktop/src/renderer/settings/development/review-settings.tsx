import { useEffect, useState } from "react";
import { GitPreparationPanel } from "./git-preparation";
import { ReviewLinkActions } from "../../review/review-link";
import { openReviews } from "../../review/reviews";
import { Group, Pick } from "../preference-controls";
import { CodeNavigation } from "./navigation-preferences";
import type { ReviewTarget } from "@orbit/protocol";
import { NativeSelect, Option, Sheet, Toggle } from "../../shared/components";
import type { PreferenceProps } from "../desktop-preferences";
import { usePagination } from "../../shared/pagination";

type Project = {
  id: string;
  name: string;
  label: string;
  targets?: ReviewTarget[];
};

/** 只使用 reviewList 当前验证过的目标。历史模板的失效作用域不得进入仓库列表。 */
export function ReviewPreferences({
  prefs,
  change,
  projects,
  choose,
  selected,
  connected,
}: PreferenceProps & {
  connected: boolean;
  projects: Project[];
  selected: string;
  choose: (id: string) => void;
}) {
  const [query, search] = useState("");
  const all = projects.filter((p) => p.id.startsWith("mr:") && p.name);
  const [feedback, say] = useState(""),
    [busy, wait] = useState(true);
  const [provider, select] = useState("GitLab"),
    [instance, host] = useState(""),
    [detail, inspect] = useState("");
  const hosts = [
    ...new Set(all.flatMap((p) => p.targets?.map((t) => t.host) ?? [])),
  ];
  useEffect(() => {
    let live = true;
    void window.hub
      .call({ op: "reviewScope" })
      .then(
        (s) => {
          if (live) {
            select(s.provider);
            host(s.instance);
          }
        },
        () => {
          if (live) say("实例偏好读取失败，请重新选择");
        },
      )
      .finally(() => {
        if (live) wait(false);
      });
    return () => {
      live = false;
    };
  }, []);
  const term = query.trim().toLocaleLowerCase();
  const matches = all.filter(
    (p) =>
      provider === "GitLab" &&
      (!instance || p.targets?.some((t) => t.host === instance)) &&
      p.name.toLocaleLowerCase().includes(term),
  );
  const page = usePagination(
    matches.length,
    JSON.stringify([provider, instance, term]),
  );
  const current = matches.find((p) => p.id === detail);
  /** 仅在提供商或实例变化时清空旧目标。打开详情与返回都不改模板选中项。 */
  async function switchTo(next: string, value: string) {
    wait(true);
    say("");
    try {
      const result = await window.hub.call({
        op: "reviewScope",
        scope: {
          provider: next === "GitHub" ? "GitHub" : "GitLab",
          instance: value,
        },
      });
      select(result.provider);
      host(result.instance);
      inspect("");
      choose("default");
    } catch (e) {
      say((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <Option
        title="打开审查时折叠测试文件"
        hint="项目文件差异中可逐件展开，所有文件仍保留在审查范围内。"
      >
        <Toggle
          label="打开审查时折叠测试文件"
          on={!!prefs.collapseTestFiles}
          change={(collapseTestFiles) => change({ collapseTestFiles })}
        />
      </Option>
      <Group
        title="审查链接"
        scope="local"
        note="用于仓库详情和 MR 详情中的审查链接。"
      >
        <Pick
          title="审查链接打开位置"
          id="reviewOpen"
          hint="每个实例的原单仍需通过服务校验。"
        />
        <Pick
          title="复制链接格式"
          id="reviewCopy"
          hint="分享链接需要托管服务提供，不会自动拼接。"
        />
      </Group>
      <section className="pref-section" aria-label="审查仓库">
        <h3>审查仓库</h3>
        <p className="note">
          来自当前已验证的 GitLab
          评审目标。选择实例后，新建评审优先显示对应目标。从具体 MR
          进入时保留该目标。
        </p>
        {feedback && <p role="alert">{feedback}</p>}
        <div className="pref-toolbar">
          <NativeSelect
            aria-label="审查提供商"
            value={provider}
            disabled={busy}
            onChange={(e) => switchTo(e.target.value, "")}
          >
            <option>GitLab</option>
            <option>GitHub</option>
          </NativeSelect>
          <NativeSelect
            aria-label="审查实例"
            value={instance}
            disabled={
              busy || provider !== "GitLab" || (!hosts.length && !instance)
            }
            onChange={(e) => switchTo(provider, e.target.value)}
          >
            <option value="">全部实例</option>
            {instance && !hosts.includes(instance) && (
              <option value={instance}>{instance} · 暂不可用</option>
            )}
            {hosts.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </NativeSelect>
          <input
            type="search"
            className="input"
            placeholder="搜索仓库名称"
            aria-label="搜索审查仓库"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </div>
        {provider === "GitHub" ? (
          <>
            <p role="status">
              尚未接入 GitHub 云端审查清单。可核对绑定的本机项目并准备 PR。切回
              GitLab 可查看已验证的实例。
            </p>
            <GitPreparationPanel github />
          </>
        ) : !all.length ? (
          <p role="status">
            {connected
              ? "当前清单没有可供审查的仓库，请同步待评审合并请求。"
              : "暂无已授权的审查仓库，请先绑定可用的 GitLab 连接。"}
          </p>
        ) : !matches.length ? (
          <p role="status">找不到匹配的仓库</p>
        ) : (
          page.slice(matches).map((repo) => (
            <Option key={repo.id} title={repo.name} hint={repo.label}>
              <button
                className="link"
                aria-label={"查看仓库详情 " + repo.name}
                onClick={() => inspect(repo.id)}
              >
                仓库详情
              </button>
              <button
                className="btn"
                aria-pressed={selected === repo.id}
                onClick={() => choose(repo.id)}
              >
                {selected === repo.id ? "已选择" : "选择仓库"}
              </button>
            </Option>
          ))
        )}
        {page.bar}
      </section>
      {current && (
        <RepositoryDetails
          key={JSON.stringify(current.targets?.map((t) => t.binding))}
          repo={current}
          instance={instance}
          close={() => inspect("")}
        />
      )}
      <CodeNavigation />
      <h3>评审模板</h3>
    </>
  );
}

/** 详情只绑定当前目标和修订。没有相应读取通道时不把未授权误报成文件缺失。 */
function RepositoryDetails({
  repo,
  instance,
  close,
}: {
  repo: Project;
  instance: string;
  close: () => void;
}) {
  const targets =
    repo.targets?.filter((t) => !instance || instance === t.host) ?? [];
  const [index, select] = useState(0),
    [file, show] = useState<"" | "AGENTS.md" | "SECURITY.md">("");
  const [busy, wait] = useState(false),
    [message, say] = useState(""),
    [body, display] = useState("");
  const target = targets[index] ?? targets[0];
  /** 目标、修订及文件都固定，读取成功仅供本机查看。 */
  async function read() {
    if (!target || !file) return;
    wait(true);
    say("");
    display("");
    try {
      const data = await window.hub.call({
        op: "reviewFile",
        file,
        identity: target.identity,
        binding: target.binding,
      });
      display(data.text);
      say(
        data.partial
          ? "内容已脱敏或截断。"
          : data.text.length
            ? "已读取指定修订。"
            : "此修订的文件为空。",
      );
    } catch (e) {
      say((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet
      title={"仓库详情 · " + repo.name}
      close={close}
      back={close}
      center
      foot={
        <button className="btn" onClick={close}>
          返回仓库列表
        </button>
      }
    >
      <Option title={repo.name} hint={target?.host ?? repo.label}>
        {target?.account ?? "未知账号"}
      </Option>
      <Option title="仓库修订" hint={target?.sha || "当前清单未返回修订标识"}>
        <NativeSelect
          aria-label="仓库修订"
          value={index}
          disabled={busy || targets.length <= 1}
          onChange={(e) => {
            select(+e.target.value);
            show("");
            say("");
            display("");
          }}
        >
          {targets.map((t, i) => (
            <option key={i} value={i}>
              {t.branch || "未标明分支"} · {t.sha?.slice(0, 10) || "未知修订"}
            </option>
          ))}
        </NativeSelect>
      </Option>
      {target && (
        <ReviewLinkActions
          key={target.binding}
          identity={target.identity}
          sha={target.sha}
          open={() => {
            close();
            openReviews({ source: "mr", identity: target.identity });
          }}
        />
      )}
      <Group
        title="共享仓库设置"
        note="选择文件并确认后只读指定修订，最多 256 KiB。只供本机核对，不自动执行或附加到模型请求。"
      >
        {(["AGENTS.md", "SECURITY.md"] as const).map((name) => (
          <Option
            title={name}
            key={name}
            hint={name === "AGENTS.md" ? "仓库指令" : "安全说明"}
          >
            <button
              className="btn"
              aria-label={"查看仓库 " + name}
              disabled={busy}
              onClick={() => {
                show(name);
                say("");
                display("");
              }}
            >
              查看
            </button>
          </Option>
        ))}
        {file && (
          <div role="status">
            <p>
              {repo.name} / {file} · {target?.sha || "待确认修订"}
            </p>
            <p>
              {message ||
                (target?.sha
                  ? busy
                    ? "读取中…"
                    : "请确认读取，当前暂无权限确认文件是否存在。"
                  : "缺少修订，无法定位文件。")}
            </p>
            <button
              className="btn"
              disabled={busy || !target?.sha}
              onClick={() => void read()}
            >
              读取指定修订
            </button>
            {body && <pre className="pref-text">{body}</pre>}
          </div>
        )}
      </Group>
    </Sheet>
  );
}
