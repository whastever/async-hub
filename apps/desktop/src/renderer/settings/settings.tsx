import {desktopLabels,displayLocale} from "../../desktop-language";
import { ApplicationPreferences, AppearancePreferences, NotificationPreferences } from "./application-preferences";
import { CompanionDrafts } from "./companion-drafts";
import { SnapshotPreferences } from "./command-drafts";
import { VoicePreferences } from "./voice/voice-preferences";
import { ImportPreferences } from "./data/import-preferences";
import { BrowserPreferences } from "./browser/browser-preferences";
import { UsageButton } from "./models/request-usage";
import { ProviderPreferences } from "./models/provider-preferences";
import { PreferenceControls } from "./preference-controls";
import { ComposerPreferences } from "./local-preferences";
import "./preference-groups.css";
import { GeneralOptions } from "./general-settings";
import { ArchiveSettings } from "./data/archive-settings";
import { VoiceSettings } from "./voice/voice-settings";
import { SnapshotSettings } from "./data/app-snapshot";
import { BrowserSettings, PrivacySettings } from "./privacy-settings";
import { InstructionImport } from "./data/instruction-import";
import { TemplateSettings } from "./host/template-settings";
import type { ChatSession } from "../chat/chat";
import { EffectiveSettings, ModelMatrix } from "./effective-settings";
import { DiskSettings } from "./data/disk-settings";
import { NotificationSettings, MiniSettings, HookSettings } from "./status-settings";
import { KeyboardSettings } from "./desktop-preferences";
import { PluginSettings } from "./extensions/plugin-settings";
import { AppearanceSettings } from "./appearance/appearance-settings";
import { Cleanup } from "../data/cleanup";
import { TransferCenter } from "../data/portable";
import { AssetViewer } from "../data/assets";
import { PageLoading } from "../shared/loading";
import { ResourceCenter } from "../data/resource-center";
import {
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  type ChangeEventHandler,
  Fragment,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  Mic,
  Camera,
  Globe,
  UserRound,
  GitPullRequest,
  GitCommitHorizontal,
  Archive,
  Keyboard,
  AppWindow,
  Webhook,
  Bell,
  Blocks,
  Boxes,
  ChevronRight,
  Cpu,
  Database,
  GitBranch,
  HardDrive,
  Download,
  FileSliders,
  FolderOpen,
  Info,
  Monitor,
  Network,
  Palette,
  Plus,
  Power,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Upload,
  type LucideIcon,
} from "lucide-react";
import { assetSize,type AssetList,type Prefs,type Replies } from "@orbit/protocol";
import {
  Badge,
  Field,
  KV,
  Logo,
  Option,
  NativeSelect,
  PageBody,
  Seg,
  Sheet,
  Toggle,
  type ExitGuard,
} from "../shared/components";
import { ProxyHealthPanel } from "./models/proxy-health";
import { modelProxyAddress } from "@orbit/protocol";
import { useModelSettings } from "./models/model-settings";
import { author, license, version } from "../../../../../package.json";
import { Updates } from "./updates";
import { ServiceList } from "../workspace/services";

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
  openChat: (id: string) => void;
  chatSession: ChatSession;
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
function GeneralSettings({ prefs, rights, change, openTray, chatSession }: SettingsProps) {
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
        icon={Keyboard}
        title="发送消息"
        hint="对话和画布讨论共用。Shift + Enter 始终换行。"
      >
        <NativeSelect
          aria-label="发送消息按键"
          value={prefs.sendKey ?? "enter"}
          onChange={(e) => change({ sendKey: e.target.value as Prefs["sendKey"] })}
        >
          <option value="enter">Enter 发送</option>
          <option value="multiline">多行时用 ⌘ / Ctrl + Enter</option>
          <option value="modified">始终用 ⌘ / Ctrl + Enter</option>
        </NativeSelect>
      </SettingRow>
      <SettingRow
        icon={FileSliders}
        title="追加消息"
        hint="本地 Codex 可优先引导当前轮。能力不可用、有附件或已有排队消息时仍排队。"
      >
        <Seg
          list={["排队", "优先引导"]}
          v={prefs.followUpMode === "steer" ? 1 : 0}
          set={(v) => change({ followUpMode: v ? "steer" : "queue" })}
        />
      </SettingRow>
      <SettingRow
        icon={Monitor}
        title="生成时防止休眠"
        hint="仅在对话生成期间阻止系统自动休眠，仍允许屏幕关闭。"
      >
        <Toggle
          label="生成时防止休眠"
          on={!!prefs.keepAwake}
          change={(keepAwake) => change({ keepAwake })}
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
      <ComposerPreferences prefs={prefs} change={change} threadId={chatSession.active} />
      <GeneralOptions {...{ prefs, change }} />
    </>
  );
}

