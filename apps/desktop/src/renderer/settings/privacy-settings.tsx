import { LocalChatActions } from "../data/conversation-storage";
import { useEffect, useState } from "react";
import { BrowserDataRange } from "./browser/browser-data";
import { ExternalLink, Plus, RefreshCw } from "lucide-react";
import {
  enabledModels,
  modelDestination,
  trustedOrigin,
  type Prefs,
  type Snapshot,
} from "@orbit/protocol";
import { NativeSelect, Option } from "../shared/components";
import { PageLoading } from "../shared/loading";
import type { SettingsSection } from "./settings";
import type { PreferenceProps } from "./desktop-preferences";

const { call } = window.hub;
/** 只管理模型回复和说明中的普通网页，业务原单继续由各自的连接器逐项校验。 */
export function BrowserSettings({ prefs, change }: PreferenceProps) {
  const [input, type] = useState(""),
    [busy, wait] = useState(false);
  const sites = prefs.trustedSites ?? [];
  const origin = trustedOrigin(input);
  const error =
    sites.length >= 50
      ? "可信站点已达 50 个上限"
      : input.trim() && !origin
        ? "请输入完整的 HTTPS 站点，去除路径、查询和账号信息"
        : sites.includes(origin)
          ? "此站点已在列表中"
          : "";
  /** 只保存规范来源。失败时保留输入，方便返回修正。 */
  async function save(trustedSites: string[]) {
    wait(true);
    if (await change({ trustedSites })) type("");
    wait(false);
  }
  return (
    <>
      <Option title="网页打开方式" hint="对话回复与帮助链接。操作前始终展示目标域名和完整地址。">
        <NativeSelect
          aria-label="网页打开方式"
          value={prefs.browserMode ?? "ask"}
          onChange={(e) => change({ browserMode: e.target.value as Prefs["browserMode"] })}
        >
          <option value="ask">确认后按链接目标打开</option>
          <option value="trusted">只允许打开可信站点</option>
          <option value="copy">仅复制地址</option>
        </NativeSelect>
      </Option>
      <BrowserDataRange />
      <section className="pref-section">
        <h3>可信站点 · {sites.length}</h3>
        <p className="note">
          按 HTTPS 域名和端口精确匹配。子域名和其他端口需要单独添加，名单不会跳过系统确认。
        </p>
        <div className="pref-toolbar">
          <input
            className="input"
            type="url"
            spellCheck={false}
            aria-label="可信站点地址"
            value={input}
            onChange={(e) => type(e.target.value)}
            placeholder="https://git.example.com"
          />
          <button
            className="btn primary"
            disabled={busy || !origin || !!error}
            onClick={() => void save([...sites, origin])}
          >
            <Plus size={14} />
            添加站点
          </button>
        </div>
        {error ? (
          <p role="alert" className="danger">
            {error}
          </p>
        ) : (
          origin && <p>将登记 {origin}</p>
        )}
        {!sites.length && (
          <p className="note">尚未添加可信站点。只允许可信站点时，未登记的网页会被拦截。</p>
        )}
        {sites.map((s) => (
          <Option key={s} title={s} hint="仅此来源">
            <button
              className="link danger"
              aria-label={"移除 " + s}
              disabled={busy}
              onClick={() => void save(sites.filter((x) => x !== s))}
            >
              移除
            </button>
          </Option>
        ))}
      </section>
      <p className="note">
        内置浏览器仅管理自己的资料。不会连接登录中的系统浏览器或读取其历史与
        Cookie。原单、系统登录、更新与模型联网检索仍遵循各自的校验和授权。
      </p>
    </>
  );
}

type Props = {
  openSection: (section: SettingsSection) => void;
  openArchive: () => void;
  services: { state: Snapshot };
  prefs: Prefs;
};
const controls = "https://help.openai.com/en/articles/7730893-data-controls-in-chatgpt";
/** 汇总本地现有授权和可选接收方。读取索引不触发模型测试、工具探测或服务联网。 */
async function inspect() {
  const [providers, threads, tools, snippets] = await Promise.all([
    call({ op: "chatProviders" }),
    call({ op: "chatList" }),
    call({ op: "toolPermissions" }),
    call({ op: "snippets" }),
  ]);
  return {
    providers: providers.filter((p) => p.enabled && enabledModels(p).length),
    threads,
    tools: tools.reduce((n, t) => n + t.sessions.length, 0),
    snippets: snippets.length,
  };
}

