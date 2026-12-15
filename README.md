# 灵坞 · Lingwu

> 把 AI Agent 的运行状态，渲染成桌面上一只看得见的角色。

灵坞是一个桌面宠物表现层：它观察本地 AI Agent（首个支持 DeepSeek Harness）在做什么，把统一的 8 个运行状态映射成角色动作，以透明、置顶、可拖动的桌宠形式显示，并提供面板、角色库、状态树与设置。

- **纯本地、只读观察**：不接管 Agent、不上传数据；需要时由你自行配置 GitHub 同步。
- **统一状态模型**：`offline / idle / thinking / working / waiting / done / paused / error`，所有 Agent 共用一套动作。
- **双端**：Windows 10/11（x64）与 macOS 13+（未签名，见下）。

## 特性

- 桌宠：透明无边框窗口、点击穿透、可拖动、悬停弧形菜单、双 `<video>` 交叉淡化
- 角色包 v2（`homeport-pack/2`）：原子安装/回退、导出、校验；兼容旧格式
- 本地热更新（渲染层 / 角色 / 开发态主进程产物）与自动回滚
- 角色远程更新：HTTPS + 强制 sha256 + 可选 Ed25519 签名
- GitHub 多端同步：设置字段级合并；角色包走 Releases；同步分支不存在时自动创建
- DeepSeek Harness / Codex 接入：灵坞内置只读观察插件，零配置；DSH 可选安装自己的桥接增强
- open-vetta 接入：使用自己的 `lingwu-plugin-vetta` 主动上报；灵坞统一插件接口并支持按 Agent 替换实现
- 位置感知：贴边/角落/多屏/可见比例（纯派生，不改状态机）
- 会话气泡：桌宠与面板显示当前会话、等待输入与错误提示
- 角色创作台：从内置模板一键生成新角色目录
- 应用自动更新（Windows 完整；macOS 未签名仅提示打开发布页）

## 下载

GitHub Releases：<https://github.com/Bsheepcoder/lingwu/releases>

| 平台 | 产物 |
|---|---|
| Windows x64 | `Lingwu-<version>-win-x64.exe`（NSIS，可自选安装目录） |
| macOS Apple Silicon | `Lingwu-<version>-mac-arm64.dmg` / `.zip` |
| macOS Intel | `Lingwu-<version>-mac-x64.dmg` / `.zip` |

### macOS 说明（未签名）

当前未做 Apple 开发者签名与公证，首次打开会被 Gatekeeper 拦截。放行方式：

```bash
xattr -dr com.apple.quarantine /Applications/Lingwu.app
# 或：右键点图标 → 打开 → 再点“打开”
```

macOS 的自动更新在当前未签名状态下只能“检查并打开下载页”，不能自动安装；拿到开发者证书后无需改代码即可启用（见 `RELEASING.md`）。

## 快速开始（开发）

要求：Node.js ≥ 20（CI 用 22）、npm。

```bash
npm ci
npm run dev        # 构建并启动（可加 -- --panel 直接开面板）
npm run typecheck  # core / 主进程 / 渲染层 三份 tsconfig
npm test           # 287 项：core 48 + 桌面 239
```

本仓库没有 ESLint/Prettier/Biome；合并前契约就是 `npm run typecheck && npm test`；改渲染层另跑 `npm run audit:ui -- --strict`。

其他脚本：`npm run build`、`npm run preview`、`npm run smoke -- <角色包.zip>`、`npm run pack:validate -- <zip>`、`npm run dist:win` / `dist:mac`、`npm run icon`。

## Agent 接入

内置适配器：**DeepSeek Harness**、**Codex** 与 **open-vetta**。每个 Agent 自己维护唯一的连接插件，灵坞统一提供插件目录、状态视图与动作接口：

DeepSeek Harness 适配器只读观察 `~/.dsh/storages/session_projcache/sessions/*.json` 的会话投影，推导 8 态：

