# AGENTS.md

灵坞 · Lingwu — 桌宠表现层（Electron + 纯 TS core 的 monorepo）。深度约定见 `CONTRIBUTING.md`，产品/架构见 `README.md` 与 `docs/spec/`。本文件只记容易踩错、且不读多个文件就看不出来的事。

## 验证（没有 linter/formatter）

- 仓库**没有** ESLint/Prettier/Biome。别去找 `lint` 脚本，也别自己装。契约就是 `npm run typecheck && npm test`（当前 185 项）。
- 改渲染层（`panel.css` / 视图结构）额外加跑 `npm run audit:ui -- --strict`，改完用 `--strict` 验收（样式债非零即失败）。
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

## 应用本体自动更新（electron-updater）

- 模块在 `src/main/app-update.ts`（`AppUpdateService`，不 import electron，靠注入的 `UpdaterLike` 可单测）；真实 `autoUpdater` 只在 `main.ts` 注入。
- 发布源是 GitHub Releases，仓库固定 `Bsheepcoder/lingwu`（`apps/desktop/package.json` 的 `build.publish.repo`）。改仓库名必须同步这里，否则打包出的 `app-update.yml` 还指旧仓库。
- 交互刻意是「自动检查 + 用户确认下载/重启」，`autoDownload=false`、`autoInstallOnAppQuit=false`；不要改成静默强装。
- 平台差异：Windows 走 NSIS 完整更新；**macOS 未签名时不自动安装**（`canInstall=false`，界面只给“打开发布页”）。拿到开发者证书后改 `main.ts` 的 `canInstall` 判定即可。
- 自动更新换上更新的二进制后，`update.ts` 的 `init()` 会因 `APP_VERSION > persisted.version` 丢弃旧热更 `applied/previous/state`——否则 `rendererRoot()` 仍优先加载旧热更渲染层。别删这条规则。
- dev 态（未打包）`canRun=false`，不会真正检查；发布前两处版本号仍须一致（见下一节）。

## 公开仓库边界（只提交纯项目内容）

- 只放开源相关：`apps/`、`packages/`、`docs/spec/`、根开发文档与许可。**不要提交**设计器工作区（`*.vetd/`）、`docs/design/` 等内部设计/产品文档、本地绝对路径或内部项目名（已写入 `.gitignore`）。
- 对外署名统一用 `Lingwu Contributors`；不要提交个人邮箱/昵称/水印。内置角色 `dafiyu` 的许可署名也按这个口径。
- 技术标识（`@desktop-pet/*`、`com.homeport.desktop`、`homeport-pack/2`）暂不重命名，避免牵动包名与格式兼容。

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
- **Windows 原生右键菜单不是 `#32768`**：Electron 34 下是 `Chrome_WidgetWin_1` + 空标题的小窗（约 158×285）。合成鼠标做菜单检测时别按系统菜单类名找。
- **合成鼠标会被真实鼠标干扰**：`mouse_event` / `SetCursorPos` 在真实办公机上会与用户的真实鼠标操作打架，交互断言失败先重跑再判定；确定性验证优先走 CDP `Input.dispatchMouseEvent`。
- **窗口尺寸 ≠ 内容尺寸**：窗口 = 内容 + `RING_PAD×2`（52/边），比例 0/50/100 的窗口是 264/424/584，不是 160/320/480。量窗口别量错对象。

## 图标与托盘（0.1.2 起）

- **图标产物是提交进仓库的**：源图 `apps/desktop/build/logo-src.png`，生成物 `icon.png / icon-*.png / icon.ico / icon.icns / tray*.png`。改图后跑 `npm run icon`，不要手改产物。
- 源图是**方底无 alpha**（四角黑），生成器按圆角几何蒙版抠透明；**不要改成亮度阈值**——角色内部有近黑会抠穿。
- ICO 里 ≤64px 用 BMP 条目、128/256 用 PNG 条目：GDI+/旧壳对 PNG 条目解析不稳，别全换成 PNG。
- 托盘图标：Windows 用彩色 `tray.png`（深色任务栏里深色剪影会消失），macOS 用 `trayTemplate*.png` + `setTemplateImage(true)`。
- 托盘开关存 `settings.json` 的 `tray`，默认开；`productName` 改过一次，打包态 `userData` 跟着变（本次 `Homeport` → `Lingwu`，未做迁移）。

## 架构与分层约束

- `packages/core/`：纯 TS、**零运行时依赖**，状态机/映射/场景。时钟由调用方注入，故可脱离 Electron 单测。
- `apps/desktop/src/main/`：窗口、媒体协议 `pet-media://`、状态宿主 `state-host.ts`（唯一写入点）、热更新 `update.ts`。
- 状态权属在主进程；渲染层只画收到的指令，不持有"当前状态"。
- Agent 接入在 `src/main/agents/`：`AgentHost`（会话仲裁/心跳）→ `StateHost.apply`。适配器只做"该 Agent → 统一 AgentEvent"，新增 Agent 只加 `adapters/<x>.ts` 并在 `agents/index.ts` 注册，别改渲染层或 AgentHost。DeepSeek Harness 适配器只读观察 `~/.dsh/storages/session_projcache/sessions/*.json`，不顺带写 Harness 文件。
- 位置感知在 `src/main/perception/`（纯派生在 `packages/core/src/perception.ts`）；感知只读、不改状态机，会话事实由 `AgentHost.onSessions` 投影（单一真相），别在别处另建一套 Agent 状态。
- 动作组是**数据不是类型**：新增素材改 `states.json`/`character.json`，不改代码。
- 平台相关的窗口/透明/穿透/拖动逻辑集中在 `src/main/pet-window.ts`，别把新的 `process.platform` 分支散到别的模块。
- 禁用 `setIgnoreMouseEvents(true, { forward: true })`；切动作必须用双 `<video>` 交叉淡化（单 video 换 `src` 会黑一帧）。

## 素材与许可

- 代码 Apache-2.0，文档 CC BY 4.0，**内置角色「大肥鱼」是 CC BY-NC 4.0（禁商用）**。
- 提交角色素材必须自带 `LICENSE-ZH.txt`/`LICENSE-EN.txt` 声明，来路不明的素材不合并。
- 换行由 `.gitattributes` 全仓固定 LF（含 Windows 检出），别引入 CRLF 制造假 diff。

## 环境

- Node ≥ 20（CI 用 22），Electron 固定 `34.5.8`。
- `.npmrc` 被 gitignore（本机镜像源选择），仓库只提交 `npmrc.example`；锁文件指向官方 registry。
