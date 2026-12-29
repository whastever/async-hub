import { useEffect, useState } from "react";
import type {
  ImportedDefinition,
  ImportState,
  FlowSkill,
  MarketView,
} from "@orbit/protocol";
import { importDraft, importIssue } from "@orbit/protocol/settings/import-drafts";
import { AgentSheet } from "../../flow/flow-pages";
import { SkillEditor } from "../../flow/flow-skills";
import { ServerEditor } from "../extensions/mcp-drafts";
import { Group, ScopeCheck } from "../preference-controls";

const destinations = {
  插件: ["送到插件列表核对", "对照已安装插件和本机市场目录的版本及来源，不会安装、更新或启用。"],
  钩子: ["送到钩子列表核对", "仅在本地主机的钩子设置中列为待核对，不会写入配置、授信或执行。"],
  "MCP 服务器": [
    "预填 MCP 服务器",
    "只预填名称、地址或命令。参数、环境、请求头和认证信息需要重新设置。另行确认保存，不会连接。",
  ],
  智能体: [
    "创建角色草稿",
    "预填新角色的名称和职责，不会覆盖同名角色。模型、工具、技能均未绑定，请在编辑器中补充后自行保存。",
  ],
  命令: [
    "转换为技能草稿",
    "仅将名称和说明文字带入新技能，默认仅供人工举证。不会执行命令、挂载技能或发送给模型。",
  ],
  技能: [
    "预填技能草稿",
    "只复制名称和正文，默认仅供人工举证。不会沿用旧权限、挂载技能或发送给模型。",
  ],
};

type Editor = {
  draft: ReturnType<typeof importDraft>;
  names: string[];
  book: FlowSkill[];
};

