import { contextBridge, ipcRenderer } from "electron";
import type { Bridge } from "../../../../packages/protocol/src";
const hub: Bridge = {
  /** 仅暴露业务请求入口，禁止将 Electron 事件对象带进页面。 */
  async call(cmd) {
    const reply = await ipcRenderer.invoke("hub:call", cmd);
    if (reply.error) throw new Error(reply.error);
    return reply.data;
  },
  /** 只传递状态信号和执行编号，窗口卸载时取消订阅。 */
  listen(cb) {
    const handle = (_: unknown, event: Parameters<typeof cb>[0]) => cb(event);
    ipcRenderer.on("hub:event", handle);
    return () => {
      ipcRenderer.off("hub:event", handle);
    };
  },
};
contextBridge.exposeInMainWorld("hub", hub);
