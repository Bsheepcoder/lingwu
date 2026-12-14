# Agent 插件（open-vetta）、单 Agent 绑定与角色库创作完整方案

> v1.0 · 2026-12-15 · **方案基线（未实施）**
> 依据：本仓代码（`apps/desktop` v0.2.8）+ 既有基线 [Agent接入与场景动作完整方案.md](Agent接入与场景动作完整方案.md)。
> 已实测：`https://github.com/Bsheepcoder/lingwu-plugin-vetta.git` 目前可访问但为**空仓库**。
> 术语前提（读完先确认这两条）：
> 1. **「仅支持启用某一个 Agent 链接角色」**＝同一时刻，当前角色只与**一个** Agent 适配器建立链接；不做跨 Agent 同时接入。同一个 Agent 的多会话仍然支持（由 `AgentHost` 在内部仲裁）。
> 2. **「skill 规则内容」**＝可交给编码 Agent 或人直接使用的**角色包创作规则集**（一份完整 `SKILL.md`：`homeport-pack/2` 规范、目录结构、校验、发布与版本维护流程），不是运行时角色人格提示词。若需要运行时人格，应单独设计，不混进本方案。

---

## 〇、结论摘要

| # | 需求 | 结论 / 方案主线 | 关键决策 |
|---|---|---|---|
| 1 | Agent 插件支持 open-vetta | 把 `plugins/lingwu-pet-bridge` 迁到 `Bsheepcoder/lingwu-plugin-vetta` 作为**唯一源码仓库**，CI 产 `.vettapkg` + `latest.json` + sha256；灵坞侧新增 `OpenVettaPluginService` 做检查/下载/校验/安装引导，不写 open-vetta 宿主目录 | 插件仓库是发布真相；宿主清单 `id` 保持 `lingwu-pet-bridge` 以兼容升级与配对存储；清单安装必须走 open-vetta 自己的权限确认 |
| 2 | 仅支持启用某一个 Agent 链接角色 | `AgentSettings` 从「多适配器分别开关」改为「**单链接槽**」：`linkedAdapterId` 单选互斥；`AgentHost` 只运行被链接的适配器，切换时原子停旧→清会话→`resetAgent`→启新 | 同一 Agent 多会话保留；选中的适配器不可用**不自动切到别的 Agent**；旧多选配置做一次确定性迁移 |
| 3 | 角色库：复制 Skill 规则、生成标准包 / 角色 Git 仓库、指导自定义构建并按版本维护 | 新增内置「角色创作 Skill」（单一资源文件，一键复制完整内容）；新增「从模板新建」与「从已装角色生成」两条产线：标准 `.petpkg` 包 / 标准角色 Git 仓库（目录、脚本、CI、Release 工作流、AGENTS/SKILL 规则）；沿用 `homeport-pack/2` 与 `homeport-update/1`，不新增格式版本 | Skill 与模板同源同哈希；生成物先过 `inspectEntries` 校验；仓库结构对齐官方示例 `Bsheepcoder/lingwu-character-dafiyu`；本地生成优先，一键创建 GitHub 仓库放后续可选 |

**顺带必须修的既有缺陷（不修则需求 1 不成立）**：`OpenVettaAdapter` 当前每次启动生成新的配对码，没有从 `userData/bridge.json` 读回旧码；重启灵坞或重开适配器后插件即 401，必须重新配对。方案要求配对码持久化（仅「重置配对码」才轮换）。

---

## 一、现状核对与差距

| 区域 | 现状（代码/仓库事实） | 差距 |
|---|---|---|
| open-vetta 灵坞侧 | `OpenVettaAdapter`、`ingest-server.ts`、`pairing.ts` 已实现；`/v1/hello` `/v1/events` `/v1/selftest`、端口段 18731–18740、配对码、别名映射齐全；接入页已有配对卡 | 配对码未跨重启持久化；`detail` 只显示插件版本；没有插件更新检查/下载/安装引导 |
| open-vetta 插件 | 源码位于 `plugins/lingwu-pet-bridge`（v0.1.0，`plugin.json` 的 `id` 为 `lingwu-pet-bridge`），含 12 钩子、对话事件、状态页 | 没有独立仓库、没有单测/CI/Release 流水线；目标仓库 `Bsheepcoder/lingwu-plugin-vetta` 为空；`PermissionRequest` 等事件真实触发表尚未验证（沿用 M0b 门禁） |
| Agent 链接 | `AgentSettings = { enabled, adapters?: Record<id,{enabled}> }`，可同时启用多个适配器；`AgentHost` 跨适配器按优先级/最新事件仲裁焦点 | 没有「角色 ↔ 单一 Agent」的概念；互斥、切换复位、迁移都未实现 |
| 角色库 | 角色卡片有 使用 / 导出 / 更新通道 / 回退 / 检查更新；导出走 `buildExportPack`（会补 v2 清单）；有公开校验器 `pack-validate.mjs`；官方示例仓库 `lingwu-character-dafiyu` 展示了标准角色仓库结构 | 没有「复制完整 Skill 规则」、没有模板/脚手架生成、没有角色 Git 仓库生成、没有「新建角色」入口；视图里的角色库卡片无创作类操作 |
| 打包资源 | `extraResources` 只带 `resources/characters`、图标 | 新增的 Skill / 模板 / 占位素材需要加入 `extraResources` |

---

## 二、需求 1：open-vetta Agent 插件支持（`Bsheepcoder/lingwu-plugin-vetta`）

### 2.1 单一源码仓库与命名

- 仓库：`https://github.com/Bsheepcoder/lingwu-plugin-vetta`（首次初始化到 `main` 分支）。
- 单体仓库里的 `plugins/lingwu-pet-bridge` 迁出后**删除**，避免双源；灵坞主仓只保留协议/适配器测试（`apps/desktop/test/open-vetta-*.test.mjs`）。
- 命名决策：

