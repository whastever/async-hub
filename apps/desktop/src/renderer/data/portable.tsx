import { Loading } from "../shared/loading";
import "./portable.css";
import { useEffect, useState } from "react";
import { Archive, FolderKey, HardDriveDownload, Unplug } from "lucide-react";
import {
  assetNames,
  assetSize,
  categories,
  type AssetList,
  type Category,
  type BackupStatus,
  type RestorePreview,
} from "@orbit/protocol";
import { reason } from "../connections/auth";
import { Badge, Sheet, Seg } from "../shared/components";
import { ArchiveBrowser, JobRebind } from "./portable-archive";
const { call } = window.hub;
type Flow = { close: () => void; done: (message: string) => void };
const periods = ["单次", "每天", "每周"] as const;
const hints: Record<Category, string> = {
  monitor: "未归档任务、地址。新机默认停用",
  work: "需求、资料链接及仓库名称，不复制目录",
  build: "收藏、分组和 Job，始终排除参数值",
  automation: "规则配置，不带外发或日志许可",
  people: "角色与历史版本，不含模型绑定",
  skills: "全部本地版本、技能说明与依赖",
  recipes: "子流程步骤和固定版本",
  plans: "目标、画布、验收条件、角色及技能快照",
  drafts: "含计划输入、草稿、简报与跟进备注",
  history: "检查、构建、画布、决定、分支与报告摘要",
  evidence: "执行记录、画布成果版本和验收引用",
  chat: "项目、会话和画布本机人工问答，恢复只读；不含本机指令、记忆或目录授权",
  files: "对话附件副本，独立选择；不恢复原目录授权，可能含敏感资料",
};
/** 统一显示本机时间，保持换机清单的时间和执行记录可对照。 */
function local(time: number) {
  return new Date(time).toLocaleString("zh-CN");
}
/** 展示出包前的依赖提示，不扩大用户勾选范围。 */
function missing(selected: Category[], info: AssetList) {
  const needed = new Set<Category>();
  if (selected.includes("automation")) {
    needed.add("monitor");
    needed.add("work");
  }
  if (selected.includes("people") || selected.includes("recipes"))
    needed.add("skills");
  if (selected.includes("plans")) {
    for (const r of info.refs.filter((x) => x.from.startsWith("计划 "))) {
      const c = (
        {
          智能体: "people",
          技能: "skills",
          子流程: "recipes",
          需求: "work",
          草稿: "drafts",
        } as const
      )[r.kind];
      needed.add(c);
    }
  }
  return [...needed]
    .filter(
      (c) =>
        !selected.includes(c) &&
        info.rows.some((x) => x.category === c && x.count),
    )
    .map((c) => assetNames[c]);
}
/** 仅本次表单持有明文口令。通过系统选择目录后，周期计划先成功生成一份再生效。 */
function NewBackup({ close, done }: Flow) {
  const [info, load] = useState<AssetList>(),
    [selected, select] = useState<Category[]>(categories.slice(0, 8)),
    [period, cycle] = useState(0);
  const [password, secret] = useState(""),
    [repeat, retype] = useState(""),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  useEffect(() => {
    void call({ op: "assetList" }).then(load, (e) => fail(reason(e)));
  }, []);
  const bytes =
    info?.rows
      .filter((x) => x.category && selected.includes(x.category))
      .reduce((n, x) => n + x.bytes, 0) ?? 0;
  const deps = info ? missing(selected, info) : [];
  const valid =
    !!info &&
    selected.length > 0 &&
    password.length >= 10 &&
    password.trim() &&
    password === repeat;
  /** 取消原生选取不丢弃当前选择。 */
  async function write() {
    if (!valid || busy) return;
    wait(true);
    fail("");
    try {
      const value = await call({
        op: "portableWrite",
        selected,
        password,
        period: periods[period],
      });
      if (value)
        done(
          "已写入 " +
            value.name +
            " · " +
            assetSize(value.bytes) +
            (period ? "，周期计划已生效" : ""),
        );
    } catch (e) {
      fail(reason(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet
      center
      wide
      title="新建加密备份"
      dirty={!!(password || repeat)}
      close={() => {
        if (!busy) close();
      }}
      foot={
        <>
          <span className="flex">
            {selected.length} 类 · 本机约 {assetSize(bytes)}
          </span>
          <button
            className="btn primary"
            disabled={!valid || busy}
            onClick={write}
          >
            {busy ? <Loading>正在保护资料…</Loading> : "选择目录并备份"}
          </button>
        </>
      }
    >
      <div className="portable">
        <div className="between">
          <h3>备份频率</h3>
          <Seg list={[...periods]} v={period} set={cycle} />
        </div>
        <p className="note">
          {period
            ? "立即创建首份，替换原周期计划。系统凭据保护口令和目录，按首次成功时间间隔 " +
              (period === 1 ? "24 小时" : "7 天") +
              " 执行。全局暂停时等待恢复。"
            : "单次备份不保存口令，已有周期计划保持不变。"}
          不会自动删除旧文件。
        </p>
        <h3>选择内容</h3>
        <p className="note">
          容量按本机原记录估算。每包最多 64
          MiB，包含内部地址和配置文字，请单独保管口令。草稿和历史资料需主动选择。
        </p>
        <div className="portable-grid">
          {categories.map((c) => {
            const rows = info?.rows.filter((x) => x.category === c) ?? [];
            return (
              <label key={c}>
                <input
                  type="checkbox"
                  aria-label={assetNames[c]}
                  disabled={busy}
                  checked={selected.includes(c)}
                  onChange={(e) =>
                    select(
                      e.target.checked
                        ? [...selected, c]
                        : selected.filter((x) => x !== c),
                    )
                  }
                />
                <span>
                  <b>{assetNames[c]}</b>{" "}
                  <small>
                    {info
                      ? assetSize(rows.reduce((n, x) => n + x.bytes, 0))
                      : "…"}
                  </small>
                  <small>{hints[c]}</small>
                </span>
              </label>
            );
          })}
        </div>
        {!!deps.length && (
          <div className="warn">
            可能还需要{deps.join("、")}
            。缺少依赖的计划、角色或规则会跳过，按需勾选或先核对资产清单。
          </div>
        )}
        <h3>设置口令</h3>
        <div className="portable-pair">
          <label>
            备份口令
            <input
              type="password"
              autoComplete="new-password"
              maxLength={256}
              disabled={busy}
              value={password}
              placeholder="10 至 256 个字符"
              onChange={(e) => secret(e.target.value)}
            />
          </label>
          <label>
            确认口令
            <input
              type="password"
              autoComplete="new-password"
              maxLength={256}
              disabled={busy}
              value={repeat}
              onChange={(e) => retype(e.target.value)}
            />
          </label>
        </div>
        <p className="note">
          口令无法找回。任何人拿到备份和口令都能读取所选资料。
        </p>
        {repeat && repeat !== password && (
          <p className="warn">两次口令不一致</p>
        )}
        {error && (
          <div role="alert" className="warn">
            {error}
          </div>
        )}
      </div>
    </Sheet>
  );
}

/** 先选择一个可信来源，通过临时库演练后再人工确认批量应用。 */
function ImportBackup({ close, done }: Flow) {
  const [password, secret] = useState(""),
    [preview, review] = useState<RestorePreview>(),
    [busy, wait] = useState(false),
    [error, fail] = useState(""),
    [ack, accept] = useState(false),
    [limit, more] = useState(60),
    [filter, choose] = useState(0);
  const actions = ["全部", "新增", "待绑定", "只读", "跳过"];
  const lines =
    preview?.lines.filter((x) => !filter || x.action === actions[filter]) ?? [];
  useEffect(
    () => () => {
      if (preview)
        void call({ op: "portableCancel", ticket: preview.ticket }).catch(
          () => {},
        );
    },
    [preview],
  );
  /** 错误和取消保持原库，只有应用阶段可能改动本机。 */
  async function submit() {
    if (busy) return;
    wait(true);
    fail("");
    try {
      if (!preview) {
        const result = await call({ op: "portableInspect", password });
        if (result) {
          review(result);
          secret("");
        }
      } else if (ack) {
        const result = await call({
          op: "portableApply",
          ticket: preview.ticket,
        });
        done(
          "已恢复 " +
            preview.imported +
            " 项，跳过 " +
            preview.skipped +
            " 项。任务与规则停用，原签收仅供查阅。" +
            (result.protectedAt
              ? "本机保护副本时间 " + local(result.protectedAt)
              : ""),
        );
      }
    } catch (e) {
      fail(reason(e));
      review(undefined);
      accept(false);
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet
      center
      wide
      title="恢复演练"
      close={() => {
        if (!busy) close();
      }}
      foot={
        <>
          <button className="btn" disabled={busy} onClick={close}>
            {preview ? "取消恢复" : "取消"}
          </button>
          <span className="flex" />
          <button
            className="btn primary"
            disabled={
              busy ||
              (preview ? !ack || !preview.imported : password.length < 10)
            }
            onClick={submit}
          >
            {busy ? <Loading>处理中…</Loading> : preview ? "保护本机并应用" : "选择文件并演练"}
          </button>
        </>
      }
    >
      <div className="portable">
        {preview ? (
          <>
            <span className="positive">临时库演练通过 · 尚未写入本机</span>
            <h3>
              新增 {preview.imported} 项 · 跳过 {preview.skipped} 项
            </h3>
            <p>
              Orbit {preview.app} · 数据库 v{preview.database} ·{" "}
              {local(preview.time)}
            </p>
            <p className="note">
              {preview.selected.map((c) => assetNames[c]).join("、")}
              。本次预览至 {local(preview.expires)} 有效。换机后的对话正文与附件仅供查阅，须本人重新建项目和绑定源文件夹；原机指令、记忆、权限不会自动迁移。
            </p>
            <Seg
              list={actions}
              v={filter}
              set={(i) => {
                choose(i);
                more(60);
              }}
            />
            <div>
              {lines.slice(0, limit).map((x, i) => (
                <div className="dev-row" key={i}>
                  <span>
                    <b>{x.label}</b> · {assetNames[x.category]}
                    <small>{x.detail}</small>
                  </span>
                  <Badge tone={x.action === "跳过" ? "orange" : "green"}>
                    {x.action} × {x.count}
                  </Badge>
                </div>
              ))}
              {!lines.length && <p className="note">没有符合条件的项目</p>}
              {lines.length > limit && (
                <button className="btn" onClick={() => more(limit + 60)}>
                  查看更多
                </button>
              )}
            </div>
            {preview.imported > 0 && (
              <label className="portable-ack">
                <input
                  type="checkbox"
                  checked={ack}
                  onChange={(e) => accept(e.target.checked)}
                />
                已核对范围和来源，保留同名项并跳过缺失依赖。任务与规则默认停用，原全局通知设置保持不变。
              </label>
            )}
          </>
        ) : (
          <>
            <p>
              请仅使用可信的 .orbit
              文件。先核验口令、完整性和版本，再在临时库检查重名和引用。取消演练不影响当前数据。
            </p>
            <label>
              恢复口令
              <input
                type="password"
                autoComplete="off"
                maxLength={256}
                value={password}
                disabled={busy}
                onChange={(e) => secret(e.target.value)}
              />
            </label>
            <p className="note">
              应用前自动留存本机数据库保护副本。不会恢复凭据、自动提交构建、发消息或调用模型。
            </p>
          </>
        )}
        {error && (
          <div className="warn" role="alert">
            {error}
          </div>
        )}
      </div>
    </Sheet>
  );
}

/** 统一显示备份记录、当前计划、换机资料和需要用户重新绑定的 Job。 */
export function TransferCenter({ close }: { close: () => void }) {
  const [info, set] = useState<BackupStatus>(),
    [page, show] = useState<"save" | "restore" | "jobs" | "archive">(),
    [msg, note] = useState(""),
    [error, fail] = useState(""),
    [key, reload] = useState(0),
    [stop, ask] = useState(false);
  useEffect(() => {
    let live = true;
    void call({ op: "portableStatus" }).then(
      (x) => {
        if (live) set(x);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [key]);
  /** 结束子流程后刷新最近清单。 */
  function done(text: string) {
    show(undefined);
    ask(false);
    note(text);
    fail("");
    reload((k) => k + 1);
  }
  const child = { close: () => show(undefined), done };
  const schedule = info?.schedule;
  return (
    <Sheet
      title="备份与恢复"
      wide
      center
      close={close}
      foot={
        <button className="btn" onClick={() => reload((k) => k + 1)}>
          刷新记录
        </button>
      }
    >
      <div className="portable">
        <div className="portable-actions">
          <button className="btn primary" onClick={() => show("save")}>
            <HardDriveDownload size={15} />
            新建加密备份
          </button>
          <button className="btn" onClick={() => show("restore")}>
            <FolderKey size={15} />
            恢复演练
          </button>
          <button className="btn" onClick={() => show("jobs")}>
            <Unplug size={15} />
            待绑定 {info?.pending ?? 0}
          </button>
          <button className="btn" onClick={() => show("archive")}>
            <Archive size={15} />
            只读资料 {info?.archived ?? 0}
          </button>
        </div>
        {msg && (
          <div role="status" className="portable-success">
            {msg}
          </div>
        )}
        {error && <div className="warn">{error}</div>}
        {info?.running && <p><Loading>备份或恢复正在进行，请稍后刷新。</Loading></p>}
        <h3>周期计划</h3>
        {schedule ? (
          <>
            <p>
              {schedule.period} · {schedule.directory} · 下次{" "}
              {local(schedule.next)}
            </p>
            <p className="note">
              {schedule.selected.map((c) => assetNames[c]).join("、")}
            </p>
            {schedule.error && <p className="warn">{schedule.error}</p>}
            <div className="line">
              {stop ? (
                <>
                  <span>停止并移除本机保存的周期口令？</span>
                  <button className="btn" onClick={() => ask(false)}>
                    取消
                  </button>
                  <button
                    className="btn danger"
                    onClick={() =>
                      void call({ op: "portableStop" }).then(
                        () => done("已停止，旧文件保留"),
                        (e) => fail(reason(e)),
                      )
                    }
                  >
                    确认停止
                  </button>
                </>
              ) : (
                <button className="btn" onClick={() => ask(true)}>
                  停止周期备份
                </button>
              )}
            </div>
          </>
        ) : (
          <p className="note">
            尚未设置。在新建备份里选每天或每周，运行期间可自动写入，休眠或退出后最多补一次。
          </p>
        )}
        <h3>最近成功记录</h3>
        <p className="note">
          仅记录最近 30
          份成功写入的文件。文件移动或删除后，记录仍保留。凭据、授权与待执行操作始终不进入换机包。
        </p>
        {info && !info.receipts.length && <p>暂无备份</p>}
        {info?.receipts.map((x) => (
          <details className="portable-log" key={x.name}>
            <summary>
              {local(x.time)} · Orbit {x.app} · {assetSize(x.bytes)} ·{" "}
              {x.categories.length} 类
            </summary>
            <p>{x.name}</p>
            <small>{x.categories.map((c) => assetNames[c]).join("、")}</small>
          </details>
        ))}
      </div>
      {page === "save" && <NewBackup {...child} />}
      {page === "restore" && <ImportBackup {...child} />}
      {page === "jobs" && <JobRebind {...child} />}
      {page === "archive" && <ArchiveBrowser close={child.close} />}
    </Sheet>
  );
}
