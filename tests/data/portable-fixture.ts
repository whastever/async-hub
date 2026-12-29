import { randomUUID } from "node:crypto";
import {
  initialRule,
  mappingKey,
  builtinAgents,
  builtinSkills,
  builtins,
  skillKey,
  type ChatChoice,
} from "../../packages/protocol/src";
import type { Store } from "../../apps/engine/src/store";
import { seedDelivery } from "../engine/iteration-fixture";

/** 只在临时库构造跨服务授权、私人输入和可迁移配置，分别带上可识别的测试标记。 */
export function migrationFixture(db: Store) {
  const { plan, ci, space, task, ...more } = seedDelivery(db);
  const job = { authId: ci.id, user: ci.user, job: ["web", "refund"] };
  const preset = {
    ...job,
    id: randomUUID(),
    group: "联调",
    name: "发起测试",
    values: { branch: "参数不会导出" },
  };
  db.putPreset(preset);
  db.setBuildFavorite(job, true);
  const rule = {
    ...initialRule("构建失败", randomUUID()),
    job: mappingKey(job),
    logs: true,
    enabled: true,
    revision: randomUUID(),
    since: 10,
    relay: { bot: randomUUID(), botId: 1234, owner: 3456, fields: ["编号"] },
  };
  db.putRecord("rule", rule.id, rule);
  const stale = randomUUID(),
    key = JSON.stringify([stale, "已过期"]);
  db.putRecord("ruleQueue", key, {
    key,
    rule: stale,
    id: randomUUID(),
    revision: randomUUID(),
    event: {
      id: randomUUID(),
      time: 1,
      kind: "构建失败",
      tag: "已过期",
      where: { kind: "构建", id: randomUUID() },
      code: "1",
      project: "临时授权",
      status: "失败",
    },
  });
  const other = {
    ...initialRule("验收提醒", randomUUID()),
    task: more.bug.id,
    space: space.id,
    enabled: true,
    revision: randomUUID(),
    since: 1,
  };
  db.putRecord("rule", other.id, other);
  const thread = randomUUID(),
    turn = randomUUID(),
    choice: ChatChoice = {
      providerId: randomUUID(),
      model: "示例模型",
      mode: "chat",
      effort: "auto",
      protocol: "chat",
      host: "https://model.example.test",
    };
  db.putChatThread({
    id: thread,
    choice,
    title: "对照演练",
    pinned: false,
    archived: false,
    updated: 12,
  });
  db.putChatTurn(thread, {
    id: turn,
    choice,
    time: 12,
    input: {
      text: "独立消息\ntoken=示例秘密",
      files: [{ name: "说明.txt", type: "text", data: "仅附件" }],
    },
    reply: "独立答案",
    providerName: "供应商别名",
    status: "生成中",
  });
  const seed = {
    id: randomUUID(),
    time: 1,
    goal: "退款",
    scope: "两个端",
    inputs: "草稿材料",
    criteria: "字段一致",
    output: "报告",
    original: "对话原文",
    thread,
    turn,
  };
  db.putRecord("seed", seed.id, seed);
  const skill = {
    ...builtinSkills[0],
    id: "sample",
    version: 1,
    name: "额外检查",
    needs: [],
  };
  db.putRecord("skill", skillKey(skill), skill);
  const role = {
    ...builtinAgents[1],
    id: "sample",
    name: "协助人",
    revision: 2,
    skills: [{ id: skill.id, version: 1 }],
    choice,
  };
  db.putRecord("agent", role.id, role);
  db.putRecord("agentHistory", "sample:1", { ...role, revision: 1 });
  const recipe = {
    ...builtins[0],
    id: "example",
    title: "退款子流程",
    version: 1,
    includes: [],
  };
  db.putRecord("recipe", "example:1", recipe);
  db.putRecord("follow", "dummy", {
    key: "私有跟进标识",
    note: "演练跟进",
    until: 50000,
  });
  plan.inputs = "计划材料";
  db.putTask({ ...task, on: true });
  return {
    plan,
    ci,
    space,
    task,
    ...more,
    preset,
    rule,
    role,
    skill,
    other,
    seed,
    thread,
    turn,
  };
}