/** 模型代理只在本机保存，空地址让新请求重新沿用启动环境。 */
function ModelProxySettings() {
  const [probing, setProbing] = useState(false);
  const [address, setAddress] = useState<string>();
  const [draft, edit] = useState<string>();
  const [saving, wait] = useState(false);
  const [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    void window.hub.call({ op: "chatProxy" }).then(
      (value) => { if (active) setAddress(value); },
      () => { if (active) fail("读取模型代理失败"); },
    );
    return () => { active = false; };
  }, []);

  /** 先校验再保存，错误保留输入，避免把地址误当成模型服务端点。 */
  async function save() {
    const result = modelProxyAddress.safeParse(draft);
    if (!result.success) return fail("请填写 HTTP 代理地址和端口，不含账号、路径或参数");
    wait(true);
    try {
      setAddress(await window.hub.call({ op: "chatProxy", address: result.data, expected: address }));
      edit(undefined);
      fail("");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }

  return (
    <>
      <SettingRow icon={Network} title="模型代理"
        hint={address === undefined ? error || "正在读取" : address || "未配置，沿用原连接方式"}>
        <button className="btn" disabled={address === undefined}
          onClick={() => { fail(""); edit(address); }}>配置代理</button>
      </SettingRow>
      {draft !== undefined && (
        <Sheet title="模型代理" center wide dirty={draft !== address}
          close={() => { if (!saving) edit(undefined); }}
          foot={(requestClose) => (
            <>
              {address && <button className="link" disabled={saving || probing} onClick={() => edit("")}>清空地址</button>}
              <span className="flex" />
              <button className="btn" disabled={saving} onClick={requestClose}>取消</button>
              <button className="btn primary" disabled={saving || probing || address === draft} onClick={save}>保存</button>
            </>
          )}>
          <Field title="HTTP 代理地址">
            <input aria-label="HTTP 代理地址" placeholder="http://127.0.0.1:7890" maxLength={512}
              disabled={saving || probing} value={draft} autoComplete="off" spellCheck={false}
              onChange={e => { edit(e.target.value); fail(""); }} />
          </Field>
          <p className="note">保存后，启用代理的模型新请求和新启动的 Codex 使用此地址。在途请求不重发，DWS 与 Jenkins 不受影响。留空保存会恢复启动环境。</p>
          <ProxyHealthPanel current={address ?? ""} draft={draft} busy={probing} saving={saving} setBusy={setProbing} />
          {error && <p className="danger" role="alert">{error}</p>}
        </Sheet>
      )}
    </>
  );
}

/** 仅在模型页读取供应商，默认展示已保存的连接。 */
function ModelSettings({ confirmModelExit, openArchive, openSection }: SettingsProps) {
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
      <SettingRow icon={Cpu} title="模型能力与接收方" hint="查看本机使用记录、目录声明和当前会话的供应商">
        <button className="btn" onClick={() => openSection("capabilities")}>对照模型能力</button>
      </SettingRow>
      <SettingRow icon={Cpu} title="模型请求与额度" hint="按日期、项目、模型或用途查看本机用量和费用估算">
        <UsageButton/>
      </SettingRow>
      <ModelProxySettings />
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
      <ProviderPreferences providers={models.providers} />
    </>
  );
}

