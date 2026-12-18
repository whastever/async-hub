import { useEffect, useRef, useState, type ChangeEventHandler } from "react";
import {
  Bell,
  Download,
  FileSliders,
  Monitor,
  Palette,
  Power,
  ShieldCheck,
  Upload,
} from "lucide-react";
import type { Prefs, Replies } from "../../../../packages/protocol/src";
import { Badge, Option, Seg, Toggle } from "./components";

/** 分组和选项同时生成目录与正文。定位只移动焦点，不触发任何设置操作。 */
export function SettingsPage({
  prefs,
  rights,
  change,
  openTray,
  importData,
  openExport,
}: {
  prefs: Prefs;
  rights?: Replies["permission"];
  change: (data: Partial<Prefs>) => void;
  openTray: () => void;
  importData: ChangeEventHandler<HTMLInputElement>;
  openExport: () => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const groups = [
    {
      id: "general",
      title: "通用",
      items: [
        {
          id: "theme",
          title: "外观主题",
          icon: Palette,
          hint: "更改整个工作台的显示风格",
          control: (
            <Seg
              list={["跟随系统", "浅色", "深色"]}
              v={prefs.mode}
              set={(mode) => change({ mode })}
            />
          ),
        },
        {
          id: "startup",
          title: "登录后自动启动",
          icon: Power,
          hint: rights?.boot
            ? "系统已开启登录自启"
            : "安装后可设置登录时启动到托盘",
          control: (
            <Toggle
              label="登录后自动启动"
              on={rights?.boot ?? prefs.auto}
              change={(auto) => change({ auto })}
            />
          ),
        },
        {
          id: "notifications",
          title: "系统通知",
          icon: Bell,
          hint:
            "系统权限 · " +
            (rights?.permission || "正在检查") +
            "　任务详情可单独静音",
          control: (
            <Toggle
              label="系统通知"
              on={prefs.alerts}
              change={(alerts) => change({ alerts })}
            />
          ),
        },
        {
          id: "tray",
          title: "系统托盘",
          icon: Monitor,
          hint: "关闭窗口后继续执行，退出应用停止调度",
          control: (
            <button className="btn" onClick={openTray}>
              打开托盘菜单
            </button>
          ),
        },
      ],
    },
    {
      id: "data",
      title: "数据与迁移",
      items: [
        {
          id: "backup",
          title: "任务配置",
          icon: FileSliders,
          hint: "导出未归档的任务、连接地址与通知规则，不包含令牌和历史",
          control: (
            <div className="line">
              <input
                ref={file}
                type="file"
                hidden
                accept=".json"
                onChange={importData}
              />
              <button className="btn" onClick={() => file.current?.click()}>
                <Upload size={14} /> 导入
              </button>
              <button className="btn" onClick={openExport}>
                <Download size={14} /> 导出
              </button>
            </div>
          ),
        },
        {
          id: "credentials",
          title: "本机凭据保护",
          icon: ShieldCheck,
          hint: "密钥只在请求时解密，无法从工作台读回",
          control: (
            <Badge tone={rights?.encrypted ? "green" : "orange"}>
              {rights?.encrypted ? "可用" : rights ? "不可用" : "检测中"}
            </Badge>
          ),
        },
      ],
    },
  ];
  const [active, setActive] = useState(groups[0].id);
  // 页面底部的多个选项可能落在同一滚动位置，保留用户明确点击的目标。
  const landing = useRef<number | null>(null);

  /** 使用主窗口现有的滚动容器和标题栏留白，键盘继续 Tab 即可操作目标控件。 */
  function jump(id: string) {
    const target = document.getElementById("setting-" + id);
    if (!target) return;
    target.focus({ preventScroll: true });
    // 分组从卡片边缘开始显示，避免标题跳转后上边框被固定栏遮住。
    const anchor = target.matches("h2") ? target.closest("article") : target;
    anchor?.scrollIntoView({ block: "start", behavior: "instant" });
    landing.current = target.closest("main")?.scrollTop ?? null;
    setActive(id);
  }

  useEffect(() => {
    const body = content.current;
    const viewport = body?.closest("main");
    const header = viewport?.querySelector("header");
    if (!body || !viewport || !header) return;
    const targets = Array.from(
      body.querySelectorAll<HTMLElement>("[data-setting]"),
    );
    /** 手动滚动时跟随标题栏下方的设置项。滚到底时显示末组，短页面保留点击选择。 */
    function track() {
      if (!viewport || !header || viewport.scrollTop === landing.current)
        return;
      landing.current = null;
      const top = header.getBoundingClientRect().bottom + 20;
      const end =
        viewport.scrollTop > 0 &&
        viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1;
      const current = end
        ? targets.findLast((el) => el.tagName === "H2")
        : targets.findLast((el) => el.getBoundingClientRect().top <= top);
      const id = (current ?? targets[0])?.dataset.setting;
      if (id) setActive(id);
    }
    viewport.addEventListener("scroll", track);
    return () => viewport.removeEventListener("scroll", track);
  }, []);

  return (
    <div className="settings">
      <nav className="settings-nav" aria-label="设置目录">
        {groups.map((group) => (
          <div key={group.id}>
            {[group, ...group.items].map((entry) => (
              <button
                key={entry.id}
                className={entry === group ? "settings-group" : ""}
                aria-controls={"setting-" + entry.id}
                aria-current={active === entry.id ? "location" : undefined}
                onClick={() => jump(entry.id)}
              >
                {"icon" in entry && <entry.icon size={16} />}
                {entry.title}
              </button>
            ))}
          </div>
        ))}
      </nav>
      <div className="settings-content" ref={content}>
        {groups.map((group) => (
          <article
            className="panel"
            key={group.id}
            aria-labelledby={"setting-" + group.id}
          >
            <h2
              id={"setting-" + group.id}
              data-setting={group.id}
              data-active={active === group.id || undefined}
              tabIndex={-1}
            >
              {group.title}
            </h2>
            {group.items.map((item) => (
              <div
                key={item.id}
                id={"setting-" + item.id}
                data-setting={item.id}
                data-active={active === item.id || undefined}
                className="settings-row"
                role="group"
                aria-label={item.title}
                tabIndex={-1}
                onFocus={() => setActive(item.id)}
              >
                <Option title={item.title} hint={item.hint}>
                  {item.control}
                </Option>
              </div>
            ))}
          </article>
        ))}
      </div>
    </div>
  );
}
