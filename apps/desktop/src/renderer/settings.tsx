import { PluginSettings } from "./plugin-settings";
import { AppearanceSettings } from "./appearance-settings";
import { Cleanup } from "./cleanup";
import { TransferCenter } from "./portable";
import { AssetViewer } from "./assets";
import { PageLoading } from "./loading";
import { ProjectResources } from "./project-folders";
import {
  useLayoutEffect,
  useState,
  useRef,
  type ChangeEventHandler,
  type ComponentProps,
} from "react";
import {
  Archive,
  Bell,
  Blocks,
  Boxes,
  ChevronRight,
  Cpu,
  Database,
  Download,
  FileSliders,
  FolderOpen,
  Info,
  Monitor,
  Palette,
  Plus,
  Power,
  Puzzle,
  ShieldCheck,
  SlidersHorizontal,
  Upload,
  type LucideIcon,
} from "lucide-react";
import type { Prefs, Replies } from "../../../../packages/protocol/src";
import {
  Badge,
  KV,
  Logo,
  Option,
  PageBody,
  Seg,
  Toggle,
  type ExitGuard,
} from "./components";
import { useModelSettings } from "./model-settings";
import { author, license, version } from "../../../../package.json";
import { Updates } from "./updates";
import { ServiceList } from "./services";

type SettingsProps = {
  prefs: Prefs;
  rights?: Replies["permission"];
  change: (data: Partial<Prefs>) => Promise<boolean>;
  openTray: () => void;
  importData: ChangeEventHandler<HTMLInputElement>;
  openExport: () => void;
  section: SettingsSection;
  openSection: (section: SettingsSection) => void;
  services: ComponentProps<typeof ServiceList>;
  confirmModelExit: ExitGuard;
  openArchive: () => void;
};

/** 图标标识设置项，说明和操作沿用统一的选项行。 */
function SettingRow({
  icon: Icon,
  ...option
}: ComponentProps<typeof Option> & { icon: LucideIcon }) {
  return (
    <div className="settings-row" role="group" aria-label={option.title}>
      <Icon size={17} aria-hidden="true" />
      <Option {...option} />
    </div>
  );
}

/** 外观、登录和通知偏好仍由主窗口统一保存。 */
function GeneralSettings({ prefs, rights, change, openTray }: SettingsProps) {
  return (
    <>
      <SettingRow
        icon={Palette}
        title="外观主题"
        hint="更改整个工作台的显示风格"
      >
        <Seg
          list={["跟随系统", "浅色", "深色"]}
          v={prefs.mode}
          set={(mode) => change({ mode })}
        />
      </SettingRow>
      <SettingRow
        icon={Power}
        title="登录后自动启动"
        hint={
          rights?.boot ? "系统已开启登录自启" : "安装后可设置登录时启动到托盘"
        }
      >
        <Toggle
          label="登录后自动启动"
          on={rights?.boot ?? prefs.auto}
          change={(auto) => change({ auto })}
        />
      </SettingRow>
      <SettingRow
        icon={Bell}
        title="系统通知"
        hint={
          <>
            系统权限 · {rights?.permission || (
              <PageLoading variant="inline" label="正在检查系统权限" />
            )}　任务详情可单独静音
          </>
        }
      >
        <Toggle
          label="系统通知"
          on={prefs.alerts}
          change={(alerts) => change({ alerts })}
        />
      </SettingRow>
      <SettingRow
        icon={Monitor}
        title="系统托盘"
        hint="关闭窗口后继续执行，退出应用停止调度"
      >
        <button className="btn" onClick={openTray}>
          打开托盘菜单
        </button>
      </SettingRow>
    </>
  );
}

/** 仅在模型页读取供应商，默认展示已保存的连接。 */
function ModelSettings({ confirmModelExit, openArchive }: SettingsProps) {
  const models = useModelSettings(confirmModelExit);
  return (
    <>
      <SettingRow
        icon={Cpu}
        title="默认模型"
        hint="用于新对话，保留已有对话的选择"
      >
        {models.select}
      </SettingRow>
      <SettingRow
        icon={Archive}
        title="已归档的对话"
        hint="查看、恢复或删除本机归档记录"
      >
        <button className="btn" onClick={openArchive}>
          管理归档
        </button>
      </SettingRow>
      <section
        id="setting-providers"
        className="provider-settings"
        aria-label="模型供应商"
      >
        <SettingRow icon={Boxes} title="模型供应商" hint={models.hint}>
          {models.add}
        </SettingRow>
        {models.list}
      </section>
    </>
  );
}