| 项 | 取值 | 理由 |
|---|---|---|
| 仓库 / npm package 名 | `lingwu-plugin-vetta` | 与 `lingwu-plugin-dsh` 命名一致 |
| `plugin.json` 的 `id` | **保持 `lingwu-pet-bridge`** | 已安装过的插件按 id 落盘在 `~/.vetta/plugins/<id>/`，配对码存在 `ctx.storage`；改 id 等于新插件，升级与配对全丢。先稳定 id，后续若必须重命名另做迁移说明 |
| 显示名 | `灵坞桌宠桥接（open-vetta）` | 在 Vetta 插件列表可辨认 |
| 版本起点 | `0.2.0` | 在现有 0.1.0 之上继续；之后严格 semver，`package.json.version === tag === latest.json.version` |
| 灵坞适配器 id | 保持 `open-vetta` | 与插件 id 无关，桌面设置与状态投影不变 |

> 如果用户坚持插件 id 也改成 `lingwu-plugin-vetta`：必须同步修改 `plugin.json`、状态页、README、文档，并明确告知已是「重新安装一个新插件」，本方案默认不走这条。

### 2.2 仓库结构

```
lingwu-plugin-vetta/
├─ plugin.json                 # 宿主清单：id/version/pluginApiVersion/permissions/network
├─ package.json                # name=lingwu-plugin-vetta, version, scripts: check/test/build/package
├─ tsconfig.json
├─ vite.config.ts              # @vetta-org/plugin-vite 的 vettaPluginFederation({ package: true })
├─ src/
│  ├─ index.tsx                # activate：钩子注册、对话事件、上报循环、cleanup
│  ├─ reducer.ts               # 12 钩子 + 对话事件 → 8 态（纯函数，可测）
│  ├─ store.ts                 # 状态页本地 store
│  ├─ StatusView.tsx           # 配对码输入、连接状态、最近事件、重新探测
│  ├─ protocol.ts              # lingwu-ingest/1 类型与校验（与灵坞协议对齐）
│  └─ style.css
├─ test/
│  ├─ reducer.test.mjs         # 钩子映射、waiting 恢复集合、终态不重发
│  ├─ protocol.test.mjs        # 事件字段约束、配对码格式、端口段
│  └─ manifest.test.mjs        # 清单字段/权限/pluginApiVersion 校验
├─ scripts/
│  └─ make-release-manifest.mjs # 生成 latest.json 与 sha256（纯 node）
├─ .github/workflows/
│  ├─ ci.yml                   # push/PR: check + test + build + 清单校验
│  └─ release.yml              # tag v*: 校验版本一致 → package → Release
├─ README.md                   # 安装、配对、权限、双宠提示、排障
├─ CHANGELOG.md
├─ LICENSE                     # Apache-2.0（与主仓代码一致）
└─ .gitattributes / .gitignore
```

`plugin.json` 要点（沿用已核定版本，不重复踩坑）：

- `pluginApiVersion: "^2.0.0"`（宿主当前 2.20.0）；
- `entry: "dist/mf-manifest.json"` + `moduleFederation`（Module Federation，不是普通 JS 入口）；
- 权限：`agent.hooks.register`、`agent.hookHandler.execute`、`agent.session.read`、`network.fetch`、`storage.read`、`storage.write`、`ui.slot.workspace-view`；
- `network.allowedHosts: ["127.0.0.1"]`；
- 不声明 `secrets.*`（配对码不是密钥，存插件 `ctx.storage` 的 `pairing.json`）。

### 2.3 发布物与流水线

- 产物：`lingwu-plugin-vetta-<version>.vettapkg`（`plugin.json` + `dist/`）、`latest.json`、发布说明。
- `latest.json`（新 schema `lingwu-plugin-release/1`，放在 Release 附件与 `main` 根目录/CDN 均可读）：

```jsonc
{
  "schema": "lingwu-plugin-release/1",
  "id": "lingwu-pet-bridge",
  "version": "0.2.0",
  "pluginApiVersion": "^2.0.0",
  "minHostVersion": "2.20.0",
  "releasedAt": "2026-12-15",
  "notes": ["固定配对码跨重启", "状态页显示宿主版本"],
  "asset": {
    "name": "lingwu-plugin-vetta-0.2.0.vettapkg",
    "url": "https://github.com/Bsheepcoder/lingwu-plugin-vetta/releases/download/v0.2.0/lingwu-plugin-vetta-0.2.0.vettapkg",
    "size": 123456,
    "sha256": "64 位十六进制"
  }
}
```

- `release.yml` 门禁（缺一失败）：tag `v<version>` 与 `package.json.version`、`plugin.json.version` 三者一致；`npm test` / `npm run check` 通过；产出物可被 `plugin.json` 清单规则校验；计算 sha256 并写入 `latest.json`；用 `softprops/action-gh-release` 发布。
- `CI`：`npm ci` → `tsc --noEmit` → 单测 → `vite build`（产出 `dist/mf-manifest.json` 等）→ 检查 `dist` 与清单权限声明齐全。
- 版本发布纪律：先改版本与 CHANGELOG → 提交 → 打 tag `v<version>` → 等 workflow 绿灯 → 验证 Release 资产和 sha256。
- 本仓（灵坞）不再提交 `.js` 构建产物；插件仓库只提交源码与构建配置，Release 附件由 CI 产出。

### 2.4 插件功能范围与必须补齐项

范围沿用 `Agent接入与场景动作完整方案.md` §4.2，不扩大：

1. **12 个钩子 + 对话事件 → 8 态**，映射与恢复契约不变（`PermissionRequest` 只在实际触发的门禁通过后启用，否则按基线降级为对话事件驱动；不在对外文案承诺「精确 waiting」）。
2. **四条铁律**：钩子内永不 `await` 网络；只保留最新快照；终态不重发；永不向宿主抛错。
3. **心跳与退避**：15s 心跳、无活跃会话零定时器、失败退避 1/2/5/15s、401 标记端口后继续扫完 18731–18740。
4. **状态页**（`ui.slot.workspace-view`）必须补齐：
   - 显示连接状态：`已连接灵坞 <appVersion> · 端口 <p> · 往返 <ms>`；
   - 显示最近一条事件（状态 / 证据 / 时间）；
   - 「配对码」保存/清除与「重新探测端口」；
   - 显示提示：若保留 open-vetta 自带桌宠，建议在设置中关闭，避免同一会话画两遍。
5. **测试**：reducer 纯函数单测（含 `waiting` 退出恢复集合、`isInterrupt`、未知 `stopReason` 按 `done`）；协议字段约束；`plugin.json` 校验；至少一个 `npm run build` 产物检查（`dist/mf-manifest.json` 存在）。

