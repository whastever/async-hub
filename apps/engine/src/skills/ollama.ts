import { request } from "node:http";
import { Problem, redact, type EmbeddingModel } from "@orbit/protocol";

type Meta = {
  name?: string;
  digest?: string;
  size?: number;
  remote_host?: string;
  remote_model?: string;
  capabilities?: string[];
};
const offline = "本机 Ollama 不可用或响应不完整";

/** 只枚举有本地文件且没有远程执行标记的模型。能力须通过详情另行核对。 */
function local(m: Meta) {
  return (
    !!m &&
    !m.remote_model &&
    !m.remote_host &&
    !(
      Array.isArray(m.capabilities) &&
      m.capabilities.some((x) => /cloud|remote/i.test(x))
    )
  );
}

/** 模型摘要必须能定位本机版本。不接受 URL、别名猜测和云端模型。 */
function installed(m: Meta): EmbeddingModel[] {
  const digest =
    typeof m?.digest === "string"
      ? m.digest.replace(/^sha256:/, "")
      : undefined;
  const name = m?.name;
  return local(m) &&
    typeof name === "string" &&
    /^[a-z0-9][a-z0-9_./:-]{0,159}$/i.test(name) &&
    redact(name) === name &&
    !/(?:^|[.:-])cloud(?:$|[.:-])|:\/\/|\.\./i.test(name) &&
    Number.isSafeInteger(m.size) &&
    m.size! > 0 &&
    digest &&
    /^[a-f0-9]{64}$/.test(digest)
    ? [{ name, digest }]
    : [];
}

/** 逐条检查条数、维度、范数和数值后统一为单位向量，索引和查询使用相同精度。 */
export function unit(values: unknown, dimensions?: number) {
  if (
    !Array.isArray(values) ||
    values.length < 8 ||
    values.length > 8192 ||
    (dimensions !== undefined && values.length !== dimensions) ||
    values.some((v) => !Number.isFinite(v))
  )
    throw new Problem("本机嵌入维度或数值无效");
  const norm = Math.hypot(...values);
  if (!Number.isFinite(norm) || !norm) throw new Problem("本机嵌入向量为空");
  return Float32Array.from(values, (n) => n / norm);
}

/** HTTP 仅直连本机固定服务，禁止系统代理、跳转、远端模型与自动拉取。测试由引擎构造器注入独立回环端口。 */
export class LocalEmbeddings {
  /** 页面协议中没有端口或 URL 字段。 */
  constructor(private readonly port = 11434) {}

  /** 只接受三个规定的路径，限制响应和时长，服务错误不得带出正文。 */
  private async read<T>(
    route: "tags" | "show" | "embed",
    signal: AbortSignal,
    body?: unknown,
  ): Promise<T> {
    try {
      const input =
        body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const limit = route === "embed" ? 4 * 1024 * 1024 : 2 * 1024 * 1024;
      return await new Promise<T>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: this.port,
            agent: false,
            path: "/api/" + route,
            signal: AbortSignal.any([
              signal,
              AbortSignal.timeout(route === "embed" ? 45000 : 3500),
            ]),
            method: input ? "POST" : "GET",
            headers: input
              ? {
                  "content-type": "application/json",
                  "content-length": input.length,
                }
              : {},
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("error", reject);
            if (res.statusCode !== 200) {
              res.destroy();
              reject(new Error());
              return;
            }
            res.on("data", (b: Buffer) => {
              size += b.length;
              if (size > limit) {
                res.destroy();
                reject(new Error());
                return;
              }
              chunks.push(b);
            });
            res.on("end", () => {
              try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
              } catch {
                reject(new Error());
              }
            });
          },
        );
        req.on("error", reject);
        req.end(input);
      });
    } catch {
      if (signal.aborted) throw new Problem("本机语义检索已停止或超时");
      throw new Problem(offline);
    }
  }

  /** 同名清单存在歧义时隐藏，不按服务返回顺序猜测。 */
  private async tags(signal: AbortSignal) {
    const data = await this.read<{ models?: Meta[] }>("tags", signal);
    if (!Array.isArray(data?.models)) throw new Problem(offline);
    const names = new Set<string>(),
      duplicates = new Set<string>();
    for (const model of data.models)
      if (typeof model?.name === "string") {
        if (names.has(model.name)) duplicates.add(model.name);
        names.add(model.name);
      }
    return data.models
      .flatMap(installed)
      .filter((m) => !duplicates.has(m.name));
  }

  /** 标签不能证明具备嵌入能力，拒绝云端代理与缺少本机能力的服务。 */
  private async supports(model: EmbeddingModel, signal: AbortSignal) {
    const data = await this.read<Meta>("show", signal, {
      model: model.name,
      verbose: false,
    });
    return (
      local(data) &&
      Array.isArray(data.capabilities) &&
      data.capabilities.includes("embedding")
    );
  }

  /** 仅在用户查看时查询本机元数据，避免在设置页加载或输入时自动启动模型。 */
  async models(signal = AbortSignal.timeout(10000)) {
    const entries = await this.tags(signal);
    const results: EmbeddingModel[] = [];
    for (let i = 0; i < entries.length; i += 4) {
      const batch = entries.slice(i, i + 4);
      const flags = await Promise.all(
        batch.map((m) => this.supports(m, signal).catch(() => false)),
      );
      if (signal.aborted) throw new Problem("本机模型清单读取超时，请重试");
      results.push(...batch.filter((_, j) => flags[j]));
    }
    return results;
  }

  /** 输入资料前后均核对摘要。同名模型替换后不允许沿用已建索引。 */
  async verify(model: EmbeddingModel, signal: AbortSignal) {
    if (
      !(await this.tags(signal)).some(
        (x) => x.name === model.name && x.digest === model.digest,
      ) ||
      !(await this.supports(model, signal))
    )
      throw new Problem("模型版本或本机嵌入能力已变化，请重新选择并确认建索引");
  }

  /** 调用方在能力检查完成后同步复核来源，再发出本批内容；避免截断产生与原文不符的结果。 */
  async vectors(model: EmbeddingModel, input: string[], signal: AbortSignal) {
    const data = await this.read<
      { embeddings?: unknown[]; model?: string } & Meta
    >("embed", signal, { model: model.name, input, truncate: false });
    if (
      !local(data) ||
      (data.model && data.model !== model.name) ||
      !Array.isArray(data.embeddings) ||
      data.embeddings.length !== input.length
    )
      throw new Problem("本机嵌入结果不匹配");
    return data.embeddings.map((v) => unit(v));
  }
}
