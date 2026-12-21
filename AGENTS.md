# AGENTS.md

灵坞 Lumi — 桌宠表现层（Electron + 纯 TS core 的 monorepo）。深度约定见 `CONTRIBUTING.md`，产品/架构见 `README.md` 与 `docs/`。本文件只记容易踩错、且不读多个文件就看不出来的事。

## 验证（没有 linter/formatter）

- 可选长跑压测：`npm run soak -- --minutes 10`（隔离 userData，采样主进程 RSS，增长超过 64MB 或异常时失败；不进常规 CI）。
- IPC 守卫（`src/main/ipc-guard.ts`）：`pet:*` 只认桌宠页，其余只认面板；未知来源在注册处被拒绝。新增通道无需额外处理，但不要绕过 `ipcMain` 的封装自己 `emit`。
- 会话权限策略（`src/main/security-policy.ts`）：默认拒绝所有 Web 权限；新增白名单必须显式登记并补单测。


- 仓库**没有** ESLint/Prettier/Biome。别去找 `lint` 脚本，也别自己装。契约就是 `npm run typecheck && npm test`（当前 core 102 + desktop 841，共 943 项）。
- 改渲染层（`panel.css` / 视图结构）额外加跑 `npm run audit:ui -- --strict`，改完用 `--strict` 验收（样式债非零即失败）。
- 改屏幕对话/主动观察时跑 `npm run verify:screen:magpie`：使用隔离 `PET_USER_DATA`、本机 Magpie（默认 `http://127.0.0.1:3425`，`qoder/fast`）和真实屏幕捕获，验证两轮分析、气泡与无截图落盘；需要本机服务在线和系统屏幕录制权限。
- 提交用 `git commit -s`（DCO，`Signed-off-by` 缺了 PR 不能合）。提交信息用一句中文说清"改了什么/为什么"。

## 构建顺序与产物（最容易错）

- 必须**先构建 `@desktop-pet/core`**，desktop 才能 typecheck/test：core 的 `types` 指向 `dist/index.d.ts`，而 `dist/` 被 gitignore。干净工作树单独跑 `npm run typecheck` 会 TS2307。
  - `npm run build` / `npm run dev` / `npm test` 会自动先建 core；`npm ci` 靠 core 的 `prepare` 钩子建。唯独裸跑 `npm run typecheck` 不会建，先 `npm run build -w @desktop-pet/core`。
- 单测 import 的是 `../dist/main/*.js`，不是源码 `.ts`。要跑单个文件先构建目标包：
  `npm run build -w @desktop-pet/desktop` 然后 `node --test apps/desktop/test/update.test.mjs`
- 渲染层 `src/renderer/**/*.js`（`pet.js`、`debug.js`）是 esbuild 产物、gitignore。**只改 `.ts`**，由 `scripts/build-renderer.mjs` 现打（IIFE，因为 `file://` 下 `type=module` 被 CORS 挡）。提交里不应出现这两个 `.js`。
- 打包产物在 `apps/desktop/release/`（相对 app 目录，不是仓库根），gitignore。

## 角色包/远程更新/同步（新）

- 角色包 v2（`homeport-pack/2`）靠 `id + version` 才能原地更新/同步；没有这两个字段的旧包按一次性角色导入。标准与校验：`docs/spec/`、`npm run pack:validate -- <zip>`。
- 安装是原子的：`characters/<id>/`，旧版在 `characters/.previous/<id>`，可回退一格。别绕过 `character-store` 直接写目录。
- 远程更新在 `remote-update.ts`：只允许 HTTPS、强制 sha256、Ed25519 签名可选；下载/安装复用同一条落盘管线。
- GitHub 同步在 `github.ts` / `github-sync.ts` / `sync-merge.ts`：令牌存 `safeStorage`，设置走 Contents API、角色包走 Releases，字段级合并，窗口位置与令牌不同步。
- 同步分支不存在时**自动创建**（`GitHubClient.ensureBranch`：从默认分支 HEAD 建；空仓库先用 Contents API 写入首个同步文件。`syncNow` 写前也会再确保一次），别退回「分支不存在」报错。
- Device Flow 需要 `HOMEPORT_GITHUB_CLIENT_ID`（公开 client id）；没有就用设置页的 PAT 兜底。
- 改了设置页（新增卡片）后 `npm run audit:ui -- --strict` 仍要过；纵向滚动区里的元素不算溢出。
  - 同类陷阱在冒烟里：`smoke:update` 量「软件更新」那一行用的是**内容坐标**（`contentBottom` vs `contentHeight`）加 `overflowX/overflowY`，不是「离窗口顶 560px 以内」。设置页是内滚的，新增卡片把它顶出首屏是正常的，别再写成 `bottom <= 560`。

