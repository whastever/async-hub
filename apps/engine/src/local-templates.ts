import { randomUUID } from "node:crypto";
import {
  normalizedName,
  Problem,
  type TemplateRequest,
  type LocalTemplate,
  type LocalSnippet,
  type TemplateReplies,
} from "../../../packages/protocol/src";
import type { Store } from "./store";
import type { Reviews } from "./reviews";

/** 模板与外部手写指令只写本机独立记录。旧视图、已移除项目和无效角色不能覆盖现行模板。 */
export function localTemplates(db: Store, reviews: Reviews, m: TemplateRequest) {
  switch (m.op) {
    case "snippets":
      return db.records<LocalSnippet>("instructionSnippet");
    case "snippetRemove":
      return db.dropRecord("instructionSnippet", m.id);
    case "snippetImport": {
      const names = new Set(
        db.records<LocalSnippet>("instructionSnippet").map((s) => normalizedName(s.name)),
      );
      const result: TemplateReplies["snippetImport"] = [];
      db.tx(() => {
        for (const item of m.items) {
          const key = normalizedName(item.name);
          if (names.has(key)) result.push({ name: item.name, status: "重名跳过" });
          else if (names.size >= 64) result.push({ name: item.name, status: "容量已满" });
          else {
            const id = randomUUID();
            db.putRecord("instructionSnippet", id, { ...item, id });
            names.add(key);
            result.push({ name: item.name, status: "已导入" });
          }
        }
      });
      return result;
    }
    case "templates":
      return db.records<LocalTemplate>("template:" + m.kind);
    case "templateSave":
    case "templateReset": {
      const kind = m.op === "templateSave" ? m.value.kind : m.kind;
      const table = "template:" + kind;
      const previous = db.record<LocalTemplate>(table, m.scope);
      if (previous?.revision !== m.revision) throw new Problem("模板已变更，请刷新后再试");
      if (m.op === "templateReset") return db.dropRecord(table, m.scope);
      if (m.scope !== "default") {
        const valid = m.scope.startsWith("mr:")
          ? kind !== "personal" && reviews.targets().some((t) => t.projectKey === m.scope)
          : m.scope.startsWith("repo:")
            ? kind === "git" && !!db.record("repo", m.scope.slice(5))
            : kind !== "review" && db.chatProjects().some((p) => p.id === m.scope);
        if (!valid) throw new Problem("未找到匹配的项目，请刷新后再试");
      }
      const role = m.value.kind === "review" && m.value.role;
      if (role && !reviews.roles().some((x) => x.id === role.id && x.version === role.version))
        throw new Problem("所选角色修订不存在");
      const data: LocalTemplate = { scope: m.scope, revision: randomUUID(), value: m.value };
      db.putRecord(table, m.scope, data);
      return data;
    }
  }
}
