import { randomUUID } from "node:crypto";
import {
  Problem,
  redact,
  type KnowledgeRequest,
  type KnowledgeVector,
  type EmbeddingModel,
  type Passage,
  type RetrievalReport,
} from "@orbit/protocol";
import type { Store } from "../store";
import { fingerprint } from "../agent/agent-access";
import { LocalEmbeddings } from "./ollama";

type Build = Extract<KnowledgeRequest, { op: "knowledgeBuild" }>;
type RecordInfo = { scope: string; info: KnowledgeVector };
type Payload = { token: string; values: Record<string, string> };
type Task = { controller: AbortController; done: number; total: number };
type Candidate = { id: string; model: EmbeddingModel; token: string };
// 内存和磁盘使用同一限制，超限时保留旧版，避免半成品参与检索。
const limit = 16 * 1024 * 1024;

/** 目录修复须经本人重新选中同一实体，使用新授权的引用行号，不保存目录和正文。 */
export function vectorScope(project: string, source: string, identity: string) {
  return fingerprint(["kbVector:1", project, source, identity]);
}

/** 内容、相对位置和片段范围任一变化，旧向量就不能参与新版本排序。 */
function passageKey({ ref, text }: Passage) {
  return fingerprint([ref.source, ref.path, ref.hash, ref.line, ref.end, text]);
}

/** 统一小端字节序，持久化只保存随机批号、散列键和单位向量。 */
function encode(v: Float32Array) {
  const bytes = Buffer.alloc(v.byteLength);
  v.forEach((n, i) => bytes.writeFloatLE(n, i * 4));
  return bytes.toString("base64");
}

/** 遇到损坏或不同维度时放弃语义候选，绝不拿无效向量拼分数。 */
function similarity(value: string, query: Float32Array) {
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== query.byteLength)
    throw new Problem("向量维度不符，请重建");
  let dot = 0,
    norm = 0;
  for (let i = 0; i < query.length; i++) {
    const n = bytes.readFloatLE(i * 4);
    norm += n * n;
    dot += n * query[i];
  }
  if (
    !Number.isFinite(norm) ||
    Math.abs(norm - 1) > 0.0001 ||
    !Number.isFinite(dot)
  )
    throw new Problem("本机索引已损坏，请重建");
  return dot;
}

/** 不同模型的余弦值不可直接比较。按名次做倒数融合，同分优先保留字面命中。 */
function combine(lists: Passage[][]) {
  const scores = new Map<Passage, number>();
  for (const list of lists)
    list.forEach((p, i) => scores.set(p, (scores.get(p) ?? 0) + 1 / (61 + i)));
  return [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!);
}

/** 同一来源只保留用户最后成功选择的一个版本，新索引原子替换，临时模式不落盘。 */
export class KnowledgeVectors {
  private memory = new Map<string, RecordInfo & Payload>();
  private building = new Map<string, Task>();
  private lifetime = new AbortController();
  /** 目录与来源授权由 KnowledgeFiles 统一管理。 */
  constructor(
    private db: Store,
    private now: () => number,
    readonly client = new LocalEmbeddings(),
  ) {}

  /** 只读小型元数据。管理列表不得把向量和目录路径交给渲染进程。 */
  private record(id: string): RecordInfo | undefined {
    return (
      this.memory.get(id) ?? this.db.record<RecordInfo>("kbVectorSpec", id)
    );
  }

  /** 返回真实批次进度，构建完成或取消后不保留虚构的后台状态。 */
  status(id: string) {
    const task = this.building.get(id);
    return {
      vector: this.record(id)?.info,
      indexing: task ? { done: task.done, total: task.total } : undefined,
    };
  }

  /** 绑定失效后立即中止构建与临时引用。仅同一授权实体可以再次核对已选持久索引。 */
  reset(id: string, keepScope?: string) {
    this.cancel(id);
    this.memory.delete(id);
    if (!keepScope || this.record(id)?.scope !== keepScope) {
      this.db.dropRecord("kbVector", id);
      this.db.dropRecord("kbVectorSpec", id);
    }
  }

