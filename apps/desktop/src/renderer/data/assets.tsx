import { PageLoading } from "../shared/loading";
import { SearchInput } from "../shared/search-input";
import { useEffect, useState } from "react";
import {
  assetSize,
  assetNames,
  type AssetList,
} from "@orbit/protocol";
import { reason } from "../connections/auth";
import { Sheet } from "../shared/components";
/** 只在用户打开时读取清单。按版本检索引用，避免在设置首页全量绘制历史。 */
export function AssetViewer({ close }: { close: () => void }) {
  const [info, set] = useState<AssetList>(),
    [error, fail] = useState(""),
    [query, search] = useState(""),
    [count, more] = useState(60),
    [refresh, reload] = useState(0);
  useEffect(() => {
    let live = true;
    fail("");
    void window.hub.call({ op: "assetList" }).then(
      (data) => {
        if (live) set(data);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [refresh]);
  const refs =
    info?.refs.filter((x) =>
      [x.from, x.kind, x.to, x.status]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    ) ?? [];
  return (
    <Sheet
      title="本机资产清单"
      close={close}
      foot={
        <button className="btn" onClick={() => reload((n) => n + 1)}>
          刷新清单
        </button>
      }
    >
      {error ? (
        <div className="warn">{error}</div>
      ) : !info ? (
        <PageLoading label="正在统计本机资产" />
      ) : (
        <>
          <h3>可携带备份</h3>
          <p>
            {info.portable
              ? new Date(info.portable.time).toLocaleString("zh-CN") +
                " · " +
                assetSize(info.portable.bytes) +
                " · " +
                info.portable.categories.map((c) => assetNames[c]).join("、")
              : "尚无成功生成可携带备份的记录"}
          </p>
          <p className="note">
            同机迁移保护 ·{" "}
            {info.migration.unknown
              ? "无法确认全部文件"
              : info.migration.count +
                " 份 · " +
                assetSize(info.migration.bytes)}
            {info.migration.time &&
              " · 最近 " +
                new Date(info.migration.time).toLocaleString("zh-CN")}
            。可能含本机敏感数据，仅供原环境恢复。普通配置导出未记录下载完成时间。
          </p>
          <h3>资产与普通配置 JSON</h3>
          <p>
            按本机记录数量和存储字节估算，含历史修订，不含索引。凭据、临时授权和待发送动作不属于可迁移资产。
          </p>
          {info.rows.map((row) => (
            <div className="dev-row" key={row.name}>
              <span>
                <b>
                  {row.name} · {row.count}
                </b>
                <small>{row.note}</small>
              </span>
              <small>
                {assetSize(row.bytes)} · {row.light ? "包含配置" : "不包含"}
              </small>
            </div>
          ))}
          <h3>依赖与引用 · {refs.length}</h3>
          <p>旧版仍被引用时需保留。仅快照可用于回看，再次执行前要修复引用。</p>
          <SearchInput
            aria-label="搜索资产引用"
            placeholder="按名称、版本、缺失、旧版筛选"
            value={query}
            onChange={(e) => {
              search(e.target.value);
              more(60);
            }}
          />
          {refs.slice(0, count).map((r) => (
            <div className="dev-row" key={JSON.stringify(r)}>
              <span>
                <b>{r.from}</b>
                <small>
                  依赖{r.kind} · {r.to}
                </small>
              </span>
              <small>{r.status}</small>
            </div>
          ))}
          {!refs.length && <p>没有符合条件的引用</p>}
          {count < refs.length && (
            <button className="btn" onClick={() => more((n) => n + 60)}>
              显示更多引用
            </button>
          )}
        </>
      )}
    </Sheet>
  );
}
