import { randomUUID } from "node:crypto";
import type {
  DemandBoard,
  DemandRoom,
  DemandTurn,
} from "../../../packages/protocol/src";
import { reviseRequirement } from "./demand-coverage";
import { addNode } from "./demand-graph";

/** 用普通人工节点和可追溯的本机问答演示需求拆解，不预置执行、验收或外发授权。 */
export function seedMessageCenter(
  board: DemandBoard,
  discuss: (room: DemandRoom, question: string, answer: string) => DemandTurn,
) {
  const root = board.nodes[0];
  root.name = "消息中心";
  root.scope = "Web 端系统通知和审批提醒 · 本机示例";
  root.check = "按场景复核实时提醒、断线补偿和已读同步，汇总后由本人签收";
  root.delivery = "消息中心验收单";
  root.sign = true;
  discuss(
    board.rooms[0],
    "想给 Web 端做一个消息中心，新消息及时提醒，离线后也不能漏。",
    "先确定范围，再分别讨论推送、前端和接口。三项就绪后联调，最后按场景验收。",
  );

  /** 子任务的讨论、目标、交付物和验收条件在同一次新建中保存。 */
  function topic(
    parent: string,
    name: string,
    question: string,
    goal: string,
    check: string,
    delivery: string,
  ) {
    const node = addNode(board, name, parent);
    Object.assign(node, { goal, check, delivery });
    const turn = discuss(board.rooms.at(-1)!, question, goal);
    return { node, turn };
  }
  const scope = topic(
    root.id,
    "需求范围",
    "第一版要支持哪些消息？",
    "只做 Web 端系统通知和审批提醒，暂不做私信和移动推送。",
    "两类通知可区分，范围外消息不进入列表",
    "消息类型清单",
  );
  const push = topic(
    root.id,
    "实时推送",
    "怎么让用户及时看到新消息？",
    "服务端主动通知，掉线后恢复连接并补齐缺失消息。",
    "在线能收到提醒，断线恢复不漏不重",
    "推送方案",
  );
  const tech = topic(
    push.node.id,
    "技术选型",
    "采用 SSE 推送新消息，已读操作走 HTTP。",
    "目前只需要服务端单向通知。若增加双向聊天，再评估 WebSocket。",
    "验证单向推送和代理超时后的恢复",
    "技术选型记录",
  );
  board.marks.push({
    id: randomUUID(),
    room: tech.node.id,
    turn: tech.turn.id,
    part: "提问",
    time: tech.turn.time,
    revision: board.revision,
    by: "本人",
    recipients: [],
  });
  const reconnect = topic(
    push.node.id,
    "断线重连",
    "网络不稳定时如何恢复？",
    "断开后逐步增加重试间隔，网络恢复时立即重连。",
    "模拟连续掉线，恢复后只保留一条连接",
    "重连验证记录",
  );
  const replay = topic(
    push.node.id,
    "消息补偿",
    "离线期间的消息会丢吗？",
    "用最后收到的消息 ID 补拉缺口，列表按消息 ID 去重。",
    "离线期间新增两条，重连后各出现一次",
    "补偿验证记录",
  );
  reconnect.node.deps = [tech.node.id];
  replay.node.deps = [tech.node.id];
  const ui = topic(
    root.id,
    "前端交互",
    "消息中心怎么展示？",
    "点击顶部铃铛打开消息列表，选择一条查看详情，已读状态同步到未读数。",
    "列表、详情和未读数在操作后保持一致",
    "交互说明",
  );
  discuss(
    board.rooms.at(-1)!,
    "如果列表里没有消息，或者只想看未读呢？",
    "可以继续拆成「空状态」和「筛选」两项。空状态要区分暂无消息和没有匹配结果，切换筛选时保留已读状态。",
  );
  topic(
    ui.node.id,
    "消息列表",
    "先看哪些消息？",
    "默认按时间倒序展示，未读消息用圆点标识。",
    "分页追加无重复，未读标识可识别",
    "列表交互稿",
  );
  topic(
    ui.node.id,
    "消息详情",
    "看完详情还能回到原位置吗？",
    "在侧栏打开详情，关闭时保留列表滚动位置。",
    "关闭详情后回到原消息",
    "详情交互稿",
  );
  topic(
    ui.node.id,
    "已读管理",
    "点开就算已读吗？",
    "详情加载成功后标为已读，失败时保留未读提示。",
    "重复打开不重复扣减，失败时可重试",
    "已读状态表",
  );
  const api = topic(
    root.id,
    "接口设计",
    "前后端要约定哪些数据？",
    "约定分页游标、消息 ID、详情和标记已读的接口。",
    "重复标记已读结果一致，游标能连续翻页",
    "接口契约",
  );
  const integration = topic(
    root.id,
    "开发联调",
    "什么时候可以联调？",
    "推送、前端和接口就绪后串联发送、展示和已读流程。",
    "一条真实测试通知可从推送追踪到已读",
    "联调记录",
  );
  integration.node.deps = [
    scope.node.id,
    push.node.id,
    ui.node.id,
    api.node.id,
  ];
  const test = topic(
    root.id,
    "测试验收",
    "最后要验证什么？",
    "按正常收取、断网恢复和重复打开三个场景逐项验收。",
    "三个场景均附操作记录与核对结果",
    "场景验收报告",
  );
  test.node.deps = [integration.node.id];
  // 叶子任务逐项验收，父节点负责汇总，避免同一要求登记两次。
  const parents = new Set(board.nodes.map((n) => n.parent));
  for (const n of board.nodes.filter((n) => !parents.has(n.id))) {
    reviseRequirement(
      board,
      {
        kind: "调整要求",
        title: n.name,
        nodes: [n.id],
        required: true,
        reason: "本机消息中心示例",
      },
      randomUUID(),
    );
  }
  return ui.node.id;
}
