import { HostControls } from "./host-controls";
import { HookSources } from "./hook-sources";
import { ImportedReviews } from "./import-destinations";
import { useEffect, useRef, useState } from "react";
import type { Prefs } from "../../../../packages/protocol/src";
import {
  reviewHooks,
  hookChanges,
  localHandlers,
  type HookReport,
} from "./hook-report";
import { NativeSelect, Option } from "./components";

/** 先展示本机运行行为，可临时补充用户选定的 hooks.json。切页或清空即释放结果。 */
export function HookDetails({ prefs }: { prefs: Prefs }) {
  const [host, switchHost] = useState("local"),
    [accounts, fill] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "state" }).then(
      (v) => {
        if (live)
          fill(
            (v.codexAccounts ?? []).filter(
              (a) => a.source === "managed" && a.status === "已登录",
            ),
          );
      },
      () => {
        if (live) fill([]);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const [reports, show] = useState<HookReport[]>([]);
  const [prior, remember] = useState<HookReport[]>([]);
  const [changed, diff] = useState(new Map<string, string[]>());
  const [revision, bump] = useState(0);
  const [files, select] = useState<File[]>([]);
  // 仅比较本页相邻两次选择，不保留原始配置文本。
  const digests = useRef(new Map<string, string>());
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  /** 限制来源大小与数量，解析失败按来源列出，绝不回显文件正文。 */
  async function load(files: File[]) {
    if (!files.length) return;
    if (files.length > 12) return fail("每次最多检查 12 个配置文件。");
    wait(true);
    fail("");
    try {
      const selected = await Promise.all(
        files.map(async (file) => {
          const name = file.name;
          if (
            (!name.toLowerCase().endsWith(".json") &&
              name.toLowerCase() !== "config.toml") ||
            file.size > 512 * 1024
          )
            return {
              name,
              error: "请选择不超过 512 KB 的 JSON 文件或 config.toml。",
            };
          try {
            return { name, text: await file.text() };
          } catch {
            return { name, error: "文件读取失败，请确认文件仍可访问。" };
          }
        }),
      );
      const next = await reviewHooks(selected);
      diff(hookChanges({ reports, signatures: digests.current }, next));
      digests.current = next.signatures;
      remember(reports);
      show(next.reports);
      select(files);
      bump((n) => n + 1);
    } catch {
      fail("无法完成检查，请核对文件结构。");
    } finally {
      wait(false);
    }
  }
  return (
    <section className="pref-section" aria-label="钩子详情与诊断">
      <h3>钩子详情与诊断</h3>
      <Option title="钩子主机" hint="仅在点击读取后查询所选登录目录。">
        <NativeSelect
          value={host}
          aria-label="钩子主机"
          onChange={(e) => switchHost(e.target.value)}
        >
          <option value="local">本地主机</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </NativeSelect>
      </Option>
      {host === "local" && <ImportedReviews category="钩子" />}
      <HostControls key={host} hooks host={host} />
      <p className="note">
        可额外选择 hooks.json 或
        config.toml，只在本页检查声明。不会执行、授信或导入配置。
      </p>
      <div className="pref-toolbar">
        <input
          type="file"
          ref={picker}
          hidden
          multiple
          accept=".json,.toml"
          aria-label="选择钩子配置"
          onChange={(e) => {
            void load(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <button
          className="btn"
          disabled={busy}
          onClick={() => picker.current?.click()}
        >
          {busy ? "正在检查…" : "检查配置文件"}
        </button>
        {!!reports.length && (
          <button
            className="link"
            disabled={busy}
            onClick={() => {
              show([]);
              remember([]);
              select([]);
              diff(new Map());
              digests.current.clear();
              bump((n) => n + 1);
            }}
          >
            清除检查结果
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <HookSources
        key={revision}
        revision={revision}
        busy={busy}
        refresh={() => void load(files)}
        {...{ reports, prior, changed }}
      />
      {[localHandlers(prefs), ...reports].map((report) => (
        <details key={report.source} className="pref-disclosure">
          <summary>
            {report.source} · {report.handlers.length} 个处理程序 ·{" "}
            {report.issues.length} 个问题
          </summary>
          {report.issues.map((line, i) => (
            <p key={i} className="danger">
              {line}
            </p>
          ))}
          {!report.handlers.length && (
            <p className="note">未发现可展示的处理程序。</p>
          )}
          {report.handlers.map(
            ({ event, handler, matcher, timeout }, index) => (
              <Option
                key={index}
                title={event + " · " + handler}
                hint={"匹配条件 · " + matcher}
              >
                超时 · {timeout}
              </Option>
            ),
          )}
        </details>
      ))}
    </section>
  );
}
