import { useState, useEffect } from "react";
import type {
  BrowserLocation,
  BrowserNote,
  DemandAnnotation,
  DemandDocument,
  DemandReplies,
  DemandRequest,
  FolderProject,
} from "@orbit/protocol";
import { SourceBrowser } from "../development/source-browser";
import { Sheet } from "../shared/components";
import { reason } from "../connections/auth";
import "./demand-capture.css";

type Confirm = Extract<DemandRequest, { op: "demandDecide" }>;

/** 页面材料与用户输入分区展示，只使用文本节点和本机 PNG。 */
function Location({ value }: { value: BrowserLocation }) {
  const { rect: r, origin, page, captured, target } = value;
  return (
    <div className="dm-web-location">
      <b>{origin}</b> · {new Date(captured).toLocaleString()}
      <div>
        {page} · 中心距左 {Math.round((r.x + r.width / 2) * 100)}% · 距顶{" "}
        {Math.round((r.y + r.height / 2) * 100)}%
      </div>
      {target ? (
        <div>
          网页内容，仅供核对 · {target.role}{" "}
          <bdi>{target.text || "无短文本"}</bdi>
        </div>
      ) : (
        <div>未定位元素，按图核对</div>
      )}
      {target?.source ? (
        <div>
          页面标记待核对 · {target.source.file} 第 {target.source.line} 行
        </div>
      ) : (
        <div>没有可靠的源码映射</div>
      )}
    </div>
  );
}