### 2.5 灵坞侧改造

#### 2.5.1 配对码持久化（先修）

- `OpenVettaAdapter` 启动时优先读取 `userData/bridge.json`（或独立 `userData/pairing.json`）中的 `token`；格式不合法才生成新码。
- `stop()` 只停端口、不删除配对码文件（或保留独立配对文件）；只有面板「重置配对码」才生成新码并原子写回。
- 验收：重启灵坞、切换 Agent 后再次链接 open-vetta，插件无需重新配对；重置后旧码立即 401。

#### 2.5.2 `OpenVettaPluginService`（新，`apps/desktop/src/main/agents/plugin-vetta.ts`）

参照 `DshPluginService` 的检查/校验模式，但**不写 open-vetta 宿主目录**（前一版文档已核定：`install-from-path` 由宿主做权限确认，绕过会失去合法性）。

| 能力 | 行为 |
|---|---|
| `check()` | 拉取 `latest.json`（Release 资产优先，回退 `raw.githubusercontent.com/.../main/latest.json`），返回最新版本、notes、asset、sha256；网络失败写入 `error`，不抛到 UI |
| `status()` | 组合：本机未安装/未知；open-vetta 适配器握手得到的插件版本（`OpenVettaAdapter` 的 `pluginVersion`，来自 hello/events）与最新版本比较，算出 `updateAvailable`；只在已连接时标「已安装 vX」，未连接不臆测本机版本 |
| `download()` | 下载 `.vettapkg` 到 `userData/plugin-downloads/open-vetta/<version>/`，校验大小与 sha256，校验失败删除；返回本地路径；不执行安装 |
| 安装引导 | 面板卡片：① 下载并打开所在文件夹；② 展示 Vetta Desktop → 设置 → 插件 → 从本地 `.vettapkg` 安装步骤；③ 复制配对码按钮；④（可选、默认关闭）检测到本机 `vetta` CLI 时提供「通过 Vetta CLI 安装」，执行前明确提示会在 Vetta 弹权限确认，失败不改状态 |
| 安全 | 只接受 HTTPS（`latest.json` 与资产 URL）；强制 sha256；下载上限与 zip 限制对齐；不扫描 `~/.vetta/plugins` 目录，不读取 Vetta 会话存储 |

IPC / UI：
- `shared/ipc.ts` 新增 `OpenVettaPluginStatus`（`repo`, `latestVersion?`, `installedVersion?`（仅握手所得）, `connected`, `updateAvailable`, `downloading?`, `downloadedPath?`, `error?`, `checkedAt?`）与操作回执；`DebugStatus.openVettaPlugin?`。
- `preload/debug.ts` 白名单新增：`checkOpenVettaPlugin()`、`downloadOpenVettaPlugin()`、`openOpenVettaPluginFolder()`（或复用通用 `showItemInFolder`）。若加 CLI 安装再单独加方法，不把任意命令开放给渲染层。
- `renderer/debug/views.ts` 在「open-vetta 配对」区上方增加「open-vetta 插件」卡片：状态、检查更新、下载并打开位置、安装步骤说明、复制配对码；只在 `open-vetta` 被链接时高亮，避免和单 Agent 选择打架（见第三节）。
- 适配器 `status().detail` 补充：`插件 v0.2.0 · 已连接 · 18731 · 宿主 2.20.0`（宿主版本由 hello 响应返回）。

### 2.6 验收（需求 1）

| # | 断言 | 测法 |
|---|---|---|
| 1.1 | 仓库 main 首次提交后 CI 绿灯；打 `v0.2.0` tag 发布成功，资产含 `.vettapkg`、`latest.json`、sha256 一致 | GitHub Actions 日志 + 下载比对 |
| 1.2 | 在 Vetta 设置 → 插件安装本地 `.vettapkg`，授予权限后状态页可用并配对成功 | 真机 |
| 1.3 | 重启灵坞后配对码不变，插件无需重新配对；重置配对码后旧码立刻 401 | 真机 + 单测 |
| 1.4 | 灵坞面板能检查到新版本、下载校验、打开所在文件夹；篡改 sha256 的包被拒绝 | 单测 + 手动 |
| 1.5 | 未安装/未连接时面板文案不误报「已安装」；网络失败可恢复 | 单测 |
| 1.6 | M0b 真实事件表产出；未触发的钩子按降级路径处理，不宣称精确 waiting | 真机记录 |

---

## 三、需求 2：仅支持启用某一个 Agent 链接角色

### 3.1 目标与边界

- **目标**：当前角色任意时刻最多绑定 **0 或 1 个** Agent 适配器（`deepseek-harness` / `open-vetta` 等）。用户只能在 Agent 接入页单选一个；切换时旧适配器完全停止并清理，新适配器接管。
- **保留**：同一 Agent 内部多会话仍全部进入 `SessionStore`，由 `AgentHost` 既有优先级/最新时间仲裁焦点。
- **不做**：多 Agent 同时启用、跨 Agent 焦点仲裁产品化、按角色分别保存多套绑定（当前只有一只在用角色，先单槽位，数据结构可平滑升级）。

### 3.2 数据模型与迁移

`shared/ipc.ts`：

```ts
export interface AgentSettings {
  /** 总闸；关闭时不启动任何适配器。 */
  enabled: boolean;
  /**
   * 与当前角色链接的唯一适配器 id。
   * undefined/null 表示未链接任何 Agent。
   */
  linkedAdapterId?: string | null;
  /**
   * 旧版多选开关：仅用于迁移读取，不再作为真值；
   * 写入时镜像为 { [linkedAdapterId]: {enabled:true} }（其余 false），让旧版本降级时不至于全开。
   */
  adapters?: Record<string, { enabled: boolean }>;
}
```

迁移规则（在 `settings.ts` `normalizeAgents` 里做，纯函数可测）：

1. 已有合法 `linkedAdapterId` → 直接使用（不存在于已注册适配器时仍保留值，运行时显示「未知适配器」并保持不启动，防止用户配置被静默清除）。
2. 没有 `linkedAdapterId` 但有旧 `adapters`：
   - 恰好一个 `enabled: true` → 取它；
   - 多个 `true` → 按固定优先级 `deepseek-harness → open-vetta → 其余字典序` 取第一个，并写回 `linkedAdapterId`；
   - 全部 `false` 或空 → `linkedAdapterId = null`；
   - 首次迁移后在 UI/toast 提示一次「已从多选开关迁移为单 Agent 链接」。
