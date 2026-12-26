import { basename, dirname } from "node:path";
import {
  approvalLabels,
  Problem,
  type DirectApproval,
} from "../../../packages/protocol/src";
import { fingerprint } from "./agent-access";
import { running } from "./project-development";
import type { ProjectRecovery } from "./project-recovery";
import {
  contains,
  readPlan,
  type ReadPlan,
  type ProjectSnapshot,
} from "./project-snapshot";
import type { ProjectRoot } from "./store";

/** 首次授权和切换时在系统窗口展示真实范围，不把完全访问当成普通审批人的变化。 */
export function directWarning(mode: DirectApproval, tree = false) {
  const range =
    mode === "full"
      ? "完全访问会解除工作区沙箱限制，允许读写电脑上的其他文件及联网，无需逐次批准。"
      : "Codex 可读取项目外的文件，也可能写入系统临时目录。" +
        (mode === "user"
          ? "需要批准的操作将交给你确认。"
          : "额外操作可由 Codex 自动评审并放行，包括在沙箱外执行命令。");
  return (
    (tree ? "Worktree · " : "当前工作区 · ") +
    approvalLabels[mode] +
    (tree
      ? "\n在独立工作树中执行命令，停止或失败不会回滚。请核对工作树内的规则和项目脚本。\n"
      : "\n直接修改真实文件并执行项目命令，不建立副本。停止或失败不会回滚。只对可信项目授权。\n") +
    range
  );
}

/** 只生成运行描述。人工和自动审批共享受限线程，完全访问单独分段，不复用副本。 */
export function directWorkspace(
  plan: ReadPlan,
  scope: string,
  approval: DirectApproval,
): ProjectSnapshot {
  const { root, account, guides, base } = plan;
  const cwd = root.path;
  const trust = [cwd];
  while (trust.length < plan.levels) trust.unshift(dirname(trust[0]));
  const digest = fingerprint(plan);
  let closed = false;
  return {
    direct: { trust, approval },
    cwd,
    account,
    marker: "",
    extra: [],
    sources: guides.map((g) => g.file),
    key: fingerprint(["direct-v1", digest, scope, approval === "full"]),
    info: {
      direct: approval,
      folderId: root.id,
      name: basename(cwd),
      captured: Date.now(),
      files: 0,
      excluded: 0,
    },
    /** 真实源码允许变化，目录身份和说明改变则需重新授权。 */
    async verify() {
      if (closed || fingerprint(readPlan(root, account, base)) !== digest)
        throw new Problem("当前工作区或项目说明已变化，请重新授权");
    },
    /** 关闭只撤销引用，绝不删除用户目录。 */
    close() {
      closed = true;
    },
  };
}

/** 整轮占用真实目录，与副本发布、恢复及研发补丁共享同一执行锁。 */
export async function runDirect(
  root: ProjectRoot,
  recovery: ProjectRecovery,
  execute: () => Promise<unknown>,
) {
  if (
    [...running].some((p) => contains(p, root.path) || contains(root.path, p))
  )
    throw new Problem("当前工作区仍在使用，请稍后再试");
  recovery.check(root);
  running.add(root.path);
  try {
    await execute();
  } finally {
    running.delete(root.path);
  }
}