/** 标明可能外发的内容、执行者和人工控制入口。服务商账户设置只链接到官方说明。 */
export function PrivacySettings({ openSection, openArchive, services: { state }, prefs }: Props) {
  const [data, set] = useState<Awaited<ReturnType<typeof inspect>>>(),
    [error, fail] = useState(""),
    [retry, reload] = useState(0);
  const [hint, note] = useState("");
  useEffect(() => {
    let live = true;
    set(undefined);
    fail("");
    void inspect().then(
      (v) => {
        if (live) set(v);
      },
      () => {
        if (live) fail("部分索引暂不可用，当前授权情况未知");
      },
    );
    return () => {
      live = false;
    };
  }, [retry]);
  const archived = data?.threads.threads.filter((t) => t.archived).length;
  return (
    <>
      <div className="pref-toolbar">
        <h3>哪些数据会发出</h3>
        <span className="flex" />
        <button className="btn" onClick={() => reload(retry + 1)}>
          <RefreshCw size={14} />
          刷新
        </button>
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        !data && <PageLoading variant="section" label="正在核对本机索引" />
      )}
      <section className="pref-section">
        <h3>模型接收方</h3>
        <p className="note">
          发送时，模型可能收到消息、所需历史、已选引用和附件。本机启动 Codex
          也可能把内容交给云端。模型列表表示可选接收方，具体选择请在会话配置核对。
        </p>
        {data && !data.providers.length && <p>暂无启用的模型。</p>}
        {data?.providers.map((p) => (
          <Option key={p.id} title={p.name} hint={modelDestination(p.host)}>
            {p.allowProjects === false ? "仅普通对话" : "可用于项目"}
          </Option>
        ))}
        <div className="pref-toolbar">
          <button className="btn" onClick={() => openSection("effective")}>
            核对会话接收方
          </button>
          <button className="btn" onClick={() => openSection("models")}>
            管理模型
          </button>
        </div>
        <p className="note">
          训练和保留偏好由各服务商及工作区管理。请在所用服务的官方账户页面核对。
        </p>
        <button
          className="link"
          title={controls}
          onClick={() =>
            void call({ op: "replyBrowse", url: controls }).then(
              (ok) => note(ok && prefs.browserMode === "copy" ? "地址已复制" : ""),
              (e) => note(e.message),
            )
          }
        >
          ChatGPT 数据控制说明 <ExternalLink size={13} />
        </button>
        {hint && <p role="status">{hint}</p>}
      </section>
      <section className="pref-section">
        <h3>目录、工具和业务服务</h3>
        <Option
          title="项目目录"
          hint={
            "工具可按授权读取或修改项目文件，相关片段可能进入模型上下文。" +
            (data ? " 当前有效授权 " + (data.threads.readAccess?.length ?? 0) + " 项。" : "")
          }
        >
          <button className="link" onClick={() => openSection("resources")}>
            目录与权限
          </button>
        </Option>
        <Option
          title="应用和 MCP"
          hint={
            "调用时会把相关参数交给具体工具，结果可回传模型。" +
            (data ? " 当前会话授权 " + data.tools + " 项。" : "")
          }
        >
          <button className="link" onClick={() => openSection("plugins")}>
            核对与撤销
          </button>
        </Option>
        <Option
          title="业务连接"
          hint={
            "已配置 " +
            state.conns.length +
            " 个连接。检查任务会携带认证和查询条件访问服务。构建、消息和自动化按各自授权执行。"
          }
        >
          <button className="link" onClick={() => openSection("services")}>
            管理认证
          </button>
        </Option>
      </section>
      <section className="pref-section">
        <h3>本机保留与备份</h3>
        <Option title="导入对话" hint="选择来源，先预览当前可导入的内容。">
          <button className="btn" onClick={() => openSection("external")}>导入外部聊天</button>
        </Option>
        <Option
          title="对话、附件与指令"
          hint={
            "历史及附件副本保留在本机，归档不清除内容。" +
            (data ? " 已归档 " + archived + " 条，另有 " + data.snippets + " 份外部指令。" : "")
          }
        >
          <button className="link" onClick={openArchive}>
            已归档的聊天
          </button>
        </Option>
        {data && <LocalChatActions list={data.threads} refresh={(message)=>{note(message);reload(retry+1)}} />}

        <Option
          title="备份排除项"
          hint="加密换机包按选择包含正文和附件，不迁移原凭据、运行授权、本机手写指令、个人与项目模板。已经作为消息发送的文字或图片属于对话内容。"
        >
          <button className="link" onClick={() => openSection("data")}>
            备份与清理
          </button>
        </Option>
        <p className="note">
          同机保护副本可能包含本机敏感记录。清理本机历史不会删除已交给第三方的内容。
        </p>
      </section>
    </>
  );
}