3. `normalizeAgents` 输出仍接受旧字段读取；保存时同步写 `linkedAdapterId` 和兼容镜像 `adapters`。
4. 不同步 `linkedAdapterId` 到多端同步（`SYNC_FIELDS` 不含 Agent 设置，维持现状，本机行为不同步；如需同步另议）。

### 3.3 运行时行为

#### 3.3.1 `AgentHost`（`agent-host.ts`）

- `isEnabled(id)` 改为：`settings.enabled === true && settings.linkedAdapterId === id`（不再看旧 `adapters` 的逐项开关）。
- 新增串行队列：`applySettings()` 多次快速调用（用户连点切换）必须串行，避免停/启交错造成端口或会话竞态；同一时刻只执行一个切换流程。
- 切换流程固定顺序：
  1. 若旧适配器在运行且不是目标 → `await adapter.stop()`（open-vetta 释放 ingest 端口）；
  2. `store.removeByAdapter(oldId)` 并 `emitSessions()`；
  3. `sink.setAgentActive(false)` 且 `sink.resetAgent?.()`（清掉 `waiting` 卡住状态、让 AutoDirector 延迟接管）；
  4. 目标适配器未运行且已链接 → `probe()` 成功才 `start(context)`；失败记录 `lastError`，不自动改选其他适配器；
  5. `emitFocus(全部会话焦点)`，`onChange`。
- 防串扰：`contextFor` 的 `emit` 包一层检查——适配器 id 不是当前链接或总闸关闭时直接丢弃事件（防止旧适配器异步残留事件写入会话表）。
- 状态输出 `AgentStatus` 增加 `linkedAdapterId?: string | null`；适配器列表保留每行 `enabled` 语义改为「是否链接中」，UI 不再画多个开关。
- 不可用/未连接不是错误自动切换的理由：若选中的 Agent 不可用，显示「已链接 · 不可用：<原因>」，桌宠回到 AutoDirector，不偷偷切到另一个 Agent。

#### 3.3.2 Settings / IPC / Preload

- `settings.ts`：新增 `setAgentLink(adapterId: string | null)`（校验 id 非空字符串或 null；写 `agents.linkedAdapterId` 与兼容镜像；返回设置）。
- 保留 `setAgentAdapterEnabled(id, on)` 作为兼容包装：`on=true` → `setAgentLink(id)`；`on=false` → 若当前链接是该 id 则置 null，否则不变。新渲染层只调用新方法。
- `main.ts` IPC 新增 `agents:set-link`，参数 `adapterId: string | null`；调用 `settings.setAgentLink` → `agents.applySettings()` → 推送状态。
- `shared/ipc.ts` 的 `DebugBridge` 增 `setAgentLink(adapterId: string | null): Promise<DebugStatus>`；`preload/debug.ts` 白名单加这一个方法。
- `AgentStatus` 增加 `linkedAdapterId`；`AgentAdapterSummary.enabled` 文案/语义在 UI 中显示为「已链接」。

#### 3.3.3 面板 UI（`renderer/debug/views.ts` 的 `createPluginsView`）

- 总闸下新增一行说明：「同一时间只能把一个 Agent 链接到当前角色」。
- 适配器列表改为单选：每行右侧不是 toggle，而是按钮/状态：
  - 当前链接：badge「已链接」+ 按钮「断开」；
  - 其他可用适配器：按钮「切换为此 Agent」；
  - 不可用：按钮禁用并说明原因（仍可选中？建议允许选中但展示不可用，便于用户先选再装插件；或禁用并提示；推荐允许选中，状态行显式「不可用 · 原因」）。
- 点击切换后的处理：按钮进入 disabled（防连点），成功后 toast「已切换由 XXX 驱动；旧 Agent 已断开」；失败 toast 错误。
- open-vetta 相关卡片（配对码、插件下载）只在链接为 `open-vetta` 时展开显示；DeepSeek Harness 插件卡只在链接为 `deepseek-harness` 时展开，避免无关功能干扰单选语义。
- 会话列表仍只显示当前适配器会话（运行时已保证）。
- 改渲染层后必须跑 `npm run audit:ui -- --strict`。

### 3.4 测试与验收（需求 2）

| # | 断言 | 测法 |
|---|---|---|
| 2.1 | 开启总闸并链接 A 时，仅 A 的 `start()` 被调用，B 保持停止；链接 B 后 A `stop()`、B `start()` | `agent-host.test.mjs` 用假适配器记录调用 |
| 2.2 | 切换时旧会话清空、`resetAgent` 被调用、不卡 `waiting`；旧适配器异步 emit 被丢弃 | 单测 |
| 2.3 | 快速连续切换 5 次最终只运行最后一个链接的适配器，无并发 start/stop | 单测（promise 栅栏） |
| 2.4 | 旧配置 `adapters` 多开 → 迁移为单选且规则确定；回写兼容镜像只有一项 true | `settings.test.mjs` |
| 2.5 | 选中的适配器不可用时保持链接、不自动切其他 Agent；AutoDirector 接管 | 单测 + 面板 |
| 2.6 | 重启应用后链接保持；open-vetta 配对码不因切换/重启改变 | 真机 + 单测 |
| 2.7 | 关闭总闸停止全部并复位；重新开启恢复原链接 | 单测 + 面板 |
| 2.8 | 面板只有单选链接操作；`typecheck && test && audit:ui --strict` 全绿 | CI |

---

## 四、需求 3：角色库——复制 Skill 规则、生成标准角色包 / 角色 Git 仓库、版本维护

### 4.1 角色创作 Skill（规则集）

- **定位**：一份自包含、可整段复制给编码 Agent（Codex / Claude Code / open-vetta 等）或人的 `SKILL.md`，指导其从零或从现有角色构建、校验、发布并持续维护灵坞角色包。
- **单一真相文件**：`apps/desktop/resources/skills/lingwu-character/SKILL.md`（随应用打包，`extraResources` 带出）。应用内「复制 Skill 规则」与生成仓库时写入仓库的 `SKILL.md`/`AGENTS.md` 必须来自同一文件；测试断言哈希一致，禁止两份手写文本漂移。
- **文件头（frontmatter）**：