  /** 删除只针对看到的索引批号，防止旧界面误删后来重建的版本。 */
  remove(id: string, token: string) {
    if (this.record(id)?.info.token !== token)
      throw new Problem("索引已更新，请重新核对");
    this.db.tx(() => this.reset(id));
  }

  /** 撤权、退出和用户取消都不允许后台批次继续提交。 */
  cancel(id: string) {
    this.building.get(id)?.controller.abort();
  }
  /** 引擎停止后不再读取数据库，不保留任何本次临时索引。 */
  close() {
    this.lifetime.abort();
    this.memory.clear();
  }

  /** 先核对本人选择的来源和模型，然后分批取最新脱敏原文，全部成功才写入。 */
  async build(
    m: Build,
    scope: () => string,
    read: () => Promise<{ rows: Passage[]; issues: string[] }>,
    resolve: (p: Passage) => Passage,
  ) {
    const id = m.id,
      owner = scope();
    if (this.building.has(id)) throw new Problem("此目录正在建立索引");
    const task = { controller: new AbortController(), done: 0, total: 0 };
    this.building.set(id, task);
    const signal = AbortSignal.any([
      this.lifetime.signal,
      task.controller.signal,
      AbortSignal.timeout(300000),
    ]);
    /** 目录变更、清除或重建后，异步调用返回不能恢复先前授权。 */
    const check = () => {
      if (signal.aborted) throw new Problem("索引已停止或超时");
      if (
        scope() !== owner ||
        (this.record(id)?.info.token ?? null) !== m.previous
      )
        throw new Problem("知识来源或索引已有变化，请重新确认");
    };
    try {
      check();
      const { rows, issues } = await read();
      check();
      if (issues.length)
        throw new Problem("目录有未能核对的内容，请先用全文检索查看并修复");
      if (!rows.length) throw new Problem("目录中没有可用片段");
      task.total = rows.length;
      const token = randomUUID(),
        values: Record<string, string> = {};
      let bytes = 0,
        dimensions = 0;
      for (let start = 0; start < rows.length; start += 8) {
        await this.client.verify(m.model, signal);
        check();
        const batch = rows.slice(start, start + 8);
        const vectors = await this.client.vectors(
          m.model,
          batch.map((p) => resolve(p).text),
          signal,
        );
        check();
        for (const [i, v] of vectors.entries()) {
          dimensions ||= v.length;
          if (dimensions !== v.length)
            throw new Problem("同一模型返回不同维度");
          bytes += v.byteLength;
          if (dimensions * 4 * rows.length > limit)
            throw new Problem("向量超过 16 MiB，请选择更小的资料目录");
          values[passageKey(batch[i])] = encode(v);
        }
        task.done += batch.length;
      }
      const current = await read();
      await this.client.verify(m.model, signal);
      check();
      if (
        current.issues.length ||
        current.rows.length !== rows.length ||
        current.rows.some((p) => !values[passageKey(resolve(p))])
      )
        throw new Problem("索引期间目录内容已变化，请重建");
      const info: KnowledgeVector = {
        model: m.model,
        token,
        persistent: m.persistent,
        updated: this.now(),
        bytes,
        dimensions,
        count: rows.length,
      };
      const meta = { scope: owner, info };
      const payload = { token, values };
      this.db.tx(() => {
        if (m.persistent) {
          this.db.putRecord("kbVector", id, payload);
          this.db.putRecord("kbVectorSpec", id, meta);
        } else {
          this.db.dropRecord("kbVector", id);
          this.db.dropRecord("kbVectorSpec", id);
        }
      });
      if (m.persistent) this.memory.delete(id);
      else this.memory.set(id, { ...meta, ...payload });
      return info;
    } finally {
      this.building.delete(id);
    }
  }