/** 源文件夹、知识目录、引用关系使用同一入口，模型权限跳回原配置。 */
function ResourceSettings({openSection}:SettingsProps){
  return <ResourceCenter openModels={()=>openSection("models")}/>;
}
/** 文件选择器只在数据页挂载，导入预览和导出确认沿用原有流程。 */
function DataSettings({ importData, openExport, rights, openArchive, openSection }: SettingsProps) {
  const file = useRef<HTMLInputElement>(null);
  const [assets,showAssets]=useState(false),[transfer,move]=useState(false),[cleanup,clean]=useState(false),[protection,protect]=useState(false);
  const [info,show]=useState<AssetList>(),[attempt,reload]=useState(0),[error,fail]=useState("");
  useEffect(()=>{
    let live=true;show(undefined);fail("");
    void window.hub.call({op:"assetList"}).then(x=>{if(live)show(x)},e=>{if(live)fail(e.message)});
    return()=>{live=false};
  },[attempt]);
  const records=info?.rows.filter(x=>x.category==="chat"||x.name==="项目指令").reduce((n,x)=>n+x.bytes,0);
  const copies=info?.rows.filter(x=>x.category==="files").reduce((n,x)=>n+x.bytes,0);
  const folders=info?.rows.find(x=>x.name==="项目源文件夹绑定")?.count;
  const unavailable = "统计失败";
  /** 关闭备份或清理后重新统计，失败时不显示虚假零值。 */
  function renew(){reload(n=>n+1)}
  return (
    <>
      <div className="data-summary-head">
        <button className="btn" onClick={renew}><RefreshCw size={14}/>重新统计</button>
        <button className="btn" onClick={()=>showAssets(true)}>查看资产清单</button>
      </div>
      <div className="data-summary" aria-label="本机数据占用概览">
        {!info && !error ? (
          <PageLoading variant="section" label="正在统计本机数据占用" />
        ) : (
          <>
            <div><strong>{records === undefined ? unavailable : assetSize(records)}</strong><small>项目与对话记录</small></div>
            <div><strong>{copies === undefined ? unavailable : assetSize(copies)}</strong><small>对话附件副本</small></div>
            <div><strong>{folders === undefined ? unavailable : folders + " 个"}</strong><small>目录绑定 · 不计原件</small></div>
          </>
        )}
      </div>
      {error?<div role="alert" className="data-summary-error"><span className="danger">{error}</span><button className="btn" onClick={renew}>重试统计</button></div>:
        <p className="data-usage-note">按本机记录和附件编码体积估算，包含只读资料；不计索引、空闲页和磁盘原件。手写指令单列且不自动换机。</p>}
      {assets&&<AssetViewer close={()=>{showAssets(false);renew()}}/>}
      <SettingRow icon={Archive} title="已归档的聊天" hint="按项目或日期筛选，可恢复到会话列表。归档仍占本机空间。">
        <button className="btn" onClick={openArchive}>查看已归档聊天</button>
      </SettingRow>
      <SettingRow icon={Upload} title="外部指令与技能" hint="导入前预览，重名跳过，不继承授权。">
        <button className="btn" onClick={() => openSection("external")}>
          管理导入
        </button>
      </SettingRow>
      <SettingRow icon={Archive} title="加密备份与恢复" hint="正文与附件可分别勾选；换机恢复为只读资料，目录和权限需重新绑定">
        <button className="btn primary" onClick={()=>move(true)}>管理备份与恢复</button>
      </SettingRow>
      {transfer&&<TransferCenter close={()=>{move(false);renew()}}/>}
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
        icon={FileSliders}
        title="本机历史清理"
        hint="按保留天数预览可清理的历史和归档附件。保留文件夹绑定及磁盘原件"
      >
        <button className="btn" onClick={() => clean(true)}>
          预览清理
        </button>
      </SettingRow>
      {cleanup && <Cleanup close={()=>{clean(false);renew()}}/>}
      <SettingRow
        icon={ShieldCheck}
        title="本机保护"
        hint={<>
          {rights ? (rights.encrypted ? "凭据保护可用" : "凭据保护不可用") : (
            <PageLoading variant="inline" label="正在检测本机凭据保护" />
          )}
          {info && <> · 同机保护副本 {info.migration.unknown ? "无法完整统计" : info.migration.count + " 份"}</>}
          {error && " · 同机保护副本统计失败"}
        </>}
      >
        <button className="btn" onClick={()=>protect(true)}>查看保护信息</button>
      </SettingRow>
      {protection&&<Sheet center title="本机保护信息" close={()=>protect(false)} foot={<button className="btn" onClick={renew}>重新检查</button>}>
        <h3>凭据保护</h3>
        {rights ? (
          <Badge tone={rights.encrypted ? "green" : "orange"}>
            {rights.encrypted ? "可用" : "不可用"}
          </Badge>
        ) : (
          <PageLoading variant="inline" label="正在检测本机凭据保护" />
        )}
        <p>密钥只在请求时解密，无法从工作台读回，换机包不携带原凭据。</p>
        <h3>同机保护副本</h3>
        {info&&!info.migration.unknown?<p>{info.migration.count} 份 · {assetSize(info.migration.bytes)}{info.migration.time&&" · 最近 "+new Date(info.migration.time).toLocaleString("zh-CN")}</p>:error || info?.migration.unknown ? (
          <p>无法确认完整保护文件</p>
        ) : (
          <PageLoading variant="section" label="正在统计同机保护副本" />
        )}
        <p>迁移与清理前的本机保护副本可能含路径及敏感数据，仅供当前环境恢复。与加密换机包和任务配置 JSON 不同。</p>
      </Sheet>}
    </>
  );
}

