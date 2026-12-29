import { useEffect, useState } from "react";
import { Copy, Pencil, RotateCcw } from "lucide-react";
import {
  activeTemplate,
  branchIssue,
  checkNames,
  emptyTemplates,
  evidenceFormats,
  gitFields,
  languages,
  lengths,
  personalText,
  renderGit,
  reviewText,
  severities,
  styles,
  templateSave,
  type GitTemplate,
  type GitValues,
  type LocalTemplate,
  type ReviewRole,
  type ReviewTemplate,
  type Snapshot,
  type Template,
} from "@orbit/protocol";
import { NativeSelect, Option, Sheet, Toggle, type ExitGuard } from "../../shared/components";
import { PageLoading } from "../../shared/loading";
import type { SettingsSection } from "../settings";
import { PersonalizationSettings } from "./personalization-settings";
import { GitPreferences } from "../development/git-preferences";
import type { ReviewTarget } from "@orbit/protocol";
import { GitInstructions } from "../local-preferences";
import { ReviewPreferences } from "../development/review-settings";
import type { PreferenceProps } from "../desktop-preferences";

const { call } = window.hub;
type Props = PreferenceProps & {
  section: SettingsSection;
  confirmModelExit: ExitGuard;
  services: { focus?: string; state: Snapshot };
};
type Target = { id: string; name: string; label: string; targets?: ReviewTarget[] };
type Options = { rows: LocalTemplate[]; projects: Target[]; roles: ReviewRole[] };
const hints = {
  personal:
    "设置称呼、语言和回答习惯。可在「偏好与指令」中手动引用，或编辑模板开启自动应用。项目模板整套优先，手写项目指令仍需单独引用。",
  review: "在只读评审的「分配」中按目标推荐模板。套用后可编辑，发送仍需审批，结果只保存到本机。",
  git: "选择项目并填写本次变更，复制到自己的 Git 工具中使用。预览值只在本页保留，不操作仓库。",
};
const placeholders: GitValues = {
  type: "feat",
  scope: "desktop",
  id: "TASK-123",
  slug: "settings",
  title: "完善桌面设置",
  project: "Orbit",
  tests: "已验证设置保存和重启恢复",
};
const variables: GitValues = {
  type: "变更类型",
  scope: "影响模块",
  id: "事项编号",
  slug: "分支短名",
  title: "中文标题",
  project: "项目名称",
  tests: "验证结果",
};
const captions = { branch: "分支名", commit: "提交信息", description: "GitLab MR 描述" };
const fields = ["branch", "commit", "description"] as const;

/** 根据账号隔离的项目编号去重，已离开待办列表的项目仍可清除旧模板。 */
async function load(kind: Template["kind"]): Promise<Options> {
  const [rows, chat, index, catalog] = await Promise.all([
    call({ op: "templates", kind }),
    kind === "review" ? undefined : call({ op: "chatList" }),
    kind === "personal" ? undefined : call({ op: "reviewList" }),
    kind === "git" ? call({ op: "capIndex" }) : undefined,
  ]);
  const projects: Target[] = [
    { id: "default", name: "", label: kind === "personal" ? "个人默认" : "所有项目默认" },
  ];
  for (const p of chat?.projects ?? [])
    projects.push({ id: p.id, name: p.name, label: "对话项目 · " + p.name });
  for (const repo of catalog?.repos ?? [])
    projects.push({
      id: "repo:" + repo.id,
      name: repo.name,
      label: "本地仓库 · " + repo.name + " · " + repo.id.slice(0, 6),
    });
  for (const t of index?.targets ?? [])
    if (t.projectKey && !projects.some((p) => p.id === t.projectKey))
      projects.push({
        id: t.projectKey,
        targets: index?.targets.filter((target) => target.projectKey === t.projectKey),
        name: t.repo,
        label: [t.repo, t.account, t.host].join(" · "),
      });
  for (const row of rows)
    if (!projects.some((p) => p.id === row.scope))
      projects.push({
        id: row.scope,
        name: "",
        label: "当前清单外的项目 · " + row.scope.slice(-8),
      });
  return { rows, projects, roles: index?.roles ?? [] };
}