  /** 只向已建索引的本机模型发送本次明确查询。缺少索引和模型时仍可用全文。 */
  async prepare(
    query: string,
    sources: Map<string, string>,
    current: (id: string) => string,
  ) {
    const models = new Map<string, Candidate[]>();
    const notes = new Set<string>();
    const ready = new Map<string, { token: string; vector: Float32Array }>();
    if (!query || redact(query) !== query) {
      notes.add("请输入不含敏感字段的问题");
      return { notes, ready };
    }
    for (const [id, owner] of sources) {
      const meta = this.record(id);
      if (!meta || meta.scope !== owner) continue;
      const { model, token } = meta.info;
      const key = fingerprint([model.name, model.digest]);
      if (!models.has(key)) models.set(key, []);
      models.get(key)!.push({ id, model, token });
    }
    if (!models.size) notes.add("当前范围没有可用的本机向量索引");
    const signal = AbortSignal.any([
      this.lifetime.signal,
      AbortSignal.timeout(15000),
    ]);
    for (const group of models.values()) {
      const model = group[0].model;
      try {
        await this.client.verify(model, signal);
        if (
          signal.aborted ||
          !group.some(
            (x) =>
              this.record(x.id)?.info.token === x.token &&
              current(x.id) === sources.get(x.id),
          )
        )
          throw new Problem("索引已变化");
        const [vector] = await this.client.vectors(model, [query], signal);
        await this.client.verify(model, signal);
        for (const { id, token } of group) ready.set(id, { token, vector });
      } catch (e) {
        notes.add(e instanceof Problem ? e.message : "本机模型不可用");
      }
    }
    if (this.lifetime.signal.aborted) throw new Problem("引擎已关闭");
    return { ready, notes };
  }

  /** 只在模型返回后重新扫描出的有效片段上查表。未覆盖、删除、改版的内容不借用旧分数。 */
  rank(
    prepared: Awaited<ReturnType<KnowledgeVectors["prepare"]>>,
    rows: Passage[],
    lexical: Passage[],
    mode: "混合" | "语义",
    scope: (id: string) => string,
  ) {
    const { ready, notes } = prepared;
    const groups = new Map<string, { p: Passage; score: number }[]>();
    let indexed = 0;
    for (const [id, { token, vector }] of ready) {
      const parts = rows.filter((p) => p.ref.source === id);
      if (!parts.length) continue;
      const meta = this.record(id);
      if (!meta || meta.info.token !== token || meta.scope !== scope(id)) {
        notes.add("索引或来源已变化");
        continue;
      }
      const payload =
        this.memory.get(id) ?? this.db.record<Payload>("kbVector", id);
      if (
        !payload ||
        payload.token !== token ||
        meta.info.dimensions !== vector.length
      ) {
        notes.add("索引与模型不匹配，请重建");
        continue;
      }
      try {
        const scored = parts.flatMap((p) => {
          const stored = payload.values[passageKey(p)];
          return stored ? [{ p, score: similarity(stored, vector) }] : [];
        });
        indexed += scored.length;
        const model = meta.info.model.digest;
        if (!groups.has(model)) groups.set(model, []);
        groups.get(model)!.push(...scored);
      } catch {
        notes.add("索引数据异常，请重建");
      }
    }
    const ranked = [...groups.values()].map((group) =>
      group
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 12)
        .map((x) => x.p),
    );
    const semantic = combine(ranked).slice(0, 12);
    if (indexed < rows.length && ready.size)
      notes.add("部分片段未建索引或已改版，可用全文检索或重建");
    const actual: RetrievalReport["mode"] = indexed ? mode : "全文";
    const hits =
      actual === "全文"
        ? lexical
        : actual === "语义"
          ? semantic
          : combine([lexical, semantic]);
    return {
      hits,
      report: {
        mode: actual,
        lexical: lexical.length,
        semantic: semantic.length,
        indexed,
        note: [...notes].join("；") || undefined,
      },
    };
  }
}
