# Orbit 操作手册维护与交付

[使用手册](../operation%20manual/README.md) · [离线页](../operation%20manual/index.html) · [首次整理与验证](manual.md) · [版本任务](../TASK_0007.md)

## 我只需要打开或转交手册

| 使用方式 | 带走什么 | 怎么打开 |
| --- | --- | --- |
| 在代码仓库查一项操作 | `docs/operation manual/README.md` | 按目标或目录进入 Markdown 章节。文中的截图和小节引用可单独查阅 |
| 本地演示 | `docs/operation manual/index.html` 与同级 `images/` 目录 | 双击 HTML，保留图片相对位置。代码托管平台显示源码时，在本机用浏览器打开 |
| 离线转交 | `test-results/operation-manual/Orbit-1.0.0.html` | 按下节生成后只拷贝该文件。图片、样例和查找都在文件内，不必启动 Orbit 或接服务 |
| 投屏或打印 | `test-results/operation-manual/Orbit-1.0.0.pdf` | 使用阅读器书签展开章节和小节，点目录链接跳转。打印可按页码选择所需范围 |
| 保留 Markdown 原稿与配图 | `test-results/operation-manual/Orbit-1.0.0-manual.zip` | 解压到独立目录，打开 `README.md` 或 `index.html`，完整保留 `images/` |

阅读页按 `/`、`⌘ K` 或 `Ctrl K` 查找。多个词用空格分隔，方向键选择，回车定位。点击截图切换到大图，用 `+`、`-` 改倍率，`0` 适应窗口，按 Esc 返回。代码区可复制操作样例，浏览器拒绝剪贴板时手动复制选中文字。第 15 章可保存 `SKILL.md`，第 16 章可保存建议数组。保存不会向 Orbit 导入数据。右上角「打印」支持本章和全部章节，部分浏览器可在系统对话框另存 PDF。

## 从干净检出生成

使用[本地开发环境](../../README.md#本地开发)与锁定的项目依赖。在仓库根目录执行，只修改手册无需构建桌面程序。

```sh
node scripts/operation-manual.mjs --check
node scripts/operation-manual.mjs --single
node scripts/operation-manual.mjs --single --check
```

第一条核对仓库中的 HTML，若修改了正文并提示过期，继续生成。第二条更新目录版并在忽略目录生成单文件，文件名跟随根 `package.json` 版本。第三条逐一核对两份输出。只要目录版时执行 `node scripts/operation-manual.mjs`。单文件不进 Git，避免再次提交全部图片。发布新版本时一并更新封面、相关操作与界面图。

PDF 可通过下方隔离桌面用例生成，沿用同一份 HTML 的打印样式，并附加本机生成的书签和页码。仅需转交仓库已提交的手册时，先核对 `git status` 和当前版本，再用 Git 从对应提交导出。在已有 `test-results/operation-manual/` 的前提下，1.0.0 的做法如下。

```sh
git archive --format=zip --output=test-results/operation-manual/Orbit-1.0.0-manual.zip "HEAD:docs/operation manual"
unzip -tq test-results/operation-manual/Orbit-1.0.0-manual.zip
```

## 修改现有章节

1. 在[分章目录](../operation%20manual/README.md#分章目录)找对应文件。按实际界面写清入口、准备、步骤、应见结果、失败恢复和可能产生的外部影响。把验收过程、临时环境和取舍留在对应版本记录。
2. 保持已有文件名稳定。改小节标题时同时查找引用它的 `.md#锚点`。章内只用二级、三级标题定位，避免重复。正文用相对 Markdown 链接，截图使用 PNG 相对路径（可参照[画布图注](../operation%20manual/17-canvas.md)）。原始 HTML 不会作为可执行内容嵌入。
3. 新增章节时在首页「分章目录」的三级组标题后按序追加，写出两位编号、简称、章节相对链接和用途说明。章号与文件前缀、一级标题、目录简称一致。使用全角空格分隔链接和说明。变更排障章时保留 `-help.md` 入口或同步调整[页眉](../../scripts/manual/layout.mjs)。
4. 样例围栏注明 `text`、`markdown`、`json` 或 `sh`。技能样例只包含允许复用的说明，JSON 必须能解析。另对照产品导入规则验证实际可用性。执行生成和检查，提交改动的章节、对应配图、生成的 `index.html` 和本次记录。

## 更新截图与复核交互

- 在隔离副本准备当前版本构建，保留真实实例及工作区原有资源。[后台入口](../../scripts/smoke/versions/next-smoke.mjs)只运行选定场景，[截图助手](../../scripts/manual-shots.mjs)只记录隔离数据。截图写入 `test-results/manual/`，人工核对后再选取本章用图放到 `docs/operation manual/images/`。避免采集真实账号、通知、凭据、个人路径及未授权内容。
- 例如只调整画布时使用 `node --import tsx scripts/smoke/versions/next-smoke.mjs --manual guide-canvas`。处理技能依赖使用 `guide-roles`，处理双端验证使用 `guide-refund`。更多场景见[分步记录](manual.md)。每次只重新采集受影响的路径。
- 变更[生成脚本](../../scripts/operation-manual.mjs)或[章节检查](../../scripts/manual/book.mjs)后，运行 `node --import tsx --test --test-name-pattern='操作手册' tests/tools/manual.test.ts`。可模拟漏登记、锚点错误、换行差异和漏更新。
- 变更[交互](../../scripts/manual/reader.js)或[样式](../../scripts/manual/reader.css)后，先生成两个版本，再用已有隔离构建执行 `node --import tsx scripts/smoke/versions/next-smoke.mjs --manual guide-html`。该[用例](../../scripts/manual/verify.mjs)打开本地文件，比对两版图片尺寸、导航、搜索、样例、主题、窄屏和打印媒体。带 `--manual` 时还会将整册打印为同目录的 PDF。用例依赖真实的示例名称和入口，改名时同步核对断言。

## 维护时常见故障

| 现象 | 动作 |
| --- | --- |
| 正文能看、截图打不开 | 检查 `index.html` 与 `images/` 是否在同一层，或改用内嵌图片的单文件 |
| 提示封面版本不符 | 先核对实际应用版本以及本版操作差异，再更新手册版本 |
| 提示缺少章节或链接目标 | 核对章号、文件名、标题锚点和首页目录，检查改名后是否还留有旧引用 |
| 提示孤图 | 查原有引用已移到哪一章，确认是否应该替换引用。切勿直接整目录覆盖 |
| 检查报告 HTML 过期 | 从 Markdown 和阅读器源码重新生成。`--check` 自身不会覆盖文件 |
| 页面显示所有章节且没有搜索 | 确认正在浏览器里打开原文件，阅读环境可能限制本地脚本。可直接用浏览器全文查找，或在仓库按 Markdown 目录阅读 |