/** 认证与连接共用一个设置入口，具体操作仍在各服务行内完成。 */
function ServiceSettings({ services }: SettingsProps) {
  return <ServiceList {...services} />;
}

/** 设置与头像弹窗共用构建时的应用信息，定期联网须在关于页单独开启。 */
export function About({chatSession}:Partial<SettingsProps>) {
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
        <Updates version={version} chatSession={chatSession} />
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
  notifications: { title: "通知", icon: Bell, Page: NotificationSettings },
  personal: { title: "个性化", icon: UserRound, Page: TemplateSettings },
  review: { title: "代码审查", icon: GitPullRequest, Page: TemplateSettings },
  git: { title: "Git", icon: GitCommitHorizontal, Page: TemplateSettings },
  mini: { title: "迷你界面", icon: AppWindow, Page: MiniSettings },
  hooks: { title: "钩子", icon: Webhook, Page: HookSettings },
  shortcuts: { title: "键盘快捷键", icon: Keyboard, Page: KeyboardSettings },
  effective: { title: "当前配置", icon: FileSliders, Page: EffectiveSettings },
  capabilities: { title: "模型能力", icon: Cpu, Page: ModelMatrix },
  models: { title: "模型与集成", icon: Boxes, Page: ModelSettings },
  archive: { title: "已归档的聊天", icon: Archive, Page: ArchiveSettings },
  privacy: { title: "数据管理", icon: ShieldCheck, Page: PrivacySettings },
  voice: { title: "语音", icon: Mic, Page: VoiceSettings },
  snapshot: { title: "应用快照", icon: Camera, Page: SnapshotSettings },
  browser: { title: "浏览器", icon: Globe, Page: BrowserSettings },
  external: { title: "导入", icon: Download, Page: InstructionImport },
  disk: { title: "设备存储", icon: HardDrive, Page: DiskSettings },
  trees: { title: "Worktrees", icon: GitBranch, Page: DiskSettings },
  resources: { title: "资源管理", icon: FolderOpen, Page: ResourceSettings },
  data: { title: "数据与迁移", icon: Database, Page: DataSettings },
  services: { title: "认证管理", icon: Blocks, Page: ServiceSettings },
  plugins: { title: "插件", icon: Puzzle, Page: PluginSettings },
  about: { title: "关于", icon: Info, Page: About },
};
export type SettingsSection = keyof typeof sections;
const groups: [string, SettingsSection[]][] = [
  [
    "应用",
    [
      "general",
      "appearance",
      "notifications",
      "voice",
      "effective",
      "personal",
      "mini",
      "shortcuts",
    ],
  ],
  ["数据与隐私", ["external", "archive", "resources", "disk", "privacy", "data"]],
  ["集成", ["services", "plugins", "snapshot", "browser"]],
  ["编码", ["hooks", "models", "capabilities", "review", "git", "trees"]],
  ["系统", ["about"]],
];
const keywords: Partial<Record<SettingsSection, string>> = {
  general: "常规 发送 引导 排队 休眠 自启 托盘 系统通知 纯文本 编辑器 提示 许可证 开源 声明 彩纸 界面显示语言 菜单栏 启动界面 插件 上下文用量 消息预测 反转 首页建议 文件打开方式 资料空间 项目外 文件夹 WSL Shell 默认权限 完全访问 推理等级 速度 持续模式 自动归档 压缩 更新通道 实验性功能 音频可视化 波形",
  appearance:
    "颜色 背景色 前景色 字体样式 排版 行高 主题 导入主题 复制当前主题 密度 缩放 代码 高亮 高对比度 动效 减少动态效果 指针光标 差异标记 智能标点 页面内容字号 全宽页面 界面字号 对话宽度 宽屏 字体平滑 半透明侧栏 拼写检查 Dock 图标",
  notifications: "提醒 免打扰 任务 审批 提示音 试听 回答 权限 导入音频 伙伴消息",
  personal: "偏好 项目 指令 语言 格式 记忆 主机 单聊 风格 语气 亲切程度 热情程度 表情符号 可视化回答 标题和列表 自定义指令 AGENTS.md",
  git: "提交信息 分支 描述 MR 模板 指令 PR 合并 推送 草稿 审查",
  review: "模板 角色 检查项 严重度 证据 只读评审 仓库 测试文件 折叠 打开目标 分享格式 AGENTS.md 代码导航 语言服务器 JavaScript TypeScript Java Kotlin Python Rust Swift LaTeX",
  mini: "悬浮窗 置顶 智能伙伴 大小 全局唤起 外观 伙伴图片 导入 自定义伙伴",
  hooks: "事件 自动化 触发 匹配 超时 诊断 处理程序 来源 插件 审核 变更 详情 重试",
  shortcuts: "改键 命令 搜索 分类 分组 预设 恢复默认 录入 取消绑定 重新分配 数字快捷键 全局 热键 智能伙伴",
  effective: "生效配置 对话 目录 权限 审批 配置文件 配置层 沙箱 主机 自定义选项 域名 网络 网页搜索 诊断 重新安装",
  capabilities: "模型能力 图片 推理 工具 供应商",
  plugins: "MCP 文档 工具 应用 已连接 会话授权 撤销 插件分类 安装 升级 技能 应用 市场 服务器 传输 环境变量 请求头 认证",
  models: "模型提供商 供应商 用量中心 费用 额度 请求 代理 归档 原生 切换 认证 API 密钥 AWS Bedrock Azure",
  trees: "独立工作树 Git 清理 本地环境 高级选项 自定义操作 操作名称 图标 初始化脚本 清理脚本 操作脚本 平台 覆盖 继承 根目录 创建规则 远程更新 保留数量 恢复快照 仓库规则 变量",
  disk: "容量 目录 聊天副本 占用 附件 上次更新时间 聊天清理 已归档的聊天",
  resources: "源文件夹 存储位置 知识目录 权限",
  archive: "归档 对话 恢复 时间 筛选 历史 分组 排序 按创建时间 字母 按更新时间排序 清理",
  privacy: "隐私 发送 模型 归档 数据控制 训练 归档全部 删除全部 聊天导入 导入外部聊天",
  voice: "按键听写 麦克风 转写 识别 音色 录音 转录 回放 音频输入 输出 朗读 屏幕上下文 听写行为 词典 词汇 快捷键 降低音量 暂停媒体 重新转录 下载",
  snapshot: "截图 附件 遮盖 抓图 相机 提示音 系统级 捕获快捷键 智能伙伴 屏外",
  browser: "网页 链接 可信站点 清除浏览数据 缓存 Cookie 搜索引擎 扩展 历史记录 网站设置 网站权限 下载 例外 摄像头 麦克风 通知 弹出式窗口 位置 JavaScript",
  external: "外部 指令 技能 SKILL 迁移 聊天 文件夹 数据源 导入记录",
  data: "备份 恢复 迁移 清理 任务 导入 导出",
  services: "GitLab Jenkins 禅道 钉钉 Telegram Codex 账号",
  about: "版本 检查更新",
};

