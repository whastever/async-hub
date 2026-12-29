import { Problem, redact } from "../../../../packages/protocol/src";

/** 仅接受一次明确的全局语音组合。超时、改键、关闭预览、页面失效时作废，绝不按定时器采集。 */
export class Frontmost {
  private pending?: { id: string; ready: boolean; stop: (value: string) => void; expires: number };
  /** 先核对操作范围，用户授权后才接受由目标应用前台触发的一次按键。 */
  async arm(id: string, authorize: () => Promise<boolean>) {
    if (this.pending) throw new Problem("已有一次应用引用等待确认");
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => this.cancel(id), 30000);
      timer.unref();
      this.pending = {
        id,
        ready: false,
        expires: Date.now() + 30000,
        stop: (value) => {
          clearTimeout(timer);
          this.pending = undefined;
          resolve(value);
        },
      };
      void authorize().then(
        (ok) => {
          if (this.pending?.id !== id) return;
          if (!ok) return this.cancel(id);
          this.pending.ready = true;
          this.pending.expires = Date.now() + 30000;
          timer.refresh();
        },
        () => {
          if (this.pending?.id === id) {
            reject(new Problem("未取得应用引用授权"));
            this.cancel(id);
          }
        },
      );
    });
  }
  /** 只在目标应用处于前台且组合键由用户触发时读取应用元数据。 */
  consume(read: () => { name: string; bundle: string } | undefined) {
    const ticket = this.pending;
    if (!ticket) return false;
    if (!ticket.ready) return true;
    let label = "";
    try {
      const item = ticket.expires > Date.now() ? read() : undefined;
      if (
        item &&
        item.name &&
        item.name.length <= 128 &&
        item.bundle.length <= 255 &&
        /^[A-Za-z0-9.-]+$/.test(item.bundle) &&
        !/[\p{Cc}\p{Cf}]/u.test(item.name) &&
        redact(item.name) === item.name
      )
        label = "当前应用 · " + item.name + " (" + item.bundle + ")";
    } catch {
      label = "";
    } finally {
      ticket.stop(label);
    }
    return true;
  }
  /** 只撤销当前预览持有的请求。主进程失联时全部撤销。 */
  cancel(id?: string) {
    if (!id || id === this.pending?.id) this.pending?.stop("");
  }
}