/** 选择当前需求和节点后先向引擎预览，只按原卡片确认。变更目标或过期后必须重新核对。 */
export function WebDraft({
  note,
  close,
  say,
}: {
  note: BrowserNote;
  close: () => void;
  say: (text: string) => void;
}) {
  const [boards, list] = useState<DemandReplies["demandIndex"]>();
  const [doc, setDoc] = useState<DemandDocument>();
  const [canvas, choose] = useState(""),
    [node, pick] = useState("");
  const [actual, describe] = useState(note.note),
    [expected, expect] = useState(""),
    [where, locate] = useState("");
  const [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const [card, show] = useState<{ cmd: Confirm; lines: string[] }>();
  const location = note.location!;
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "demandIndex" }).then(
      (rows) => {
        if (live) list(rows);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (!canvas) return;
    let live = true;
    void window.hub.call({ op: "demandDocument", canvas }).then(
      (v) => {
        if (live) setDoc(v);
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [canvas]);
  /** 失败时保留用户输入；修订有变化则清空目标，禁止把旧批注交给重名节点。 */
  async function submit() {
    if (
      !doc ||
      busy ||
      !node ||
      !actual.trim() ||
      !expected.trim() ||
      !note.png
    )
      return;
    fail("");
    wait(true);
    try {
      if (card) {
        const reply = await window.hub.call(card.cmd);
        if (reply.status !== "已采纳") throw new Error("暂未保存，请重新核对");
        say(
          "网页批注已保存到「" +
            doc.nodes.find((n) => n.id === node)?.name +
            "」 · r" +
            reply.revision +
            "，可在文稿中回看。",
        );
        close();
        return;
      }
      const text = [
        "现象　" + actual.trim(),
        "期望　" + expected.trim(),
        where.trim() && "复现位置　" + where.trim(),
      ]
        .filter(Boolean)
        .join("\n");
      const input = {
        requestId: crypto.randomUUID(),
        canvas,
        revision: doc.revision,
        action: {
          kind: "批注" as const,
          at: doc.revision,
          node,
          text,
          category: "补充" as const,
          capture: { location, png: note.png },
        },
      };
      const result = await window.hub.call({ op: "demandPreview", ...input });
      show({
        cmd: {
          op: "demandDecide",
          ...input,
          ticket: result.ticket,
          accept: true,
        },
        lines: result.summary,
      });
    } catch (e) {
      fail(reason(e));
      show(undefined);
      choose("");
      setDoc(undefined);
      pick("");
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet
      title="关联网页标注"
      close={() => {
        if (!busy) close();
      }}
      dirty={!busy}
      wide
      foot={(cancel) => (
        <>
          <button
            className="btn"
            disabled={busy}
            onClick={() => (card ? show(undefined) : cancel())}
          >
            {card ? "返回编辑" : "取消"}
          </button>
          <button
            className="btn primary"
            disabled={
              busy ||
              !doc ||
              !node ||
              !actual.trim() ||
              !expected.trim() ||
              !note.png
            }
            onClick={() => void submit()}
          >
            {card ? "确认保存批注" : "预览批注"}
          </button>
        </>
      )}
    >
      <div className="dm-web-body">
        <section>
          <img
            alt="待核对的网页选区"
            src={"data:image/png;base64," + note.png}
          />
          <Location value={location} />
        </section>
        <section>
          {error && <div role="alert">{error}</div>}
          {card ? (
            <>
              <strong>{doc?.nodes[0].name}</strong>
              {card.lines.map((s, i) => (
                <div key={i}>{s}</div>
              ))}
            </>
          ) : (
            <>
              <label>
                已有需求
                <select
                  value={canvas}
                  disabled={busy}
                  onChange={(e) => {
                    choose(e.target.value);
                    setDoc(undefined);
                    pick("");
                    fail("");
                  }}
                >
                  <option value="">请选择需求</option>
                  {boards?.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.goal.slice(0, 80)} · r{b.revision} · {b.id.slice(0, 6)}
                    </option>
                  ))}
                </select>
              </label>
              {boards && !boards.length && (
                <div>还没有需求，请先在需求画布创建。</div>
              )}
              <label>
                需求节点
                <select
                  disabled={!doc || busy}
                  value={node}
                  onChange={(e) => pick(e.target.value)}
                >
                  <option value="">请选择节点</option>
                  {doc?.nodes.map((n, i) => (
                    <option key={n.id} value={n.id}>
                      {i + 1} · {n.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                现象
                <textarea
                  rows={3}
                  disabled={busy}
                  maxLength={1200}
                  value={actual}
                  onChange={(e) => describe(e.target.value)}
                />
              </label>
              <label>
                期望
                <textarea
                  rows={3}
                  placeholder="修复后应看到什么"
                  disabled={busy}
                  maxLength={1200}
                  value={expected}
                  onChange={(e) => expect(e.target.value)}
                />
              </label>
              <label>
                复现位置（可选）
                <input
                  maxLength={500}
                  placeholder="例如，订单列表第一行"
                  disabled={busy}
                  value={where}
                  onChange={(e) => locate(e.target.value)}
                />
              </label>
            </>
          )}
          <small>
            只在本机保存为补充批注。请核对选区和文字中的敏感信息。不会发送对话、修改源码或改变验收结果。
          </small>
        </section>
      </div>
    </Sheet>
  );
}

/** 手动展开时才读取一张图片，换修订或选择其他批注即作废旧请求。 */
function CaptureImage({
  doc,
  note,
}: {
  doc: DemandDocument;
  note: DemandAnnotation;
}) {
  const [png, load] = useState(""),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    void window.hub
      .call({
        op: "demandCapture",
        canvas: doc.id,
        revision: doc.revision,
        annotation: note.id,
      })
      .then(
        (r) => {
          if (live) load(r.png);
        },
        (e) => {
          if (live) fail(reason(e));
        },
      );
    return () => {
      live = false;
    };
  }, [doc.id, doc.revision, note.id]);
  return (
    <figure>
      {png ? (
        <img
          alt={"网页选区 r" + note.revision}
          src={"data:image/png;base64," + png}
        />
      ) : (
        error || "正在读取选区"
      )}
      <figcaption>
        r{note.revision} · {note.text}
      </figcaption>
    </figure>
  );
}

/** 只查询用户所选的单一目录，先验证标记与行内文字；用户再次点选后才把源码交给页面。 */
function SourceMatch({
  doc,
  note,
}: {
  doc: DemandDocument;
  note: DemandAnnotation;
}) {
  const [list, offer] = useState<FolderProject[]>(),
    [folder, choose] = useState("");
  const [match, set] = useState<DemandReplies["demandSourceMatch"]>();
  const [opened, openSource] = useState(false);
  const [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const source = note.web!.target!.source!;
  useEffect(() => {
    const stop = window.hub.listen((e) => {
      if (e.kind === "chat" && list?.some((p) => p.id === e.id)) {
        set(undefined);
        offer(undefined);
        choose("");
      }
    });
    return stop;
  }, [list]);
  /** 绑定和文件身份变化都要重新选择，不用页面文字猜测其他目录。 */
  async function check() {
    wait(true);
    fail("");
    set(undefined);
    try {
      if (!list) {
        offer(await window.hub.call({ op: "chatFolders" }));
        return;
      }
      const project = list.find((p) =>
        p.folders.some((f) => f.id === folder && f.available),
      );
      if (!project) throw new Error("请先选择一个可用目录");
      const current = await window.hub.call({
        op: "demandSourceMatch",
        canvas: doc.id,
        revision: doc.revision,
        annotation: note.id,
        projectId: project.id,
        folderId: folder,
      });
      set(current);
    } catch (e) {
      fail(reason(e));
    } finally {
      wait(false);
    }
  }
  const roots = list?.flatMap((p) =>
    p.folders
      .filter((f) => f.available)
      .map((f) => ({
        id: f.id,
        projectId: p.id,
        title: p.name + " · " + f.path,
      })),
  );
  return (
    <div className="dm-source-match">
      {!list ? (
        <button className="link" disabled={busy} onClick={() => void check()}>
          核对源码标记
        </button>
      ) : roots?.length ? (
        <>
          <label>
            绑定目录
            <select
              value={folder}
              disabled={busy}
              onChange={(e) => {
                set(undefined);
                choose(e.target.value);
                fail("");
              }}
            >
              <option value="">选择要核对的项目目录</option>
              {roots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.title}
                </option>
              ))}
            </select>
          </label>
          <button
            className="link"
            disabled={!folder || busy}
            onClick={() => void check()}
          >
            核对对应行
          </button>
        </>
      ) : (
        <small>没有可用的项目目录</small>
      )}
      {error && <div role="alert">{error}</div>}
      {match === null && (
        <small>无法核实当前文件或文字匹配，请手动查找。</small>
      )}
      {match && (
        <>
          <div>候选依据 · 本机开发页 {source.via} 与该行可见文字相符</div>
          <button
            className="link"
            disabled={busy}
            onClick={() => openSource(true)}
          >
            查看 {match.file} 第 {match.line} 行
          </button>
          {opened && roots?.some((x) => x.id === folder) && (
            <SourceBrowser
              origin={{
                projectId: roots.find((x) => x.id === folder)!.projectId,
              }}
              fixed={folder}
              point={{
                file: match.file,
                line: match.line,
                expected: match.version,
              }}
              close={() => openSource(false)}
            />
          )}
        </>
      )}
    </div>
  );
}