// 与工作台侧栏一样，只在本机记住用户主动调整的宽度。
const navWidthKey = "settings.navWidth";

/** 缓存不可用或无效时让目录按窗口宽度布局。 */
function readNavWidth() {
  try {
    const width = Number(localStorage.getItem(navWidthKey));
    return Number.isFinite(width) && width > 0 ? width : undefined;
  } catch {
    return undefined;
  }
}

/** 拖动只更新目录与分隔条，避免每次指针移动都重绘右侧设置表单。 */
function SettingsNav({
  children,
  interfaceSize = 14,
}: {
  children: ReactNode;
  interfaceSize?: number;
}) {
  const nav = useRef<HTMLElement>(null);
  const [available, measure] = useState(window.innerWidth);
  const [saved, setSaved] = useState(readNavWidth);
  const [preview, setPreview] = useState<number>();
  // 以按下时的实际宽度为起点，抓住分隔条任意位置都不会跳动。
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const host = nav.current!.parentElement!;
    const observer = new ResizeObserver(() => measure(host.clientWidth));
    measure(host.clientWidth);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // 最窄容纳六字入口、两枚图标和滚动条，最宽占设置区域的三分之一。
  const min = 6 * interfaceSize + 82;
  const max = Math.max(min, Math.min(340, Math.floor(available / 3)));
  // 默认宽度留出向左微调的余量，宽屏沿用原有的 194px 上限。
  const defaultWidth = Math.max(min + 12, Math.min(194, available * 0.18));
  /** 窗口缩小时只限制显示宽度，不覆盖用户保存的选择。 */
  function fit(value: number) {
    return Math.min(max, Math.max(min, Math.round(value)));
  }
  const width = fit(preview ?? saved ?? defaultWidth);

  /** 松手或键盘调节后才写入，双击清除选择并恢复自适应。 */
  function save(next?: number) {
    setSaved(next);
    try {
      if (next === undefined) localStorage.removeItem(navWidthKey);
      else localStorage.setItem(navWidthKey, String(next));
    } catch {
      // 存储不可用时仍保留本次页面内的调整。
    }
  }

  /** 取消或丢失指针捕获时撤销尚未确认的预览。 */
  function cancel() {
    drag.current = null;
    setPreview(undefined);
  }

  return (
    <>
      <nav
        ref={nav}
        className="settings-nav"
        id="settings-nav"
        aria-label="设置目录"
        style={{ width }}
      >
        {children}
      </nav>
      <div
        className="settings-resize"
        role="separator"
        tabIndex={0}
        aria-label="调整设置目录宽度"
        aria-controls="settings-nav"
        aria-orientation="vertical"
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        aria-valuetext={width + " 像素"}
        title="拖动调整宽度，双击恢复默认宽度"
        onDoubleClick={() => save()}
        onKeyDown={(e) => {
          if (e.key === "Escape") return cancel();
          const step = e.shiftKey ? 32 : 8;
          const next = new Map([
            ["ArrowLeft", width - step],
            ["ArrowRight", width + step],
            ["Home", min],
            ["End", max],
          ]).get(e.key);
          if (next === undefined) return;
          e.preventDefault();
          save(fit(next));
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, x: e.clientX, width };
        }}
        onPointerMove={(e) => {
          const start = drag.current;
          if (start?.id === e.pointerId) setPreview(fit(start.width + e.clientX - start.x));
        }}
        onPointerUp={(e) => {
          const start = drag.current;
          if (start?.id !== e.pointerId) return;
          if (start.x !== e.clientX) save(fit(start.width + e.clientX - start.x));
          cancel();
        }}
        onLostPointerCapture={cancel}
        onPointerCancel={cancel}
      />
    </>
  );
}

