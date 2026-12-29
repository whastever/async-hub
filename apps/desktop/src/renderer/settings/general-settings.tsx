import { useEffect, useState } from "react";
import { useConfetti } from "../shared/confetti";
import { ChevronRight } from "lucide-react";
import { Option, Sheet, Toggle } from "../shared/components";
import { usePagination } from "../shared/pagination";
import { PageLoading } from "../shared/loading";
import type { PreferenceProps } from "./desktop-preferences";
import type { default as LicenseList } from "virtual:orbit-notices";

/** 列表和正文独立显示。关闭详情恢复原筛选、页码和焦点，不加载页面外的文件。 */
function Licenses({ close }: { close: () => void }) {
  const [items, set] = useState<typeof LicenseList>();
  const [query, search] = useState("");
  const [selection, select] = useState<(typeof LicenseList)[number]>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    let live = true;
    import("virtual:orbit-notices").then(
      ({ default: rows }) => {
        if (live) set(rows);
      },
      () => {
        if (live) fail(true);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const term = query.trim().toLowerCase();
  const found = term
    ? (items
        ?.filter((row) =>
          [row.name, row.license, row.version].join(" ").toLowerCase().includes(term),
        )
        .sort(
          (a, b) => Number(b.name.toLowerCase() === term) - Number(a.name.toLowerCase() === term),
        ) ?? [])
    : (items ?? []);
  const page = usePagination(found.length, query);
  return (
    <Sheet title="开源许可证" close={close} center wide>
      <input
        className="input"
        type="search"
        autoFocus
        aria-label="搜索第三方声明"
        placeholder="搜索组件或许可证"
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      {failed ? (
        <p role="alert">许可声明加载失败，请关闭后重试。</p>
      ) : !items ? (
        <PageLoading variant="section" label="正在读取许可声明" />
      ) : (
        <p className="note" role="status">
          {found.length ? "共 " + found.length + " 条声明" : "未找到相关组件"}
        </p>
      )}
      {page.slice(found).map((row, index) => (
        <Option
          key={index}
          title={row.name}
          hint={[row.version, row.license].filter(Boolean).join(" · ")}
        >
          <button className="link" aria-label={"查看许可 " + row.name} onClick={() => select(row)}>
            查看 <ChevronRight size={14} />
          </button>
        </Option>
      ))}
      {page.bar}
      {selection && (
        <Sheet center wide title={selection.name} close={() => select(undefined)}>
          <p>
            {selection.version} · {selection.license}
          </p>
          <pre className="license-body">{selection.text || "此发行包未附许可正文。"}</pre>
        </Sheet>
      )}
    </Sheet>
  );
}

/** 预览和对话触发使用同一偏好，不自动播放。 */
function Confetti({ prefs, change }: PreferenceProps) {
  const { play, reduced, layer } = useConfetti(prefs);
  return (
    <Option
      title="彩纸效果"
      hint={
        reduced
          ? "已减少动态效果，暂停播放。"
          : "在对话中单独输入 /confetti 撒彩纸。仅在本机播放，不发送给模型。"
      }
    >
      <button className="btn" disabled={!play} onClick={play}>
        撒彩纸
      </button>
      <Toggle label="彩纸效果" on={!!prefs.confetti} change={(confetti) => change({ confetti })} />
      {layer}
    </Option>
  );
}

/** 编辑器偏好只控制操作小贴士和草稿编辑，始终保留发送范围与权限说明。 */
export function GeneralOptions({ prefs, change }: PreferenceProps) {
  const [licenses, show] = useState(false);
  return (
    <>
      <h3>编辑器</h3>
      <Option
        title="纯文本编辑模式"
        hint="保留 Markdown、链接和代码原文，关闭输入建议与自动格式调整。"
      >
        <Toggle
          label="纯文本编辑模式"
          on={!!prefs.plainText}
          change={(plainText) => change({ plainText })}
        />
      </Option>
      <Option title="编辑器提示" hint="在输入框显示快捷键及操作提示。">
        <Toggle
          label="编辑器提示"
          on={prefs.editorTips !== false}
          change={(editorTips) => change({ editorTips })}
        />
      </Option>
      <h3>其他</h3>
      <Option title="开源许可证" hint="查看第三方组件、版本和许可声明。">
        <button className="btn" onClick={() => show(true)}>
          查看声明
        </button>
      </Option>
      <Confetti {...{ prefs, change }} />
      {licenses && <Licenses close={() => show(false)} />}
    </>
  );
}