/** 历次截图按批注身份独立存放，只允许在同一节点、同一版本内对照。 */
export function WebEvidence({
  doc,
  note,
}: {
  doc: DemandDocument;
  note: DemandAnnotation;
}) {
  const [expanded, toggle] = useState(false),
    [compare, select] = useState("");
  const others = doc.annotations.filter(
    (n) => n.node === note.node && n.id !== note.id && n.web,
  );
  const pair = others.find((n) => n.id === compare);
  return (
    <div className="dm-web-evidence">
      <Location value={note.web!} />
      <button
        className="link"
        aria-expanded={expanded}
        onClick={() => toggle(!expanded)}
      >
        {expanded ? "收起网页选区" : "查看网页选区"}
      </button>
      {expanded && (
        <>
          {others.length > 0 && (
            <label>
              对照截图
              <select value={compare} onChange={(e) => select(e.target.value)}>
                <option value="">仅此截图</option>
                {others.map((n) => (
                  <option key={n.id} value={n.id}>
                    r{n.revision} · {n.text.slice(0, 50)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="dm-web-pair">
            <CaptureImage doc={doc} note={note} />
            {pair && <CaptureImage key={pair.id} doc={doc} note={pair} />}
          </div>
          {note.web?.target?.source && <SourceMatch doc={doc} note={note} />}
        </>
      )}
    </div>
  );
}
