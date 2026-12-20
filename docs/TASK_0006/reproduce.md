# 可复制的本机复现片段

[评审首页](../TASK_0006.md) · [验证记录与其余场景](evidence.md) · [待办问题](actions.md) · [范围问题](coverage.md)

适用于 `69fefd0`。在仓库根目录、已有依赖和 Node 22.23.2 环境中运行。下列片段只使用内存库、人工示例和通知替身，不启动桌面程序。`rtk proxy` 是本工作区的命令前缀。

## 当前输出

```text
提醒 99 1 1 true
提醒 100 0 0 true
转换 不能写远端 H5 必填
试跑 99 已结束 待验证 6
试跑 100 已结束 待验证 0
```

“提醒”的列依次为后来追加的成功构建数、仍可见的待办数、通知请求数和已提醒标记。“转换”展示转入计划的范围与验收文本。“试跑”的最后一列是正式节点反馈数。这些是评审时的观测值，修复后的预期见各问题的验收说明。

## 运行方法

```sh
rtk proxy node --import tsx --input-type=commonjs <<'NODE'
const { randomUUID } = require("node:crypto")
const { flowFixture, examplePlan, supply } = require("./tests/flow-fixture.ts")
const { parseSeed, releasePlan } = require("./packages/protocol/src/index.ts")

/** 使用内存库和替身，在两个相邻的列表边界核对到期提醒。 */
async function checkNotice(n) {
  const f = flowFixture({ after: () => {} })
  try {
    let sent = 0
    f.host.notify = () => { sent += 1 }
    const t = Date.now(), authId = randomUUID(), id = randomUUID()
    const base = { authId, user: "demo", time: t, job: ["A"] }
    f.db.putBuild({ ...base, id, number: 1, status: "失败" })
    const key = "ci:" + id
    await f.engine.handle({ op: "follow", key, data: { until: t + 86400000, status: "待跟进" } })
    for (let i = 1; i <= n; i++) {
      f.db.putBuild({ ...base, id: randomUUID(), job: ["B"], time: t + i, number: i, status: "成功" })
    }
    f.advance(86403000)
    f.engine.tick()
    f.engine.tick()
    const { todos } = await f.engine.handle({ op: "workIndex" })
    console.log("提醒", n, todos.length, sent, f.db.record("follow", key).reminded)
  } finally {
    f.engine.close()
  }
}

/** 比较原文、转入计划的条件和正式检查的节点反馈窗口。 */
async function checkConversion() {
  const raw = "范围：Web、H5\n约束：不能写远端\n验收：Web 必填\n验收：H5 必填"
  const seed = { id: randomUUID(), time: Date.now(), ...parseSeed("验证退款", raw) }
  const draft = releasePlan(examplePlan(["web", "h5"]).subjects, seed)
  console.log("转换", draft.scope, draft.nodes.find(n => n.id === "manual").check)
  const f = flowFixture({ after: () => {} })
  try {
    const plan = examplePlan(["web"])
    const first = await supply(await f.start(await f.preview(plan)), f.post)
    await f.call({ op: "flowSign", id: first.id, at: first.report.time,
      by: "本机样例", reason: "核对完成", exceptions: [] })
    for (let count = 1; count <= 100; count++) {
      f.advance(1000)
      const preview = await f.call({ op: "flowPreview", id: plan.id, version: 1, branch: "C.web" })
      const done = await supply(await f.start(preview), f.post)
      if (count >= 99) {
        const rows = await f.call({ op: "flowFeedback" })
        console.log("试跑", count, done.phase, done.report.grade, rows.length)
      }
    }
  } finally {
    f.engine.close()
  }
}

checkNotice(99).then(() => checkNotice(100)).then(checkConversion).catch(e => {
  console.error(e.message)
  process.exitCode = 1
})
NODE
```

测试夹具原本由测试运行器负责收尾。这个片段在每段的 `finally` 中关闭引擎。Node 可能额外打印 SQLite 实验性提示。