/** 模板按用途独立加载。只读列表中的目标不能触发登录、联网或目录扫描。 */
export function TemplateSettings({ section, confirmModelExit, services, prefs, change }: Props) {
  const kind = section === "personal" || section === "git" ? section : "review";
  const [data, set] = useState<Options>(),
    [scope, pick] = useState(services.focus ?? "default"),
    [error, fail] = useState(""),
    [retry, reload] = useState(0);
  const [editing, edit] = useState(false),
    [reset, clear] = useState(false),
    [notice, say] = useState("");
  useEffect(() => {
    let live = true;
    fail("");
    set(undefined);
    void load(kind).then(
      (value) => {
        if (live) set(value);
      },
      () => {
        if (live) fail(kind === "review" ? "审查仓库与模板载入失败" : "模板载入失败");
      },
    );
    return () => {
      live = false;
    };
  }, [kind, retry]);
  if (!data)
    return error ? (
      <p role="alert">
        {error}{" "}
        <button className="btn" onClick={() => reload(retry + 1)}>
          重试
        </button>
      </p>
    ) : (
      <PageLoading variant="section" label="正在读取本机模板" />
    );
  const selected = data.projects.find((p) => p.id === scope) ?? data.projects[0];
  const own = data.rows.find((x) => x.scope === selected.id),
    active = activeTemplate(data.rows, selected.id);
  const current = active?.value ?? emptyTemplates[kind];
  const local = selected.id !== "default";
  /** 写入成功后再替换预览。重置项目可回到个人默认，重置默认只影响未覆盖项目。 */
  function changed(saved?: LocalTemplate) {
    const rows = data!.rows.filter((r) => r.scope !== selected.id);
    if (saved) rows.push(saved);
    set({ ...data!, rows });
    edit(false);
    clear(false);
    fail("");
    say(saved ? "保存成功" : "已恢复继承");
  }
  return (
    <>
      {kind === "personal" && <PersonalizationSettings accounts={services.state.codexAccounts} />}
      {kind === "git" && (
        <>
          <GitInstructions {...{ prefs, change }} />
          <GitPreferences />
        </>
      )}
      {kind === "review" && (
        <ReviewPreferences
          prefs={prefs}
          change={change}
          selected={selected.id}
          projects={data.projects}
          connected={services.state.conns.some((c) => c.s === 0 && c.active)}
          choose={(id) => { pick(id); say(""); fail(""); }}
        />
      )}
      <p className="note">{hints[kind]}</p>
      <div className="pref-toolbar">
        <NativeSelect
          aria-label="模板适用项目"
          value={selected.id}
          onChange={(e) => {
            pick(e.target.value);
            say("");
            fail("");
          }}
        >
          {data.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </NativeSelect>
        <button
          className="btn primary"
          disabled={local && !selected.name}
          onClick={() => edit(true)}
        >
          <Pencil size={14} />
          {local && !own ? "创建项目覆盖" : "编辑模板"}
        </button>
        {own && (
          <button className="btn" onClick={() => clear(true)}>
            <RotateCcw size={14} />
            {local ? "移除覆盖" : "恢复默认"}
          </button>
        )}
      </div>
      <small role="status">
        {notice && notice + " · "}
        {own
          ? local
            ? "已覆盖默认模板"
            : "已保存默认模板"
          : active
            ? "继承已保存的默认模板"
            : kind === "git"
              ? "内置模板"
              : "示例 · 保存后可在" + (kind === "personal" ? "对话中使用" : "评审中套用")}
      </small>
      {current.kind === "git" ? (
        <GitPreview key={selected.id} template={current} project={selected.name} />
      ) : (
        <TemplateText value={current} roles={data.roles} />
      )}
      {local && own && (
        <details className="pref-detail">
          <summary>对照默认模板</summary>
          <TemplateText
            value={data.rows.find((r) => r.scope === "default")?.value ?? emptyTemplates[kind]}
            roles={data.roles}
          />
        </details>
      )}
      {editing && (
        <EditTemplate
          value={current}
          scope={selected.id}
          revision={own?.revision}
          roles={data.roles}
          guard={confirmModelExit}
          done={changed}
          close={() => edit(false)}
        />
      )}
      {reset && own && (
        <Sheet
          center
          title={local ? "移除项目覆盖？" : "恢复默认模板？"}
          close={() => {
            clear(false);
            fail("");
          }}
          foot={
            <button
              className="btn danger"
              onClick={() =>
                void call({
                  op: "templateReset",
                  scope: selected.id,
                  kind,
                  revision: own.revision,
                }).then(
                  () => changed(),
                  (e) => fail(e.message),
                )
              }
            >
              确认移除
            </button>
          }
        >
          <p>只删除此范围的本机模板，已生成的草稿和历史不变。</p>
          {error && (
            <p className="danger" role="alert">
              {error}
            </p>
          )}
        </Sheet>
      )}
    </>
  );
}

/** 绑定明确修订，不默认跟随未来角色升级。 */
function roleLabel(roles: ReviewRole[], value: ReviewTemplate) {
  const role = roles.find((r) => r.id === value.role?.id && r.version === value.role.version);
  return role
    ? role.name + " · v" + role.version
    : value.role
      ? "角色修订不可用"
      : "沿用分配时选择的角色";
}

/** 编辑过程与实际引用、补充材料使用同一段纯文本。 */
function TemplateText({ value, roles }: { value: Template; roles: ReviewRole[] }) {
  return (
    <div className="pref-detail">
      {value.kind === "review" && <small>评审角色 · {roleLabel(roles, value)}</small>}
      {value.kind === "git" ? (
        fields.map((k) => (
          <div key={k}>
            <small>{captions[k]}</small>
            <pre className="pref-text">{value[k]}</pre>
          </div>
        ))
      ) : (
        <pre className="pref-text">
          {value.kind === "personal" ? (value.automatic ? "自动应用于桌面对话" : "仅手动引用") + "\n\n" + personalText(value) : reviewText(value)}
        </pre>
      )}
    </div>
  );
}

/** 下拉值均来自共享协议，不能写入任意格式或权限字段。 */
function Choice<T extends string>({
  label,
  value,
  options,
  change,
}: {
  label: string;
  value: T;
  options: readonly T[];
  change: (value: T) => void;
}) {
  return (
    <label>
      {label}
      <NativeSelect aria-label={label} value={value} onChange={(e) => change(e.target.value as T)}>
        {options.map((s) => (
          <option key={s}>{s}</option>
        ))}
      </NativeSelect>
    </label>
  );
}
/** 弹窗保留未保存的修改，保存前校验普通文本、角色和检查项。 */
function EditTemplate({
  value,
  roles,
  scope,
  revision,
  guard,
  done,
  close,
}: {
  value: Template;
  roles: ReviewRole[];
  scope: string;
  revision?: string;
  guard: ExitGuard;
  done: (item: LocalTemplate) => void;
  close: () => void;
}) {
  const [v, set] = useState(value),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const req = { op: "templateSave" as const, scope, revision, value: v };
  const valid = templateSave.safeParse(req).success;
  /** 传回打开时的修订，另一处先保存时保留草稿供核对。 */
  async function save() {
    wait(true);
    try {
      done(await call(req));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet
      title={scope === "default" ? "编辑默认模板" : "编辑项目覆盖"}
      dirty={JSON.stringify(v) !== JSON.stringify(value)}
      exitGuard={guard}
      close={close}
      foot={
        <button className="btn primary" disabled={busy || !valid} onClick={() => void save()}>
          保存模板
        </button>
      }
    >
      {v.kind === "personal" && (
        <Option
          title="自动应用于桌面对话"
          hint="每轮将偏好和补充说明发送给所选模型，包括第三方接口。关闭后从下一轮生效，已发送的内容可能留在原生线程中。"
        >
          <Toggle
            label="自动应用于桌面对话"
            on={!!v.automatic}
            change={(automatic) => set({ ...v, automatic })}
          />
        </Option>
      )}
      {v.kind === "personal" && (
        <div className="pref-grid">
          <label className="pref-label">
            如何称呼你
            <input
              className="input"
              placeholder="可选，留空不指定"
              maxLength={64}
              value={v.salutation ?? ""}
              onChange={(e) => set({ ...v, salutation: e.target.value || undefined })}
            />
          </label>
          <Choice
            label="回答语言"
            value={v.language}
            options={languages}
            change={(language) => set({ ...v, language })}
          />
          <Choice
            label="输出格式"
            value={v.format}
            options={styles}
            change={(format) => set({ ...v, format })}
          />
          <Choice
            label="说明详略"
            value={v.detail}
            options={lengths}
            change={(detail) => set({ ...v, detail })}
          />
        </div>
      )}
      {v.kind === "review" && (
        <>
          <div className="pref-toolbar" role="group" aria-label="检查重点">
            {checkNames.map((name) => (
              <label key={name}>
                <input
                  type="checkbox"
                  checked={v.checks.includes(name)}
                  onChange={(e) =>
                    set({
                      ...v,
                      checks: e.target.checked
                        ? [...v.checks, name]
                        : v.checks.filter((n) => n !== name),
                    })
                  }
                />{" "}
                {name}
              </label>
            ))}
          </div>
          <div className="pref-grid">
            <Choice
              label="最低严重度"
              value={v.severity}
              options={severities}
              change={(severity) => set({ ...v, severity })}
            />
            <Choice
              label="证据格式"
              value={v.evidence}
              options={evidenceFormats}
              change={(evidence) => set({ ...v, evidence })}
            />
            <label>
              角色修订
              <NativeSelect
                aria-label="模板角色"
                value={v.role ? v.role.id + ":" + v.role.version : ""}
                onChange={(e) => {
                  const role = roles.find((r) => r.id + ":" + r.version === e.target.value);
                  set({ ...v, role: role ? { id: role.id, version: role.version } : undefined });
                }}
              >
                <option value="">沿用当前角色</option>
                {roles.map((r) => (
                  <option key={r.id + r.version} value={r.id + ":" + r.version}>
                    {r.name} · v{r.version} · {r.id.slice(0, 6)}
                  </option>
                ))}
              </NativeSelect>
            </label>
          </div>
          <div className="pref-toolbar">
            <Toggle
              label="列出测试缺口"
              on={v.testing}
              change={(testing) => set({ ...v, testing })}
            />
            列出测试缺口
          </div>
        </>
      )}
      {v.kind === "git" ? (
        <>
          <p className="note">
            可用变量　{gitFields.map((k) => "{" + k + "} " + variables[k]).join("　")}
          </p>
          {fields.map((k) => (
            <label className="pref-label" key={k}>
              {captions[k]}
              <textarea
                className="input"
                aria-label={captions[k] + "模板"}
                value={v[k]}
                rows={k === "branch" ? 1 : k === "commit" ? 3 : 8}
                maxLength={k === "branch" ? 160 : k === "commit" ? 3000 : 6000}
                onChange={(e) => set({ ...v, [k]: e.target.value })}
              />
            </label>
          ))}
        </>
      ) : (
        <label className="pref-label">
          补充说明
          <textarea
            aria-label="模板补充说明"
            className="input"
            rows={4}
            maxLength={v.kind === "personal" ? 3000 : 1600}
            value={v.extra}
            onChange={(e) => set({ ...v, extra: e.target.value })}
          />
        </label>
      )}
      {!valid ? (
        <p role="alert" className="danger">
          请补齐必填项，移除敏感字段、控制字符或分支名换行。评审至少选择一项检查。
        </p>
      ) : (
        <>
          <h3>内容预览</h3>
          <TemplateText value={v} roles={roles} />
        </>
      )}
      {error && (
        <p role="alert" className="danger">
          {error}
        </p>
      )}
    </Sheet>
  );
}

/** 示例数据全部可改，复制只写用户明确选择的一段文字。 */
function GitPreview({ template, project }: { template: GitTemplate; project: string }) {
  const [values, set] = useState({ ...placeholders, project: project || placeholders.project }),
    [notice, say] = useState("");
  /** 更新单项示例后，清除上一份内容的复制回执。 */
  const change = (key: keyof GitValues, value: string) => {
    set({ ...values, [key]: value });
    say("");
  };
  return (
    <>
      <div className="pref-grid">
        {gitFields.map((k) => (
          <label key={k}>
            {variables[k]}
            <input
              aria-label={variables[k]}
              className="input"
              value={values[k]}
              maxLength={500}
              onChange={(e) => change(k, e.target.value)}
            />
          </label>
        ))}
      </div>
      <p role="status" className="note">
        {notice || "示例值可直接修改，以下为实际复制内容。"}
      </p>
      {fields.map((k) => {
        const text = renderGit(template[k], values);
        const error = k === "branch" ? branchIssue(text) : !text.trim() ? "请补齐内容" : "";
        return (
          <div key={k} className="pref-detail">
            <div className="line">
              <strong>{captions[k]}</strong>
              <span className="flex" />
              <button
                className="btn"
                aria-label={"复制" + captions[k]}
                disabled={!!error}
                onClick={() =>
                  void navigator.clipboard.writeText(text).then(
                    () => say("已复制" + captions[k]),
                    () => say("剪贴板不可用，请手动复制"),
                  )
                }
              >
                <Copy size={14} />
                复制
              </button>
            </div>
            <pre className="pref-text">{text}</pre>
            {error && <small className="danger">{error}</small>}
          </div>
        );
      })}
    </>
  );
}
