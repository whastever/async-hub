import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { orbitText } from "./snapshot-text";
import { playTone } from "../voice/sound-settings";
import { Undo2 } from "lucide-react";
import {
  attachmentIssue,
  redact,
  shortcutDefaults,
  type Prefs,
  type ChatReplies,
} from "@orbit/protocol";
import { NativeSelect, Option, Sheet, Toggle } from "../../shared/components";
import { keyLabel, type PreferenceProps } from "../desktop-preferences";
import { readAttachment } from "../../chat/composer/chat-attachments";
import { conversationDraftKey } from "../../chat/project/chat-access-mode";
import type { ChatSession } from "../../chat/chat";
import { PageLoading } from "../../shared/loading";

const { call } = window.hub;
type Point = { x: number; y: number };
type Mask = { from: Point; to: Point };
type Destination = { key: string; label: string; local?: boolean };
type Frame = {
  image: HTMLImageElement;
  requested?: string;
  partner?: boolean;
  preferPartner?: boolean;
  contents?: ReturnType<typeof orbitText>;
  count: number;
  current?: Destination;
  newChat: Destination;
  stamp: string;
};

/** 范围始终为主窗口的可见页面，默认不开启且不采集其他应用或页面之外的文本。 */
export function SnapshotSettings({ prefs, change }: PreferenceProps) {
  return (
    <>
      <Option
        title="把当前 Orbit 页面附到对话"
        hint="使用顶栏相机或快捷键。截图仅在本机预览，加入草稿后需手动发送。"
      >
        <Toggle
          label="启用应用快照"
          on={!!prefs.snapshotEnabled}
          change={(snapshotEnabled) => change({ snapshotEnabled })}
        />
      </Option>
      <Option title="默认草稿" hint="当前会话不可用或已归档时使用独立新对话。已有草稿内容会保留。">
        <NativeSelect
          aria-label="快照默认草稿"
          disabled={!prefs.snapshotEnabled}
          value={prefs.snapshotTarget ?? "current"}
          onChange={(e) => change({ snapshotTarget: e.target.value as Prefs["snapshotTarget"] })}
        >
          <option value="current">当前对话</option>
          <option value="new">独立新对话</option>
        </NativeSelect>
      </Option>
      <Option title="截取提示音" hint="仅在快照成功加入草稿后播放。">
        <Toggle
          label="截取提示音"
          on={!!prefs.snapshotSound}
          change={(snapshotSound) => change({ snapshotSound })}
        />
      </Option>
      <Option title="截取快捷键" hint="可以在「键盘快捷键」修改，仅在 Orbit 窗口内有效。">
        <kbd>{keyLabel(prefs.bindings?.snapshot ?? shortcutDefaults.snapshot)}</kbd>
      </Option>
      <section className="pref-section">
        <h3>发送前检查</h3>
        <p className="note">
          只截取 Orbit
          当前可见区域，弹窗打开时不可用。自动隐藏密码输入框和识别到的敏感字段，仍请手动遮盖截图里的姓名、路径、账号与业务数据。
        </p>
        <p className="note">
          关闭预览不会保存图片。发送后按普通图片附件处理，模型可看到未遮盖的部分。
        </p>
      </section>
    </>
  );
}

/** 先在原页面隐藏明显的敏感内容，截图后恢复样式。只检查当前可见节点，不收集或传递文字。 */
function protect() {
  const hidden = new Set<HTMLElement>();
  /** 仅统计与当前视口相交的敏感元素。 */
  const bounds = (el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    return rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
  };
  for (const el of document.querySelectorAll<HTMLElement>("input,textarea,[data-private]")) {
    if (!bounds(el)) continue;
    const value =
      el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : "";
    if (
      el.matches('input[type="password"],[autocomplete*="password"],[data-private]') ||
      redact(value) !== value
    )
      hidden.add(el);
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode,
      el = node.parentElement,
      v = node.nodeValue;
    if (el && v && redact(v) !== v && bounds(el)) hidden.add(el);
  }
  for (const el of hidden) el.classList.add("snapshot-private");
  document.documentElement.classList.add("snapshot-pending");
  return {
    count: hidden.size,
    restore() {
      document.documentElement.classList.remove("snapshot-pending");
      for (const el of hidden) el.classList.remove("snapshot-private");
    },
  };
}

