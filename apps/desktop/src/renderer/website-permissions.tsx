import { useBrowser } from "./browser-connection";
import type {
  LocalBrowsing,
  SiteCategory,
} from "../../../../packages/protocol/src";
import { useState } from "react";
import {
  trustedOrigin,
  type BrowserAgentAction,
} from "../../../../packages/protocol/src";
import { NativeSelect, Option } from "./components";
import {
  Flag,
  Group,
  Pick,
  ScopeCheck,
  usePreset,
} from "./preference-controls";

const agentPolicies: [BrowserAgentAction, string, string][] = [
  ["browse", "浏览许可", "控制智能体能否浏览该来源。"],
  ["download", "下载许可", "与网站自动下载分开。"],
  ["upload", "上传许可", "上传前仍须核对文件与目标站点。"],
  [
    "webTools",
    "网站工具权限",
    "控制网页可见文字提取。不会执行第三方网页注册的脚本或工具。",
  ],
  ["historyAccess", "历史记录访问", "限制单次浏览工具读取当前站点的历史。"],
];
const standard = ["询问", "允许", "阻止"];
const allow = ["允许", "阻止"];
const sites: [SiteCategory, string, string[]][] = [
  ["摄像头", "系统拒绝时站点授权不会生效。", standard],
  ["麦克风", "此处只针对网站，听写在语音设置中管理。", standard],
  ["位置", "管理允许或拒绝定位的网站。", standard],
  ["剪贴板", "仅针对网页请求的剪贴板访问。", standard],
  ["通知", "不影响 Orbit 任务通知。", standard],
  ["声音", "仅控制站点播放声音，不改变应用提示音。", ["允许", "静音"]],
  ["JavaScript", "更改后通常需要重新加载网页。", allow],
  ["图像", "不影响聊天附件或预览。", allow],
  ["第三方 Cookie", "阻止可能导致跨站登录失效。", ["阻止", "允许"]],
  ["自动下载", "控制连续下载，不授予智能体访问文件的权限。", standard],
  [
    "后台同步",
    "仅设置已信任 HTTPS 网页的权限。当前内置浏览器不运行后台同步任务，关闭网页后也不会继续联网。",
    ["阻止", "允许"],
  ],
  ["嵌入内容", "按嵌入来源列出例外，其他来源继承默认值。", standard],
  [
    "弹出式窗口和重定向",
    "仅限浏览宿主，连接器仍禁止重定向。",
    ["阻止", "允许"],
  ],
  [
    "干扰性广告",
    "阻止 DoubleClick、Google 广告资源的第三方请求，不识别全部广告。",
    ["阻止", "允许"],
  ],
  [
    "USB 设备",
    "仅网页请求时选择授权设备。变更本项会清除所有临时设备授权。",
    standard,
  ],
  [
    "受保护内容 ID",
    "仅处理系统提交的媒体标识权限，内置浏览器不提供 Widevine，受保护内容可能无法播放。",
    ["阻止", "允许"],
  ],
  [
    "协议处理程序",
    "仅支持 mailto，交给系统邮件程序前仍需本人确认。不改变系统注册。",
    standard,
  ],
];

type Rules = Record<string, Record<string, string>>;

/** 手动添加精确来源，区分逐站例外、全局预设和已有的外链可信名单。 */
function OriginInput({
  list,
  add,
  title,
}: {
  list: string[];
  add: (site: string) => void;
  title: string;
}) {
  const [input, write] = useState("");
  const site = trustedOrigin(input);
  const error = !site
    ? "请输入 HTTPS 来源，不含路径、查询或账号信息。"
    : list.includes(site)
      ? "已在此列表。"
      : "";
  return (
    <>
      <div className="pref-toolbar">
        <input
          className="input"
          aria-label={title + "来源"}
          type="url"
          placeholder="https://example.org"
          maxLength={260}
          value={input}
          onChange={(e) => write(e.target.value)}
        />
        <button
          className="btn"
          disabled={!!error}
          onClick={() => {
            add(site);
            write("");
          }}
        >
          添加{title}例外
        </button>
      </div>
      {input && error && <p role="alert">{error}</p>}
    </>
  );
}

