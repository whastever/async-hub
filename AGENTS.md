# AGENTS.md

Async Hub 是本地运行的个人自动化工作台，通过只读连接器跟踪 GitLab 合并请求和禅道 Bug。桌面端使用 Electron 和 React，任务引擎在独立进程中运行。仓库使用 TypeScript 和 pnpm workspace。

## 项目与文档职责

本文件维护任务流程、工程边界和验证要求。按任务查阅相关入口，文档与实现不一致时先核实差异，避免顺带改动其他功能。

| 入口 | 何时读取 |
| --- | --- |
| [README.md](./README.md) | 核对用户操作、调度行为、数据权限和平台限制 |
| [package.json](./package.json)、[pnpm-workspace.yaml](./pnpm-workspace.yaml) | 核对运行环境、依赖、脚本和工作区范围 |
| [tsconfig.json](./tsconfig.json)、[electron.vite.config.ts](./electron.vite.config.ts) | 核对类型检查范围、各进程入口和构建产物 |
| [electron-builder.yml](./electron-builder.yml) | 核对安装包内容、平台资源和签名配置 |

## 按任务执行

1. 有需求、Bug 或任务编号时，先核对最新描述和已有记录。明确目标、修改范围和验收条件，从相关入口、调用方和直接依赖开始排查。
2. 咨询、排查和评审交付结论、证据、建议及未确定项。只读请求不修改文件。文档任务核对事实、链接和命令即可。
3. 修复前还原原始操作与实际偏差，检查共用逻辑的其他调用方。按授权做最小修改，复测原路径和受影响的行为。
4. 涉及用户可见行为、权限或数据兼容性的关键决策缺少依据时，先说明影响并确认。已确认的范围继续执行。
5. 多阶段、跨模块或要求留档的任务维护一份记录，沿用已有编号和位置。无约定时放在 `docs/`，无编号时使用 `TASK_XXXX`。普通咨询和小改动直接在交付说明中记录。
6. 保留已有改动。未经明确授权，不执行 Git 暂存、提交、推送、合并或回退。

## 代码入口与工程边界

| 模块 | 职责与修改入口 |
| --- | --- |
| 渲染进程 | [main.tsx](./apps/desktop/src/renderer/main.tsx) 组织页面和交互。优先复用 [components.tsx](./apps/desktop/src/renderer/components.tsx) 和 [ui.css](./apps/desktop/src/renderer/ui.css) 的组件与主题变量 |
| 桌面与预加载 | [主进程](./apps/desktop/src/main/index.ts) 管理窗口、托盘、通知、系统凭据和引擎生命周期。[预加载脚本](./apps/desktop/src/preload/index.ts) 通过 `window.hub` 暴露业务调用和事件订阅 |
| 共享协议 | [protocol](./packages/protocol/src/index.ts) 定义命令、字段校验、任务、备份格式和计划时间计算。调整契约时同步检查发送端、接收端和运行时校验 |
| 任务引擎 | [worker.ts](./apps/engine/src/worker.ts) 处理进程通信，[engine.ts](./apps/engine/src/engine.ts) 管理调度、比较和通知，[reader.ts](./apps/engine/src/reader.ts) 负责远程读取，[store.ts](./apps/engine/src/store.ts) 负责 SQLite 持久化 |

- 遵循现有 TypeScript 严格配置。所有方法用中文注释说明职责，特殊用途变量注明用途和设置原因。复杂分支解释业务边界。
- 渲染层只通过 `window.hub.call` 和 `window.hub.listen` 与主进程通信，卸载时取消订阅。保持沙箱和上下文隔离，禁止向页面暴露原始 IPC、Node.js 或数据库访问能力。
- 系统凭据由主进程保护。日志、通知、备份和测试证据不得包含令牌、凭据密文或原始响应。使用临时数据验证，避免改写用户的真实配置和历史。
- 修改源码或生成脚本，避免手改 `out/`、`release/`、`test-results/` 中的产物。不要通过放宽检查或修改无关功能消除失败。

## 需要保留的业务行为

- **远程读取**　内置连接器仅发起 GET 请求，禁止跟随重定向。原单链接须与已验证的服务同源且位于安装路径内。身份、权限和响应格式错误不能当作空列表。
- **快照与变化**　试查不写快照。首次完整成功只建立基准，后续比较完整结果。区分尚未同步和成功返回空列表。任一页失败时保留最近成功结果，旧执行不得覆盖新查询范围的基准。
- **调度与生命周期**　手动、定时和补查共用队列。同一任务不并发，不同任务最多三个并行。关闭窗口后继续调度，显式退出时停止。暂停期间不累计补查，休眠恢复后在有效时段内合并补查。
- **本地数据**　SQLite 由引擎写入，迁移前备份，执行结果在事务中提交。配置导入跳过重名项，新任务默认停用，不能继承原凭据或运行状态。

## 常用命令与验证

在仓库根目录执行，使用 Node.js 22.16+ 和 `package.json` 指定的 pnpm。首次安装及平台依赖见 [本地开发](./README.md#本地开发)。

| 场景 | 命令 | 验证范围 |
| --- | --- | --- |
| 开发 | `pnpm dev` | 生成资源并启动 Electron 开发模式 |
| 类型检查 | `pnpm typecheck` | 检查应用、共享包、测试和构建配置 |
| 协议与引擎 | `pnpm test` | [引擎测试](./tests/engine.test.ts) 使用临时 SQLite 和替身覆盖调度、分页、快照、重试与迁移 |
| 构建与启动 | `pnpm build`、`pnpm start` | 前者执行类型检查、构建并生成资源，后者启动已有产物 |
| 桌面冒烟 | `pnpm test:desktop` | 先构建最新代码，或用 `HUB_APP` 指向待测可执行文件。[冒烟脚本](./scripts/smoke.mjs) 需要 OpenSSL 和图形会话 |
| 平台打包 | `pnpm pack:mac`、`pnpm pack:win` | 按目标平台生成 DMG 或 Windows x64 NSIS 安装包，输出至 `release/` |

按影响面选择验证。界面改动检查浅色、深色主题及相关空态、加载和错误状态。涉及托盘、系统通知、钥匙串或自启时，单独核对目标平台行为。桌面冒烟使用通知替身，设置 `HUB_TEST_VAULT=isolated` 时也会替换凭据服务。

交付时说明改动原因、影响范围、实际执行的命令和结果、证据位置与未覆盖项。区分自动化测试、真实服务联调和平台实测。用户操作或工程入口变化时，同步更新对应文档。