/** 用索引确定当前归属。移动、删除和归档后不沿用原草稿键。 */
function destination(session: ChatSession, list: ChatReplies["chatList"]): Destination | undefined {
  if (session.archive || session.projectView) return;
  if (session.active) {
    const t = list.threads.find((t) => t.id === session.active && !t.archived);
    if (t)
      return {
        key: conversationDraftKey(t.id, t.projectId),
        label: t.title,
        local: t.choice?.protocol === "codex",
      };
  } else if (session.project) {
    const project = list.projects.find((p) => p.id === session.project);
    if (project) return { key: "new:" + project.id, label: project.name + " · 新对话" };
  }
}

/** 截取结束只保留当前预览的内存位图。导航、关闭或禁用立即取消待处理结果。 */
export function useAppSnapshot(
  prefs: Prefs,
  session: ChatSession,
  stamp: string,
  openDraft: (independent: boolean) => void,
  alert: (message: string) => void,
) {
  const [frame, show] = useState<Frame>();
  const busy = useRef(false),
    generation = useRef(0);
  useEffect(() => {
    generation.current++;
    show(undefined);
    return () => {
      generation.current++;
    };
  }, [stamp, prefs.snapshotEnabled]);
  /** 等待页面绘制遮盖后才调用原生截图，IPC 不接收页面指定的其他窗口或路径。 */
  async function capture(requested?: string) {
    if (!prefs.snapshotEnabled || busy.current || frame || document.querySelector("dialog[open]"))
      return;
    busy.current = true;
    const token = generation.current;
    try {
      const cover = protect();
      const image = new Image();
      const options = prefs.appliedPreferences;
      let contents: Frame["contents"];
      try {
        if (options?.includeText) contents = orbitText(!!options.offscreenText);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        if (token !== generation.current || document.querySelector("dialog[open]")) return;
        image.src = await call({ op: "captureOrbit" });
      } finally {
        cover.restore();
      }
      const [, list] = await Promise.all([image.decode(), call({ op: "chatList" })]);
      if (token !== generation.current || document.querySelector("dialog[open]")) return;
      const current = destination(session, list);
      const partner = !!prefs.miniPet && prefs.miniPet !== "none";
      const preferPartner =
        partner &&
        (requested === "发送到智能伙伴" ||
          ((!requested || requested === "系统级捕获快捷键") &&
            !!options?.miniFirst &&
            (await call({ op: "miniWindow", action: "status" }))));
      if (token !== generation.current) return;
      show({
        image,
        partner,
        preferPartner,
        requested,
        contents,
        count: cover.count,
        current,
        newChat: { key: "new:", label: "独立新对话" },
        stamp,
      });
    } catch (e) {
      if (token === generation.current) alert(e instanceof Error ? e.message : "截取失败");
    } finally {
      busy.current = false;
    }
  }
  const preview =
    prefs.snapshotEnabled && frame?.stamp === stamp ? (
      <Preview
        frame={frame}
        close={() => show(undefined)}
        sound={!!prefs.snapshotSound}
        preferNew={
          frame.requested === "发送到新聊天" ||
          (frame.requested !== "发送到当前聊天" &&
            prefs.appliedPreferences?.snapshotMode !== "自动" &&
            prefs.snapshotTarget === "new")
        }
        session={session}
        openDraft={openDraft}
      />
    ) : null;
  return { capture: prefs.snapshotEnabled ? capture : undefined, preview };
}

/** 页面缩放和高分屏都以画布实际像素计算拖选，向外取整以免边缘漏出原文。 */
function pixel(e: PointerEvent<HTMLCanvasElement>): Point {
  const node = e.currentTarget,
    r = node.getBoundingClientRect();
  return {
    x: Math.min(node.width, Math.max(0, ((e.clientX - r.left) * node.width) / r.width)),
    y: Math.min(node.height, Math.max(0, ((e.clientY - r.top) * node.height) / r.height)),
  };
}