```markdown
---
name: lingwu-character
description: 按 homeport-pack/2 构建、校验、发布并持续维护灵坞角色包
skillVersion: 1.0.0
packFormat: homeport-pack/2
---
```

- **内容必须完整覆盖（不能是摘要或省略版）**：
  1. `homeport-pack/2` 全部字段：`format/id/version/channel/name/character/description/author/license/homepage/minApp/update.url/portrait`；`id` 正则 `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`；semver。
  2. 四个基础场景 `idle / working / resting / feedback` 与状态映射、回落链；扩展场景 `binds` 规则；动作字段 `scene/animation/loop/states/autoDuration`；`states` 只能取 8 态；`loop:false` 只允许 `done/error` 终态动作；允许媒体仅 `.webm/.mp4`（动作）与 `portrait.png/jpg/jpeg/webp`、`master.*`（头像/母图）；单包动作数上限 500；旧格式 `character-forge/1`、`pet-pack-state/1` 迁移到 v2 的做法。
  3. 目录结构模板（按场景分目录，如 `idle/a.webm`；根目录 `states.json`、头像、`LICENSE-ZH.txt`、`LICENSE-EN.txt`、`README.md`）。
  4. 本地校验命令与判据：`npm run pack:validate -- <包> --strict`（在灵坞主仓运行），以及校验器覆盖项（缺场景警告、坏媒体、非法 `states`、`binds` 冲突、`autoDuration`、版本一致）。
  5. Git 仓库工作流：`main` 分支、`.gitattributes` LF、`.gitignore`、CI 校验、tag 规范 `pack-<id>-v<version>`、Release 资产（`.petpkg`、`<id>.update.json`）、`homeport-update/1` 清单字段与 sha256、`update.url` 两种托管（raw / jsDelivr，GitHub raw 对大文件不稳定时用 jsDelivr）。
  6. 版本维护循环：修改 → `version` 按 semver 升级（内容更新升 patch/minor，结构/状态语义变化升 minor/major）→ CHANGELOG/发布说明 → 提交 → tag → CI 发布 → 灵坞角色库检查更新（自动下载/安装后可回退上一版）→ 同步冲突处理（`id` 一致才能原地更新）。
  7. 合规与安全：角色素材必须自附 `LICENSE-ZH.txt`/`LICENSE-EN.txt`；保留原作者署名与许可（如 CC BY-NC 4.0）；不得删改许可文件；包内不得放可执行文件/密钥；路径不得含 `..`。
  8. 验收清单：导入灵坞不报错；四基础场景齐全；8 态状态树逐态有动作；`autoDuration`/`states` 指向合理；`--strict` 无警告；更新通道可检查。
  9. 附：面向 Agent 的执行步骤（先读后改、每次改动跑校验、不要凭空改版本号）。
- **复制入口与行为**：
  - 角色库顶部/「自定义角色」区提供「复制 Skill 规则（完整）」按钮；`main` 用 `clipboard.writeText` 写入完整文件（含 frontmatter），成功后 toast「已复制完整规则（N 字）」；不截断。
  - 对某个具体角色，额外提供「复制带参数版本」：完整规则 + 末尾附加 `## 当前角色` 块（id/name/version/场景摘要/更新通道），同样全文复制。
  - 复制内容不做 Markdown 转义；换行统一 LF；复制失败（clipboard 不可用）提示用户手动打开文件（提供「查看规则文件」）。

### 4.2 生成标准角色包

两条路径，统一由一个纯逻辑模块 `character-scaffold.ts` 生成，走与 `buildExportPack` 相同的 v2 规范，生成后必须用 `inspectEntries(readZipSafely(bytes))` 校验。

#### A. 从模板新建（「新建角色包」）

- 入口：角色库底部「新建角色」卡片 → 选「标准角色包」或「角色 Git 仓库」。
- 表单字段（面板内简单表单或原生对话框，遵循现有 UI 组件，不新造重组件）：
  - `id`（必填，实时校验正则与目录占用）；
  - `name`、`description`、`author`、`license`（选填，但 `license` 缺省时警告）；
  - `version`（默认 `1.0.0`）；
  - 输出目录（系统目录选择框）；在其下建 `<id>/`，已存在且非空则拒绝覆盖，要求换名或换目录；写入用 staging + rename 原子完成。
- 产物（标准包目录 + 可直接导入的 `.petpkg`）：
  - `states.json`：v2 最小合法清单，四个基础场景齐全，每个基础场景至少 1 个动作，动作带合理 `states` 与 `autoDuration`（如 idle `["offline","idle"]`、working `["thinking","working"]`、resting `["paused"]`、feedback `["waiting","done","error"]`）。
  - 占位素材：随应用提供一个极小的 CC0 占位动画（`resources/character-template/placeholder.webm`，≤ 几百 KB，由仓库构建脚本生成并提交，许可随模板声明），复制到四个场景目录；`states.json` 标注场景名「占位动作（请替换）」。这样生成的包**立刻可安装验证链路**，用户替换素材即可，不出现「装不进去」的坏包。
  - `portrait.png`（可选占位或留空，缺失只告警不失败）、`LICENSE-ZH.txt`/`LICENSE-EN.txt` 模板（明确提示需填写真实许可与署名）、`README.md`（按模板填 id/version/结构/安装/发布说明）、`SKILL.md`（同 §4.1 完整规则）。
  - 打 `.petpkg`：`<id>-<version>.petpkg`，条目为清单 + 媒体 + 许可 + README；ZIP 名称 NFC、正斜杠、禁止目录穿越。
- 生成完成后提供「立即导入」按钮（复用现有 `importPack` 流程，激活或仅加入库由用户决定；建议默认导入并设为当前角色，和现有导入一致）与「打开所在文件夹」。

#### B. 从已装角色生成标准包

