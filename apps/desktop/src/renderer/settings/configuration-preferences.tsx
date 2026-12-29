import {RuntimeTools} from "./extensions/runtime-tools";
import {HostControls} from "./host/host-controls";
import { useState } from "react";
import { LockKeyhole } from "lucide-react";
import type { CodexAccount, HostOverview } from "@orbit/protocol";
import { NativeSelect, Option, Toggle } from "../shared/components";
import { Flag, Group, Pick, usePreset } from "./preference-controls";

type HostContext = {
  accounts?: CodexAccount[];
  id?: string;
  project?: string;
  base?: string;
  model?: string;
  draft: boolean;
  files: string;
  approval?: string;
  current: boolean;
  provider: boolean;
};

/** 配置可能含密钥，只保留可疑位置，不保存内容、不回显行文本。 */
function ConfigFile({ path }: { path: string }) {
  const [errors, report] = useState<{ line: number; column: number; reason: string }[]>(),
    [message, tell] = useState("");
  /** 限制选择范围，仅辅助定位明显的键值和节名错误。 */
  async function inspect(file?: File) {
    if (!file) return;
    report(undefined);
    if (file.name !== "config.toml" || file.size > 256 * 1024) {
      tell("找不到可用配置，请选择 256 KiB 以内的 config.toml。");
      return;
    }
    try {
      const lines = (await file.text()).split(/\r?\n/);
      const issues = lines.flatMap((line, i) => {
        const text = line.trim();
        const reason =
          text.startsWith("[") && !text.includes("]")
            ? "节名称缺少右括号"
            : /^[\w.-]+\s*=\s*(#.*)?$/.test(text)
              ? "缺少配置值"
              : /^[\w.-]+\s+[^=\s]/.test(text)
                ? "请检查等号"
                : "";
        return reason
          ? [
              {
                line: i + 1,
                column: reason === "缺少配置值" ? line.indexOf("=") + 2 : line.search(/\S/) + 1,
                reason,
              },
            ]
          : [];
      });
      report(issues.slice(0, 30));
      tell(
        "已检查 " +
          lines.length +
          " 行，疑似错误 " +
          issues.length +
          " 处。仅提示常见格式问题，最多列出前 30 处。",
      );
    } catch {
      tell("文件不存在或不可读，请重新选择。");
    }
  }
  return (
    <Group
      title="配置文件"
      scope="draft"
      note="可手动打开文件以核对错误位置。不会保存、修改或载入配置。"
    >
      <Option title="config.toml" hint={path}>
        <label className="btn pref-file">
          打开文件
          <input
            aria-label="打开 config.toml"
            type="file"
            accept=".toml"
            onChange={(e) => {
              void inspect(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </label>
      </Option>
      <p role="status" className="preference-hint">
        {message || "未选择文件。文件不存在时可取消选择。"}
      </p>
      {errors?.map((e) => (
        <details key={e.line}>
          <summary>
            config.toml · 行 {e.line}，列 {e.column}
          </summary>
          <p>{e.reason}。请在编辑器中检查此位置。</p>
        </details>
      ))}
    </Group>
  );
}

/** 域名草稿只接受单个主机名，列表不授予访问权。 */
function DomainRules() {
  const [group, setGroup] = useState("允许"),
    [input, write] = useState(""),
    [search, find] = useState("");
  const [rules, update] = useState<{ name: string; group: string }[]>([]);
  const name = input.toLowerCase().trim();
  const problem = !/^(?:\*\.)?(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/.test(name)
    ? "请输入完整域名，不含协议与路径。"
    : rules.some((r) => r.name === name)
      ? "域名已在列表中。"
      : "";
  return (
    <details>
      <summary>域名规则 · {rules.length}</summary>
      <p>临时核对允许和阻止的域名，切换主机后清空。</p>
      <div className="pref-toolbar">
        <NativeSelect
          aria-label="域名分组"
          value={group}
          onChange={(e) => setGroup(e.target.value)}
        >
          <option>允许</option>
          <option>阻止</option>
        </NativeSelect>
        <input
          className="input"
          aria-label="规则域名"
          placeholder="example.com"
          value={input}
          maxLength={253}
          onChange={(e) => write(e.target.value)}
        />
        <button
          className="btn"
          disabled={!!problem}
          onClick={() => {
            update([...rules, { name, group }]);
            write("");
          }}
        >
          添加域名
        </button>
      </div>
      {input && problem && <span role="alert">{problem}</span>}
      <input
        className="input"
        aria-label="搜索域名规则"
        type="search"
        placeholder="搜索域名"
        value={search}
        onChange={(e) => find(e.target.value)}
      />
      {["允许", "阻止"].map((g) => {
        const visible = rules.filter(
          (r) => r.group === g && r.name.includes(search.trim().toLowerCase()),
        );
        return (
          <div key={g}>
            <p>
              {g} · {visible.length}
            </p>
            {visible.map((r) => (
              <Option key={r.name} title={r.name}>
                <button
                  className="link"
                  onClick={() => update(rules.filter((other) => r !== other))}
                >
                  移除
                </button>
              </Option>
            ))}
          </div>
        );
      })}
    </details>
  );
}

/** 将真实的会话覆盖链与所选主机上的权限显示偏好区分开，策略只供查看。 */
export function ConfigurationPreferences({
  accounts = [],
  id,
  project,
  base,
  model,
  draft,
  files,
  approval,
  current,
}: HostContext) {
  const { prefs, change, flag } = usePreset();
  const [snapshot, inspect] = useState<HostOverview>();
  const [selected, select] = useState(id ?? "local"),
    [custom, mode] = useState(false);
  const account = accounts.find((a) => a.id === selected);
  const key = account?.id ?? "local",
    host = account?.name ?? "本地主机";
  const show = prefs.showCustomPermissions?.[key] === true;
  const path = account?.source === "managed" ? "独立登录目录 · " + host : "~/.codex";
  const active = (id ?? "local") === key;
  const reason = "在主机实际配置中核对。此处不能解除限制或变更审批。";
  const network = flag("sandboxNetwork");
  return (
    <>
      <Group
        title="全局配置"
        note="只读 · 展示 Orbit 当前可核对的来源。读取和应用操作仅针对所选主机。"
      >
        <Option
          title="用户配置"
          hint={
            "默认模型 · " + (base ?? "未设置") + " · 界面字号 " + (prefs.interfaceSize ?? "默认")
          }
        >
          本机
        </Option>
        <Option title="管理员配置" hint={reason}>
          <LockKeyhole size={14} /> 状态未知
        </Option>
        <details>
          <summary>继承与覆盖关系</summary>
          <p>本机默认 · {base ?? "未设置"}</p>
          <p>
            项目 · {project ?? "独立聊天"} · {project ? "按可用供应商筛选" : "继承全局配置"}
          </p>
          <p>
            {draft ? "草稿覆盖" : current ? "会话保留" : "继承可用默认值"} · 最终模型{" "}
            {model ?? "未选择"}
          </p>
          <p>
            实际文件访问 · {files} · 审批 {approval ?? "不适用"}
          </p>
        </details>
        <Option title="配置主机" hint="可按本机或已关联登录目录分别设置可见性。">
          <NativeSelect
            aria-label="配置主机"
            value={key}
            onChange={(e) => {
              select(e.target.value);
              inspect(undefined);
              mode(false);
            }}
          >
            <option value="local">本地主机</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} · {a.status}
              </option>
            ))}
          </NativeSelect>
        </Option>
      </Group>
      <ConfigFile key={key} path={path + "/config.toml"} />
      <Group
        title="智能体默认值"
        scope="local"
        note="以下选择仅在本机保存，不写入所选主机的配置文件。"
      >
        <Pick id="verbosity" title="输出详细程度" hint="部分模型只支持模型默认值。" />
        <Pick id="summary" title="推理摘要" hint="是否提供摘要及可用形式取决于模型。" />
        <Pick id="webSearch" title="网页搜索" hint="缓存只使用已索引内容，实时搜索需要联网。" />
        <details>
          <summary>保存与重载</summary>
          <p>
            {["summary", "webSearch", "verbosity"].some((k) =>
              Object.hasOwn(prefs.appliedPreferences ?? {}, k),
            )
              ? "已保存本机预设"
              : "使用初始预设"}{" "}
            · 尚未写入主机，无待重载配置。
          </p>
          <p>下方读取主机后可确认应用。仅修改这里的选项不会自动发送。</p>
        </details>
      </Group>
      <HostControls key={key} host={key} onInspect={inspect} />
      <Group title="自定义权限">
        <Option
          title="显示自定义选项"
          hint={"控制" + host + "的进阶权限设置和审批菜单。不会改变已有授权。"}
        >
          <Toggle
            label="显示自定义选项"
            on={show}
            change={(on) => {
              mode(false);
              void change({ showCustomPermissions: { [key]: on } });
            }}
          />
        </Option>
        <Option title="权限配置" hint={reason}>
          <NativeSelect
            aria-label="权限配置"
            value={show && custom ? "custom" : "current"}
            onChange={(e) => mode(e.target.value === "custom")}
          >
            <option value="current">
              {active ? (approval ?? "当前配置") : "未选择该主机的会话"}
            </option>
            {show && <option value="custom">自定义</option>}
            <option disabled>管理员限定 · 只读</option>
          </NativeSelect>
        </Option>
        {show && (
          <details key={key} open={custom} onToggle={(e) => mode(e.currentTarget.open)}>
            <summary>进阶权限详情</summary>
            <p>文件 · {active ? files : "请切换到该主机的会话查看"}</p>
            <p>网络 · {snapshot?.network ?? "未读取主机沙盒配置"}</p>
            {snapshot && <p>{snapshot.local}</p>}
            <p>受管限制 · {snapshot?.policy.join("，") || reason}</p>
            {snapshot?.layers.filter((line) => line.includes("文件权限")).map((line, i) =>
              <p key={i}>{line}</p>
            )}
          </details>
        )}
      </Group>
      {show && (
        <Group
          title="网络权限"
          scope="local"
          note="本机通用预设，不能更改沙盒、当前连接或管理员限制。"
        >
          <Flag id="sandboxNetwork" title="沙盒网络访问" hint="关闭时本地服务器预设也受限。" />
          <Flag
            id="localServer"
            title="本地服务器访问"
            disabled={!network}
            hint={
              network
                ? "当前预设 · " + (flag("localServer") ? "允许" : "关闭")
                : "受沙盒网络访问限制"
            }
          />
          <DomainRules key={key} />
        </Group>
      )}
      <RuntimeTools key={key} host={key} name={host} />
    </>
  );
}
