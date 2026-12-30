import {
  enabledModels,
  modelRoute,
  type ChatChoice,
  type CodexModel,
  type ModelProvider,
  type ChatReadAccess,
} from "./chat";

type Connection = Omit<ModelProvider, "hasKey">;
export type RuntimeConditions = {
  model?: CodexModel;
  catalogRead?: boolean;
  accountIssue?: string;
  interactive?: boolean;
  questions?: boolean;
  project?: "revoked" | "read" | "write" | "other";
  scoped?: boolean;
  tool?: boolean;
  allowProjects?: boolean;
  plugins?: boolean;
};
export type Availability = {
  state: "支持" | "有条件" | "不可用" | "未验证";
  reason: string;
  source: string;
};

/** 每次目录返回、选择或派发都以实际协议和身份匹配，不能按模型名复用另一条线路。 */
export function matchesConnection(p: Connection, choice: ChatChoice) {
  return (
    p.enabled &&
    p.id === choice.providerId &&
    p.host === choice.host &&
    p.codexAuthId === choice.codexAuthId &&
    modelRoute(p, choice.model).protocol === choice.protocol &&
    enabledModels(p).includes(choice.model)
  );
}

/** 历史快照不签发项目授权。真实授权也只对当前供应商生效。 */
export function projectCondition(
  choice: ChatChoice,
  grant?: ChatReadAccess,
  revoked?: boolean,
): RuntimeConditions["project"] {
  if (!grant) return revoked ? "revoked" : undefined;
  if (grant.providerId !== choice.providerId) return "other";
  return grant.direct || grant.development?.kind === "edit" ? "write" : "read";
}

/** 计划模式保留原生提问通道，其他偏好仅在桌面普通对话生效。 */
export function canReceiveQuestions(
  choice: ChatChoice,
  conditions: Pick<RuntimeConditions, "interactive" | "questions">,
) {
  return (
    choice.protocol === "codex" &&
    conditions.interactive !== false &&
    (choice.mode === "plan" || conditions.questions !== false)
  );
}

