import { randomUUID } from "node:crypto";
import { Store } from "./store";
import { Engine } from "./engine";
import { message, Problem } from "../../../packages/protocol/src";

const port = process.parentPort;
const pending = new Map<
  string,
  { resolve: (s: string) => void; reject: (e: Error) => void }
>();
let engine: Engine;
/** 引擎不接触系统密钥库，按请求编号向主进程申请短时凭据。 */
function secret(
  action: "seal" | "unlock",
  host: string,
  s: number,
  value: string,
) {
  const id = randomUUID();
  return new Promise<string>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    port.postMessage({ kind: "vault", id, action, host, s, value });
  });
}
/** 只接收主进程通过专属端口转发的消息。 */
port.on("message", async ({ data: m }) => {
  try {
    if (m.kind === "init") {
      engine = new Engine(new Store(m.file), {
        seal: (c) => secret("seal", c.host, c.s, c.token),
        unlock: (c) => secret("unlock", c.host, c.s, c.cipher),
        refresh: () => port.postMessage({ kind: "refresh" }),
        notify: (id, text) => port.postMessage({ kind: "notify", id, text }),
        open: (url) => port.postMessage({ kind: "open", url }),
      });
      engine.start();
      port.postMessage({ kind: "ready" });
      return;
    }
    if (m.kind === "vault") {
      const job = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) job?.reject(new Problem("系统无法解密凭据，请重新绑定"));
      else job?.resolve(m.value);
      return;
    }
    if (m.kind === "stop") {
      engine.close();
      process.exit(0);
    }
    if (m.kind === "resume") {
      engine.tick();
      return;
    }
    if (m.kind === "receipt") {
      engine.receipt(m.id, m.ok);
      return;
    }
    if (m.kind !== "call") return;
    const data = await engine.handle(m.command);
    port.postMessage({ kind: "reply", id: m.id, data });
  } catch (e) {
    if (m.kind === "init") {
      process.exit(1);
    }
    port.postMessage({ kind: "reply", id: m.id, error: message(e) });
  }
});