## 热更新的隐藏陷阱（真踩过）

- 开发态渲染层根由 `updates.rendererRoot()` 决定：**只要 `userData/update/applied/` 里 4 个文件齐全，就优先用它，源码目录被无视**。陈旧 applied 会让"最新源码"跑成旧界面，且版本号没变时不会自动更新。
- 排障：删 `~/Library/Application Support/@desktop-pet/desktop/update/applied/` 与 `state.json` 即回落到源码渲染层（别动 `settings.json`，那是用户主题/比例/坐标）。
- 隔离验证用 `PET_USER_DATA=/tmp/xxx npm run dev`，不污染真实 userData。

## 版本号有两个来源，改版必须同步

- `apps/desktop/package.json` 的 `version` 与 `apps/desktop/src/main/update.ts` 的 `APP_VERSION` 常量。
- 发布 tag `v*` 时 `release.yml` 强制 `package.json.version === tag`；不一致直接失败。
- `npm run update:pack -- --version x.y.z` 若与 `package.json` 相同会警告"判定为无更新"——升一版再出包。

## 命令要点（根脚本已带 `--` 转发到 workspace）

- `npm run dev` 构建并启动；加 `-- --panel` 直接开面板（否则右键宠物 → 打开面板）。
- `npm run smoke -- <角色包.zip>` 需要参数；`npm run update:pack -- --version x.y.z [--notes file]`。
- `npm run audit:ui -- --strict` / `--banner`。
- **Apple Silicon 交叉打 Windows 包会失败**（electron-builder 自带 wine 只有 x86，`bad CPU type`）。Windows 包在 windows runner 上打，见 `.github/workflows/release.yml`。

## Windows 真机复测的坑（2026-12-11）

- **启动恢复位置有竞态**：渲染层会报两次 `content-size`（默认 320 → 目标比例），以中心为锚缩放会在两次之间把窗口挪位，重启位置不可复现。现在启动期用左上角锚点（`setContentSize(size, "topLeft")`），尺寸落定后按 `restorePos` 重新对齐；`restorePos` 在 `drag-end` 与面板调比例时清除。别把它改回"尺寸变化一律居中锚定"。
- **Windows 原生右键菜单不是 `#32768`**：Electron 34 时代实测是 `Chrome_WidgetWin_1` + 空标题的小窗（约 158×285）。已升到 Electron 45，**窗口类名需在 Windows 上复测一次**；合成鼠标做菜单检测时别按系统菜单类名找。
- **合成鼠标会被真实鼠标干扰**：`mouse_event` / `SetCursorPos` 在真实办公机上会与用户的真实鼠标操作打架，交互断言失败先重跑再判定；确定性验证优先走 CDP `Input.dispatchMouseEvent`。
- **窗口尺寸 ≠ 内容尺寸**：窗口 = 内容 + `RING_PAD×2`（52/边），比例 0/50/100 的窗口是 264/424/584，不是 160/320/480。量窗口别量错对象。

## 图标与托盘（0.1.2 起）

- **图标产物是提交进仓库的**：源图 `apps/desktop/build/logo-src.png`，生成物 `icon.png / icon-*.png / icon.ico / icon.icns / tray*.png`。改图后跑 `npm run icon`，不要手改产物。
- 源图是**方底无 alpha**（四角黑），生成器按圆角几何蒙版抠透明；**不要改成亮度阈值**——角色内部有近黑会抠穿。
- ICO 里 ≤64px 用 BMP 条目、128/256 用 PNG 条目：GDI+/旧壳对 PNG 条目解析不稳，别全换成 PNG。
- 托盘图标：Windows 用彩色 `tray.png`（深色任务栏里深色剪影会消失），macOS 用 `trayTemplate*.png` + `setTemplateImage(true)`。
- 托盘开关存 `settings.json` 的 `tray`，默认开。品牌名是 `Lumi`，但 Electron 的 `app.getName()` 来自顶层包名 `@desktop-pet/desktop`，`userData` 仍是 `@desktop-pet/desktop`；不要误加顶层 `productName` 把现有数据搬走。`user-data-migration.ts` 仍兼容 `@desktop-pet/desktop` / `Lingwu` / `Homeport`，只搬可见数据、不搬凭据。

