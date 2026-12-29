import { appendFileSync, writeFileSync } from "node:fs";
import { Store } from "../../apps/engine/src/store";
import { AgentBusy } from "../../apps/engine/src/agent/agent-ledger";
import {
  approveAgent,
  dispatchFixture,
  seedAgent,
  testLimits,
} from "./agent-dispatch-fixture";

// 仅由测试父进程指定独立数据库，不读取应用配置。仅在显式故障点终止当前子进程。
const [file, phase, dir] = process.argv.slice(2);
if (!file || !phase || !dir) throw Error("缺少测试目录");
/** 在独立进程中模拟意外退出，避免依赖正常 close 的回滚路径。 */
function cut(at: string) {
  if (phase === at) process.kill(process.pid, "SIGKILL");
}
const db = new Store(file),
  ledger = db.agentHistory.ledger;
const f = dispatchFixture();
if (phase === "budget") {
  f.task.source = "workflow";
  f.spec.workflow = { id: dir, budget: { ...f.spec.budget, actions: 1 } };
}
if (phase === "contend") f.material.paths = [{ path: dir, write: true }];
seedAgent(db, f);
const id = approveAgent(db, f);
if (phase === "budget") {
  console.log("ready");
  process.stdin.once("data", () => {
    try {
      ledger.reserve(id, testLimits, 3);
      ledger.start(id, 4);
      appendFileSync(file + ".calls", "1", { flush: true });
      ledger.settle(id, f.outcome, 5);
      console.log("settled");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("预算"))
        throw error;
      ledger.interrupt(id, 6);
      console.log("blocked");
    } finally {
      db.close();
      process.stdin.destroy();
    }
  });
} else if (phase === "contend") {
  try {
    ledger.reserve(id, testLimits, 3);
    console.log("reserved");
  } catch (e) {
    if (!(e instanceof AgentBusy)) throw e;
    console.log("busy", e.holder);
  } finally {
    ledger.interrupt(id, 5);
    db.close();
  }
} else {
  writeFileSync(file + ".sample", JSON.stringify(f));
  cut("before");
  ledger.reserve(id, testLimits, 3);
  cut("reserved");
  ledger.start(id, 4);
  cut("running");
  appendFileSync(file + ".calls", "1", { flush: true });
  cut("sent");
  const result = f.outcome;
  cut("received");
  ledger.settle(id, result, 5);
  cut("committed");
  throw Error("未命中中断点");
}
