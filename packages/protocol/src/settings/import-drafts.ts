import type { AgentConfig } from "../flow/flow";
import type { SkillSpec } from "../skills/skill-types";
import type { ImportedDefinition } from "../data/data-effects";
import { blank, previewAddress, type Server } from "../extensions/server-settings";
import { redact } from "../workspace/workspace";

/** 兼容旧候选。疑似认证片段或已脱敏的说明禁止作为完整指令、地址或命令带入编辑器。 */
export function sensitiveImport(text: string) {
  return (
    redact(text) !== text ||
    /\[已隐藏|(?:https?|wss?):\/\/[^\s/]*@|https?:\/\/\S+[?#]|(?:--?(?:password|token|secret|api[-_]?key|user|cookie|header)|-[uH])(?:\s+|=)|\b(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|(?:令牌|口令|凭据|passphrase|credential|auth|private[-_]?key)\s*[:：=]|^\s*(?:env|headers?|credentials?|permissions?|trusted|allowed-tools|tools|model)\s*[:=]/im.test(
      text,
    )
  );
}

/** 勾选只允许保存公开字段。到达编辑器前再次检查旧数据、手写命令和协议长度限制。 */
export function importIssue(r: ImportedDefinition) {
  if (!r.name.trim() || !r.detail.trim()) return "缺少名称或内容";
  if ([r.name, r.detail, r.source].some(sensitiveImport))
    return "含疑似凭据、授权字段或脱敏内容，请移除后重新导入";
  if (r.category === "智能体" && r.detail.length > 4000)
    return "角色职责超过 4,000 字，请精简后重新导入";
  if ((r.category === "命令" || r.category === "技能") && r.name.length > 80)
    return "技能名称超过 80 字，请缩短后重新导入";
  if (r.category === "MCP 服务器" && !serverCandidate(r))
    return "仅支持不带认证信息的 HTTPS 地址或单个程序名";
  return "";
}

/** 从允许的地址或单一程序名新建空认证配置，绝不复用任何旧服务器的引用。 */
function serverCandidate({ name, detail }: ImportedDefinition): Server | undefined {
  const url = /^HTTP · (\S+)$/u.exec(detail)?.[1];
  if (url && previewAddress(url) && !/%(?:00|0[ad]|23|3f|40)/i.test(url)) {
    return { ...blank, name, mode: "流式 HTTP", url };
  }
  const command = /^STDIO · ([\p{L}\p{N}_.:/\\-]+)$/u.exec(detail)?.[1];
  if (command) return { ...blank, name, command };
}

type Draft =
  | { kind: "智能体"; initial: AgentConfig }
  | { kind: "技能"; initial: SkillSpec }
  | { kind: "MCP 服务器"; initial: Server };

/** 只在逐条确认后调用。新角色、技能始终使用新标识，模型、工具和依赖均不沿用。 */
export function importDraft(r: ImportedDefinition): Draft {
  const issue = importIssue(r);
  if (issue) throw Error(issue);
  if (r.category === "MCP 服务器") {
    const initial = serverCandidate(r);
    if (initial) return { kind: "MCP 服务器", initial };
  }
  if (r.category === "智能体") {
    return {
      kind: "智能体",
      initial: {
        id: crypto.randomUUID(),
        name: r.name,
        duty: r.detail,
        format: "",
        verification: "",
        tools: [],
        skills: [],
      },
    };
  }
  if (r.category === "命令" || r.category === "技能") {
    return {
      kind: "技能",
      initial: {
        id: crypto.randomUUID(),
        name: r.name,
        version: 0,
        description: "由外部" + r.category + "转换，使用前请人工核对说明。",
        instructions: r.detail,
        tools: ["人工举证"],
        needs: [],
      },
    };
  }
  throw Error("仅可转入相应的本机审核列表");
}