/** 只在最终画布上做不透明覆盖，提交时重新编码，原图与遮罩位置都不会进入附件。 */
function paint(node: HTMLCanvasElement, image: HTMLImageElement, masks: Mask[]) {
  const ctx = node.getContext("2d", { alpha: false });
  if (!ctx) throw Error("无法绘制图片");
  ctx.drawImage(image, 0, 0, node.width, node.height);
  ctx.fillStyle = "#101827";
  for (const { from, to } of masks) {
    const left = Math.floor(Math.min(from.x, to.x)),
      top = Math.floor(Math.min(from.y, to.y));
    ctx.fillRect(
      left,
      top,
      Math.ceil(Math.max(from.x, to.x)) - left,
      Math.ceil(Math.max(from.y, to.y)) - top,
    );
  }
}

/** 只传入不可逆遮盖后的重新编码图片，默认保留 PNG 小字清晰度。 */
async function encodeImage(node: HTMLCanvasElement) {
  const encode = (type: string) =>
    new Promise<Blob>((ok, fail) =>
      node.toBlob((b) => (b ? ok(b) : fail(Error("无法生成附件"))), type, 0.91),
    );
  const png = await encode("image/png");
  const blob = png.size > 3500000 ? await encode("image/jpeg") : png;
  const name = "Orbit-" + Date.now() + (blob.type === "image/png" ? ".png" : ".jpg");
  return readAttachment(new File([blob], name, { type: blob.type }), false);
}

