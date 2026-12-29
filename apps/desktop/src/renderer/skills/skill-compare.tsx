import { useEffect, useState } from "react";
import {
  grades,
  inspectGuide,
  nodeTypes,
  skillTools,
  type FlowReplies,
  type FlowSkill,
  type FlowNode,
  type Grade,
  type SkillSpec,
} from "@orbit/protocol";
import { NativeSelect } from "../shared/components";
import { reason } from "../connections/auth";

/** 同一份脱敏样例仅回放既有规则。检查新版说明覆盖情况时不执行文本，草稿不离开当前页面。 */
export function SkillCompare({
  book,
  draft,
}: {
  book: FlowSkill[];
  draft: SkillSpec;
}) {
  const versions = book
    .filter((x) => x.id === draft.id)
    .sort((a, b) => b.version - a.version);
  const [old, select] = useState(draft.version);
  const before = versions.find((x) => x.version === old),
    after = { ...draft, version: draft.version + 1 };
  const [tool, choose] = useState(draft.tools[0] ?? "人工举证");
  const initial: Record<string, FlowNode["kind"]> = {
    review: "审核",
    build: "构建",
    defects: "缺陷",
    parity: "组合验收",
    brief: "报告",
  };
  const [kind, task] = useState<FlowNode["kind"]>(
    initial[draft.id] ?? "补充验证",
  );
  const [sample, scenario] = useState<"符合" | "缺证" | "阻塞">("阻塞");
  const [expected, expect] = useState<Grade>(),
    [required, check] = useState<string>(),
    [must, requireAll] = useState("");
  const [trial, set] = useState<FlowReplies["flowSkillTrial"]>(),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    set(undefined);
    fail("");
    window.hub
      .call({ op: "flowSkillTrial", task: kind, sample })
      .then((value) => {
        if (live) set(value);
      })
      .catch((e) => {
        if (live) fail(reason(e));
      });
    return () => {
      live = false;
    };
  }, [kind, sample]);
  const actual = trial?.result.grade;
  const wanted = expected ?? trial?.expected,
    words = required ?? trial?.required ?? "";
  return (
    <div className="skill-compare">
      <p>
        同一份脱敏样例会复用本机规则。技能说明只影响执行指引，不覆盖判断。清单按原词核对，人工与模型质量需另行复核。这里不外发、不保存样例。
      </p>
      <div className="skill-compare-grid">
        {before && (
          <label>
            对照版本
            <NativeSelect
              aria-label="对照版本"
              value={old}
              onChange={(e) => select(Number(e.target.value))}
            >
              {versions.map((x) => (
                <option key={x.version} value={x.version}>
                  v{x.version} · {x.name}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        <label>
          核对工具
          <NativeSelect
            aria-label="核对工具"
            value={tool}
            onChange={(e) => choose(e.target.value as typeof tool)}
          >
            {skillTools.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </NativeSelect>
        </label>
        <label>
          样例任务
          <NativeSelect
            aria-label="样例任务"
            value={kind}
            onChange={(e) => {
              task(e.target.value as typeof kind);
              check(undefined);
              expect(undefined);
            }}
          >
            {nodeTypes.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </NativeSelect>
        </label>
        <label>
          证据情景
          <NativeSelect
            aria-label="证据情景"
            value={sample}
            onChange={(e) => {
              scenario(e.target.value as typeof sample);
              expect(undefined);
            }}
          >
            {["符合", "缺证", "阻塞"].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </NativeSelect>
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      {trial && (
        <>
          <b>样例输入　{trial.example}</b>
          <label>
            预期结论
            <NativeSelect
              aria-label="预期结论"
              value={wanted}
              onChange={(e) => expect(e.target.value as Grade)}
            >
              {grades.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </NativeSelect>
          </label>
          <p className={actual === wanted ? "" : "skill-warning"}>
            本机结果　{actual} ·{" "}
            {actual === wanted ? "与预期一致" : "与预期不符"}　
            {trial.result.why.join("，")}
          </p>
          <div className="skill-compare-grid">
            <label>
              必需证据（按顿号分隔）
              <textarea
                aria-label="必需证据"
                maxLength={600}
                value={words}
                onChange={(e) => check(e.target.value)}
              />
            </label>
            <label>
              禁止遗漏项（按顿号分隔）
              <textarea
                aria-label="禁止遗漏项"
                maxLength={600}
                placeholder="例如 目标分支、讨论数量"
                value={must}
                onChange={(e) => requireAll(e.target.value)}
              />
            </label>
          </div>
          <div className="skill-compare-grid">
            {(before ? [before, after] : [after]).map((x) => {
              const details = inspectGuide(book, x, tool, words + "\n" + must);
              return (
                <section key={x.version}>
                  <b>
                    {x === before ? "原版" : "草稿"} v{x.version} · {x.name}
                  </b>
                  <p>{x.description}</p>
                  <p>{x.tools.join("、") || "待选工具"}</p>
                  {details.paths.map((s, i) => (
                    <p key={i}>{s}</p>
                  ))}
                  {details.errors.map((s) => (
                    <p className="skill-warning" key={s}>
                      {s}
                    </p>
                  ))}
                  <pre>{x.instructions}</pre>
                  {details.checks.map((row) => (
                    <p
                      key={row.word}
                      className={row.found.length ? "" : "skill-warning"}
                    >
                      {row.word} · {row.found.join("、") || "未见原词，请核对"}
                    </p>
                  ))}
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
