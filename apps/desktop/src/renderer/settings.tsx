import { PluginSettings } from "./plugin-settings";
import { AppearanceSettings } from "./appearance-settings";
import { Cleanup } from "./cleanup";
import { TransferCenter } from "./portable";
import { AssetViewer } from "./assets";
import { PageLoading } from "./loading";
import { ResourceCenter } from "./resource-center";
import {
  useEffect,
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
import { assetSize,type AssetList,type Prefs,type Replies } from "../../../../packages/protocol/src";
import {
  Badge,
  Field,
  KV,
  Logo,
  Option,
  PageBody,
  Seg,
  Sheet,
  Toggle,
  type ExitGuard,
} from "./components";
import { modelProxyAddress } from "../../../../packages/protocol/src";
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

/** 模型代理只在本机保存，空地址让新请求重新沿用启动环境。 */
function ModelProxySettings() {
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
      setAddress(await window.hub.call({ op: "chatProxy", address: result.data }));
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
        <Sheet title="模型代理" center dirty={draft !== address}
          close={() => { if (!saving) edit(undefined); }}
          foot={(requestClose) => (
            <>
              {address && <button className="link" disabled={saving} onClick={() => edit("")}>清空地址</button>}
              <span className="flex" />
              <button className="btn" disabled={saving} onClick={requestClose}>取消</button>
              <button className="btn primary" disabled={saving || address === draft} onClick={save}>保存</button>
            </>
          )}>
          <Field title="HTTP 代理地址">
            <input aria-label="HTTP 代理地址" placeholder="http://127.0.0.1:7890" maxLength={512}
              disabled={saving} value={draft} autoComplete="off" spellCheck={false}
              onChange={e => { edit(e.target.value); fail(""); }} />
          </Field>
          <p className="note">保存后，Codex 和所有模型默认使用此代理。可在供应商或单个模型中关闭。留空恢复原连接方式。</p>
          {error && <p className="danger" role="alert">{error}</p>}
        </Sheet>
      )}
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
    </>
  );
}

/** 源文件夹、知识目录、引用关系使用同一入口，模型权限跳回原配置。 */
function ResourceSettings({openSection}:SettingsProps){
  return <ResourceCenter openModels={()=>openSection("models")}/>;
}
/** 文件选择器只在数据页挂载，导入预览和导出确认沿用原有流程。 */
function DataSettings({ importData, openExport, rights }: SettingsProps) {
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
  resources: { title: "资源管理", icon: FolderOpen, Page: ResourceSettings },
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
