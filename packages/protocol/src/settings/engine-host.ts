// 引擎的常规调度周期也是状态采样周期。三次未到只警示，不判断进程已退出。
export const engineBeatMs = 5000;
export const engineWriterExit = 81;

/** 只投影用于核对本机任务的身份和状态，不含正文、参数、服务地址、文件路径和许可。 */
export type EngineTask = {
  kind:
    | "监控"
    | "对话"
    | "引导"
    | "消息队列"
    | "流程"
    | "构建"
    | "自动化"
    | "智能体";
  id: string;
  target?: string;
  stage: string;
  since?: number;
};
export type EngineBeat = {
  instance: string;
  sequence: number;
  at: number;
  pid: number;
  work: EngineTask[];
};
export type EngineOwner = {
  instance: string;
  started: number;
  pid?: number;
  beat?: number;
  work: EngineTask[];
};
export type EngineStatus = {
  main: string;
  pid: number;
  state: "启动中" | "正常" | "心跳延迟" | "失联" | "退出中";
  current?: EngineOwner;
  previous?: EngineOwner & { exit: number; code: number };
  recovered: EngineTask[];
};
