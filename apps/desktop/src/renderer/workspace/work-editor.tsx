import { PageLoading } from "../shared/loading";
import { SearchInput } from "../shared/search-input";
import { useEffect, useState } from "react";
import {
  linkKinds,
  reference,
  workspace,
  type Workspace,
  type Reference,
  type SpaceRecord,
} from "@orbit/protocol";
import { Sheet, NativeSelect } from "../shared/components";
import { reason } from "../connections/auth";
import {
  choices,
  relationNames,
  type DevProps,
  type Relation,
} from "./work-data";
const { call } = window.hub;
/** 新需求只保留本机数据，直到选择禅道并主动同步。 */
export function newSpace(): Workspace {
  return {
    id: crypto.randomUUID(),
    name: "",
    number: "",
    product: "",
    owner: "",
    status: "进行中",
    due: "",
    taskIds: [],
    members: [],
    presets: [],
    runs: [],
    roots: [],
    links: [],
    threads: [],
  };
}
/** 记录时间由引擎维护，不允许界面通过覆盖时间回写旧数据。 */
export function draftOf(space: SpaceRecord): Workspace {
  const { updated: _, ...draft } = space;
  return draft;
}
/** 以用户确认的勾选为准，关联模型和讨论本身不授予外发权限。 */
export function WorkEditor({
  initial,
  props,
  close,
  done,
}: {
  initial: Workspace;
  props: DevProps;
  close: () => void;
  done: (id: string) => void;
}) {
  const { state, data } = props;
  const [x, set] = useState(initial),
    [filter, search] = useState(""),
    [field, scope] = useState<Relation | "">(""),
    [tasks, taskIds] = useState(x.taskIds.join(", ")),
    [error, fail] = useState(""),
    [saving, busy] = useState(false);
  const [link, url] = useState(""),
    [title, name] = useState(""),
    [kind, choose] = useState<Reference["kind"]>("原单");
  const [matched, match] = useState<{ url: string; keys: string[] }>();
  const pasted = /^https?:\/\//i.test(filter.trim()) ? filter.trim() : "";
  const checked = reference.shape.url.safeParse(pasted).success;
  useEffect(() => {
    if (!pasted || !checked) return;
    let current = true;
    void call({ op: "workMatch", url: pasted }).then(
      (keys) => {
        if (current) match({ url: pasted, keys });
      },
      (e) => {
        if (current) fail(reason(e));
      },
    );
    return () => {
      current = false;
    };
  }, [pasted, checked, state]);
  const rows = choices(x, data, state).filter(
    (c) =>
      (!field || c.field === field) &&
      (pasted
        ? c.field === "members" &&
          matched?.url === pasted &&
          matched.keys.includes(c.id)
        : (c.name + " " + c.hint)
            .toLowerCase()
            .includes(filter.trim().toLowerCase())),
  );
  const dirty =
    JSON.stringify(initial) !== JSON.stringify(x) ||
    tasks !== initial.taskIds.join(", ") ||
    !!link ||
    !!title;
  /** 单独校验地址，避免把账号、令牌或本地路径混入普通链接。 */
  function add() {
    const item = reference.safeParse({
      id: crypto.randomUUID(),
      url: link,
      title: title || kind,
      kind,
      pinned: false,
    });
    if (!item.success) return fail("请填写不含凭据的 HTTP 或 HTTPS 链接");
    set({ ...x, links: [...x.links, item.data] });
    url("");
    name("");
    fail("");
  }
  /** 严格保存本地关联，失败保留全部编辑内容。 */
  async function save() {
    if (link || title) return fail("请先添加资料，或清空待添加的标题和地址");
    const result = workspace.safeParse({
      ...x,
      taskIds: [...new Set(tasks.split(/[,，\s]+/).filter(Boolean))],
    });
    if (!result.success)
      return fail("请检查需求名称、产品、状态和数字编号（含任务编号）");
    busy(true);
    fail("");
    try {
      const saved = await call({ op: "workSave", data: result.data });
      done(saved.id);
    } catch (e) {
      fail(reason(e));
    } finally {
      busy(false);
    }
  }
  return (
    <Sheet
      title={
        data.spaces.some((s) => s.id === x.id) ? "编辑需求与关联" : "新建需求"
      }
      dirty={dirty}
      close={close}
      foot={
        <button className="btn primary" disabled={saving} onClick={save}>
          保存需求
        </button>
      }
    >
      <div className="desk-form dev-form">
        <label>
          需求名称
          <input
            autoFocus
            value={x.name}
            onChange={(e) => set({ ...x, name: e.target.value })}
            maxLength={180}
          />
        </label>
        <label>
          禅道账号
          <NativeSelect
            value={x.authId || ""}
            onChange={(e) => set({ ...x, authId: e.target.value || undefined })}
          >
            <option value="">仅本机</option>
            {state.auths
              .filter((a) => a.s === 1)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} · {a.user}
                </option>
              ))}
          </NativeSelect>
        </label>
        <div className="dev-pair">
          {(
            [
              ["product", "产品 ID"],
              ["number", "需求编号"],
              ["owner", "负责人"],
              ["status", "当前状态"],
              ["due", "计划日期"],
            ] as const
          ).map(([k, title]) => (
            <label key={k}>
              {title}
              <input
                type={k === "due" ? "date" : "text"}
                value={x[k]}
                onChange={(e) => set({ ...x, [k]: e.target.value })}
              />
            </label>
          ))}
          <label>
            禅道任务编号
            <input
              placeholder="逗号分隔"
              value={tasks}
              onChange={(e) => taskIds(e.target.value)}
            />
          </label>
        </div>
        {data.spaces.some(s=>s.id===x.id&&(s.authId!==x.authId||s.number!==x.number||s.product!==x.product))&&
          <p className="warn">更换产品、编号或账号会同时解除原需求的远端文件引用，不会删除远端文件。</p>}
        <h3>资料与原单</h3>
        <p className="note">OSS 临时链接与 WebDAV 文件请在保存需求后使用「远端交付文件」。</p>
        <div className="dev-pair">
          <label>
            分类
            <NativeSelect
              value={kind}
              onChange={(e) => choose(e.target.value as Reference["kind"])}
            >
              {linkKinds.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </NativeSelect>
          </label>
          <label>
            资料名称
            <input value={title} onChange={(e) => name(e.target.value)} />
          </label>
        </div>
        <label>
          资料地址
          <input
            value={link}
            placeholder="粘贴原单、文档或设计稿链接"
            onChange={(e) => url(e.target.value)}
          />
        </label>
        <button className="btn" onClick={add}>
          添加资料
        </button>
        {x.links.map((d) => (
          <div className="dev-row" key={d.id}>
            <span>
              {d.kind} · {d.title}
              <small>{d.url}</small>
            </span>
            <button
              className="link"
              onClick={() =>
                set({
                  ...x,
                  links: x.links.map((v) =>
                    v === d ? { ...v, pinned: !v.pinned } : v,
                  ),
                })
              }
            >
              {d.pinned ? "取消固定" : "固定"}
            </button>
            <button
              className="link"
              onClick={() =>
                set({ ...x, links: x.links.filter((v) => v !== d) })
              }
            >
              解绑
            </button>
          </div>
        ))}
        <h3>关联已有内容</h3>
        <p className="note">
          候选需要手动勾选。关联预设会包含使用原参数提交的构建。取消勾选只在本机解绑，不删除原内容。
        </p>
        <div className="dev-pair">
          <NativeSelect
            aria-label="关联分类"
            value={field}
            onChange={(e) => scope(e.target.value as Relation | "")}
          >
            <option value="">所有类型</option>
            {Object.entries(relationNames).map(([k, v]) => (
              <option key={k} value={k}>
                {v} · {x[k as Relation].length}
              </option>
            ))}
          </NativeSelect>
          <SearchInput
            aria-label="搜索关联"
            placeholder="名称、分支、单号或原单地址"
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
        </div>
        <div className="dev-choices">
          {rows.map((c) => (
            <label key={c.field + c.id}>
              <input
                type="checkbox"
                checked={x[c.field].includes(c.id)}
                onChange={(e) =>
                  set({
                    ...x,
                    [c.field]: e.target.checked
                      ? [...x[c.field], c.id]
                      : x[c.field].filter((id) => id !== c.id),
                  })
                }
              />
              <span>
                {c.name}
                <small>{c.hint}</small>
                {c.why && <em>建议 · {c.why}</em>}
              </span>
            </label>
          ))}
          {!rows.length &&
            (pasted && checked && matched?.url !== pasted ? (
              <PageLoading variant="section" label="正在本机匹配原单" />
            ) : (
              <p className="note">
                {pasted && !checked
                  ? "请输入不含账号和凭据的原单地址"
                  : "没有匹配的关联。清单外的原单，可先用上方「资料与原单」保存地址。"}
              </p>
            ))}
        </div>
        {error && (
          <div role="alert" className="warn">
            {error}
          </div>
        )}
      </div>
    </Sheet>
  );
}
