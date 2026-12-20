import { createHash } from "node:crypto";
import {
  Problem,
  redact,
  type RestoreLine,
  type Category,
} from "../../../packages/protocol/src";
import type { Store } from "./store";

type Write = (db: Store) => void;
/** 用相同的待写操作完成临时库演练与最终事务。界面只接收影响摘要，不能编辑待写内容。 */
export class RestoreBatch {
  readonly lines: RestoreLine[] = [];
  private writes: Write[] = [];
  /** 一行说明对应一组不可分割的变更，如一个计划的所有旧版本。 */
  add(
    category: Category,
    label: string,
    action: RestoreLine["action"],
    detail: string,
    write?: Write,
    count = 1,
  ) {
    if (!count) return;
    if ((action === "跳过") === !!write)
      throw new Problem("恢复清单缺少执行信息");
    this.lines.push({
      category,
      label: redact(label),
      action,
      detail: redact(detail),
      count,
    });
    if (write) this.writes.push(write);
  }
  /** 使用决策摘要复查演练后发生的本机冲突，忽略尚未生效的随机新编号。 */
  signature() {
    return digest(this.lines);
  }
  /** 仅在事务内执行。任意一项写入失败则回到本次操作前。 */
  execute(db: Store) {
    db.tx(() => {
      for (const fn of this.writes) fn(db);
    });
  }
}
/** 只用于本地内容去重，不作为授权凭据。 */
export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
/** 相同的包内编号不得歧义地映射到多个本机对象。 */
export function unique(ids: string[]) {
  if (new Set(ids).size !== ids.length)
    throw new Problem("备份含重复编号，请重新备份");
}