/** 用户逐条核对后预填现有编辑器或登记本机审核状态，关闭草稿不移除导入记录。 */
export function ImportDestination({
  record,
  disabled,
  update,
}: {
  record: ImportedDefinition;
  disabled: boolean;
  update: (state: ImportState) => void;
}) {
  const [confirming, ask] = useState(false),
    [editor, open] = useState<Editor>(),
    [busy, wait] = useState(false),
    [error, fail] = useState(""),
    [message, show] = useState("");
  const { category, id } = record;
  if (!(category in destinations)) return null;
  if (record.review)
    return (
      <p role="status">
        已送到{category}设置 · {record.review}，未授权或启用。
      </p>
    );
  const [label, note] = destinations[category as keyof typeof destinations];
  const issue = importIssue(record);
  if (issue)
    return (
      <p className="warn">
        暂不能{label}。{issue}。
      </p>
    );
  /** 确认前不读取技能和服务器列表，编辑器只接收公开清单或本机重名检查所需的名称。 */
  async function transfer() {
    if (busy || disabled) return;
    wait(true);
    ask(false);
    try {
      if (category === "插件" || category === "钩子") {
        const next = await window.hub.call({
          op: "dataImport",
          action: { kind: "review", category, id, status: "待核对" },
        });
        update(next);
        return;
      }
      const draft = importDraft(record);
      if (draft.kind === "MCP 服务器") {
        const { servers } = await window.hub.call({ op: "localMcp", action: { kind: "list" } });
        open({ draft, names: servers.map((s) => s.name), book: [] });
      } else {
        const book = await window.hub.call({ op: "flowSkills" });
        open({ draft, names: [], book });
      }
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const draft = editor?.draft;
  return (
    <>
      <button
        className="btn"
        disabled={disabled || busy}
        onClick={() => {
          fail("");
          show("");
          ask(true);
        }}
      >
        {label}
      </button>
      {message && <p role="status">{message}，已保留原定义。</p>}
      {error && <p role="alert">{error}</p>}
      {confirming && (
        <ScopeCheck
          title={label}
          close={() => ask(false)}
          action="确认转入"
          confirm={disabled || busy ? undefined : () => void transfer()}
          reason={note + " 原定义继续保留在本机。"}
        >
          <p>
            {record.name} · {record.source}
          </p>
          <pre className="pref-text">{record.detail}</pre>
        </ScopeCheck>
      )}
      {editor && draft?.kind === "MCP 服务器" && (
        <ServerEditor
          imported
          initial={draft.initial}
          names={editor.names}
          close={() => open(undefined)}
          save={async (config) => {
            // 新增操作不传 replace，名称冲突由编辑器和本机服务各校验一次。
            await window.hub.call({ op: "localMcp", action: { kind: "save", config } });
            show("已保存为本机服务器，尚未连接");
            open(undefined);
          }}
        />
      )}
      {editor && draft?.kind === "智能体" && (
        <AgentSheet
          imported={record.source}
          initial={draft.initial}
          book={editor.book}
          close={() => open(undefined)}
          saved={() => show("已新建 Orbit 角色")}
        />
      )}
      {editor && draft?.kind === "技能" && (
        <SkillEditor
          initial={draft.initial}
          book={editor.book}
          close={() => open(undefined)}
          saved={() => show("已保存本机技能")}
        />
      )}
    </>
  );
}

/** 对照本机实际版本和目录来源，保留未给版本、版本不同与来源未知的区别。 */
function Versions({ record, market }: { record: ImportedDefinition; market?: MarketView }) {
  if (!market) return <p>尚未读取本机插件清单。</p>;
  const version = /^版本 · (.+?) · /u.exec(record.detail)?.[1];
  const name = record.name.replace(/^([^@]+)@.+$/u, "$1");
  const matches = [
    ...market.installed
      .filter((e) => e.plugin.name === name)
      .map((e) => ["已安装 · " + e.origin, e.plugin.version]),
    ...market.catalogs.flatMap((c) =>
      c.plugins.filter((p) => p.name === name).map((p) => ["市场 · " + c.location.name, p.version]),
    ),
  ];
  return !matches.length ? (
    <p>本机和已缓存的市场中均未找到同名插件。</p>
  ) : (
    <ul>
      {matches.map(([origin, local], i) => (
        <li key={i}>
          {origin} · {local} ·{" "}
          {!version || version === "未提供"
            ? "原版本未知"
            : local === version
              ? "版本一致"
              : "版本不同"}
        </li>
      ))}
    </ul>
  );
}

/** 只展示用户从导入页单独转入的本机记录，核对操作与授信、安装完全隔离。 */
export function ImportedReviews({
  category,
  market,
}: {
  category: "插件" | "钩子";
  market?: MarketView;
}) {
  const [items, list] = useState<ImportedDefinition[]>([]),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "dataImport", action: { kind: "queue", category } }).then(
      (v) => {
        if (live) list(v.records);
      },
      (e) => {
        if (live) fail((e as Error).message);
      },
    );
    return () => {
      live = false;
    };
  }, [category]);
  /** 撤回和重新核对只变更本机标记，不删除原始候选。 */
  async function review(id: string, status: "已核对" | "待核对" | "撤回") {
    wait(true);
    fail("");
    try {
      const v = await window.hub.call({
        op: "dataImport",
        action: { kind: "review", category, id, status },
      });
      list(v.records.filter((r) => r.category === category && r.review));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  if (!items.length && !error) return null;
  return (
    <Group
      title={"导入的" + category + " · 本机核对"}
      note={destinations[category][1] + " 撤回后仍可在导入页查看原定义。"}
    >
      {error && <p role="alert">{error}</p>}
      {items.map((r) => (
        <details key={r.id}>
          <summary>
            {r.name} · {r.review}
          </summary>
          <p>{r.source}</p>
          <pre className="pref-text">{r.detail}</pre>
          {category === "插件" ? (
            <Versions record={r} market={market} />
          ) : (
            <p>事件或名称 · {r.name}。未授信，未接入主机钩子。</p>
          )}
          <div className="pref-toolbar">
            <button
              className="btn"
              disabled={busy}
              onClick={() => void review(r.id, r.review === "已核对" ? "待核对" : "已核对")}
            >
              {r.review === "已核对" ? "重新核对" : "标记已核对"}
            </button>
            <button className="btn" disabled={busy} onClick={() => void review(r.id, "撤回")}>
              撤回到导入页
            </button>
          </div>
        </details>
      ))}
    </Group>
  );
}
