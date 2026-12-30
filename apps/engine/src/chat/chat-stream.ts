import { randomUUID } from "node:crypto";
import type { ChatProgress, ChatSyncCursor, ChatTurn } from "@orbit/protocol";

// 每轮只记已交给窗口的展示基准。模型的每个 token 不单独排队，超出预算只重取活动轮。
const maxBases = 16;
const maxBytes = 4 * 1024 * 1024;
type Base = { reply: string; process: string; size: number };

/** 取不可变的公开过程快照，设备凭据、工具参数和图片不进入本缓存。 */
function baseOf(turn: ChatTurn): Base {
  const process = JSON.stringify([
    turn.activity,
    turn.activityEntries,
    turn.operations,
    turn.plan,
    turn.omittedActivity,
    turn.toolActivity,
  ]);
  return {
    reply: turn.reply,
    process,
    size: Buffer.byteLength(turn.reply) + Buffer.byteLength(process),
  };
}

/** 用同轮确认过的前缀计算跨多次通知的最小正文差量。窗口复制、断线与服务改稿不能串接。 */
export class ChatStream {
  readonly epoch = randomUUID();
  private bases = new Map<number, Base>();
  private bytes = 0;
  /** 记录已交付的基准，历史翻页和其他会话不推进当前窗口的游标。 */
  remember(turn: ChatTurn, revision: number, frame = baseOf(turn)) {
    if (this.bases.has(revision) || frame.size > maxBytes) return;
    this.bytes += frame.size;
    this.bases.set(revision, frame);
    while (this.bases.size > maxBases || this.bytes > maxBytes) {
      const oldest = this.bases.keys().next().value!;
      this.bytes -= this.bases.get(oldest)!.size;
      this.bases.delete(oldest);
    }
  }
  /** 同基准的累计内容可合并多次通知。较短定稿、已修改前缀或缓存失效时用活动轮覆盖。 */
  frame(
    thread: string,
    turn: ChatTurn,
    revision: number,
    since?: ChatSyncCursor,
    knownImages?: { turnId: string; revision: number },
  ): ChatProgress {
    if (
      since &&
      (since.epoch !== this.epoch ||
        since.turnId !== turn.id ||
        since.revision > revision)
    )
      return endedFrame(thread, since, "refresh");
    const base = since && this.bases.get(since.revision);
    const current = baseOf(turn);
    const append = base && turn.reply.startsWith(base.reply);
    const sameProcess = !!base && current.process === base.process;
    const sameImages =
      knownImages?.turnId === turn.id &&
      knownImages.revision === turn.imageRevision;
    this.remember(turn, revision, current);
    return {
      id: turn.id,
      revision,
      reply: append ? turn.reply.slice(base.reply.length) : turn.reply,
      ...(since && {
        sync: {
          thread,
          epoch: this.epoch,
          base: since.revision,
          kind: append ? ("append" as const) : ("replace" as const),
          sameProcess,
          ...(!base && { expired: true }),
        },
      }),
      ...(!sameProcess && {
        activity: turn.activity,
        activityEntries: turn.activityEntries,
        operations: turn.operations,
        plan: turn.plan,
        omittedActivity: turn.omittedActivity,
        toolActivity: turn.toolActivity,
      }),
      replyPhase: turn.replyPhase,
      recovering: turn.recovering,
      imageGeneration: turn.imageGeneration,
      imageError: turn.imageError,
      progress: turn.progress,
      imageRevision: turn.imageRevision,
      ...(!sameImages &&
        turn.imageRevision && {
          imageSlots: turn.imageSlots,
          imageTimings: turn.imageTimings,
          activityImages: turn.activityImages,
          generatedImages: turn.generatedImages,
        }),
    };
  }
}

/** 结束信号只要求窗口核对真实终态，不能据此推断成功、完成时间或重放任何请求。 */
export function endedFrame(
  thread: string,
  since: ChatSyncCursor,
  kind: "end" | "refresh" = "end",
): ChatProgress {
  return {
    id: since.turnId,
    revision: since.revision,
    reply: "",
    sync: { thread, epoch: since.epoch, base: since.revision, kind },
  };
}