/** 给智能体的每种操作独立选择默认值和覆盖，移除后立即反映继承结果。 */
export function AgentWebsiteRules() {
  const { choice, flag, prefs } = usePreset();
  const { live, run, state } = useBrowser();
  const [draft, edit] = useState<Rules>({}),
    [remove, ask] = useState("");
  const [active, select] = useState("");
  const [file, preview] = useState("");
  const rules: Rules = live ? state!.agents : draft;
  /** 未连接只核对临时选择，连接后以主进程加密写入回读为准。 */
  function update(next: Rules) {
    if (live)
      void run({ action: "agents", value: next as LocalBrowsing["agents"] });
    else edit(next);
  }
  const sites = Object.keys(rules);
  return (
    <>
      <Group
        title="智能体网站权限"
        note={
          live
            ? "仅用于单次浏览工具。各项独立核对，未启用浏览插件时全部拒绝。上传文件仍需逐次确认。"
            : "选择全局默认策略。未连接，不授予访问权限。"
        }
      >
        <Flag
          title="允许智能体访问浏览历史"
          id="allowHistory"
          hint="关闭后历史访问规则不可编辑，工具不能读取历史。"
        />
        {agentPolicies.map(([id, title, hint]) => (
          <Pick
            key={id}
            id={id}
            title={title}
            hint={hint}
            disabled={id === "historyAccess" && !flag("allowHistory")}
          />
        ))}
      </Group>
      <Group
        title="网站例外"
        scope={live ? undefined : "draft"}
        note="仅适用于精确的 HTTPS 来源。只复制、可信来源和管理员限制优先。仅能提示浏览器明确报告的受管拦截，无法预先列出组织策略。"
      >
        {live && state?.blockedOrigin && (
          <p role="status">
            {state.blockedOrigin}{" "}
            本次页面加载被管理员策略阻止。调整网站例外无法解除。
          </p>
        )}
        <OriginInput
          list={sites}
          title="智能体"
          add={(site) => {
            update({ ...rules, [site]: {} });
            select(site);
            preview("");
          }}
        />
        {!sites.length && <p>没有例外，全部继承默认值。</p>}
        {sites.map((site) => (
          <div key={site}>
            <Option
              title={site}
              hint={
                Object.keys(rules[site]).length +
                " 项覆盖" +
                (live &&
                (prefs.browserMode === "copy" ||
                  (prefs.browserMode === "trusted" &&
                    !prefs.trustedSites?.includes(site)))
                  ? " · 已受外链策略阻止"
                  : "")
              }
            >
              <button
                className="link"
                onClick={() => {
                  select(active === site ? "" : site);
                  preview("");
                }}
              >
                {active === site ? "收起" : "编辑例外"}
              </button>
              <button className="link" onClick={() => ask(site)}>
                移除例外
              </button>
            </Option>
            {active === site && (
              <>
                {agentPolicies.map(([id, title]) => (
                  <Option
                    key={id}
                    title={title}
                    hint={
                      live
                        ? "当前值 · " +
                          (state?.decisions?.[site]?.[id] ?? "等待读取")
                        : "当前预览 · " +
                          (rules[site][id] ?? choice(id)) +
                          " · " +
                          site
                    }
                  >
                    <NativeSelect
                      disabled={id === "historyAccess" && !flag("allowHistory")}
                      aria-label={site + " " + title}
                      value={rules[site][id] ?? ""}
                      onChange={(e) => {
                        const next = { ...rules[site] };
                        if (e.target.value) next[id] = e.target.value;
                        else delete next[id];
                        update({ ...rules, [site]: next });
                      }}
                    >
                      <option value="">继承 · {choice(id)}</option>
                      {standard.map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </NativeSelect>
                  </Option>
                ))}
                <div className="preference-actions">
                  <label className="btn pref-file">
                    核对上传目标
                    <input
                      type="file"
                      aria-label="上传范围预览"
                      onChange={(e) => {
                        preview(e.target.files?.[0]?.name ?? "");
                        e.target.value = "";
                      }}
                    />
                  </label>
                  <button
                    className="link"
                    onClick={() => update({ ...rules, [site]: {} })}
                  >
                    恢复全局默认
                  </button>
                </div>
                {file && (
                  <p>
                    {file} → {site} · 仅核对文件名，不会上传
                  </p>
                )}
              </>
            )}
          </div>
        ))}
        {remove && (
          <ScopeCheck
            title="移除网站例外？"
            action="恢复继承"
            close={() => ask("")}
            confirm={() => {
              const next = { ...rules };
              delete next[remove];
              update(next);
              ask("");
              select("");
              preview("");
            }}
          >
            {remove} 的浏览、下载、上传、网站工具和历史访问都将继承默认值。
          </ScopeCheck>
        )}
      </Group>
    </>
  );
}

/** 站点权限逐类隔离。同一来源在不同类别可以有不同的例外值。 */
function SiteRule({
  name,
  hint,
  options,
}: {
  name: SiteCategory;
  hint: string;
  options: string[];
}) {
  const { state, live, run } = useBrowser();
  const [draft, edit] = useState<{
    base: string;
    rules: Record<string, string>;
    labels: Record<string, string>;
  }>({ base: options[0], rules: {}, labels: {} });
  const { base, rules, labels } = (live && state?.locations[name]) || draft;
  /** 默认值、例外与标签必须一次提交，以免来源和显示内容不匹配。 */
  function save(patch: Partial<typeof draft>) {
    const value = { base, rules, labels, ...patch };
    if (live)
      void run({
        action: "site",
        category: name,
        value: value as NonNullable<LocalBrowsing["locations"][SiteCategory]>,
      });
    else edit(value);
  }
  const [pending, ask] = useState<{ site: string; value: string }>();
  const [handler, write] = useState("");
  const [application, showApplication] = useState<string>();
  const protocol = name === "协议处理程序",
    usb = name === "USB 设备";

  const [revoke, remove] = useState("");
  /** 设备或协议标签单独跟随来源，避免编辑下一项时改写全部历史预览。 */
  function forget(site: string) {
    const next = { ...rules },
      names = { ...labels };
    delete next[site];
    delete names[site];
    save({ rules: next, labels: names });
    remove("");
  }
  /** 协议转交必须再次确认，其他操作只更新预览。 */
  function propose(site: string, value: string) {
    if (protocol) {
      ask({ site, value });
      return;
    }
    if (site) {
      const next = { ...rules, [site]: value };
      if (usb && !rules[site]) {
        save({
          rules: next,
          labels: { ...labels, [site]: handler.trim() || "未指定设备" },
        });
        write("");
      } else save({ rules: next });
    } else save({ base: value });
  }
  const list = Object.keys(rules);
  return (
    <details>
      <summary>
        {name} · {base} · {list.length} 个例外
      </summary>
      <p>{hint}</p>
      {live && state?.blockedMedia?.includes(name) && (
        <p role="status">系统拒绝该设备，网站偏好无法授予访问权。</p>
      )}
      {live &&
        usb &&
        Object.entries(state?.devices ?? {})
          .filter(([, devices]) => devices.length)
          .map(([site, devices]) => (
            <Option key={site} title={site} hint={devices.join("、")}>
              <button
                className="btn"
                onClick={() => void run({ action: "forgetUsb", origin: site })}
              >
                撤销该站点的设备访问
              </button>
            </Option>
          ))}
      <Option title="默认权限" hint={name}>
        <NativeSelect
          aria-label={name + "默认权限"}
          value={base}
          onChange={(e) => propose("", e.target.value)}
        >
          {options.map((v) => (
            <option key={v}>{v}</option>
          ))}
        </NativeSelect>
      </Option>
      {protocol && live && (
        <Option
          title="mailto"
          hint={
            application === undefined
              ? "仅检查默认应用名称。实际转交前会重新核对。"
              : application || "未检测到默认邮件应用。"
          }
        >
          <button
            className="btn"
            onClick={async () => {
              const result = await run({ action: "inspectMail" });
              showApplication(result?.mailHandler);
            }}
          >
            检查默认应用
          </button>
        </Option>
      )}
      {protocol && !live && (
        <label className="pref-label">
          协议名称
          <input
            className="input"
            value={handler}
            placeholder="例如 mailto"
            maxLength={40}
            onChange={(e) => write(e.target.value)}
          />
        </label>
      )}
      {usb && (
        <label className="pref-label">
          USB 设备名称
          <input
            className="input"
            value={handler}
            placeholder="仅用名称预览授权，不读取硬件标识"
            maxLength={80}
            onChange={(e) => write(e.target.value)}
          />
        </label>
      )}
      <OriginInput
        title={name}
        list={list}
        add={(site) => propose(site, options.find((v) => v !== base) ?? base)}
      />
      {list.map((site) => (
        <Option
          key={site}
          title={site}
          hint={
            protocol || usb ? (labels[site] || "未指定") + " → " + site : name
          }
        >
          <NativeSelect
            aria-label={name + " " + site}
            value={rules[site]}
            onChange={(e) => propose(site, e.target.value)}
          >
            {options.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </NativeSelect>
          <button
            className="link"
            aria-label={"撤销" + name + "例外"}
            onClick={() => (usb ? remove(site) : forget(site))}
          >
            撤销
          </button>
        </Option>
      ))}
      {!list.length && <p>没有站点例外。</p>}
      {revoke && (
        <ScopeCheck
          title="撤销 USB 设备访问？"
          action={live ? "撤销站点权限" : "撤销本页授权预览"}
          close={() => remove("")}
          confirm={() => forget(revoke)}
        >
          {revoke} · {labels[revoke]}。
          {live
            ? "撤销该站点例外，清除临时设备授权，不改系统权限。"
            : "仅移除所选设备的预览，不更改系统权限。"}
        </ScopeCheck>
      )}
      {pending && (
        <ScopeCheck
          title="更改协议处理程序？"
          close={() => ask(undefined)}
          action={live ? "确认更改" : "确认预览"}
          confirm={() => {
            if (pending.site) {
              save({
                rules: { ...rules, [pending.site]: pending.value },
                labels: {
                  ...labels,
                  [pending.site]: live
                    ? "mailto"
                    : labels[pending.site] || handler.trim() || "系统协议",
                },
              });
              write("");
            } else save({ base: pending.value });
            ask(undefined);
          }}
        >
          {live
            ? "mailto"
            : labels[pending.site] || handler.trim() || "系统协议"}{" "}
          → {pending.site || "所有来源"} · {pending.value}。不会更改系统注册。
        </ScopeCheck>
      )}
    </details>
  );
}

/** 连接后每个权限独立管理，未连接页面沿用临时核对。 */
export function SiteSettings() {
  const { live } = useBrowser();
  return (
    <Group
      title="网站设置"
      scope={live ? undefined : "draft"}
      note={
        live
          ? "设置立即写入本机加密配置并关闭当前网页，重新进入后使用新策略。不改变系统或其他浏览器权限。"
          : "逐项查看默认值和例外。关闭后丢弃本次预览，不改变浏览器、系统权限或智能体访问规则。"
      }
    >
      {sites.map(([name, hint, options]) => (
        <SiteRule key={name} {...{ name, hint, options }} />
      ))}
    </Group>
  );
}