/** 文件选择器只在数据页挂载，导入预览和导出确认沿用原有流程。 */
function DataSettings({ importData, openExport, rights }: SettingsProps) {
  const file = useRef<HTMLInputElement>(null);
  const [assets, showAssets] = useState(false),
    [transfer, move] = useState(false),
    [cleanup, clean] = useState(false);
  return (
    <>
      <SettingRow
        icon={FileSliders}
        title="任务配置"
        hint="仅未归档任务、连接地址与通知总开关，不含令牌、自动化规则和历史"
      >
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
      </SettingRow>
      <SettingRow
        icon={Database}
        title="资产与引用"
        hint="查看本机记录和附件副本占用的空间。源文件夹中的原文件不计入容量"
      >
        <button className="btn" onClick={() => showAssets(true)}>
          查看资产清单
        </button>
      </SettingRow>
      {assets && <AssetViewer close={() => showAssets(false)} />}
      <SettingRow
        icon={Archive}
        title="备份与恢复"
        hint="加密换机包可单独选入对话与附件。源文件夹绑定不迁移，同机保护副本可能含路径"
      >
        <button className="btn" onClick={() => move(true)}>
          管理备份与恢复
        </button>
      </SettingRow>
      {transfer && <TransferCenter close={() => move(false)} />}
      <SettingRow
        icon={FileSliders}
        title="本机历史清理"
        hint="按保留天数预览可清理的历史和归档附件。保留文件夹绑定及磁盘原件"
      >
        <button className="btn" onClick={() => clean(true)}>
          预览清理
        </button>
      </SettingRow>
      {cleanup && <Cleanup close={() => clean(false)} />}
      <SettingRow
        icon={ShieldCheck}
        title="本机凭据保护"
        hint="密钥只在请求时解密，无法从工作台读回"
      >
        {rights ? (
          <Badge tone={rights.encrypted ? "green" : "orange"}>
            {rights.encrypted ? "可用" : "不可用"}
          </Badge>
        ) : (
          <PageLoading variant="inline" label="正在检测本机凭据保护" />
        )}
      </SettingRow>
    </>
  );
}

/** 认证与连接共用一个设置入口，具体操作仍在各服务行内完成。 */
function ServiceSettings({ services }: SettingsProps) {
  return <ServiceList {...services} />;
}

/** 设置与头像弹窗共用构建时的应用信息，检查更新仍由用户手动发起。 */
export function About() {
  return (
    <div className="about-info">
      <div className="about-brand">
        <Logo size={56} />
        <div>
          <h3>
            Orbit <span>by {author}</span>
          </h3>
          <p>个人自动化工作台</p>
        </div>
        <Updates version={version} />
      </div>
      <p>
        在本机跟踪合并请求、Bug 和消息，管理构建、模型对话与自动化任务。
        关闭窗口后，任务会在后台继续运行。退出 Orbit 即可停止调度。
      </p>
      <KV
        data={[
          ["当前版本", <strong>v{version}</strong>],
          ["本机时区", Intl.DateTimeFormat().resolvedOptions().timeZone],
          ["软件许可", license],
        ]}
      />
    </div>
  );
}

// 目录与正文共用模块定义，切页只挂载选中模块。
const sections = {
  general: { title: "通用", icon: SlidersHorizontal, Page: GeneralSettings },
  appearance: { title: "外观", icon: Palette, Page: AppearanceSettings },
  models: { title: "模型与集成", icon: Boxes, Page: ModelSettings },
  resources: { title: "资源管理", icon: FolderOpen, Page: ProjectResources },
  data: { title: "数据与迁移", icon: Database, Page: DataSettings },
  services: { title: "认证管理", icon: Blocks, Page: ServiceSettings },
  plugins: { title: "插件", icon: Puzzle, Page: PluginSettings },
  about: { title: "关于", icon: Info, Page: About },
};
export type SettingsSection = keyof typeof sections;
const sectionKeys = Object.keys(sections) as SettingsSection[];

/** 目录切页和跨模块定位共用主窗口的选中状态与草稿保护。 */
export function SettingsPage(props: SettingsProps) {
  const current = sections[props.section];
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLElement>(null);

  /** 仅重置卡片正文，按 Tab 可进入当前模块的第一个控件。 */
  function focusPage() {
    content.current?.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(focusPage, [current]);

  /** 重选当前页只滚动正文，保留表单和已展开的服务。 */
  function open(next: SettingsSection) {
    if (next === props.section) return focusPage();
    props.openSection(next);
  }

  return (
    <div className="settings">
      <nav className="settings-nav" aria-label="设置目录">
        {sectionKeys.map((key) => {
          const { title, icon: Icon } = sections[key];
          const selected = key === props.section;
          return (
            <button
              key={key}
              aria-current={selected ? "page" : undefined}
              aria-controls="settings-page"
              onClick={() => open(key)}
            >
              <Icon size={17} aria-hidden="true" />
              {title}
              {selected && <ChevronRight size={15} aria-hidden="true" />}
            </button>
          );
        })}
      </nav>
      <article
        id="settings-page"
        className="settings-panel panel"
        aria-labelledby="settings-title"
      >
        <div className="settings-heading">
          <h2 id="settings-title" ref={heading} tabIndex={-1}>
            {current.title}
          </h2>
          {props.section === "services" && (
            <button
              className="btn primary"
              title={
                "添加服务\nGitLab 和禅道可供多个任务使用。\n钉钉消息可按账号转发至 Telegram。\nJenkins 任务请在「构建管理」查看。\nCodex 认证可在「模型与集成」选择。"
              }
              onClick={() => props.services.show("auth")}
            >
              <Plus size={15} aria-hidden="true" /> 添加服务
            </button>
          )}
        </div>
        <PageBody className="settings-content" ref={content}>
          <current.Page {...props} />
        </PageBody>
      </article>
    </div>
  );
}