- 复用并增强现有「导出」：`buildExportPack` 已经会优先原样使用 `pack.zip`，旧清单则补 v2 `id/version`；增加：
  - 导出前 `inspectEntries` 严格校验并在预览/回执里列出警告（缺基础场景、缺许可、跳过动作等）；
  - 若旧角色缺 `id`/`version`，在向导中让用户确认/填写 id、版本再打包（不再静默 `character` / `1.0.0`）；
  - 可选「同时升级版本号」勾选（默认不改，改则写回新版本号并提示旧版可回退）；
  - 导出成功后回执附带校验结果与路径；不改现有导出 IPC 契约的前提下扩展字段。

### 4.3 生成角色 Git 仓库

- 入口：角色卡片「更多」/新建角色向导选择「角色 Git 仓库」；两条来源：
  1. **从新建模板**：§4.2 A 的目录 + 仓库附加文件，`git init -b main` 并首次提交。
  2. **从已装角色生成**：
     - 若角色目录有原始 `pack.zip`：读取其条目（保留作者原始目录结构、许可、README、附加图片），只修补/规范化清单（`patchManifest` 同类逻辑，保留未知字段；确保 `format: homeport-pack/2`、`id`、`version`），排除应用产物 `index.json`、`pack.zip`、`.previous/`；
     - 若没有 `pack.zip`（例如同步来的或旧安装）：根据 `CharacterView.scenes` + `character.files`（安装目录是拍平的文件）重建嵌套目录：`<scene.key>/<安全文件名>`，重写 `states.json` 的 `animation` 路径；重名文件按现有去重规则换名并在清单同步引用；
     - 媒体保持二进制原样，不做转码；路径统一 NFC + 正斜杠。
- 仓库结构（对齐官方 `Bsheepcoder/lingwu-character-dafiyu`，并补齐跨平台脚本）：

```
<id>/
├─ states.json                        # homeport-pack/2，id/version/update.url
├─ README.md                          # 项目说明、安装、远程更新、目录结构、许可
├─ SKILL.md                           # 与内置 Skill 同一份完整规则（哈希一致）
├─ AGENTS.md                          # 给编码 Agent 的仓库级约定（引用/等同 SKILL.md 要点）
├─ LICENSE-ZH.txt / LICENSE-EN.txt    # 保留原许可；新建则模板并提示填写
├─ portrait.png / three-view.png      # 可选
├─ idle/ working/ resting/ feedback/  # 动作媒体（按场景分目录）
├─ scripts/
│  ├─ build-pack.mjs                  # 跨平台打 <id>-<version>.petpkg（fflate devDependency，纯 node）
│  └─ make-update-manifest.mjs        # 生成 <id>.update.json（homeport-update/1 + sha256 + size）
├─ .github/workflows/
│  ├─ validate.yml                    # push/PR：校验清单、版本、媒体引用、strict 规则
│  └─ release.yml                     # tag pack-<id>-v* → 校验版本=tag → 打包含清单与发布说明
├─ .gitattributes                     # 文本统一 LF；*.webm/*.png 等 binary
├─ .gitignore                         # dist/、.DS_Store、缓存
└─ package.json                       # scripts: build/validate/update-manifest，devDependencies: fflate
```

- `update.url` 可选：向导中填 GitHub 仓库地址（`owner/repo`）时，生成 `https://cdn.jsdelivr.net/gh/<owner>/<repo>@latest/<id>.update.latest.json`（若用户不用 jsDelivr 可改成 raw URL 并提示大文件限制）；未填则清单写 `update: {}` 省略并在 README 指导后续补。
- Git 初始化：
  - 检测本机 `git`；存在则 `git init -b main`、写 `.gitattributes` 防 CRLF、`git add -A`、尝试 initial commit（`chore: 初始化角色包 <id> v<version>`）。若本机未配置 `user.name`/`user.email`，不修改全局配置，不提交，提示用户配置后自行提交；
  - 不存在 `git` 时仍生成完整文件并提示手动 `git init`；
  - 绝不把 token 写入 `.git/config` 或输出到日志。
- GitHub 远程发布（分阶段）：
  - **v1（本次）**：本地仓库 + 提示下一步命令（`gh repo create` 或 `git remote add origin ... && git push -u origin main`）+ 打 tag 说明；不做自动建仓。
  - **v2（可选，后置）**：若用户已在灵坞设置连接 GitHub，可在明确确认后调用 API 创建仓库并推送（需 `repo`/`Contents: write` 权限校验、失败可重试、绝不静默复用令牌）；不是本次必做。
- 版本持续维护：
  - 规范写入 Skill/README：改内容 → 升 `states.json.version` 与 `package.json.version` → 更新 CHANGELOG/发布说明 → `npm run validate` → 提交 → `git tag pack-<id>-v<version>` → push tag → Actions 发布 Release（`.petpkg` + `<id>.update.json`）→ 灵坞角色库「检查更新」/启动自动检查 → 原子安装保留上一版 → 可回退。
  - 生成的 `states.json` 自带 `update.url` 时，导入灵坞后角色卡片直接显示更新通道；也可在卡片里手动粘贴仓库清单地址（现有 `characterUpdateSources` 能力）。

### 4.4 UI / IPC / 资源改动

- 角色库（`renderer/debug/views.ts`）：
  - 顶部操作区增加「复制 Skill 规则」按钮和「新建角色」入口；角色卡片操作区增加「生成 Git 仓库」与「复制带参数 Skill」；
  - 向导可用原生 `dialog`（选择目录、保存） + 面板内轻量表单（复用现有 `textField`/`button`/`card`，不新增 CSS 类；若必须新增，按 `audit:ui --strict` 清理样式债）；
  - 导出/生成成功后 toast +「打开所在文件夹」按钮（`shell.showItemInFolder` 放在主进程方法里，白名单只加必要的方法）。
- `shared/ipc.ts` 新增：

```ts
export interface CharacterSkillInfo {
  name: string;
  version: string;
  packFormat: string;
  /** 完整规则文本（与资源文件逐字一致）。 */
  content: string;
  sha256: string;
}
export interface CharacterScaffoldInput {
  id: string;
  name?: string;
  description?: string;
  author?: string;
  license?: string;
  version?: string;
  /** 生成类型：标准包目录 / 角色 Git 仓库。 */
  kind: "pack" | "repo";
  /** 可选：GitHub owner/repo，用于预填 update.url。 */
  repo?: string;
}
export interface CharacterScaffoldResult {
  ok: boolean;
  message: string;
  dir?: string;
  packPath?: string;
  warnings: string[];
}
```

  `DebugBridge` 新方法（白名单一一对应）：`getCharacterSkill(): Promise<CharacterSkillInfo>`、`copyCharacterSkill(opts?)`（主进程 `clipboard.writeText`，避免 renderer 剪贴板权限差异）、`createCharacterScaffold(input)`（主进程弹目录选择或由渲染层先选目录）、`createCharacterRepoFrom(id)`、`showCharacterFolder(id)`。
