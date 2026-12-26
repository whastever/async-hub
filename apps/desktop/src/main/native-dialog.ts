import type { MessageBoxOptions } from "electron";
import { Problem } from "../../../../packages/protocol/src";

type Confirmation = {
  preview: () => Promise<{ ticket: string; detail: string; direct?: boolean }>;
  current: () => boolean;
  show: (options: MessageBoxOptions) => Promise<{ response: number }>;
  submit: (action: string) => Promise<void>;
};

/** 旧批次只能整批处置。沿完整行分页，禁止截掉文件名或将一批拆成多次写入。 */
function confirmationPages(detail: string) {
  const pages: string[] = [];
  for (const line of detail.split("\n")) {
    if (line.length > 1800) throw new Problem("回写清单单行过长，无法完整展示");
    const last = pages.at(-1);
    if (last === undefined || last.length + line.length + 1 > 1800)
      pages.push(line);
    else pages[pages.length - 1] += "\n" + line;
  }
  return pages;
}

/** 票据仅在主进程和引擎之间流转。窗口或作业失效后，晚到的系统选择不能提交。 */
export class NativeDialogs {
  private open = new Map<string, AbortController>();

  /** 按唯一请求关闭对应弹窗，不影响其他待办。 */
  dismiss(nonce: string) {
    this.open.get(nonce)?.abort();
  }

  /** 关窗、退出和引擎重启时同时取消等待预览和已显示的弹窗。 */
  close() {
    for (const controller of this.open.values()) controller.abort();
    this.open.clear();
  }

  /** 同一窗口只呈现一份回写清单，用户必须明确选择第二个按钮。 */
  async publish(
    label: string,
    dialog: Omit<Confirmation, "submit"> & {
      submit: (action: string) => Promise<{ message: string }>;
    },
  ) {
    const key = "development-publish";
    if (this.open.has(key)) throw new Problem("请先处理已打开的回写确认");
    const controller = new AbortController();
    this.open.set(key, controller);
    try {
      const { ticket, detail } = await dialog.preview();
      if (controller.signal.aborted || !dialog.current())
        throw new Problem("回写窗口已变化，请重新核对");
      let answer = 0;
      try {
        const pages = confirmationPages(detail);
        for (const [i, page] of pages.entries()) {
          if (controller.signal.aborted || !dialog.current()) break;
          const final = i === pages.length - 1;
          const suffix =
            pages.length === 1
              ? ""
              : "（整批清单 " + (i + 1) + "/" + pages.length + "）";
          const { response } = await dialog.show({
            type: "warning",
            message: label + suffix + (final ? "？" : "，请逐页核对"),
            detail: page,
            signal: controller.signal,
            buttons: ["取消", final ? label : "下一页"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          if (response !== 1) break;
          if (final) answer = 1;
        }
      } catch {
        // 系统弹窗异常时仍消费票据，不能保留可执行答复。
      }
      if (controller.signal.aborted || !dialog.current())
        throw new Problem("回写窗口已变化，请重新核对");
      return await dialog.submit(
        (answer === 1 ? "accept:" : "cancel:") + ticket,
      );
    } finally {
      if (this.open.get(key) === controller) this.open.delete(key);
    }
  }

  /** 默认拒绝，只有系统明确返回允许才能发送绑定所选文件的批准票据。 */
  async confirm(nonce: string, dialog: Confirmation) {
    if (this.open.has(nonce)) throw new Problem("请先处理已打开的确认窗口");
    const controller = new AbortController();
    this.open.set(nonce, controller);
    try {
      const { ticket, detail, direct } = await dialog.preview();
      if (controller.signal.aborted || !dialog.current())
        throw new Problem("审批已失效");
      let response = 0;
      try {
        const result = await dialog.show({
          type: "question",
          message: direct
            ? "允许 Codex 执行以下请求？"
            : "允许本轮只读一个依赖文件？",
          detail,
          signal: controller.signal,
          buttons: [
            "拒绝本次",
            direct ? "允许所示请求" : "仅本轮允许读取",
            "停止本轮",
          ],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        response = result.response;
      } catch {
        // 系统无法显示确认时也必须结束请求，不能保持悬挂或放行。
      }
      if (controller.signal.aborted || !dialog.current())
        throw new Problem("审批已失效");
      const action =
        response === 1 ? "accept:" : response === 2 ? "stop:" : "reject:";
      await dialog.submit(action + ticket);
    } finally {
      if (this.open.get(nonce) === controller) this.open.delete(nonce);
    }
  }
}
