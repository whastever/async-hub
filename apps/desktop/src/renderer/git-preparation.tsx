import { useEffect, useState } from "react";
import type {
  FolderProject,
  GitPreparation,
  GitPreparationView,
} from "../../../../packages/protocol/src";
import { NativeSelect, Option } from "./components";
import { Group, usePreset } from "./preference-controls";

/** 按已绑定的独立目录准备本机请求。偏好变动后须重新核对，旧草稿不会偷偷改用新的分支或租约。 */
export function GitPreparationPanel({ github = false }: { github?: boolean }) {
  const { flag, choice } = usePreset();
  const [projects, list] = useState<FolderProject[]>(),
    [selected, choose] = useState("");
  const [data, update] = useState<GitPreparationView>(),
    [busy, wait] = useState(false),
    [note, say] = useState("");
  const [base, pick] = useState(""),
    [account, login] = useState(""),
    [title, write] = useState(""),
    [body, edit] = useState("");
  useEffect(() => {
    let live = true;
    void window.hub.call({ op: "chatFolders" }).then(
      (result) => {
        if (live) list(result);
      },
      () => {
        if (live) say("未能读取已绑定的项目目录。");
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const folders =
    projects?.flatMap((p) =>
      p.folders.map((f) => ({
        ...f,
        label: p.name + " / " + f.name,
        key: p.id + ":" + f.id,
        project: p.id,
      })),
    ) ?? [];
  const root = folders.find((f) => f.key === selected) ?? folders[0];
  const draft = data?.draft;
  const stale =
    draft &&
    (draft.merge !== choice("merge") ||
      (draft.push !== "常规推送") !== flag("lease") ||
      (draft.status === "草稿") !== flag("draftPr"));
  const policy = data?.policy;
  const incompatible =
    draft &&
    policy &&
    !(draft.merge === "普通合并" ? policy.merge : policy.squash);
  /** 先选仓库，再选基准。平台信息必须经独立许可，本机保存时还需检查当前偏好和引用。 */
  async function run(kind: GitPreparation["action"]["kind"]) {
    if (!root) return;
    wait(true);
    say("");
    try {
      const spec = {
        project: root.project,
        folder: root.id,
        base: base || undefined,
      };
      const action: GitPreparation["action"] =
        kind === "inspect"
          ? { kind, ...spec }
          : kind === "policy"
            ? {
                kind,
                ...spec,
                version: draft!.version,
                account: account || data?.accounts[0]?.id,
              }
            : { kind, ...spec, version: draft!.version, title, body };
      const result = await window.hub.call({ op: "gitPreparation", action });
      if (github && result.provider !== "GitHub")
        throw Error("当前项目不属于 GitHub，请选择 GitHub 仓库。");
      update(result);
      if (kind === "inspect") {
        login("");
        write(result.draft?.title ?? "");
        edit(result.draft?.body ?? "");
      }
      if (kind === "save")
        say("已保存到 Orbit 本机。没有创建、合并或推送远端内容。");
    } catch (e) {
      say((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <Group
      title={github ? "GitHub 本机项目" : "准备本机 PR 或 MR"}
      note="读取已绑定仓库的 Git 引用和本地提交。这里只生成可编辑的本机申请，不改动 Git 或远端。平台能力需单独联网核对。"
    >
      <Option
        title="项目仓库"
        hint={
          root?.path ??
          (projects ? "请先为项目绑定仓库目录。" : "正在读取目录…")
        }
      >
        <NativeSelect
          aria-label="请求仓库"
          value={root?.key ?? ""}
          disabled={!folders.length || busy}
          onChange={(e) => {
            choose(e.target.value);
            update(undefined);
            pick("");
            login("");
            say("");
          }}
        >
          {folders.map((f) => (
            <option key={f.key} value={f.key}>
              {f.label}
              {f.available ? "" : " · 失效"}
            </option>
          ))}
        </NativeSelect>
        <button
          className="btn"
          disabled={!root?.available || busy}
          onClick={() => void run("inspect")}
        >
          {base ? "重新生成请求" : "读取本机分支"}
        </button>
      </Option>
      {data && (
        <>
          <p>
            {data.provider} · {data.origin} / {data.repository}
          </p>
          <Option title={"来源 · " + data.branch} hint={data.head}>
            <NativeSelect
              aria-label="请求目标分支"
              value={base}
              disabled={busy}
              onChange={(e) => {
                pick(e.target.value);
                say("");
              }}
            >
              <option value="">选择不同的目标分支</option>
              {data.branches.map((b) => (
                <option key={b}>{b}</option>
              ))}
            </NativeSelect>
            <button
              className="btn"
              disabled={!base || busy}
              onClick={() => void run("inspect")}
            >
              生成本机请求
            </button>
          </Option>
          {!data.branches.length && <p>尚无其他可用的本地或跟踪分支。</p>}
          {base && data.base === base && draft && (
            <>
              <p>
                {draft.status} · {draft.merge} · {data.changes} 个文件变化 ·
                基准 {data.revision}
              </p>
              <p>
                推送策略 · {draft.push}。
                {data.upstream
                  ? "本地跟踪引用领先当前分支 " +
                    data.behind +
                    " 次，落后 " +
                    data.ahead +
                    " 次。"
                  : "没有同名跟踪引用。"}
              </p>
              {draft.lease && (
                <p>
                  预期租约 · refs/heads/{data.branch} = {draft.lease}
                  。仅来自本机 origin
                  跟踪引用，可能过期。远端不匹配时必须停止，不能改用无条件强推。
                </p>
              )}
              <p>只能核对本机范围，不能据此确认远端分支保护或个人写权限。</p>
              <Option
                title="平台能力"
                hint={
                  policy
                    ? policy.source +
                      " · 普通合并" +
                      (policy.merge ? "可用" : "不可用") +
                      " · 压缩合并" +
                      (policy.squash ? "可用" : "不可用") +
                      " · 请求功能" +
                      (policy.draft === undefined
                        ? "待核实"
                        : policy.draft
                          ? "已启用"
                          : "已停用")
                    : "尚未核实。自建 GitLab 仅使用已验证的只读连接，GitHub 仅公开查询。"
                }
              >
                {data.accounts.length > 0 && (
                  <NativeSelect
                    aria-label="合并能力账号"
                    value={account || data.accounts[0].id}
                    disabled={busy}
                    onChange={(e) => {
                      login(e.target.value);
                      update({ ...data, policy: undefined });
                    }}
                  >
                    {data.accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </NativeSelect>
                )}
                <button
                  className="btn"
                  disabled={
                    busy ||
                    !!stale ||
                    (data.provider === "GitLab" && !data.accounts.length)
                  }
                  onClick={() => void run("policy")}
                >
                  联网核对能力
                </button>
              </Option>
              {stale && <p role="alert">Git 偏好已变化，请重新核对并生成。</p>}
              {incompatible && (
                <p role="alert">该仓库不支持首选的合并方式，请调整偏好。</p>
              )}
              {data.instruction && (
                <details>
                  <summary>PR 编写指引 · 仅供本机核对</summary>
                  <pre className="pref-text">{data.instruction}</pre>
                </details>
              )}
              <input
                className="input"
                aria-label="本机请求标题"
                value={title}
                maxLength={240}
                disabled={busy}
                onChange={(e) => write(e.target.value)}
              />
              <textarea
                className="input"
                aria-label="本机请求说明"
                value={body}
                maxLength={12000}
                disabled={busy}
                rows={6}
                onChange={(e) => edit(e.target.value)}
              />
              {data.previous && (
                <button
                  className="link"
                  disabled={busy}
                  onClick={() => {
                    write(data.previous!.title);
                    edit(data.previous!.body);
                  }}
                >
                  载入上次保存的文字
                  {data.previous.version !== draft.version
                    ? "（基准或偏好已变化）"
                    : ""}
                </button>
              )}
              <button
                className="btn"
                disabled={busy || !title.trim() || !!stale || !!incompatible}
                onClick={() => void run("save")}
              >
                保存本机请求
              </button>
            </>
          )}
        </>
      )}
      {note && <p role="status">{note}</p>}
    </Group>
  );
}