- 主进程新模块：
  - `main/character-skill.ts`：读取资源文件、sha256、可选拼当前角色参数块；
  - `main/character-scaffold.ts`：纯生成逻辑（不 import electron，便于单测）；
  - `main/dev-panel.ts` / `main/main.ts`：接 IPC、弹目录对话框、调用生成后再走既有导入流程；
  - `extraResources` 增加 `resources/skills` 与 `resources/character-template`；开发态与打包态的路径解析统一（仿照内置角色目录定位方式）。
- 资源：
  - `apps/desktop/resources/skills/lingwu-character/SKILL.md`；
  - `apps/desktop/resources/character-template/`（`states.json` 模板片段、占位 `placeholder.webm`、`portrait` 缺省策略、许可与 README 模板、仓库脚本与 workflow 模板、`AGENTS.md` 模板）。模板文件放资源目录而不是字符串常量，便于评审与校验。
- 测试（`apps/desktop/test/`）：
  - `character-skill.test.mjs`：资源存在、frontmatter 完整、复制内容与生成仓库内 `SKILL.md` sha256 相同；
  - `character-scaffold.test.mjs`：新建包清单通过 `inspectEntries`、生成 zip 解压/校验 strict 无错误、四基础场景覆盖 8 态、非法 id/version 拒绝、目标非空拒绝覆盖、从旧格式角色生成仓库时清单升级为 v2 且媒体引用重写正确、保留原许可、无 `index.json/pack.zip` 泄漏；
  - `character-repo.test.mjs`：仓库结构/脚本/workflow 存在；git 可用时 init + 提交成功（临时目录，需跳过无 git 环境）；`.gitattributes` LF；tag 模板中版本一致检查逻辑单测（把 workflow 使用的版本校验抽成可测脚本函数）。
- 文档更新：`docs/design/README.md` 加本方案索引；`docs/spec/homeport-pack-2.md` 若 Skill 中引用到的细节有补充说明（不改变格式版本）；插件仓库 README 写安装/配对/更新链路。

### 4.5 验收（需求 3）

| # | 断言 | 测法 |
|---|---|---|
| 3.1 | 角色库「复制 Skill 规则」一键把完整 `SKILL.md` 写入剪贴板（字数/哈希与资源一致，无截断） | 单测 + 手动粘贴核对 |
| 3.2 | 新建标准包：生成目录与 `.petpkg`，`pack:validate -- <petpkg> --strict` 通过，可导入灵坞并在状态树 8 态都有动作 | 自动化 + 手动 |
| 3.3 | 非法 id/版本、非空目录拒绝并给出可读提示；生成失败不留下半成品 | 单测 |
| 3.4 | 从已装角色（旧格式/有 `pack.zip`/无 `pack.zip` 三种）生成仓库后，文件可重新打包并通过严格校验，许可/署名未丢失 | 单测 |
| 3.5 | 生成的角色仓库含 Skill、README、LICENSE 模板、CI/Release 工作流、脚本；`git init` 后首次提交成功（环境有 git 时） | 单测 + 手动 |
| 3.6 | 仓库打 `pack-<id>-v<version>` tag 后 workflow 能产出 Release（版本不一致必失败） | 在示例仓库跑一遍 |
| 3.7 | 生成角色的 `update.url`/手动更新通道可被灵坞检查更新，更新后保持上一版可回退 | 真机 |
| 3.8 | 面板改动后 `npm run audit:ui -- --strict` 通过；新增资源在打包产物中存在 | CI + 打包检查 |

---

## 五、总体改动清单（文件级）

### 5.1 新仓库 `Bsheepcoder/lingwu-plugin-vetta`

见 §2.2；首次提交从 `plugins/lingwu-pet-bridge` 迁移并补齐测试/工作流；随后本仓删除 `plugins/lingwu-pet-bridge/`（保留桌面侧协议测试）。

### 5.2 灵坞主仓改动

| 文件 | 改动 |
|---|---|
| `apps/desktop/src/main/agents/adapters/open-vetta.ts` | 启动读回配对码；`stop` 不删配对码；`detail` 加宿主/插件版本；配对接口配合 |
| `apps/desktop/src/main/agents/pairing.ts` | 读配对文件辅助函数；常量时间比较保持不变 |
| `apps/desktop/src/main/agents/plugin-vetta.ts`（新） | `OpenVettaPluginService`：check/status/download/校验/打开文件夹；可选 CLI 安装后置 |
| `apps/desktop/src/main/agents/agent-host.ts` | 单链接 `isEnabled`；串行 `applySettings`；切换清理/复位；丢弃非链接适配器事件；`AgentStatus.linkedAdapterId` |
| `apps/desktop/src/main/agents/index.ts` | 适配器注册列表不变；补充 linkedAdapterId 说明 |
| `apps/desktop/src/main/settings.ts` | `AgentSettings.linkedAdapterId` 迁移/归一/写兼容镜像；`setAgentLink`；保留旧方法包装 |
| `apps/desktop/src/main/character-skill.ts`（新） | 加载 Skill 资源、哈希、复制文本 |
| `apps/desktop/src/main/character-scaffold.ts`（新） | 标准包 / 仓库生成纯逻辑、模板渲染、zip、目录安全、清单校验 |
| `apps/desktop/src/main/dev-panel.ts` | 目录选择对话框、复制/生成 IPC 实现、导入联动 |
| `apps/desktop/src/main/main.ts` | 装配 `OpenVettaPluginService`、注册 IPC（`agents:set-link`、Skill/生成/插件操作） |
| `apps/desktop/src/shared/ipc.ts` | `AgentSettings`、`AgentStatus`、`OpenVettaPluginStatus`、`CharacterSkillInfo`/`CharacterScaffold*`、`DebugBridge` 方法 |
| `apps/desktop/src/preload/debug.ts` | 白名单新增上述方法（只加必需项） |
| `apps/desktop/src/renderer/debug/views.ts` | Agent 接入改单选链接 + open-vetta 插件卡；角色库加 Skill/新建/生成仓库入口；卡片操作区扩展 |
| `apps/desktop/resources/skills/lingwu-character/SKILL.md`（新） | 完整角色创作规则 |
| `apps/desktop/resources/character-template/**`（新） | 模板清单/占位素材/许可/README/scripts/workflows |
| `apps/desktop/package.json` | `extraResources` 增加 skills 与 character-template |
| `apps/desktop/test/*` | `agent-link.test.mjs`、`open-vetta-plugin.test.mjs`、`character-skill.test.mjs`、`character-scaffold.test.mjs`、`character-repo.test.mjs`；更新 `agent-host.test.mjs`、`settings.test.mjs`、`open-vetta-adapter.test.mjs` |
| `docs/design/README.md` | 加本方案索引 |
| `docs/design/Agent接入与场景动作完整方案.md` | 标注 §4.2 插件源码/发布仓库迁移为 `lingwu-plugin-vetta`（保留历史结论） |

