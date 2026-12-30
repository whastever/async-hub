import { net } from "electron";
import { randomUUID } from "node:crypto";
import { acquireEngineLease, EngineLeaseError } from "./data/engine-lease";
import { DatabaseUpgradeError, NewerDatabaseError, Store } from "./store";
import { Engine } from "./engine";
import { DevelopmentProfileError } from "./data/development-store";
import {
  developmentProfileExit,
  isolatedDevelopment,
} from "@orbit/protocol/data/development-mode";
import {
  jenkins,
  message,
  engineWriterExit,
  engineBeatMs,
  type EngineBeat,
  newerDatabaseExit,
  backupFailedExit,
  migrationFailedExit,
  Problem,
  type Authentication,
  type Credentials,
} from "@orbit/protocol";

const port = process.parentPort;
const pending = new Map<
  string,
  { resolve: (s: string) => void; reject: (e: Error) => void }
>();
// 登录地址仅发往主进程的原生确认框，禁止通过渲染进程代为提交。
const loginChecks = new Map<string, (ok: boolean) => void>();
let engine: Engine;
let lease: ReturnType<typeof acquireEngineLease> | undefined;
let instance = "",
  sequence = 0;
let timer: NodeJS.Timeout | undefined;
let pendingSample: NodeJS.Timeout | undefined;

/** 仅投影任务标识与受控状态，序号在此引擎实例内单调增加。 */
function sample(): EngineBeat {
  return {
    instance,
    sequence: ++sequence,
    at: Date.now(),
    pid: process.pid,
    work: engine.work(),
  };
}
/** 采样异常不代替业务事件，延迟告警由主进程独立判断。 */
function beat() {
  clearTimeout(pendingSample);
  pendingSample = undefined;
  if (!stopping && engine)
    try {
      port.postMessage({ kind: "engineBeat", beat: sample() });
    } catch {
      // 不因状态展示故障打断正在运行的任务，等待下一次真实采样。
    }
}
/** 高频内容增量不参与采样，仅合并工作状态变化，确保短任务和排队也能及时反映。 */
function changed() {
  if (!stopping && engine && !pendingSample)
    pendingSample = setTimeout(beat, 250).unref();
}
// 只在已完成停止握手后接收主进程的退出确认。
let stopping = false,
  stopped = false;
/** 引擎不接触系统密钥库，按请求编号向主进程申请短时凭据。 */
function secret(
  action: "seal" | "unlock",
  auth:
    | Credentials
    | Authentication
    | { s: "telegram" | "build-inputs" | "model" | "portable"; host: string },
  value: string,
) {
  // Jenkins 的用户名也参与 Basic 认证，密文需要绑定到该账号；保留旧服务的数字标识。
  const s = auth.s === jenkins ? "jenkins:" + auth.user : auth.s;
  const id = randomUUID();
  return new Promise<string>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    port.postMessage({ kind: "vault", id, action, host: auth.host, s, value });
  });
}
/** 只接收主进程通过专属端口转发的消息。 */
port.on("message", async ({ data: m }) => {
  try {
    if (stopping) {
      if (stopped && m.kind === "exit") process.exit(0);
      return;
    }
    if (m.kind === "init") {
      if (isolatedDevelopment !== Boolean(m.development))
        process.exit(developmentProfileExit);
      if (lease) return;
      instance = m.instance ?? randomUUID();
      lease = acquireEngineLease(m.file, m.development);
      const db = new Store(m.file, m.development);
      engine = new Engine(
        db,
        {
          seal: (c) => secret("seal", c, c.token),
          unlock: (c) => secret("unlock", c, c.cipher),
          version: m.version,
          patchAddon: m.patchAddon,
          backupVault: (action, id, value) =>
            secret(action, { s: "portable", host: id }, value),
          buildVault: (action, id, value) =>
            secret(action, { s: "build-inputs", host: id }, value),
          chatVault: (action, host, value) =>
            secret(action, { s: "model", host }, value),
          dismissNative: (nonce) =>
            port.postMessage({ kind: "dismissNative", nonce }),
          chatChanged: (kind, id) => {
            port.postMessage({ kind, id });
            if (kind === "chat") changed();
          },
          answerNotice: (id, active, backgroundOnly) =>
            port.postMessage({
              kind: "answerNotice",
              id,
              active,
              backgroundOnly,
            }),
          telegramVault: (action, id, value) =>
            secret(
              action,
              { s: "telegram", host: "https://api.telegram.org/" + id },
              value,
            ),
          refresh: () => {
            port.postMessage({ kind: "refresh" });
            changed();
          },
          notify: (id, text, backgroundOnly) =>
            port.postMessage({ kind: "notify", id, text, backgroundOnly }),
          hook: (event) => port.postMessage({ kind: "hook", event }),
          mcpConsent: (detail, url) =>
            new Promise<boolean>((resolve) => {
              const id = randomUUID();
              const timer = setTimeout(() => {
                loginChecks.delete(id);
                resolve(false);
              }, 60000);
              loginChecks.set(id, (ok) => {
                clearTimeout(timer);
                resolve(ok);
              });
              port.postMessage({ kind: "mcpConsent", id, detail, url });
            }),
          open: (url) => port.postMessage({ kind: "open", url }),
        },
        Date.now,
        undefined,
        (url, init) => net.fetch(url, init),
      );
      engine.start();
      port.postMessage({
        kind: "ready",
        beat: sample(),
        recovered: db.interrupted,
      });
      timer = setInterval(beat, engineBeatMs).unref();
      return;
    }
    if (m.kind === "mcpConsent") {
      loginChecks.get(m.id)?.(m.ok === true);
      loginChecks.delete(m.id);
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
      stopping = true;
      clearInterval(timer);
      clearTimeout(pendingSample);
      for (const job of pending.values())
        job.reject(new Problem("引擎正在退出"));
      pending.clear();
      for (const answer of loginChecks.values()) answer(false);
      loginChecks.clear();
      if (engine) await engine.shutdown(3000);
      lease?.close();
      stopped = true;
      port.postMessage({ kind: "stopped" });
      return;
    }
    if (m.kind === "releaseProjectAccess") {
      engine?.releaseProjectAccess();
      return;
    }
    if (m.kind === "resume") {
      engine.resume();
      return;
    }
    if (m.kind === "receipt") {
      engine.receipt(m.id, m.ok);
      return;
    }
    if (m.kind !== "call") return;
    // 来自主窗口的构建必须先向引擎索取只读确认，再带回同一份核对摘要。
    if (m.command?.op === "ciSubmit" && typeof m.selectedPath !== "string")
      throw new Problem("请先核对本次构建");
    const data = await engine.handle(m.command, m.selectedPath);
    port.postMessage({ kind: "reply", id: m.id, data });
  } catch (e) {
    if (m.kind === "stop") process.exit(1);
    if (m.kind === "init") {
      if (e instanceof DevelopmentProfileError)
        process.exit(developmentProfileExit);
      if (e instanceof EngineLeaseError) process.exit(engineWriterExit);
      if (e instanceof DatabaseUpgradeError)
        process.exit(e.protectedCopy ? migrationFailedExit : backupFailedExit);
      process.exit(e instanceof NewerDatabaseError ? newerDatabaseExit : 1);
    }
    port.postMessage({ kind: "reply", id: m.id, error: message(e) });
  }
});