/** 选定接收草稿后复查归属和体积。忙碌或提交中的对话不能被覆盖。 */
function Preview({
  frame,
  session,
  preferNew,
  sound,
  close,
  openDraft,
}: {
  frame: Frame;
  session: ChatSession;
  preferNew: boolean;
  sound: boolean;
  close: () => void;
  openDraft: (independent: boolean) => void;
}) {
  const { image, current, newChat } = frame;
  const pet = { ...newChat, key: "partner", label: "伙伴 · 独立新对话" };
  const [target, pick] = useState(
    frame.preferPartner ? pet : !preferNew && current ? current : newChat,
  );
  const [content, setContent] = useState(frame.contents);
  const [chosen, choose] = useState({ visible: false, offscreen: false });
  const ref = useRef<HTMLCanvasElement>(null),
    live = useRef(false);
  const [masks, cover] = useState<Mask[]>([]),
    [drag, move] = useState<Mask>(),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const width = Math.min(
    1920,
    image.naturalWidth,
    Math.round((1440 * image.naturalWidth) / image.naturalHeight),
  );
  const height = Math.round((width * image.naturalHeight) / image.naturalWidth);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (ref.current) paint(ref.current, image, drag ? [...masks, drag] : masks);
  }, [drag, image, masks]);
  /** 写入前再次确认目标，关闭弹窗后放弃任何仍在编码的图片。 */
  async function attach() {
    const node = ref.current;
    if (!node || busy || drag) return;
    wait(true);
    fail("");
    try {
      paint(node, image, masks);
      const file = await encodeImage(node);
      if (
        target === current &&
        destination(session, await call({ op: "chatList" }))?.key !== target.key
      )
        throw Error("会话归属已变化，请重新截取");
      if (!live.current) return;
      const partner = target.key === "partner";
      const key = partner ? newChat.key : target.key;
      const draft = session.drafts.get(key) ?? { text: "", files: [] };
      const files = [...draft.files, file];
      const issue = attachmentIssue(
        files,
        draft.choice ? draft.choice.protocol === "codex" : !!target.local,
      );
      if (issue) throw Error(issue);
      const reveal = session.revealDraft;
      const text = [
        draft.text,
        chosen.visible && content?.visible,
        chosen.offscreen && content?.offscreen,
      ]
        .filter(Boolean)
        .join("\n\n");
      if (text.length > 100000) throw Error("超过草稿字数限制，请减少附加文本。");
      if (reveal && !reveal(key)) throw Error("草稿正在使用，请稍后重试");
      session.drafts.set(key, { ...draft, files, text });
      if (partner) {
        const offered = await call({ op: "miniWindow", action: "snapshotReady" }).catch(
          () => false,
        );
        if (!offered && !reveal) openDraft(true);
      }
      if (sound) playTone("click");
      close();
      if (!reveal && !partner) openDraft(target === newChat);
    } catch (e) {
      if (live.current) fail((e as Error).message);
    } finally {
      if (live.current) wait(false);
    }
  }
  return (
    <Sheet
      center
      wide
      title="预览应用快照"
      close={close}
      foot={
        <>
          <button className="btn" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="btn primary" disabled={!!drag || busy} onClick={() => void attach()}>
            加入对话草稿
          </button>
        </>
      }
    >
      <div className="pref-toolbar">
        <NativeSelect
          aria-label="快照加入目标"
          value={target.key}
          disabled={busy}
          onChange={(e) =>
            pick(
              current && e.target.value === current.key
                ? current
                : e.target.value === pet.key
                  ? pet
                  : newChat,
            )
          }
        >
          {current && <option value={current.key}>当前 · {current.label}</option>}
          <option value={newChat.key}>独立新对话</option>
          {frame.partner && <option value={pet.key}>{pet.label}</option>}
        </NativeSelect>
        <button
          className="btn"
          disabled={busy || !masks.length}
          onClick={() => cover(masks.slice(0, -1))}
        >
          <Undo2 size={14} />
          撤销遮盖
        </button>
      </div>
      <p className="note">
        拖动框选要遮盖的区域，可重复操作。自动隐藏 {frame.count} 处，手动遮盖 {masks.length}{" "}
        处。请检查敏感内容。
      </p>
      <div className="snapshot-stage">
        <canvas
          ref={ref}
          aria-label="快照遮盖区"
          width={width}
          height={height}
          onPointerDown={(e) => {
            if (busy || e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            const from = pixel(e);
            move({ from, to: from });
          }}
          onPointerMove={(e) => {
            if (drag && e.isPrimary) move({ ...drag, to: pixel(e) });
          }}
          onPointerUp={(e) => {
            if (!drag || !e.isPrimary) return;
            const to = pixel(e);
            if (Math.abs(drag.from.x - to.x) > 1 && Math.abs(drag.from.y - to.y) > 1)
              cover([...masks, { ...drag, to }]);
            move(undefined);
          }}
          onLostPointerCapture={() => move(undefined)}
          onPointerCancel={() => move(undefined)}
        />
      </div>
      {target.key === pet.key && (
        <p>加入独立新对话的草稿。迷你窗只显示查看入口，无法访问图片和文字。</p>
      )}
      {content && (
        <section>
          <p>文字默认不附加。屏外文字包含当前看不到的内容，遮盖图片不会删除文字，请逐项核对。</p>
          {(["visible", "offscreen"] as const).map(
            (k) =>
              content[k] && (
                <div key={k}>
                  <label>
                    <input
                      type="checkbox"
                      checked={chosen[k]}
                      disabled={busy}
                      onChange={() => choose({ ...chosen, [k]: !chosen[k] })}
                    />
                    附加{k === "visible" ? "可见" : "屏外"}文本
                  </label>
                  <button
                    className="link"
                    disabled={busy}
                    onClick={() => setContent({ ...content, [k]: "" })}
                  >
                    剔除{k === "visible" ? "可见" : "屏外"}文本
                  </button>
                  <pre className="license-body">{content[k]}</pre>
                </div>
              ),
          )}
        </section>
      )}
      <small>
        {session.drafts.has(target.key === "partner" ? newChat.key : target.key)
          ? "保留目标草稿已有内容。"
          : ""}
        仅添加图片及勾选的文字，不会自动发送。
      </small>
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
      {busy && <PageLoading variant="inline" label="正在准备快照" />}
    </Sheet>
  );
}