不改：`packages/core` 状态机与 8 态（本次不需要改）；`homeport-pack/2` 格式版本（只新增可选模板/仓库约定，不破坏旧包）；桌宠窗口渲染层；open-vetta 宿主文件。

---

## 六、里程碑与工作量（约 7.5–10.5 人日）

| 阶段 | 内容 | 估时 | 验收 |
|---|---|---:|---|
| P0 核验与仓库初始化 | M0b 真实事件表复核（沿用基线门禁）；初始化 `lingwu-plugin-vetta` 空仓库首提交；配对码持久化修复 | 0.5–1d | 仓库可推送；重启配对不丢；事件表有结论 |
| P1 open-vetta 插件与灵坞侧支持 | 插件测试/CI/Release 工作流；`OpenVettaPluginService` + IPC + 面板卡片 + 安装引导；联调真机安装/配对/升级 | 2.5–3d | §2.6 验收 1.1–1.6 |
| P2 单 Agent 链接 | 设置迁移、AgentHost 互斥/串行/复位、IPC/Preload、面板单选 UI、单测 | 1.5–2d | §3.4 验收 2.1–2.8 |
| P3 角色 Skill 与生成器 | SKILL.md 完整内容；模板资源；标准包生成；角色 Git 仓库生成；面板入口与复制；测试；`audit:ui --strict` | 2.5–3.5d | §4.5 验收 3.1–3.8 |
| P4 收尾 | 打包资源检查（extraResources 真实打包产物）；文档更新；端到端走一遍「生成仓库 → 推 tag → Release → 灵坞更新」；发布说明 | 0.5–1d | 全量 `typecheck && test && audit:ui --strict` + 手动端到端 |

依赖与顺序：P2 与 P1 可并行（都涉及 `views.ts`，合并时注意冲突）；P3 独立，但共用角色库视图与资源打包配置。P1 发版依赖 GitHub 仓库写入权限与 open-vetta 真机安装验证。

---

## 七、风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 目标插件仓库当前为空、可能无首推权限 / 默认分支不一致 | 无法发布 | P0 先确认主仓推送权限与默认分支（建议 `main`）；本地先建好首提交与 workflow，权限到位后直推 |
| 插件 id 重命名造成升级断链 | 已装用户丢配对 | 保持 `id: lingwu-pet-bridge`；只改仓库/包名；后续若必须改，单独写迁移与卸载重装说明 |
| 灵坞写 open-vetta 插件目录越权 | 违反宿主权限模型、可能被杀软/更新覆盖 | 不写 `~/.vetta`、不扫宿主目录；下载后由用户在 Vetta 安装；CLI 安装仅显式可选且需用户确认 |
| 配对码重启轮换（现有 bug） | 每次重启都要重配，需求 1 实际不可用 | P0 必须修复并补单测与真机验证 |
| `PermissionRequest` 等钩子不触发 | 无法宣称精确 waiting | 沿用 M0b 门禁与降级路径；文档/Skill 不夸大能力 |
| 单 Agent 迁移导致用户多开的适配器被静默停掉 | 预期外行为 | 首次迁移 toast 提示 + 面板写明单选规则；保留旧字段镜像；切换有明确 toast |
| 快速切换 Agent 产生 stop/start 竞态、端口未释放 | 状态错乱/端口占用 | `applySettings` 串行队列；切换顺序固定；测试覆盖连点；open-vetta stop 等端口释放 |
| 生成仓库时从拍平的安装目录重建路径出错（重名/NFD/丢失许可） | 仓库坏包 | 优先使用原 `pack.zip`；重建时走安全文件名去重 + 清单同步；生成后强制严格校验 |
| Skill 多份拷贝漂移 | 用户拿到的规则与实际校验不一致 | 资源单一真相 + 生成物同源 + 哈希测试 |
| GitHub 自动建仓/推送滥用已存 token | 安全问题 | v1 只本地生成+命令指引；v2 若做必须显式确认、校验 scope、不落日志、不写凭据到仓库 |
| 占位素材许可/体积 | 合规与包体积 | 使用仓库自产 CC0 极小 WebM；明确标注「请替换」；不引入第三方素材 |
| 生成仓库 workflow 在用户仓库跑失败（版本不一致、缺依赖） | 发布失败 | 与官方示例同构的版本门禁脚本；模板自带 `package.json` 固定 fflate 版本；先跑通示例仓库再交付 |

### 明确不做

- 不做多 Agent 同时链接/跨 Agent 焦点仲裁的产品化；不按角色维护多套绑定（仅保留单链接槽位，数据字段留扩展余地）。
- 不做在线角色商店/社区下载；Skill 复制与生成器完全本地、离线可用（联网只用于 GitHub 插件检查/下载与角色更新）。
- 不改变 `homeport-pack/2` 格式版本，不改变现有状态机与运行时表现规则。
- 不自动转码/剪辑视频素材，不代用户生成角色动作内容。
- 不做 open-vetta 内置桌宠的配置改写（继续只提示双宠问题）。
