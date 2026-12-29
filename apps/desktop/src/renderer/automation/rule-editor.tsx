import { TraceButton } from "./notice-trail";
import { useState,useEffect } from "react";
import {
  label,
  localDay,
  relayFields,
  ruleInput,
  ruleKinds,
  initialRule,
  mappingKey,
  type RuleInput,type FormalPattern,type DemandReplies,
  type RuleReview,
  type RuleRelay,
} from "@orbit/protocol";
import { NativeSelect, Sheet } from "../shared/components";
import { reason } from "../connections/auth";
import type { DevProps } from "../workspace/work-data";
const { call } = window.hub;
export const descriptions: Record<RuleInput["kind"], string> = {
  新增审核: "完整基准后被指定为审核人或草稿转正式。同一事件与基础提醒合并。",
  审核超时:
    "从确认本人待审起算，达到阈值后在完整检查时核对 GitLab 审核人。仅未审核时提醒一次。",
  "P1 指派": "本人负责的激活缺陷新指派或升为 P1。仅完整成功的查询可触发。",
  构建失败:
    "本机跟踪的构建从排队或构建中进入失败且已有编号。可授权读取指定 Job 的失败阶段和关键日志。",
  验收提醒:
    "同一账号、产品和需求的全部状态和全部优先级查询，从有激活缺陷变为全部已解决或关闭。范围收缩不触发。",
  日报草稿:
    "按所选星期和本机时间整理本地日报。已确认文字会保留，会议和工时待本人补充。",
};
/** 模拟运行不发送通知、不修改已读，只有独立启用动作才开始接收新事件。 */
export function RuleEditor({
  initial,
  props,
  close,
}: {
  initial: RuleInput;
  props: DevProps;
  close: () => void;
}) {
  const { state, data } = props;
  const [patterns,list]=useState<FormalPattern[]>([]),[boards,index]=useState<DemandReplies["demandIndex"]>([]);
  useEffect(()=>{void Promise.all([call({op:"demandPatterns"}),call({op:"demandIndex"})]).then(([p,b])=>{list(p);index(b)},()=>fail("无法加载任务模板"))},[]);
  const [r, set] = useState(initial),
    [error, fail] = useState(""),
    [results, review] = useState<RuleReview[]>(),
    [busy, wait] = useState(false),
    [checked, check] = useState(false);
  const [day, date] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return localDay(d.getTime());
  });
  const ci = r.kind === "构建失败",
    daily = r.kind === "日报草稿",
    zen = r.kind === "验收提醒" || r.kind === "P1 指派";
  const jobs = [
    ...new Map(
      [
        ...data.jobs,
        ...state.buildFavorites,
        ...state.buildPresets,
        ...state.builds,
      ].map((j) => [mappingKey(j), j]),
    ).entries(),
  ];
  const tasks = state.tasks.filter((t) => !t.arch && t.s === (zen ? 1 : 0));
  const bots = state.telegramBots.filter(
    (b) => b.status === "在线" && b.botId && b.owner,
  );
  /** 变更范围使上一次预览与启用确认失效。 */
  function patch(data: Partial<RuleInput>) {
    set({ ...r, ...data });
    review(undefined);
    check(false);
    fail("");
  }
  /** 预览与执行使用相同结构校验，超时和拒绝保留编辑内容。 */
  async function submit(action: "预览" | "保存" | "启用") {
    const result = ruleInput.safeParse(r);
    if (!result.success)
      return fail(
        "请核对名称、检查范围、时间和授权。验收必须选任务与需求，转发或自动读取日志必须固定任务或 Job。",
      );
    if (
      r.relay &&
      !bots.some(
        (x) =>
          x.id === r.relay?.bot &&
          x.owner === r.relay?.owner &&
          x.botId === r.relay?.botId,
      )
    )
      return fail("请重新选择已绑定的在线机器人，或取消外发");
    wait(true);
    fail("");
    try {
      if (action === "预览") {
        const from = new Date(day + "T00:00:00"),
          to = new Date(from);
        to.setDate(to.getDate() + 1);
        review(
          await call({
            op: "rulePreview",
            data: result.data,
            from: from.getTime(),
            to: to.getTime(),
          }),
        );
      } else {
        await call({
          op: "ruleSave",
          data: result.data,
          enabled: action === "启用",
          approval:r.draft&&r.relay?results?.[0]?.approval:undefined,
        });
        close();
      }
    } catch (e) {
      fail(reason(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet
      title="配置自动化规则"
      wide
      dirty={JSON.stringify(initial) !== JSON.stringify(r)}
      close={close}
      foot={
        <>
          <button
            className="btn"
            disabled={busy}
            onClick={() => submit("保存")}
          >
            保存并停用
          </button>
          <button
            className="btn primary"
            disabled={busy || !checked || !!(r.draft&&r.relay&&!results?.[0]?.approval)}
            onClick={() => submit("启用")}
          >
            确认启用
          </button>
        </>
      }
    >
      <div className="desk-form dev-form">
        <div className="dev-pair">
          <label>
            规则模板
            <NativeSelect
              value={r.kind}
              onChange={(e) =>
                patch({
                  draft:undefined,
                  ...initialRule(e.target.value as RuleInput["kind"], r.id),
                  space: undefined,
                  task: undefined,
                  job: undefined,
                  relay: undefined,
                })
              }
            >
              {ruleKinds.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </NativeSelect>
          </label>
          <label>
            规则名称
            <input
              value={r.name}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </label>
        </div>
        <p>{descriptions[r.kind]}</p>
        <label>
          需求范围
          <NativeSelect
            value={r.space ?? ""}
            onChange={(e) => patch({ space: e.target.value || undefined })}
          >
            <option value="">
              {r.kind === "验收提醒" ? "请选择需求" : "所有本机项目"}
            </option>
            {data.spaces.map((s) => (
              <option key={s.id} value={s.id}>
                {s.number} {s.name} / 产品 {s.product} ·{" "}
                {state.auths.find((a) => a.id === s.authId)?.name || "本机"}
              </option>
            ))}
          </NativeSelect>
        </label>
        {!ci && !daily && (
          <label>
            检查来源
            <NativeSelect
              value={r.task || ""}
              onChange={(e) => patch({ task: e.target.value || undefined })}
            >
              <option value="">
                {r.kind === "验收提醒" ? "请选择完整查询" : "全部对应检查任务"}
              </option>
              {tasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} · {state.conns.find((c) => c.id === t.conn)?.name}{" "}
                  {zen ? [t.target, t.status, t.priority].join(" / ") : ""}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        {r.kind === "审核超时" && (
          <label>
            等待小时
            <input
              type="number"
              min={1}
              max={8760}
              value={r.hours}
              onChange={(e) => patch({ hours: Number(e.target.value) })}
            />
          </label>
        )}
        {ci && (
          <>
            <label>
              Jenkins Job
              <NativeSelect
                value={r.job || ""}
                onChange={(e) => patch({ job: e.target.value || undefined })}
              >
                <option value="">全部跟踪的 Job</option>
                {r.job && !jobs.some(([key]) => key === r.job) && (
                  <option value={r.job} disabled>
                    来源已解除，请重选 Job
                  </option>
                )}
                {jobs.map(([key, j]) => (
                  <option key={key} value={key}>
                    {state.auths.find((a) => a.id === j.authId)?.name} ·{" "}
                    {j.job.join("/")}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <label>
              <input
                type="checkbox"
                disabled={!!r.draft}
                checked={r.logs}
                onChange={(e) => patch({ logs: e.target.checked })}
              />
              仅为所选 Job 读取失败阶段与有限日志，分析结果留在本机
            </label>
          </>
        )}
        {daily ? (
          <>
            <label>
              整理时间
              <input
                type="time"
                value={r.at}
                onChange={(e) => patch({ at: e.target.value })}
              />
            </label>
            <div className="desk-actions">
              {["日", "一", "二", "三", "四", "五", "六"].map((k, i) => (
                <label key={i}>
                  <input
                    type="checkbox"
                    checked={r.days.includes(i)}
                    onChange={(e) =>
                      patch({
                        days: e.target.checked
                          ? [...r.days, i]
                          : r.days.filter((x) => x !== i),
                      })
                    }
                  />
                  周{k}
                </label>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="dev-pair">
              <label>
                免打扰开始
                <input
                  type="time"
                  value={r.quietFrom}
                  onChange={(e) => patch({ quietFrom: e.target.value })}
                />
              </label>
              <label>
                免打扰结束
                <input
                  type="time"
                  value={r.quietTo}
                  onChange={(e) => patch({ quietTo: e.target.value })}
                />
              </label>
            </div>
            <p className="note">
              起止相同为关闭。规则提醒仍受工作时段和任务通知开关约束，已有基础通知请在工作台单独调整。
            </p>
          </>
        )}
        <label>触发动作
        <NativeSelect value={r.draft?.pattern??""} onChange={e=>{
          const p=patterns.find(x=>x.id===e.target.value);
          patch({draft:p?{pattern:p.id,version:p.version,limit:1}:undefined,notify:!p,relay:undefined,logs:false})
        }}><option value="">{daily?"生成日报草稿":"提醒与记录"}</option>
        {patterns.map(p=><option key={p.id} value={p.id}>创建任务 · 路径 {p.id.slice(0,8)} v{p.version} · {p.steps.length} 步</option>)}</NativeSelect></label>
        {!patterns.length&&<small>从需求画布提取已验收路径后，可按模板创建任务。</small>}
        {r.draft&&<>
        <label>接收位置<NativeSelect value={r.draft.canvas??""} onChange={e=>patch({draft:{...r.draft!,canvas:e.target.value||undefined}})}><option value="">新建本机草稿</option>{boards.map(b=><option key={b.id} value={b.id}>{b.goal}</option>)}</NativeSelect></label>
        <label>本次启用最多投递<input type="number" min={1} value={r.draft.limit} onChange={e=>patch({draft:{...r.draft!,limit:+e.target.value}})}/></label>
        {r.relay&&<label>私聊许可截止<input type="datetime-local" onChange={e=>patch({draft:{...r.draft!,until:new Date(e.target.value).getTime()||undefined}})}/></label>}
        <p>仅创建建议，不执行步骤。私聊须另选字段、期限并预览。{daily?"本次定时不生成日报。":"请选择具体监控任务或 Job。"}</p></>}
        <label hidden={!!r.draft}>
          <input
            type="checkbox"
            disabled={!!r.draft}
            checked={r.notify}
            onChange={(e) => patch({ notify: e.target.checked })}
          />
          本机提醒（始终保留执行记录）
        </label>
        {!daily && (
          <>
            <label>
              研发事件转发
              <NativeSelect
                value={r.relay?.bot || ""}
                onChange={(e) => {
                  const target = bots.find((b) => b.id === e.target.value);
                  patch({
                    relay: target
                      ? {
                          bot: target.id,
                          botId: target.botId!,
                          owner: target.owner!,
                          fields: ["事件"],
                        }
                      : undefined,
                  });
                }}
              >
                <option value="">不外发</option>
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name || b.username} · 机器人 {b.botId} → 私聊 {b.owner}
                  </option>
                ))}
                {r.relay && !bots.some((b) => b.id === r.relay?.bot) && (
                  <option value={r.relay.bot}>绑定已不可用</option>
                )}
              </NativeSelect>
            </label>
            {r.relay && (
              <>
                <div className="desk-actions">
                  {relayFields.map((f) => (
                    <label key={f}>
                      <input
                        type="checkbox"
                        checked={r.relay!.fields.includes(f)}
                        onChange={(e) => {
                          const relay: RuleRelay = r.relay!;
                          patch({
                            relay: {
                              ...relay,
                              fields: e.target.checked
                                ? [...relay.fields, f]
                                : relay.fields.filter((x) => x !== f),
                            },
                          });
                        }}
                      />
                      {f}
                    </label>
                  ))}
                </div>
                <p>
                  仅发送 Orbit
                  标识与勾选字段。不继承钉钉授权，取消外发后待发项作废。
                </p>
              </>
            )}
          </>
        )}
        <div className="dev-row">
          <span>
            <b>模拟运行</b>
            <small>
              基于最近保留的本机事件，不修改已读、不访问服务、不发送。
            </small>
          </span>
          <input
            type="date"
            aria-label="模拟日期"
            value={day}
            onChange={(e) => {
              date(e.target.value);
              review(undefined);
              check(false);
            }}
          />
          <button
            className="btn"
            disabled={busy || !day}
            onClick={() => submit("预览")}
          >
            预览命中
          </button>
        </div>
        {results && (
          <>
            <p>模拟命中 {results.filter((x) => x.hit).length} 项</p>
            <div className="dev-choices">
              {results.map((x, i) => (
                <div key={i}>
                  {x.hit ? "命中" : "跳过"} · {label(x.time)} · {x.why}{" "}
                  {x.event && (
                    <TraceButton
                      by="event"
                      id={x.event}
                      comparison={(x.hit ? "命中" : "跳过") + " · " + x.why}
                    />
                  )}
                </div>
              ))}
            </div>
          </>
        )}
        <label>
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => check(e.target.checked)}
          />
          已核对范围和动作，只处理启用后的新事件
        </label>
        {error && (
          <div role="alert" className="warn">
            {error}
          </div>
        )}
      </div>
    </Sheet>
  );
}
