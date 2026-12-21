import { exchange } from "./blocks";
import { differences } from "./routing";
import {
  ancestors,
  rerunImpact,
  impacted,
  requiredExceptions,
  stepOf,
} from "./planning";
import type {
  ExceptionPoint,
  FlowRun,
  Proof,
  Preview,
  FlowRequest,
} from "./flow";

/** 预览界面和启动逻辑共用一次推演。拒绝、收窄授权或要求重取都让该证据及其下游退出复用。 */
export function reuseSelection(
  view: Preview,
  grants: Extract<FlowRequest, { op: "flowStart" }>["grants"],
) {
  const reasons = new Map<string, string>();
  for (const id of view.reuse) {
    const g = grants.find((x) => x.id === id),
      prior = view.reuseDetails?.find((x) => x.node === id);
    if (!g) reasons.set(id, "本次未确认使用该材料");
    else if (g.refresh) reasons.set(id, "本人选择重新取证");
    else if (prior?.logs && !g.logs) reasons.set(id, "未续授原失败日志范围");
  }
  const affected = new Set(impacted(view.plan, [...reasons.keys()]));
  for (const id of view.reuse)
    if (affected.has(id) && !reasons.has(id))
      reasons.set(id, "上游证据需重新核对");
  const keep = view.reuse.filter((id) => !affected.has(id));
  const latest = view.reuseDetails
    ?.filter((x) => keep.includes(x.node) && x.until !== undefined)
    .map((x) => x.until!);
  return {
    keep,
    reasons,
    until: latest?.length
      ? Math.min(...latest)
      : keep.length
        ? view.reuseUntil
        : undefined,
  };
}

/** 仅显示结构化、已经过引擎清理的证据。缺失、空值、零和否都保留各自含义。 */
function proofValues(proof?: Proof) {
  const line = new Map<string, string>();
  if (!proof) return line;
  const names: Partial<Record<keyof Proof, string>> = {
    ...Object.fromEntries(
      Object.entries(exchange).map(([k, [text]]) => [k, text]),
    ),
    citation: "证据出处",
    component: "组件",
    manual: "人工判断",
    product: "产品",
    story: "需求",
    unknown: "范围未知",
  };
  for (const key of Object.keys(proof) as (keyof Proof)[]) {
    const value = proof[key];
    if (value === undefined) continue;
    if (key === "fields") {
      line.set("字段顺序", JSON.stringify(proof.fields?.map((x) => x.name)));
      proof.fields?.forEach((x, i) =>
        line.set(
          "字段 " + (i + 1) + " · " + x.name,
          [
            x.visible ? "显示" : "隐藏",
            x.required ? "必填" : "选填",
            "默认 " + JSON.stringify(x.initial),
          ].join(" · "),
        ),
      );
    } else
      line.set(
        names[key] ?? key,
        typeof value === "boolean"
          ? value
            ? "是"
            : "否"
          : Array.isArray(value)
            ? JSON.stringify(value)
            : value === ""
              ? "空字符串"
              : String(value),
      );
  }
  return line;
}
/** 查阅当前与上次实际记录。只沿当前图的依赖关系追踪，不把分支尝试或后来发生的父运行变动当成本次输入。 */
export function traceEvidence(run: FlowRun, id: string, parent?: FlowRun) {
  const node = run.plan.nodes.find((n) => n.id === id),
    s = run.steps.find((x) => x.id === id);
  if (!node || !s) return;
  const prior =
    parent?.id === run.parent && parent?.plan.id === run.plan.id
      ? parent.steps.find((x) => x.id === id)
      : undefined;
  const history =
    s.attempts.at(s.current ? -2 : -1) ??
    (prior?.current && prior.current.time <= run.started
      ? prior.current
      : undefined);
  const old = proofValues(history?.proof),
    now = proofValues(s.current?.proof);
  const fields = [...new Set([...now.keys(), ...old.keys()])].map((key) => ({
    key,
    previous: old.get(key),
    current: now.get(key),
    changed: !!history && old.get(key) !== now.get(key),
  }));
  const upstream = ancestors(run.plan, [id]).filter((x) => x !== id);
  const affected = rerunImpact(run, [id]);
  const fresh = run.plan.nodes
    .filter((n) => affected.includes(n.id) && n.tool !== "本机规则")
    .map((n) => n.id);
  const local = run.plan.nodes
    .filter((n) => affected.includes(n.id) && n.tool === "本机规则")
    .map((n) => n.id);
  const separate = run.steps
    .filter(
      (x) =>
        !affected.includes(x.id) && x.state === "已完成" && x.current?.proof,
    )
    .map((x) => x.id);
  return {
    node,
    s,
    history,
    fields,
    upstream,
    affected,
    fresh,
    local,
    separate,
  };
}

/** 跨端差异细分到字段和维度。引用由当时的节点尝试、报告时间及差异编号组成，旧意见不可套用。 */
export function exceptionPoints(run: FlowRun): ExceptionPoint[] {
  if (!run.report) return [];
  const diff = differences(run.plan, run.steps).filter((x) => !x.basis);
  const [a, b] = run.plan.subjects;
  return requiredExceptions(run).flatMap((n): ExceptionPoint[] => {
    const s = stepOf(run, n.id),
      key = [run.plan.version, run.report!.time, s.epoch].join(".");
    if (n.kind === "组合验收" && diff.length && a && b)
      return diff.map((x, i) => ({
        key: key + "." + i,
        node: n.id,
        description:
          x.field +
          " · " +
          x.dimension +
          " · " +
          a.name +
          " " +
          a.sha +
          " " +
          x.left +
          " → " +
          b.name +
          " " +
          b.sha +
          " " +
          x.right +
          (x.requirements?.length
            ? " · 关联要求 " + x.requirements.join("、")
            : ""),
        match: x.match,
      }));
    return [
      {
        key,
        node: n.id,
        description:
          n.name + " · " + (s.current?.why.join("，") || s.error || s.state),
      },
    ];
  });
}