/** 目录切页和跨模块定位共用主窗口的选中状态与草稿保护。 */
export function SettingsPage(props: SettingsProps) {
  const t=desktopLabels(displayLocale(props.prefs.appliedPreferences?.language,navigator.language));
  const current = sections[props.section];
  const [origin, remember] = useState<{
    from: SettingsSection;
    to: SettingsSection;
    scroll: number;
  }>();
  const [filter, search] = useState("");
  const term = filter.trim().toLowerCase();
  const found = groups
    .map(([label, items]) => ({
      label,
      items: items.filter((key) =>
        (t(label)+" "+t(sections[key].title)+" "+label + " " + sections[key].title + " " + (keywords[key] ?? ""))
          .toLowerCase()
          .includes(term),
      ),
    }))
    .filter((g) => g.items.length);
  const list = useRef<HTMLDivElement>(null);
  // 跨模块定位不能让当前页被上一页的搜索条件隐藏。
  useLayoutEffect(() => {
    search("");
  }, [props.section]);
  useLayoutEffect(() => {
    if (!term)
      list.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [props.section, term]);
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLElement>(null);

  /** 仅重置卡片正文，按 Tab 可进入当前模块的第一个控件。 */
  function focusPage() {
    content.current?.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    focusPage();
    if (origin && origin.from === props.section) {
      content.current?.scrollTo(0,origin.scroll);
      remember(undefined);
    }
  }, [current]);

  /** 重选当前页只滚动正文，保留表单和已展开的服务。 */
  function open(next: SettingsSection) {
    if (next === props.section) return focusPage();
    remember(undefined);
    props.openSection(next);
  }

  return (
    <div className="settings">
      <SettingsNav interfaceSize={props.prefs.interfaceSize}>
        <input
          className="input settings-search"
          type="search"
          aria-label="搜索设置"
          placeholder={t("搜索设置")}
          value={filter}
          onChange={(e) => search(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") search("");
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229 &&
              found.length
            )
              open(found[0].items[0]);
          }}
        />
        <div className="settings-nav-list" ref={list}>
          {!found.length && <p className="note">未找到相关设置</p>}
          {found.map(({ label, items }) => (
            <Fragment key={label}>
              <h3>{t(label)}</h3>
              {items.map((key) => {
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
                    {t(title)}
                    {selected && <ChevronRight size={15} aria-hidden="true" />}
                  </button>
                );
              })}
            </Fragment>
          ))}
        </div>
      </SettingsNav>
      <article
        id="settings-page"
        className="settings-panel panel"
        aria-labelledby="settings-title"
      >
        <div className="settings-heading">
          <h2 id="settings-title" ref={heading} tabIndex={-1}>
            {t(current.title)}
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
          {origin?.to === props.section && (
            <button className="link preference-back" onClick={() => props.openSection(origin.from)}>
              返回{t(sections[origin.from].title)}
            </button>
          )}
          <PreferenceControls.Provider value={{ prefs: props.prefs, change: props.change }}>
            <current.Page
              key={props.section}
              {...props}
              openSection={(to) => {
                remember({ from: props.section, to, scroll: content.current?.scrollTop ?? 0 });
                props.openSection(to);
              }}
            />
            {props.section === "general" && (
              <ApplicationPreferences openSection={props.openSection} />
            )}
            {props.section === "appearance" && <AppearancePreferences />}
            {props.section === "notifications" && <NotificationPreferences />}
            {props.section === "mini" && <CompanionDrafts />}
            {props.section === "snapshot" && <SnapshotPreferences />}
            {props.section === "voice" && <VoicePreferences />}
            {props.section === "external" && <ImportPreferences />}
            {props.section === "browser" && <BrowserPreferences />}
          </PreferenceControls.Provider>
        </PageBody>
      </article>
    </div>
  );
}