/** 当前证据只描述本次接收方及工作方式。历史调用、价格和模型名称不授予任何能力。 */
export function modelCapabilities(
  choice: ChatChoice,
  conditions: RuntimeConditions = {},
) {
  const local = choice.protocol === "codex";
  const model =
    local && conditions.model?.model === choice.model
      ? conditions.model
      : undefined;
  const runtime = model?.runtime;
  const plan = choice.mode === "plan";
  const desktop = conditions.interactive !== false;
  const project = conditions.project;
  const scoped = plan || conditions.scoped || project || conditions.tool;
  /** 单项能力始终携带判断理由和可追溯依据。 */
  function fact(
    state: Availability["state"],
    reason: string,
    source: string,
  ): Availability {
    return { state, reason, source };
  }
  const off = fact(
    "不可用",
    "当前接口仅传递对话和附件，不提供 Codex 原生操作",
    choice.protocol,
  );
  const unavailable = conditions.accountIssue
    ? fact("不可用", conditions.accountIssue, "连接与认证")
    : local && !model
      ? conditions.catalogRead
        ? fact(
            "不可用",
            "本机 Codex 目录中没有该模型，请重新选择",
            "当前模型目录",
          )
        : fact("未验证", "尚未读取当前账号的模型目录", "本机目录")
      : undefined;
  const native =
    unavailable ??
    (!local
      ? off
      : !runtime
        ? fact("未验证", "需重新读取当前运行时信息", "本机目录")
        : undefined);
  const projectIssue =
    native ??
    (conditions.allowProjects === false
      ? fact("不可用", "供应商已关闭项目访问", "供应商设置")
      : !runtime?.managed || !runtime.identified
        ? fact("不可用", "项目操作需要可核实的独立登录", "登录握手")
        : !runtime.projectReady
          ? fact(
              "不可用",
              "当前系统或 Codex 版本未经项目权限验证",
              "版本与平台",
            )
          : project === "revoked"
            ? fact(
                "不可用",
                "原授权已失效，请重新授权或切回普通对话",
                "当前会话",
              )
            : project === "other"
              ? fact("不可用", "授权属于另一条连接，请重新选择", "当前会话")
              : !project
                ? fact("有条件", "需要在项目中单独授权", "项目授权")
                : plan && project === "write"
                  ? fact(
                      "不可用",
                      "请先切换至项目只读或副本只读，再进入计划",
                      "工作模式",
                    )
                  : undefined);
  const actions =
    native ??
    (!desktop
      ? fact("不可用", "后台任务不接收桌面交互", "任务类型")
      : undefined);
  const evidence = runtime?.version ? "Codex " + runtime.version : "Codex 握手";
  const modeReason = plan
    ? "计划模式不提供这项操作"
    : "当前权限或专用工具模式不支持此操作";
  return {
    session:
      unavailable ??
      fact(
        "支持",
        local
          ? "当前账号目录包含该模型"
          : "按已选接口发送，实际连通性取决于服务",
        local ? evidence : choice.protocol,
      ),
    image:
      unavailable ??
      (runtime?.image === undefined
        ? fact(
            "未验证",
            "接口可携带图片，模型未明确声明支持",
            local ? "模型目录" : choice.protocol,
          )
        : runtime.image
          ? fact("支持", "模型声明可接收图片", "输入类型")
          : fact(
              "不可用",
              "当前模型仅接收文字，请移除图片或切换模型",
              "输入类型",
            )),
    reasoning:
      unavailable ??
      (local
        ? model?.efforts.length
          ? fact("支持", model.efforts.join(" / "), "模型目录")
          : fact("不可用", "当前模型未声明推理档位，请使用自动", "模型目录")
        : choice.protocol === "messages"
          ? fact("不可用", "该接口只支持自动推理强度", choice.protocol)
          : fact(
              "有条件",
              "可提交推理档位，实际支持取决于网关",
              choice.protocol,
            )),
    speed:
      unavailable ??
      (!local
        ? off
        : model?.fastTier
          ? fact("支持", "可选标准或快速，快速可能消耗更多额度", "模型速度档位")
          : fact(
              "不可用",
              "当前模型不再支持切换速度，请恢复默认速率或重新选择模型",
              "模型速度档位",
            )),
    question:
      actions ??
      (!canReceiveQuestions(choice, conditions)
        ? fact("不可用", "普通对话提问已关闭", "交互偏好")
        : fact(
            "支持",
            plan
              ? "计划中保留提问入口"
              : "可接收本轮原生提问，是否提问由模型决定",
            evidence,
          )),
    approval:
      actions ??
      (plan ? fact("不可用", modeReason, "工作模式") : projectIssue) ??
      (project === "write"
        ? fact("有条件", "仅处理本轮授权范围内的原生请求", "项目授权和审批策略")
        : fact("不可用", "只读或计划模式不开放开发审批", "工作模式")),
    resume:
      actions ??
      (project && projectIssue
        ? projectIssue
        : !runtime?.managed || !runtime.identified
          ? fact("不可用", "本机关联或身份未确认，只允许临时线程", "登录握手")
          : scoped && !project
            ? fact("不可用", modeReason, "工作模式")
            : fact(
                "有条件",
                "需相同登录目录、线程检查点及匹配的原生能力",
                "线程绑定",
              )),
    tools:
      actions ??
      (plan || conditions.scoped || project
        ? fact("不可用", modeReason, "工作模式")
        : conditions.plugins === false
          ? fact("不可用", "插件已停用", "交互偏好")
          : fact("有条件", "须明确添加工具并通过权限检查", "工具授权")),
    project:
      projectIssue ??
      fact(
        "支持",
        project === "write" ? "开发授权在本会话生效" : "仅限已授权的只读范围",
        "当前会话",
      ),
    steer:
      actions ??
      (plan || conditions.scoped || conditions.tool
        ? fact("不可用", modeReason, "工作模式")
        : projectIssue && project
          ? projectIssue
          : fact(
              "有条件",
              "仅限正在生成且没有提问或审批阻塞的兼容文本",
              "当前轮次",
            )),
  };
}

export type ModelCapabilities = ReturnType<typeof modelCapabilities>;
export const capabilityLabels: Record<keyof ModelCapabilities, string> = {
  session: "对话",
  image: "图片输入",
  reasoning: "推理档位",
  speed: "快速档",
  question: "原生提问",
  approval: "开发审批",
  resume: "原生续聊",
  tools: "指定工具",
  project: "项目访问",
  steer: "即时引导",
};

/** 未声明图片类型的旧服务维持兼容。明确拒绝时不可自动删图、换档或切换供应商。 */
export function modelRequestIssue(
  choice: ChatChoice,
  conditions: RuntimeConditions,
  image = false,
) {
  const caps = modelCapabilities(choice, conditions);
  if (caps.session.state === "不可用") return caps.session.reason;
  if (choice.effort !== "auto") {
    if (choice.protocol === "messages") return caps.reasoning.reason;
    if (
      choice.protocol === "codex" &&
      conditions.catalogRead &&
      !conditions.model?.efforts.includes(choice.effort)
    )
      return "本机 Codex 不支持该模型的所选推理强度，请重新进入对话并选择";
  }
  if (choice.speed && caps.speed.state === "不可用") return caps.speed.reason;
  if (image && caps.image.state === "不可用") return caps.image.reason;
  if (conditions.project && caps.project.state === "不可用")
    return caps.project.reason;
}
