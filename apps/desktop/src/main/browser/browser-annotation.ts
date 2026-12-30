import { randomUUID } from "node:crypto";
import { nativeImage, type NativeImage, type WebContents } from "electron";
import {
  Problem,
  attachmentLimit,
  type BrowserCommand,
  type BrowserNote,
  type BrowserLocation,
} from "@orbit/protocol";
type Receipt = Extract<BrowserCommand, { action: "noteResult" }>["result"];
/** 消息只在用户点击后有效。窗口退出或超时立即销毁，领取一次后不允许重放。 */
export class AnnotationTransfer {
  private pending?: {
    key: string;
    payload?: BrowserNote;
    complete: (r: Receipt) => void;
  };
  /** 把单份用户可见预览编码为内存附件，仅通过票据通知受信的工作台主窗口。 */
  async submit(
    note: string,
    image: NativeImage | undefined,
    emit: (key: string) => void,
    location?:BrowserLocation,
  ) {
    if (this.pending) throw new Problem("有一份标注正在加入草稿");
    const payload: BrowserNote = {
      note,
      location,
      png: image?.toPNG().toString("base64"),
    };
    if ((payload.png?.length ?? 0) > attachmentLimit)
      throw new Problem("截图编码超过 5 MiB，请缩小选区再试");
    const key = randomUUID();
    const result = await new Promise<Receipt>((done) => {
      const timeout = setTimeout(() => this.cancel(), 8000);
      this.pending = {
        key,
        payload,
        complete: (r) => {
          clearTimeout(timeout);
          this.pending = undefined;
          done(r);
        },
      };
      emit(key);
    });
    if (result === "busy")
      throw new Problem("请先关闭主窗口中的对话框或等待当前提交完成。");
    if (result === "capacity")
      throw new Problem("超出草稿容量，请缩小选区或先整理未发附件。");
    if (result !== "added")
      throw new Problem(location?"未收到回执，请先核对主窗口的需求草稿。":"未收到回执，请先核对独立新对话草稿。");
  }
  /** 只允许当前主窗口使用本次随机票据领取，不能从普通状态读取。 */
  take(key: string) {
    const pending = this.pending;
    if (!pending?.payload || key !== pending.key)
      throw new Problem("标注已失效");
    const value = pending.payload;
    pending.payload = undefined;
    return value;
  }
  /** 已领取的票据才能确认结果。 */
  finish(key: string, result: Receipt) {
    const pending = this.pending;
    if (!pending || pending.payload || key !== pending.key)
      throw new Problem("标注已失效");
    pending.complete(result);
  }
  /** 离开浏览窗口即释放未消费的图像。 */
  cancel() {
    this.pending?.complete("error");
  }
}
/** 只对当前已授权的网页使用固定截图命令，不能指定其他目标、脚本、文件或任意调试操作。 */
export async function captureLongPage(page: WebContents) {
  const api = page.debugger;
  if (api.isAttached()) throw new Problem("此网页正在调试，无法安全截取");
  const url = page.getURL(),
    frame = page.mainFrame;
  try {
    api.attach("1.3");
    const { cssContentSize } = await api.sendCommand("Page.getLayoutMetrics");
    const width = Math.ceil(cssContentSize.width),
      height = Math.ceil(cssContentSize.height);
    // 限制渲染位图大小，避免无限滚动页挤占主进程。过长时提示用户改截当前可见区。
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width > 8192 ||
      height > 20000 ||
      width * height > 20000000
    )
      throw new Problem("页面过大，请改用可见区域标注");
    const { data } = await api.sendCommand("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip: {
        x: 0,
        y: 0,
        width,
        height,
        scale: Math.min(1, 4096 / height, 2048 / width),
      },
    });
    if (
      frame !== page.mainFrame ||
      page.getURL() !== url ||
      typeof data !== "string" ||
      data.length > 32 * 1024 * 1024
    )
      throw Error();
    return nativeImage.createFromBuffer(Buffer.from(data, "base64"));
  } catch (e) {
    if (e instanceof Problem) throw e;
    throw new Problem("无法截取长页，请等待页面稳定后重试");
  } finally {
    if (!page.isDestroyed() && api.isAttached()) api.detach();
  }
}
