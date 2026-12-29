import { SearchInput } from "../shared/search-input";
import { useEffect, useState } from "react";
import {
  archiveGroups,
  assetNames,
  jenkins,
  type ArchiveGroup,
  type ArchiveDetail,
  type ArchiveEntry,
  type PendingBuild,
  type Authentication,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { reason } from "../connections/auth";
import { fileSummary } from "../chat/composer/chat-attachments";
const { call } = window.hub;

/** 旧资料只按标题分页。内容作为纯文本或允许的嵌入位图展示，不渲染其中的外部链接。 */
export function ArchiveBrowser({ close }: { close: () => void }) {
  const [category, filter] = useState<ArchiveGroup>(),
    [query, search] = useState(""),
    [offset, page] = useState(0);
  const [data, load] = useState<{ count: number; rows: ArchiveEntry[] }>(),
    [detail, view] = useState<ArchiveDetail>(),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    const trigger = setTimeout(() => {
      void call({ op: "portableHistory", category, query, offset }).then(
        (x) => {
          if (live) {
            load(x);
            fail("");
          }
        },
        (e) => {
          if (live) fail(reason(e));
        },
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(trigger);
    };
  }, [category, query, offset]);
  const file = detail?.file;
  return (
    <Sheet
      title="换机只读资料"
      wide
      center
      close={close}
      foot={
        <>
          <span className="flex">
            {data?.count ?? 0} 条 · 第 {1 + offset / 30} 页
          </span>
          <button
            className="btn"
            disabled={!offset}
            onClick={() => page(offset - 30)}
          >
            上一页
          </button>
          <button
            className="btn"
            disabled={offset + 30 >= (data?.count ?? 0)}
            onClick={() => page(offset + 30)}
          >
            下一页
          </button>
        </>
      }
    >
      <div className="portable">
        <div className="line">
          <NativeSelect
            aria-label="资料类别"
            value={category ?? ""}
            onChange={(e) => {
              filter(archiveGroups.find((x) => x === e.target.value));
              page(0);
            }}
          >
            <option value="">全部类别</option>
            {archiveGroups.map((x) => (
              <option key={x} value={x}>
                {x === "drafts" ? "跟进备注" : assetNames[x]}
              </option>
            ))}
          </NativeSelect>
          <SearchInput
            aria-label="搜索资料标题"
            placeholder="按标题搜索"
            value={query}
            maxLength={160}
            onChange={(e) => {
              search(e.target.value);
              page(0);
            }}
          />
        </div>
        <p className="note">
          仅展示原环境保存的历史材料。状态、签收与跟进不代表当前进度，也不会恢复原先的发送或执行操作。
        </p>
        {error && <div className="warn">{error}</div>}
        {data?.rows.map((row) => (
          <button
            className="dev-row dev-click"
            key={row.id}
            onClick={() =>
              void call({ op: "portableRead", id: row.id }).then(view, (e) =>
                fail(reason(e)),
              )
            }
          >
            <span>
              <b>{row.title}</b>
              <small>
                {row.time
                  ? new Date(row.time).toLocaleString("zh-CN")
                  : "未记录时间"}
              </small>
            </span>
            查阅
          </button>
        ))}
        {data && !data.rows.length && <div>暂无符合条件的只读资料</div>}
      </div>
      {detail && (
        <Sheet title="资料详情" center wide close={() => view(undefined)}>
          <div className="portable">
            <h3>{detail.title}</h3>
            <pre>{detail.body}</pre>
            {file &&
              (file.type === "text" ? (
                <pre>{file.data}</pre>
              ) : file.type === "file" ? (
                <p>{fileSummary(file)} · 已保留文件副本，暂不支持预览</p>
              ) : (
                <img
                  alt={file.name}
                  src={"data:" + file.type + ";base64," + file.data}
                />
              ))}
          </div>
        </Sheet>
      )}
    </Sheet>
  );
}

/** 单独指定每个 Job 的目标，默认不沿用任何本机登录身份。 */
export function JobRebind({
  close,
  done,
}: {
  close: () => void;
  done: (message: string) => void;
}) {
  const [rows, load] = useState<PendingBuild[]>(),
    [auths, list] = useState<Authentication[]>([]),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const [choices, select] = useState<Record<string, string>>({}),
    [discard, ask] = useState("");
  useEffect(() => {
    void Promise.all([
      call({ op: "portableJobs" }),
      call({ op: "state" }),
    ]).then(
      ([items, s]) => {
        load(items);
        list(s.auths.filter((x) => x.s === jenkins));
      },
      (e) => fail(reason(e)),
    );
  }, []);
  /** 明确绑定或丢弃时只处理所选条目。 */
  async function apply(id: string, drop = false) {
    wait(true);
    fail("");
    try {
      if (drop) await call({ op: "portableDiscard", id });
      else await call({ op: "portableBind", id, authId: choices[id] });
      done(
        drop
          ? "已移除待绑定记录，原备份不变"
          : "已重新绑定。请在常用构建中编辑并保存预设参数。未提交构建。",
      );
    } catch (e) {
      fail(reason(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet
      title="待绑定的 Jenkins 项目"
      center
      wide
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="portable">
        <p className="note">
          在认证管理中先添加
          Jenkins。核对目录与账号后仅恢复收藏和预设草稿，请在常用构建中补齐参数再保存。
        </p>
        {error && <div className="warn">{error}</div>}
        {rows && !rows.length && <p>没有待绑定项目</p>}
        {rows?.map((row) => (
          <div key={row.id} className="portable-log">
            <b>
              {row.source} · {row.job.join("/")}
            </b>
            <p>
              {[
                row.favorite ? "收藏" : "",
                ...row.presets.map((p) => p.group + " / " + p.name),
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {discard === row.id ? (
              <div className="line">
                仅移除此待绑定记录？
                <button className="btn" onClick={() => ask("")}>
                  取消
                </button>
                <button
                  className="btn danger"
                  disabled={busy}
                  onClick={() => void apply(row.id, true)}
                >
                  确认移除
                </button>
              </div>
            ) : (
              <div className="line">
                <NativeSelect
                  aria-label="目标 Jenkins"
                  value={choices[row.id] ?? ""}
                  onChange={(e) =>
                    select({ ...choices, [row.id]: e.target.value })
                  }
                >
                  <option value="">选择目标 Jenkins</option>
                  {auths.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name} · {x.user} · {x.host}
                    </option>
                  ))}
                </NativeSelect>
                <button
                  className="btn primary"
                  disabled={busy || !choices[row.id]}
                  onClick={() => void apply(row.id)}
                >
                  确认绑定
                </button>
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => ask(row.id)}
                >
                  移除
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </Sheet>
  );
}