| 观测 | 状态 |
|---|---|
| `userQuestions.questions.active` 非空 | waiting |
| `sessionStats.pendingCalls` 非空 | working |
| `sessionStats.openStep` 非空 | thinking |
| 回合结束 / 空闲 | idle |
| `goal.failure` 非空 | error |

- 只读，不修改 Harness 任何文件；可选安装 `lingwu-plugin-dsh` 桥接增强，读取审批、会话过程并终止回合。
- Codex 只读观察 `~/.codex/sessions/rollout-*.jsonl`，无需安装插件或修改 Codex 配置。
- open-vetta 使用自己的 `lingwu-plugin-vetta` 桥接插件主动上报；版本检查、下载与安装引导由该插件自己提供。
- 单只宠物：多个会话按 `STATE_PRIORITY` 取最高优先级会话上屏（平手取最近更新）。
- 扩展新 Agent：在 `apps/desktop/src/main/agents/adapters/` 增加一个实现 `AgentAdapter` 的适配器，并实现自己的 `AgentConnectionPlugin`，在 `apps/desktop/src/main/agents/index.ts` 注册；编排层、IPC 与渲染层无需改动。

## 角色包

角色包标准见 [`docs/spec/homeport-pack-2.md`](docs/spec/homeport-pack-2.md)（含 JSON Schema）。至少包含四个场景：`idle / working / resting / feedback`；动作媒体为 `webm` / `mp4`；单包动作上限 500、解压后总量上限 200MB。

## 自动更新与发布

- 应用本体用 `electron-updater` + GitHub Releases（发布源 `Bsheepcoder/lingwu`）。
- 流程：启动后自动检查 → 发现新版提示 → 用户确认下载 → 重启安装；可在「设置 → 更新」里手动检查或关闭自动检查。
- 发版步骤见 [`RELEASING.md`](RELEASING.md)（两处版本号需一致：`apps/desktop/package.json` 与 `apps/desktop/src/main/update.ts` 的 `APP_VERSION`；推 `v*` tag 触发 `.github/workflows/release.yml`）。
- 与本地热更新的关系：应用更新换整包；若二进制版本高于历史热更版本，启动时会丢弃旧的热更渲染层，避免旧界面覆盖新包。

## 架构与目录

```
packages/core/          纯 TS、零运行时依赖：状态机、映射、场景、Agent 事件、感知派生
apps/desktop/           Electron 主进程 / preload / 渲染层（面板 + 桌宠页）
  src/main/agents/      Agent 接入：AgentHost、适配器、传输层
  src/main/perception/  位置感知服务
  src/shared/           主进程 ↔ 渲染层的类型契约
docs/spec/              公开角色包标准
```

分层方向：`core 领域 → 传输 → 适配器 → AgentHost / 感知 → StateHost / 渲染层`。状态权属在主进程，渲染层只画收到的指令。

## 隐私

- 只读本地文件；不采集、不上传遥测。
- 只有你主动启用 GitHub 同步时才会访问网络；令牌用系统钥匙串（`safeStorage`）加密保存在本机。

## 贡献

见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。提交请使用 `git commit -s`（DCO，附 `Signed-off-by`）。

## 许可

本仓库不是单一许可，详见 [`LICENSE-ASSETS.md`](LICENSE-ASSETS.md)：

| 范围 | 许可 |
|---|---|
| 源代码（`packages/`、`apps/`） | Apache-2.0（见 [`LICENSE`](LICENSE)） |
| 文档（`docs/`、`README.md`、`CONTRIBUTING.md`） | CC BY 4.0 |
| 内置角色「大肥鱼 / Dafiyu」（`apps/desktop/resources/characters/dafiyu/`） | CC BY-NC 4.0（禁止商业使用） |
| 字体 | 遵循各自原厂许可 |

**商业发行须移除或替换 `dafiyu/` 目录**——代码可以商用，但内置角色不行。
