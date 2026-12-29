import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Prefs, ChatProject, ChatThread } from "../../../../packages/protocol/src";
import { displayLocale, desktopLabels } from "../desktop-language";

// 仅记住当前资料目录中的项目编号，不保留路径、对话正文或目录授权。
const storageKey = "orbit.last-project";
let latestProject = "";
/** 项目视图与项目聊天共用恢复目标。 */
export function rememberProject(id: string) {
  latestProject = id;
  try {
    localStorage.setItem(storageKey, id);
  } catch {
    /* 无法持久化时仅当前窗口可用。 */
  }
}
/** 仅在本机项目目录中重新确认编号存在，不使用删除项或旧快照授权。 */
function lastProject(projects: ChatProject[]) {
  let id = latestProject;
  try {
    id ||= localStorage.getItem(storageKey) ?? "";
  } catch {
    /* 缺失时安全回退。 */
  }
  return projects.find((project) => project.id === id);
}
/** 仅初次挂载时路由，显式导航优先。异步项目查询不能覆盖用户中途选择的页面。 */
export function useStartup(
  prefs: Prefs,
  occupied: boolean,
  go: (page: number, view?: 4 | 3 | "mini", id?: string) => void,
  say: (text: string) => void,
) {
  const initial = useRef({ view: prefs.appliedPreferences?.launchView, pet: prefs.miniPet });
  const locale = displayLocale(prefs.appliedPreferences?.language, navigator.language);
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  useEffect(() => {
    if (occupied) return;
    let alive = true;
    const { view, pet } = initial.current;
    void Promise.resolve()
      .then(async () => {
        if (!alive) return;
        if (view === "新聊天") go(3, 3);
        if (view === "智能伙伴") {
          if (!pet || pet === "none") {
            go(4, "mini");
            say("请先选择智能伙伴，再打开迷你窗口。");
            return;
          }
          await window.hub.call({ op: "miniWindow", action: "show" });
        }
        if (view === "上次打开的项目") {
          const project = lastProject((await window.hub.call({ op: "chatList" })).projects);
          if (!alive) return;
          if (project) go(3, 4, project.id);
          else say("上次项目不可用，已回到首页。");
        }
      })
      .catch(() => {
        if (alive) say("启动视图不可用，已回到首页。");
      });
    return () => {
      alive = false;
    };
  }, [occupied]);
  return desktopLabels(locale);
}
/** 首页仅使用本机列表元数据，忽略后可撤销，未启用时不拉取索引。 */
export function HomeSuggestion({
  locale,
  go,
}: {
  locale: string;
  go: (page: number, view?: 4, id?: string) => void;
}) {
  const [item, pick] = useState<{
    title: string;
    id: string;
    project: boolean;
    updated?: number;
  }>();
  const [ignored, ignore] = useState(false);
  const t = desktopLabels(locale);
  useEffect(() => {
    let alive = true;
    void window.hub.call({ op: "chatList" }).then(
      ({ threads, projects }) => {
        if (!alive) return;
        const project = lastProject(projects);
        const recent: ChatThread | undefined = threads
          .filter(
            (row) =>
              !row.archived && (!row.projectId || projects.some((p) => p.id === row.projectId)),
          )
          .sort((a, b) => b.updated - a.updated)[0];
        if (recent)
          pick({ id: recent.id, title: recent.title, updated: recent.updated, project: false });
        else if (project) pick({ id: project.id, title: project.name, project: true });
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, []);
  if (!item) return null;
  return (
    <section className="line" aria-label={t("首页上下文建议")}>
      {!ignored && (
        <>
          <button className="link" onClick={() => go(3, item.project ? 4 : undefined, item.id)}>
            {t("继续")} · {item.title.slice(0, 48)}
          </button>
          {item.updated && <time>{new Date(item.updated).toLocaleString(locale)}</time>}
        </>
      )}
      <button className="link" onClick={() => ignore(!ignored)}>
        {t(ignored ? "撤销忽略" : "忽略建议")}
      </button>
    </section>
  );
}
