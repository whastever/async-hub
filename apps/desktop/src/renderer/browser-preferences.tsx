import {
  BrowserContext,
  BrowserConnect,
  BrowserDirectory,
  useBrowserProfile,
  useBrowser,
} from "./browser-connection";
import { useState } from "react";
import type { ImportBrowser } from "../../../../packages/protocol/src";
import { BrowserDataRange, periods } from "./browser-data";
import {
  categories,
  noItems,
  parseBrowseList,
  type BrowseCategory,
  type BrowseList,
  type BrowseItem,
} from "./browser-preview";
import { NativeSelect, Option, Sheet, Toggle } from "./components";
import {
  DirectoryChoice,
  Flag,
  Group,
  Pick,
  ScopeCheck,
  usePreset,
} from "./preference-controls";
import { AgentWebsiteRules, SiteSettings } from "./website-permissions";

type Parsed = ReturnType<typeof parseBrowseList>;
/** 文件预览有独立的来源和确认，切换来源不会遗留先前的范围。 */
function BrowserImport({
  save,
}: {
  save: (list: BrowseList, source: ImportBrowser, profile: string) => void;
}) {
  const { live } = useBrowser();
  const [source, choose] = useState<ImportBrowser>("Chrome"),
    [profile, name] = useState(""),
    [data, set] = useState<Parsed>();
  const [kinds, mark] = useState<BrowseCategory[]>([]),
    [issue, fail] = useState(""),
    [busy, wait] = useState(false);
  const [review, ask] = useState(false),
    [blocked, show] = useState("");
  /** 不让上个浏览器的配置与新来源混用。 */
  function reset() {
    set(undefined);
    fail("");
    mark([]);
    ask(false);
  }
  /** 读取明确选择的普通 JSON 文件，拒绝自动导入受保护数据。 */
  async function inspect(file?: File) {
    if (!file) return;
    reset();
    wait(true);
    try {
      if (!/\.json$/i.test(file.name) || file.size > 1024 * 1024) throw Error();
      set(parseBrowseList(JSON.parse(await file.text()), live));
    } catch {
      fail("无法识别预览文件。请检查格式、文件权限和大小。");
    } finally {
      wait(false);
    }
  }
  return (
    <Group
      title="从其他浏览器导入"
      scope={live ? undefined : "draft"}
      note={
        live
          ? "手动导入单个 JSON 清单。保留公开网址路径、访问时间与自填来源，不自动扫描或核验浏览器账户。扩展只迁移站点范围，原代码和权限不会随之启用。"
          : "手动选择脱敏的 JSON 文件，仅预览所选类别，退出浏览器设置时丢弃。不会写入浏览器。"
      }
    >
      <div className="preference-form">
        <label>
          浏览器来源
          <NativeSelect
            aria-label="浏览器来源"
            value={source}
            disabled={busy}
            onChange={(e) => {
              choose(e.target.value as ImportBrowser);
              reset();
              name("");
            }}
          >
            {["Chrome", "Safari", "Edge", "Firefox", "其他"].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </NativeSelect>
        </label>
        <label>
          用户配置
          <input
            className="input"
            maxLength={64}
            value={profile}
            disabled={busy}
            placeholder="默认个人资料"
            onChange={(e) => {
              name(e.target.value);
              reset();
            }}
          />
        </label>
      </div>
      <details>
        <summary>查看预览格式</summary>
        <p>
          最多 1 MB，支持 bookmarks、history、extensions、downloads
          数组，每类最多 2,000 条。每条提供 title、url，可选毫秒时间
          time、智能体访问标记 agent 和权限名数组
          permissions。仅接受不带查询、片段与账号信息的 HTTPS 地址或本地地址。
        </p>
      </details>
      <label className="btn pref-file">
        选择预览文件
        <input
          type="file"
          accept=".json"
          aria-label="浏览器预览文件"
          disabled={busy}
          onChange={(e) => {
            void inspect(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </label>
      {issue && <p role="alert">{issue}</p>}
      {data && (
        <p role="status">
          重复 {data.duplicate} 项 · 跳过 {data.skipped} 项
        </p>
      )}
      {categories.map((k) => (
        <div key={k}>
          <label className="preference-check">
            <input
              aria-label={"导入" + k}
              type="checkbox"
              disabled={!data?.result[k].length}
              checked={kinds.includes(k)}
              onChange={(e) =>
                mark(
                  e.target.checked
                    ? [...kinds, k]
                    : kinds.filter((x) => x !== k),
                )
              }
            />
            {k} · {data?.result[k].length ?? 0}
          </label>
          {kinds.includes(k) && k === "历史记录" && (
            <p>
              {live
                ? "导入选定文件的全部历史至加密配置。"
                : "仅预览此文件中选择的访问记录。"}
              取消勾选即可排除。
            </p>
          )}
          {kinds.includes(k) &&
            k === "扩展程序" &&
            data?.result[k].map((r, i) => (
              <p key={i}>
                {r.title} · 待核对权限 {r.permissions.join("、") || "未知"} ·
                不自动启用
              </p>
            ))}
        </div>
      ))}
      {["Cookie", "密码"].map((k) => (
        <Option key={k} title={k + " 迁移"} hint="暂缓，不随普通类别选中。">
          <button className="link" onClick={() => show(k)}>
            查看{k}限制
          </button>
        </Option>
      ))}
      <button
        className="btn"
        disabled={!kinds.length}
        onClick={() => ask(true)}
      >
        核对导入范围
      </button>
      {blocked && (
        <ScopeCheck
          title={blocked + " 迁移"}
          reason={
            blocked === "密码"
              ? "需要独立凭据保护与身份验证，不读取或导出密码。"
              : "需要核实浏览器许可和身份隔离，不迁移登录状态。"
          }
          action={"确认迁移" + blocked}
          close={() => show("")}
        >
          此操作需单独确认，目前不可用。
        </ScopeCheck>
      )}
      {review && data && (
        <ScopeCheck
          title="核对导入范围"
          close={() => ask(false)}
          action={live ? "确认导入至本机配置" : "载入本页预览"}
          confirm={() => {
            const next = { ...noItems };
            for (const k of kinds) next[k] = data.result[k];
            save(next, source, profile);
          }}
        >
          <p>
            {source} · {profile.trim() || "默认个人资料"} →{" "}
            {live
              ? "内置浏览器，保留原记录，跳过重复项"
              : "仅本页，替换先前预览"}
          </p>
          {kinds.map((k) => (
            <p key={k}>
              {k} · {data.result[k].length}
            </p>
          ))}
        </ScopeCheck>
      )}
    </Group>
  );
}

const lengths = [3600000, 86400000, 604800000, 2419200000, Infinity];
/** 查询当前列表的历史快照，清理清单独立于预览列表。 */
function History({ items }: { items: BrowseItem[] }) {
  const { live, run } = useBrowser();
  const [period, choose] = useState(periods[4]),
    [q, search] = useState(""),
    [agent, filter] = useState(false),
    [page, move] = useState(0);
  const [now] = useState(Date.now);
  const since = now - lengths[periods.indexOf(period)];
  const rows = items.filter(
    (r) =>
      (!agent || r.agent) &&
      (r.time ?? -Infinity) >= since &&
      (r.title + " " + r.origin).toLowerCase().includes(q.trim().toLowerCase()),
  );
  return (
    <Group
      title="浏览历史"
      scope={live ? undefined : "draft"}
      note={
        live
          ? "仅显示当前本机配置。包括内置浏览器及手动导入的记录，最多保留 2000 项。"
          : "仅显示手动载入的预览。清理清单会带入时间范围，请再次核对浏览配置。本页不会执行删除。"
      }
    >
      <div className="pref-toolbar">
        <input
          type="search"
          className="input"
          aria-label="查找浏览历史"
          value={q}
          onChange={(e) => {
            search(e.target.value);
            move(0);
          }}
          placeholder="搜索标题或来源"
        />
        <NativeSelect
          aria-label="历史来源"
          value={agent ? "agent" : "all"}
          onChange={(e) => {
            filter(e.target.value === "agent");
            move(0);
          }}
        >
          <option value="all">全部访问</option>
          <option value="agent">仅智能体访问</option>
        </NativeSelect>
        <NativeSelect
          aria-label="历史时间范围"
          value={period}
          onChange={(e) => {
            choose(e.target.value);
            move(0);
          }}
        >
          {periods.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </NativeSelect>
      </div>
      <div className="preference-actions">
        <button className="btn" disabled={!page} onClick={() => move(page - 1)}>
          后退
        </button>
        <span>
          {rows.length
            ? "第 " + (page + 1) + " 页 · " + rows.length + " 条"
            : "暂无匹配的历史"}
        </span>
        <button
          className="btn"
          disabled={rows.length <= (page + 1) * 10}
          onClick={() => move(page + 1)}
        >
          前进
        </button>
        {live ? (
          <button
            className="btn"
            onClick={() =>
              void run({
                action: "clearHistory",
                period: periods.indexOf(period),
              }).then((v) => {
                if (v) move(0);
              })
            }
          >
            清除所选时段的 Orbit 历史
          </button>
        ) : (
          <BrowserDataRange historyPeriod={period} />
        )}
      </div>
      {rows.slice(page * 10, page * 10 + 10).map((r, i) => (
        <Option
          title={r.title}
          key={i}
          hint={
            (r.importedFrom ? r.importedFrom + " · " : "") +
            r.origin +
            " · " +
            (r.time ? new Date(r.time).toLocaleString() : "时间未知")
          }
        >
          {r.agent
            ? r.importedFrom
              ? "导入时标记为智能体"
              : "智能体"
            : "其他来源"}
        </Option>
      ))}
    </Group>
  );
}

/** 联系信息不持久化。仅填充二次确认的本次人工网页。 */
function ContactPreview() {
  const { live, state, run } = useBrowser();
  const [name, write] = useState(""),
    [address, type] = useState(""),
    [checked, ask] = useState(false);
  const [value, fill] = useState("");
  const { flag } = usePreset();
  return (
    <>
      <Group
        title="联系信息"
        note={
          live
            ? "仅用于当前内置网页的姓名与地址空字段，不提交表单，关闭后丢弃。目标 · " +
              (state?.target ?? "请先打开人工浏览网页")
            : "仅保存偏好。下方请使用示例数据，关闭后丢弃。"
        }
      >
        <Flag title="自动填充联系信息" id="contacts" />
        <div className="preference-form">
          <label>
            联系人
            <input
              autoComplete="off"
              className="input"
              value={name}
              maxLength={80}
              onChange={(e) => {
                write(e.target.value);
                fill("");
              }}
            />
          </label>
          <label>
            联系地址
            <input
              autoComplete="off"
              className="input"
              value={address}
              maxLength={180}
              onChange={(e) => {
                type(e.target.value);
                fill("");
              }}
            />
          </label>
        </div>
        <button
          className="btn"
          disabled={
            (live && !state?.target) ||
            !flag("contacts") ||
            !name.trim() ||
            !address.trim()
          }
          onClick={() => ask(true)}
        >
          核对填充
        </button>
        {value && flag("contacts") && <p role="status">本页样例 · {value}</p>}
      </Group>
      {checked && (
        <ScopeCheck
          title="确认填充联系信息？"
          action={live ? "填入当前网页" : "填入本页样例"}
          close={() => ask(false)}
          confirm={() => {
            if (live && state?.target)
              void run({ action: "fill", target: state.target, name, address });
            else if (!live) fill(name + " · " + address);
            ask(false);
          }}
        >
          {name} · {address} → {live ? state?.target : "本页样例"}
        </ScopeCheck>
      )}
    </>
  );
}

/** 扩展的候选启停仅在本次预览中保留，单项设置单独列出缺失能力。 */
function BrowserExtensions({ items }: { items: BrowseItem[] }) {
  const [enabled, change] = useState<number[]>([]),
    [active, show] = useState<BrowseItem>();
  return (
    <Group
      title="扩展程序"
      scope="draft"
      note="浏览器扩展与模型插件分开管理，不会启用任何代码。"
    >
      {!items.length && (
        <p>未载入扩展清单，可通过浏览器导入预览。当前没有接入扩展宿主。</p>
      )}
      {items.map((r, i) => (
        <Option
          title={r.title}
          hint={r.origin + " · 权限 " + (r.permissions.join("、") || "未提供")}
          key={i}
        >
          <button className="link" onClick={() => show(r)}>
            扩展设置
          </button>
          <Toggle
            label={"预览启用" + r.title}
            on={enabled.includes(i)}
            change={(v) =>
              change(v ? [...enabled, i] : enabled.filter((x) => x !== i))
            }
          />
        </Option>
      ))}
      {active && (
        <ScopeCheck
          title="已安装扩展设置"
          close={() => show(undefined)}
          action="打开扩展选项"
          reason="没有可用的扩展宿主。系统或组织策略也可能禁用此操作。"
        >
          {active.title} · {active.origin}
        </ScopeCheck>
      )}
    </Group>
  );
}

/** 本机扩展仅使用 Orbit 提供的受限网页样式，不执行来源不明的脚本。 */
function LocalExtensions({ items }: { items: BrowseItem[] }) {
  const { state, run } = useBrowser();
  const [opened, show] = useState("");
  return (
    <Group
      title="站点样式扩展"
      note="每个来源最多一个扩展。只应用内置样式，导出包声明的权限不授予。变更时关闭该站点，重新打开后生效。不支持安装 Chrome 扩展包。"
    >
      {!items.length && (
        <p>
          目前没有扩展。可从「从其他浏览器导入」选择包含 extensions 目录的文件。
        </p>
      )}
      {items.map((item) => {
        const { origin } = item;
        const cfg = state?.extensions[origin] ?? {
          enabled: false,
          mode: "阅读配色" as const,
        };
        return (
          <div key={origin}>
            <Option
              title={item.title}
              hint={
                (item.importedFrom ? item.importedFrom + " · " : "") +
                origin +
                " · 仅修改网页样式 · 原权限 " +
                (item.permissions.join("、") || "未声明")
              }
            >
              <button
                className="link"
                onClick={() => show(opened === origin ? "" : origin)}
              >
                扩展设置
              </button>
              <Toggle
                label={"启用" + item.title}
                on={cfg.enabled}
                change={(enabled) =>
                  void run({
                    action: "extension",
                    origin,
                    value: { ...cfg, enabled },
                  })
                }
              />
            </Option>
            {opened === origin && (
              <Option title="网页样式">
                <NativeSelect
                  aria-label="网页样式"
                  value={cfg.mode}
                  onChange={(e) =>
                    void run({
                      action: "extension",
                      origin,
                      value: {
                        ...cfg,
                        mode: e.target.value as typeof cfg.mode,
                      },
                    })
                  }
                >
                  {["阅读配色", "隐藏图片", "放大文字"].map((mode) => (
                    <option key={mode}>{mode}</option>
                  ))}
                </NativeSelect>
              </Option>
            )}
          </div>
        );
      })}
    </Group>
  );
}
const pages = [
  "智能体网站权限",
  "书签管理",
  "联系信息",
  "密码管理器",
  "扩展程序",
  "下载",
  "浏览历史",
  "网站设置",
  "从其他浏览器导入",
] as const;
type Page = (typeof pages)[number];

/** 标注只预览手选的图像，关闭设置后浏览器自动释放文件引用。 */
function CaptureSample() {
  const [url, show] = useState(""),
    [error, fail] = useState("");
  return (
    <>
      <label className="btn pref-file">
        预览标注截图
        <input
          type="file"
          aria-label="预览标注截图"
          accept=".png,.jpg,.jpeg,.webp"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            fail("");
            show("");
            if (
              !/^(?:image\/(?:png|jpeg|webp))$/.test(file.type) ||
              file.size > 2 * 1024 * 1024
            ) {
              fail("请选择 2 MB 以内的 PNG、JPEG 或 WebP。");
              return;
            }
            const reader = new FileReader();
            reader.onload = () => show(String(reader.result));
            reader.onerror = () => fail("图片读取失败。");
            reader.readAsDataURL(file);
          }}
        />
      </label>
      {url && (
        <figure>
          <img
            src={url}
            alt="标注选区预览"
            style={{ maxHeight: 180, maxWidth: "100%" }}
            onError={() => {
              show("");
              fail("图像无法解码。");
            }}
          />
          <figcaption>
            手选选区 · 不附加整页图像。{" "}
            <button className="link" onClick={() => show("")}>
              移除预览
            </button>
          </figcaption>
        </figure>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}

/** 细分页面共享同一次导入的预览，清除下载历史不会影响原始文件。 */
export function BrowserPreferences() {
  const { flag } = usePreset();
  const controls = useBrowserProfile(),
    { state, run, error } = controls;
  const live = state?.connected === true;
  const [page, open] = useState<Page>(),
    [preview, set] = useState<BrowseList>(noItems);
  const data = live ? state.records : preview;
  const [clear, ask] = useState(false),
    [notice, tell] = useState("");
  /** 返回设置列表后仍保留文件预览，不保留子页面表单。 */
  function back() {
    open(undefined);
    ask(false);
  }
  return (
    <BrowserContext.Provider value={controls}>
      <Group
        title="内置浏览器"
        note="须单独连接本机配置。重启应用后重新授权，旧版预设请重新选择。关闭内置浏览器会断开连接。"
      >
        <Flag title="启用内置浏览器" id="embedded" />
        <BrowserConnect />
        <Flag
          title="启用浏览插件"
          id="browserPlugin"
          disabled={!flag("embedded")}
        />
        <Flag title="显示完整网址" id="fullUrl" />
        <Pick
          title="标注时附上截图"
          id="attachment"
          hint={
            live
              ? "在网页工具栏中截取可见区或已加载的长页。预览、拖选后可复制或追加至独立新对话草稿，不自动发送。"
              : "预览仅显示手选图片。始终包含截图可能增加用量，整页内容需另行确认。"
          }
        />
        {!live && <CaptureSample />}
        <Flag
          title="全局隐私控制"
          id="globalPrivacy"
          hint="仅针对支持该信号的内置浏览器网站，不改变系统浏览器或连接器请求。"
        />
      </Group>
      <Group
        title="链接打开位置"
        note="连接后默认在内置浏览器打开。未连接时，跟随默认值的链接会交给系统浏览器，指定内置浏览器的链接须先连接。始终遵守可信域与仅复制策略。"
      >
        <Pick id="localLink" title="本地网址" hint="本机开发地址和回环地址。" />
        <Pick
          id="reviewLink"
          title="PR 和 MR 链接"
          hint="代码审查链接，原单仍需核对服务。"
        />
        <Pick
          id="pluginLink"
          title="插件支持的链接"
          hint="启用浏览插件后匹配 PNG、JPEG、GIF、WebP、TXT、Markdown 链接。"
        />
      </Group>
      <Group
        title="浏览器数据和权限"
        note={
          live
            ? "本机加密配置，不包含系统浏览器的数据。"
            : notice ||
              "可在各子页面核对范围。书签、历史和扩展只展示手动载入的预览。"
        }
      >
        {pages.map((p) => (
          <Option
            key={p}
            title={p}
            hint={
              p === "密码管理器"
                ? "暂缓接入"
                : p === "浏览历史"
                  ? data.历史记录.length + (live ? " 条记录" : " 条预览")
                  : undefined
            }
          >
            <button
              className="btn"
              aria-label={"打开" + p}
              onClick={() => open(p)}
            >
              管理
            </button>
          </Option>
        ))}
      </Group>
      {page && (
        <Sheet
          title={page}
          center
          close={back}
          back={back}
          foot={
            <button className="btn" onClick={back}>
              返回浏览器设置
            </button>
          }
        >
          {error && <p role="alert">{error}</p>}
          {live && controls.notice && <p role="status">{controls.notice}</p>}
          {page === "智能体网站权限" && <AgentWebsiteRules />}
          {page === "书签管理" && (
            <Group title="书签" scope={live ? undefined : "draft"}>
              {!data.书签.length && (
                <p>
                  {live
                    ? "暂无书签，可从浏览窗口收藏网页。"
                    : "暂无预览书签。请先选择浏览器导入文件。"}
                </p>
              )}
              {data.书签.map((r, i) => (
                <Option
                  key={i}
                  title={r.title}
                  hint={
                    (r.importedFrom ? r.importedFrom + " · " : "") +
                    (r.url ?? r.origin)
                  }
                >
                  {live && (
                    <button
                      className="btn"
                      onClick={() =>
                        void run({
                          action: "open",
                          url: r.url ?? r.origin,
                          agent: false,
                        })
                      }
                    >
                      打开
                    </button>
                  )}
                  <button
                    className="link"
                    onClick={() =>
                      live
                        ? void run({ action: "removeBookmark", item: r })
                        : set({
                            ...data,
                            书签: data.书签.filter((v) => r !== v),
                          })
                    }
                  >
                    {live ? "移除书签" : "移出预览"}
                  </button>
                </Option>
              ))}
            </Group>
          )}
          {page === "联系信息" && <ContactPreview />}
          {page === "密码管理器" && (
            <Option
              title="已保存密码"
              hint="暂缓接入。需要独立的凭据保护和身份确认。Orbit 不读取密码，也不复用业务认证。"
            >
              <button className="btn" disabled>
                管理密码
              </button>
            </Option>
          )}
          {page === "扩展程序" &&
            (live ? (
              <LocalExtensions items={data.扩展程序} />
            ) : (
              <BrowserExtensions items={data.扩展程序} />
            ))}
          {page === "下载" && (
            <>
              <Group
                title="下载位置"
                note={
                  live
                    ? "仅在同一来源下载。自动保存使用独立文件名，不覆盖原文件。"
                    : "仅保存询问偏好，不授予下载许可。"
                }
              >
                {live ? (
                  <BrowserDirectory />
                ) : (
                  <DirectoryChoice title="下载目录" purpose="downloads" />
                )}
                <Flag id="downloadPrompt" title="每次询问保存位置" />
              </Group>
              <Group title="下载历史" scope={live ? undefined : "draft"}>
                {data.下载记录.map((r, i) => (
                  <Option title={r.title} key={i}>
                    {r.origin}
                  </Option>
                ))}
                {!data.下载记录.length && (
                  <p>{live ? "暂无下载记录。" : "暂无下载记录预览。"}</p>
                )}
                <button className="btn" onClick={() => ask(true)}>
                  清除下载历史
                </button>
                {clear && (
                  <ScopeCheck
                    title="清除下载历史？"
                    close={() => ask(false)}
                    action={live ? "清空本机下载记录" : "清空本页记录"}
                    confirm={() => {
                      if (live) void run({ action: "clearDownloads" });
                      else set({ ...data, 下载记录: [] });
                      ask(false);
                    }}
                  >
                    仅清空 {data.下载记录.length} 条{live ? "下载记录" : "预览"}
                    ，不删除磁盘文件。
                  </ScopeCheck>
                )}
              </Group>
            </>
          )}
          {page === "浏览历史" && <History items={data.历史记录} />}
          {page === "网站设置" && <SiteSettings />}
          {page === "从其他浏览器导入" && (
            <BrowserImport
              save={(next, source, profile) => {
                if (live) {
                  void run({
                    action: "import",
                    records: next,
                    source,
                    profile,
                  }).then((result) => {
                    if (result) back();
                  });
                  return;
                }
                set(next);
                tell(
                  "已载入本页预览 · " +
                    categories.map((k) => k + " " + next[k].length).join(" · "),
                );
                back();
              }}
            />
          )}
        </Sheet>
      )}
    </BrowserContext.Provider>
  );
}