## 架构与分层约束

- `packages/core/`：纯 TS、**零运行时依赖**，状态机/映射/场景。时钟由调用方注入，故可脱离 Electron 单测。
- `apps/desktop/src/main/`：窗口、媒体协议 `pet-media://`、状态宿主 `state-host.ts`（唯一写入点）、热更新 `update.ts`。
- 状态权属在主进程；渲染层只画收到的指令，不持有"当前状态"。
- 主动链路的进程内入口是 `initiative-service.ts`：由主进程的返回/定时机会触发，`debug:initiative` 只供显式诊断；是否自动运行由设置 → 权限里的「主动陪伴」控制（默认开）。表现必须走 `StateHost.presentInitiative` → `PresenceCoordinator`，不要另开气泡通道。
- 内置系统事实在 `system-facts.ts`（时间/空闲/刚回来）：只读、带 `expiresAt`，不采集窗口内容或截图；事实的 `revision` 变化会让晚到方案失效。
- 观察授权在 `authorization-store.ts`：只存不透明的目标标识；`consume()` 是唯一使用入口，成功返回前必须已落盘。产品权限统一在设置 → 权限，屏幕观察默认开启，由 `syncManagedScreenObservation()` 自动为当前角色与当前模型维护唯一 `screen:primary` standing 授权；关闭权限、换角色或换模型时旧授权立即失效。底层仍保留 `window`/`once` 兼容能力，但产品 UI 不再暴露逐目标授权。撤销/目标失效只改状态，不要绕过存储直接改内存。
- 窗口观察在 `window-observer.ts`：只接受授权里的 target，先校验目标再调用 provider；窗口授权不可以拿整屏目标（作用域只能收紧不能放宽），provider 返回别的目标要丢弃。
- Electron 捕获适配在 `desktop-window-capture.ts`：普通窗口只请求 `window`；只有授权 target 是 `screen:primary`/`screen:all` 时才请求 `screen`。空画面/权限错误直接失败，不换目标。真实捕获需在 macOS/Windows 真机确认屏幕录制权限与窗口标识。
- 设置 → 权限是所有数据访问权限的唯一界面：屏幕观察、Agent 接入、主动陪伴默认开启；渲染层不直接调用 `desktopCapturer`，也不提供逐窗口/逐屏授权列表。权限关闭后即使磁盘里仍有旧授权，观察网关也必须立即拒绝。
- 窗口目录在 `window-sources.ts`：只提供 `{id,name}` 与有效性判断；消耗授权前的有效性检查必须强制刷新，不能吃缓存。列表失败与窗口失效要区分，前者不能作废授权。
- 主动方案来源在 `proposal-source.ts`：模型/假实现只返回 `ModelProposal`，只能选已登记动作；`InitiativeService.propose()` 只裁决、不执行、不消耗授权。
- 角色对话在 `chat-service.ts` → `ModelService.chat()`：只发性格四轴/类型、身份、最近普通历史、有效系统事实、当前已链接 Agent 的受限只读进度摘要，以及用户当轮开启的收藏摘要或授权画面；不接工具、不读文件。角色包/性格档案显示名只用于界面，不进入系统提示词；Agent 摘要按请求从 `AgentHost.status()` 投影、不进入历史，切换角色或重启清空。投影规则在 `agents/chat-context.ts`：证据默认 fail-closed，只保留固定进度词和内置工具名白名单，其余统一显示“详情已隐藏”；项目名先校验完整 basename 再决定是否展示，不要把完整路径、会话键、原始日志或凭据带入模型。
- 对话画面只按当前角色、当前模型唯一匹配的主屏授权捕获，范围与取得时间由主进程生成；权限关闭、多个目标、旧模型授权、目标异常、系统权限或捕获失败都不得自行挑选、换目标或重试。图像只留在当轮内存，不落盘、不进日志、不进后续历史；每轮发送成功后渲染层必须复位“查看屏幕”开关。屏幕文字不进入模型提示词，只作为不可信数据要求模型描述直接可见内容。
- 上下文解释只走 `chat-context-overview.ts`：能力页顶部「Lumi 对话上下文」、对话「信息」与发送前看图校验共用同一投影，固定 7 个来源、5 类排除项和一个阻断动作；能力页与对话“当前来源”只展示真正属于对话的 6 项，独立的主动观察来源由主动性卡展示。只陈述真正进入提示词的字段；空历史/无收藏等是“当前为空”而非阻断，不要另在渲染层推导可用性或伪造上下文。
- 角色实例可创建/切换/删除（`character-profile-store.ts` + `activeRoleId`）：主动判断、对话、身份都按当前实例解析，不要只用默认实例。
- `RoleStamp` 含进程级随机 `runtimeNonce`，只随快照传播、不落盘。角色、设定、投喂、观察、对话与委托等敏感比较必须同时校验 `roleId + activationEpoch + profileRevision + runtimeNonce`；重启后即使数字代次相同，旧 `RoleStamp` 也必须失效。已发出的工作按 `roleId` 保留，同角色新进程快照可取消或补核对费用，但不能重发旧计划。
- 主动触发器在 `main.ts`：`unlock-screen` / `resume` / `user-did-become-active` → `InitiativeService.runReturn()`；定时观察由 `proactiveIntervalMin`（分钟，0 关闭）驱动 `InitiativeService.runTimed()`。两条链路都先绑定角色，再检查会话阻断；观察分支按“校验 → 登记使用 → 捕获 → 模型摘要 → 第二轮只能 bubble.say”执行，失败不重试。定时机会有主动授权时，首轮情境必须明确优先 `window.observe`，但模型仍可拒绝；单次模型请求 45 秒、单次主动机会总预算 90 秒，别压回 20/30 秒导致真实 Magpie 的“提案 → 看图摘要 → 二轮说话”被截断。只有当前模型接口成功生成的摘要才能进入第二轮并写入内存 `proactive.last.summary`；即使二轮选择不开口或失败也保留摘要并展示原因，不得用固定文案冒充画面分析。
- 身份设定存在角色实例上（`character-profile-store.ts` 的 identity* 字段），只进入当前角色的对话提示词；身份页保存后 `status.identity` 与对话上下文同步。
- 对话回复成功后通过 `onReply` 走进 `StateHost.presentInitiative`，桌宠气泡与对话页共用一条回复；不要另开气泡通道。
- 面板「能力」页以当前对话上下文为中心，不堆叠纯展示卡片或逐目标授权列表；保留主动性状态、权限入口、暂停/忽略/定时间隔、必要能力与 MCP 信息。信息源来自 `system-facts.ts`，动作来自 `BUILTIN_ACTIONS`；不要在渲染层直接调 `desktopCapturer`。
- 能力页的「观察一次」只走 `window-observer.ts` 和当前主屏权限；画面只留在主进程内存并由 IPC 返回 data URL，不落盘、不进日志。
- `ModelService` 通过 `model-proposal-source.ts` 适配成方案来源；对话看图与主动摘要走同一 OpenAI-compatible `/chat/completions`，本机 Magpie 实测地址为 `http://127.0.0.1:3425`。只有解析成功的 `localhost`/回环地址可省略凭据，远程仍强制凭据；凭据存储损坏或不可用时即使回环也 fail-closed。调试入口是 `debug:initiative:propose`（只裁决、不表现），模型未配置时返回 `unavailable`，不自动换供应商。
- Agent 接入在 `src/main/agents/`：`AgentHost`（会话仲裁/心跳）→ `StateHost.apply`。适配器只做"该 Agent → 统一 AgentEvent"，新增 Agent 只加 `adapters/<x>.ts` 并在 `agents/index.ts` 注册，别改渲染层或 AgentHost。DeepSeek Harness 适配器只读观察 `~/.dsh/storages/session_projcache/sessions/*.json`，不顺带写 Harness 文件。
- 接入插件归每个 Agent 自己维护：适配器持有统一 `AgentConnectionPlugin`（descriptor + inspect + execute），自己负责连接方式、状态与动作；`plugin-view.ts` 只翻译成 `AgentPluginView`，`plugin-actions.ts` 只按 pluginId 通用分发。在 `createAgentHost({ plugins })` 按 Agent id 替换插件实现，不改编排层、IPC 或渲染层；不要再做跨 Agent 的统一提示词上报。Agent 接入页只展示连接与真实观察结果，不提供「帮我选」或「委托记录」入口。
- `AgentHost` 发布 Agent 气泡时必须携带适配器声明的受控 SVG 图标与来源名称；渲染层校验图标 data URL 前缀和长度，不按 Agent id 写分支。气泡与通知只展示仍有效的观察事实，不诊断或控制 Agent。
- 只读 Agent 管家在 `packages/core/src/agent-recommendation.ts` + `src/main/work/`：产品目录是随应用维护的有来源数据（`shared/agent-catalog-data.ts`），本机事实只叠加当前 `AgentStatus`/最近一次有效插件观察；目录收录、连接插件安装或适配器存在都不能推断产品已安装。推荐是本地确定性硬过滤，不调用模型、不联网、不连接或派发；费用、数据去向、过期条目与预算单位必须 fail-closed，`AgentBudget.unit` 必填并与费用 `unit` 精确比对（仅忽略大小写）。
- 旧推荐与任务说明模块仅保留底层兼容，不再作为产品入口；不要恢复「帮我选」「委托记录」Tab 或卡片。若后续重新评估该能力，必须先更新架构文档并获得明确产品授权。
- 委托账本的纯规则在 `packages/core/src/work-ledger*.ts`，文件读写只在 `task-ledger-store.ts`，逐 Run 协调只在 `work-execution-service.ts`。确认、预算预留和 Run 创建必须共用一次 store 事务；读盘前不得发布空账本，损坏/未来版本/不变量失败必须 fail-closed。
- 生产主进程仅装配 `WorkExecutionService` 的只读投影。`work:history` 读盘前后校验完整 `RoleStamp`，仅返回 `work-history.ts` 的展示字段。执行链路目前由单测假执行器验证。真实执行器接入前须证明幂等提交、查询屏障、取消终态、费用证据与账户归属。跨连接代次核对须显式声明 `supportsCrossEpochReconciliation`。
- 运行结果未知时预留必须保留；提交 Promise 仍可能落定时，即使查询声称未受理也不能释放预算。执行器原始错误、URL 或远端正文不得写入账本，只存固定短原因；持久化失败不能返回陈旧状态。人工/面板读取只用当前 `RoleStamp` 的 `projectWorkForRole`，不要把完整账本暴露给渲染层；恢复、回执与费用补核对入口仅限主进程可信代码。
- 位置感知在 `src/main/perception/`（纯派生在 `packages/core/src/perception.ts`）；感知只读、不改状态机，会话事实由 `AgentHost.onSessions` 投影（单一真相），别在别处另建一套 Agent 状态。
- 动作组是**数据不是类型**：新增素材改 `states.json`/`character.json`，不改代码。
- 平台相关的窗口/透明/穿透/拖动逻辑集中在 `src/main/pet-window.ts`，别把新的 `process.platform` 分支散到别的模块。
- 禁用 `setIgnoreMouseEvents(true, { forward: true })`；切动作必须用双 `<video>` 交叉淡化（单 video 换 `src` 会黑一帧）。

## 素材与许可

- 代码 Apache-2.0，文档 CC BY 4.0，**内置角色「大肥鱼」是 CC BY-NC 4.0（禁商用）**。
- 提交角色素材必须自带 `LICENSE-ZH.txt`/`LICENSE-EN.txt` 声明，来路不明的素材不合并。
- 换行由 `.gitattributes` 全仓固定 LF（含 Windows 检出），别引入 CRLF 制造假 diff。

## 环境

- Node ≥ 20（CI 用 22），Electron 固定 `45.7.0`（`devDependency` 与 `build.electronVersion` 两处都要改）。
- Electron 42+ 不再在 `npm install` 时下载二进制，根 `postinstall` 为开发/冒烟补一次；打包时 electron-builder 会按目标架构自行下载，**不要**用单份 `electronDist` 跨架构复用（x64 产物会装进 arm64 二进制）。
- `.npmrc` 被 gitignore（本机镜像源选择），仓库只提交 `npmrc.example`；锁文件指向官方 registry。
