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
