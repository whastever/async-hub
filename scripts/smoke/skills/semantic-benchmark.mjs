import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../../apps/engine/src/store.ts";
import files from "../../../apps/engine/src/skills/knowledge-files.ts";
import ollama from "../../../apps/engine/src/skills/ollama.ts";
import { corpus } from "./semantic-corpus.mjs";

// 仅连接显式给出的本机端口，使用已就绪的嵌入模型。脚本不负责下载或启动服务。
const port = Number(process.argv[2] ?? 11434);
const selected = process.argv[3] ?? "qwen3-embedding:0.6b";
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-embed-")));
const db = new Store(":memory:");
const kb = new files.KnowledgeFiles(
  db,
  Date.now,
  new ollama.LocalEmbeddings(port),
);
try {
  const pairs = corpus(root);
  db.putChatProject({ id: randomUUID(), name: "操作说明对照", pinned: false });
  const project = kb.projects()[0].key;
  const { id, revision } = kb.bind({ op: "knowledgeBind", project }, root);
  const model = (await kb.vectors.client.models()).find(
    (m) => m.name === selected,
  );
  assert.ok(model, "未找到指定的本机嵌入模型");
  const start = performance.now();
  const info = await kb.build({
    op: "knowledgeBuild",
    project,
    id,
    revision,
    model,
    persistent: false,
    previous: null,
  });
  assert.equal(info.count, pairs.length);
  console.log(
    JSON.stringify({
      model: info.model.name,
      digest: info.model.digest.slice(0, 12),
      counts: info.count,
      dimensions: info.dimensions,
      bytes: info.bytes,
      indexMs: Math.round(performance.now() - start),
    }),
  );
  for (const kind of ["query", "anchor"]) {
    for (const mode of ["全文", "语义", "混合"]) {
      const latency = [],
        ranks = [];
      for (const p of pairs) {
        const t = performance.now();
        const { matches, issues, report } = await kb.find({
          op: "knowledgeSearch",
          project,
          query: p[kind],
          mode,
        });
        latency.push(performance.now() - t);
        assert.equal(report.mode, mode, report.note);
        assert.deepEqual(issues, []);
        const rank = matches.findIndex(
          (x) =>
            x.ref.line === p.line &&
            x.ref.end === p.line + 1 &&
            x.text.includes(p.body),
        );
        ranks.push(rank < 0 ? null : rank + 1);
      }
      latency.sort((a, b) => a - b);
      /** 取已排序实测延迟的最近秩分位数，单位为毫秒。 */
      const percentile = (p) =>
        +latency[Math.ceil(p * latency.length) - 1].toFixed(2);
      console.log(
        JSON.stringify({
          kind,
          mode,
          top1: ranks.filter((x) => x === 1).length,
          top3: ranks.filter((x) => x && x <= 3).length,
          medianMs: percentile(0.5),
          p95Ms: percentile(0.95),
          ranks,
        }),
      );
    }
  }
  assert.equal(db.records("kbVector").length, 0);
} finally {
  kb.vectors.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
}
