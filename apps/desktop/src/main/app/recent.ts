import { randomUUID } from "node:crypto";
import type { RecentAction, Request } from "@orbit/protocol";

/** 只投影操作名称和本地跳转标识，不保留请求、响应、错误文本、凭据或消息内容。 */
export function describeAction(cmd: Request, result: unknown, failed: boolean) {
  const saved =
    result &&
    typeof result === "object" &&
    "id" in result &&
    typeof result.id === "string"
      ? result.id
      : undefined;
  /** 结果由调用是否成功及业务语义决定，提交提醒和打开链接不视为已送达。 */
  function row(
    target: RecentAction["target"],
    title: string,
    id?: string,
    outcome: RecentAction["outcome"] = "完成",
  ): RecentAction {
    return {
      op: cmd.op,
      key: randomUUID(),
      time: Date.now(),
      target,
      title,
      id,
      outcome: failed ? "失败" : outcome,
    };
  }
  switch (cmd.op) {
    case "flowStart":
      return row("flow", "启动编排", saved, "已提交");
    case "flowControl":
      return row("flow", cmd.action + "编排", cmd.id);
    case "flowStep":
    case "flowProof":
    case "flowReview":
    case "flowModel":
      return row(
        "flow",
        cmd.op === "flowProof"
          ? "编排举证"
          : cmd.op === "flowReview"
            ? "编排复核"
            : cmd.op === "flowModel"
              ? "提交编排材料"
              : "编排节点 · " + cmd.action,
        cmd.id + "/" + cmd.node,
        cmd.op === "flowModel" ? "已提交" : "完成",
      );
    case "flowSign":
      return row("flow", "签收编排", cmd.id);
    case "flowSave":
      return row(
        "plan",
        "保存编排计划",
        saved ? saved + "/" + (cmd.plan.version + 1) : undefined,
      );
    case "flowAgent":
      return row("agent", "保存智能体", cmd.agent.id);
    case "flowAgentRemove":
      return row("agent", "移除智能体配置", cmd.id);
    case "flowSkillSave":
      return row(
        "skill",
        "保存技能",
        saved ? saved + "/" + (cmd.data.version + 1) : undefined,
      );
    case "recipeSave":
      return row(
        "recipe",
        "保存子流程",
        saved ? saved + "/" + (cmd.data.version + 1) : undefined,
      );
    case "save":
      return row(
        "task",
        cmd.id ? "更新任务" : "创建任务",
        typeof result === "string" ? result : cmd.id,
      );
    case "archive":
      return row("task", cmd.value ? "归档任务" : "恢复任务", cmd.id);
    case "preview":
      return row("tasks", "试查任务");
    case "authenticate":
      return row(
        "service",
        cmd.save ? "保存认证" : "测试认证",
        cmd.data.id ?? (cmd.save ? saved : undefined),
      );
    case "addService":
      return row("service", "添加服务", saved);
    case "connect":
      return row(
        "service",
        cmd.data.id ? "修改连接" : "创建连接",
        saved ?? cmd.data.id,
      );
    case "test":
    case "testAuth":
      return row("service", "测试认证", cmd.id);
    case "remove":
    case "removeAuth":
      return row(
        "service",
        cmd.op === "remove" ? "删除连接" : "移除认证",
        failed ? cmd.id : undefined,
      );
    case "telegramPrepare":
    case "telegramChatChoice":
      return;
    case "telegramBind":
      return row("service", "绑定 Telegram", saved);
    case "telegramRename":
      return row("service", "修改 Telegram 服务名称", cmd.id);
    case "telegramChat":
      return row(
        "service",
        cmd.choice ? "开启 Telegram 对话" : "关闭 Telegram 对话",
        cmd.id,
      );
    case "telegramSwitchModel":
      return row("service", "切换 Telegram 对话模型", cmd.id);
    case "telegramTest":
      return row("service", "测试 Telegram 消息", cmd.id);
    case "telegramRemove":
      return row("service", "移除 Telegram", failed ? cmd.id : undefined);
    case "telegramRoute":
      return row("service", "调整 Telegram 转发", cmd.data.bot);
    case "bindDws":
      return row("service", "接入钉钉", saved);
    case "testDws":
      return row(
        "service",
        "检查钉钉登录",
        cmd.id,
        result &&
          typeof result === "object" &&
          "renewalFailed" in result &&
          result.renewalFailed
          ? "失败"
          : "完成",
      );
    case "dwsOptions":
      return row("service", "更新消息接收设置", cmd.id);
    case "dwsNoticeTest":
      return row("messages", "测试钉钉提醒", undefined, "已提交");
    case "retryNotice":
      return row("log", "重试系统通知", cmd.id, "已提交");
    case "pref":
      if (cmd.data.pause !== undefined)
        return row("tasks", cmd.data.pause ? "暂停全局调度" : "恢复全局调度");
      if (cmd.data.auto !== undefined) return row("settings", "更新登录自启");
      if (cmd.data.alerts !== undefined) return row("settings", "更新系统通知");
      if (cmd.data.mode !== undefined) return row("settings", "切换主题");
      return;
    case "export":
      return row("settings", "生成配置备份");
    case "import":
      return cmd.commit ? row("settings", "导入配置") : undefined;
    case "open":
      return row(
        cmd.change ? "change" : "pending",
        "打开原单",
        cmd.id,
        "已提交",
      );
    case "read":
      return row("change", cmd.value ? "动态标为已读" : "动态标为未读", cmd.id);
    case "dwsHistory":
      return;
    case "readDws":
      return row(
        "messages",
        cmd.id ? "消息标为已读" : cmd.ids ? "所选消息已读" : "消息全部已读",
        cmd.id,
      );
    case "all":
    case "run":
      // 已创建的检查由执行记录提供进度和结果，只有提交失败才需要额外提示。
      return failed
        ? row("task", "提交检查", cmd.op === "run" ? cmd.id : undefined)
        : undefined;
    case "readScope":
      return row("change", cmd.source ? "当前来源已读" : "所有来源已读");
    case "history":
    case "detail":
    case "monitor":
    case "trayState":
    case "follow":
    case "noticePolicy":
    case "workMatch":
    case "workIndex":
    case "workSchedule":
    case "workScheduleSave":
    case "workSave":
    case "workRemove":
    case "workSync":
    case "workOpen":
    case "mrInspect":
    case "ciInspect":
    case "repoSelect":
    case "repoGrant":
    case "repoRefresh":
    case "repoRemove":
    case "repoOpen":
    case "briefFacts":
    case "briefList":
    case "briefSave":
    case "briefRemove":
    case "briefExport":
    case "taskSeed":
    case "taskSeeds":
    case "seedRemove":
    case "briefBuildOpen":
    case "ruleIndex":
    case "rulePreview":
    case "ruleSave":
    case "ruleDisable":
    case "ruleRemove":
    case "shortcutGet":
    case "shortcutSave":
    case "serviceScripts":
    case "serviceSave":
    case "serviceRemove":
    case "serviceStatus":
    case "serviceInfo":
    case "serviceStart":
    case "serviceStop":
    case "flowSkills":
    case "flowFeedback":
    case "flowSkillToggle":
    case "flowIndex":
    case "flowTrial":
    case "flowPlan":
    case "flowPreview":
    case "flowRead":
    case "flowModelPreview":
    case "recipeIndex":
    case "recipeExtract":
    case "recipePlan":
    case "flowReplay":
    case "flowCopy":
    // 回复内容、地址及路径不进入最近操作。
    case "browserControl":
    case "orbitMarket":
    case "nativeProvider":
    case "browserToolbar":
    case "replyBrowse":
    case "workspaceRuntime":
    case "terminalRun":
    case "replyOpen":
    case "replyReveal":
    case "replySave":
    case "standaloneChat":
    case "nativeMcp":
    case "localMcp":
    case "hostSettings":
    case "hostProfile":
    case "state":
    case "modelProxyHealth":
    case "chatProxy":
    case "chatProviders":
    case "codexAccounts":
    case "codexLogin":
    case "chatModels":
    case "chatCodexShortcuts":
    case "chatCodexTools":
    case "chatNativeDecision":
    case "chatToolDecision":
    case "chatToolRevoke":
    case "chatToolManual":
    case "chatCodexDirectory":
    case "chatCodexSkills":
    case "chatCodexModes":
    case "chatCodexEfforts":
    case "chatPrices":
    case "chatTest":
    case "chatSaveProvider":
    case "chatRemoveProvider":
    case "chatDefault":
    case "dataImport":
    case "treePolicy":
    case "treeChat":
    case "treeExcess":
    case "chatInventory":
    case "chatBatch":
    case "chatList":
    case "chatProjectDetail":
    case "chatSaveProjectInstructions":
    case "chatResourceIndex":
    case "chatMentions":
    case "chatMentionRead":
    case "chatSearch":
    case "chatHandoffList":
    case "chatHandoffCheck":
    case "chatHandoffSend":
    case "chatHandoffCancel":
    case "chatMaterials":
    case "chatHistoryStats":
    case "chatQuota":
    case "chatUsage":
    case "chatContent":
    case "chatRecall":
    case "chatRead":
    case "chatProgress":
    case "chatWorktrees":
    case "chatWorktreeOpen":
    case "chatWorktree":
    case "chatStorage":
    case "chatFolderReveal":
    case "chatFolders":
    case "chatFolderPick":
    case "chatFolderDiscard":
    case "chatFolderFiles":
    case "chatSourceList":
    case "chatSourceRead":
    case "chatSourceIDE":
    case "chatFolderRead":
    case "chatProject":
    case "chatRemoveProject":
    case "chatArchiveProject":
    case "chatUpdate":
    case "chatDelete":
    case "chatFork":
    case "chatSend":
    case "chatSendPreview":
    case "chatAccessSet":
    case "chatRecoveryStop":
    case "chatRecoveryList":
    case "chatRecoverWrite":
    case "chatDevelopmentPublish":
    case "chatTurnApply":
    case "chatTurnDiff":
    case "chatGitSummary":
    case "chatDevelopmentDiff":
    case "chatAccessCancel":
    case "chatAccessRevoke":
    case "chatProjectSend":
    case "chatQueue":
    case "chatQueueTake":
    case "chatAnswer":
    case "chatStop":
    case "ciMapping":
    case "ciCatalog":
    case "ciDetails":
    case "ciHistory":
    case "ciRunInputs":
    case "ciRunFeedback":
    case "ciOpen":
    case "ciFavorite":
    case "ciSave":
    case "ciRemove":
    case "ciStopTracking":
    case "ciRename":
    case "ciSubmit":
    case "list":
    case "localFonts":
    case "previewFolder":
    case "showSystemSettings":
    case "localVoices":
    case "voiceExample":
    case "permission":
    case "scheduleMenu":
    case "tray":
    case "reminderIndex":
    case "reminderReview":
    case "engineStatus":
    case "remoteFile":
    case "deliveryNodes":
    case "deliveryBuilds":
    case "deliveryCheck":
    case "deliveryRead":
    case "deliveryPreview":
    case "deliveryFreeze":
    case "workDelivery":
    case "flowSearch":
    case "flowAgentRead":
    case "noticeExecution":
    case "noticeTrail":
    case "assetList":
    case "flowSkillTrial":
    case "flowSkillImpact":
    case "flowSkillUpgrade":
    case "flowSignView":
    case "flowResumeView":
    case "flowRecheck":
    case "portableStatus":
    case "portableWrite":
    case "portableStop":
    case "portableInspect":
    case "portableApply":
    case "portableCancel":
    case "portableJobs":
    case "portableBind":
    case "portableDiscard":
    case "portableHistory":
    case "portableRead":
    case "cleanupInspect":
    case "cleanupCancel":
    case "cleanupApply":
    case "diagnosticFacts":
    case "diagnosticPreview":
    case "diagnosticExport":
    case "updateSchedule":
    case "updateCheck":
    case "updatePage":
    case "updateDownload":
    case "updateVerify":
    case "upgradeStatus":
    case "patchExport":
    case "patchBranches":
    case "patchCombine":
    case "patchVerify":
    case "patchFreeze":
    case "patchPreview":
    case "patchInspect":
    case "patchDecide":
    case "patchHistory":
    case "patchCheck":
    case "patchEvidence":
    case "labCheck":
    case "labRequest":
    case "labRevoke":
    case "demandTrace":
    case "demandSegments":
    case "demandPatterns":
    case "demandTrial":
    case "demandRemoval":
    case "demandRemove":
    case "demandMode":
    case "demandMetrics":
    case "draftIndex":
    case "draftRead":
    case "draftMaterials":
    case "draftPreview":
    case "draftGenerate":
    case "draftManual":
    case "draftChange":
    case "demandIndex":
    case "demandSuggestion":
    case "demandSync":
    case "demandHistory":
    case "demandCapture":
    case "demandSourceMatch":
    case "demandDocument":
    case "demandSearch":
    case "demandRead":
    case "demandPosition":
    case "demandProgress":
    case "demandStop":
    case "demandPreview":
    case "demandDecide":
    case "knowledgeModels":
    case "knowledgeBuild":
    case "knowledgeCancel":
    case "knowledgeUnindex":
    case "knowledgeIndex":
    case "knowledgeBind":
    case "knowledgeRevoke":
    case "knowledgeSearch":
    case "knowledgeClean":
    case "memoryList":
    case "memoryImpact":
    case "memoryPropose":
    case "memoryCorrect":
    case "memoryChange":
    case "capIndex":
    case "capPreview":
    case "capInstall":
    case "capCopy":
    case "capUpgrade":
    case "capToggle":
    case "capInspect":
    case "capProbe":
    case "capTrust":
    case "capRevoke":
    case "gitPreparation":
    case "reviewScope":
    case "reviewLink":
    case "reviewFile":
    case "codeNavigation":
    case "reviewList":
    case "reviewRole":
    case "reviewImport":
    case "reviewRead":
    case "reviewDraft":
    case "reviewPreview":
    case "reviewDecision":
    case "reviewControl":
    case "templates":
    case "templateSave":
    case "templateReset":
    case "snippets":
    case "snippetImport":
    case "snippetRemove":
    case "modelEvidence":
    case "toolPermissions":
    case "diskReport":
    case "treeCheck":
    case "desktopPulse":
    case "miniWindow":
    case "voiceAccess":
    case "dictation":
    case "keyStatus":
    case "saveRecording":
    case "transcribeRecording":
    case "voiceApp":
    case "waveLevel":
    case "captureOrbit":
    case "noticeTest":
    case "hookLog":
    case "dwsAccounts":
      return;
    default:
      // 新增命令需明确是否属于近期操作，避免静默遗漏。
      return cmd satisfies never;
  }
}
