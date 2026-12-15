# Agent 插件（open-vetta）、单 Agent 链接与角色库创作完整方案

> v2.0 · 2026-12-15 · **实施状态：已落地（v0.3.0；插件仓库 lingwu-plugin-vetta v0.1.1）**
> 依据：本仓代码（v0.2.9）+ [Agent接入与场景动作完整方案.md](Agent接入与场景动作完整方案.md) + [homeport-pack-2.md](../spec/homeport-pack-2.md)
> 已核对：`https://github.com/Bsheepcoder/lingwu-plugin-vetta.git` 当前可访问但为**空仓库**（需初始化）。
> 术语：**「skill 规则内容」**指角色包创作规则集（完整 `SKILL.md`：`homeport-pack/2` 规范、目录结构、校验、发布与版本维护），不是运行时角色人格提示词。

> **v2 相对 v1 的决策变更**
> 0. **Agent 接入接口已升级**：每个 Agent 维护自己的连接插件，灵坞只暴露统一 `AgentConnectionPlugin` / `AgentPluginView`；本文 2.8 的旧单 Agent `DebugStatus` / IPC 字段已被 [Agent接入插件统一接口方案.md](Agent接入插件统一接口方案.md) 取代。
> 1. **删除 open-vetta 配对体系**：没有配对码、没有 `bridge.json`、没有 token 鉴权、没有配对面板；open-vetta 只通过桥接插件上报，插件自动连接本机固定端口段。
> 2. **删除 open-vetta 日志观察回退与独立配对存储**：open-vetta 不再读取 `~/.vetta` 会话日志（`open-vetta-observer.ts` 删除），统一走 `lingwu-plugin-vetta` 桥接插件；未装插件时明确显示“未连接插件”。
> 3. 插件仓库/包/id 统一为 `lingwu-plugin-vetta`（旧本地目录 `plugins/lingwu-pet-bridge` 迁出，不保留双源；因尚未发布，无需兼容旧 id/配对存储）。
> 4. 单 Agent 链接、角色库 Skill/脚手架/仓库方案保留并细化。

---

## 〇、结论摘要

| # | 需求 | 方案主线 | 关键决策 |
|---|---|---|---|
| 1 | Agent 插件支持 open-vetta | 以 `Bsheepcoder/lingwu-plugin-vetta` 为唯一插件仓库；灵坞侧新增 `OpenVettaPluginService` 做检查/下载/校验/安装引导；插件自动连接 `127.0.0.1:18731–18740` | **无配对**；固定端口段 + 宿主侧 `Origin` 拒绝 + `X-Lingwu-Bridge` 头；不写 open-vetta 宿主目录 |
| 2 | 仅支持启用某一个 Agent 链接角色 | `AgentSettings` 改为单链接槽 `linkedAdapterId`，单选互斥；切换时原子停旧→清会话→`resetAgent`→启新 | 同一 Agent 多会话保留；选中 Agent 不可用不自动切到别的 Agent；旧多选配置做一次迁移 |
| 3 | 角色库：复制 Skill 规则、生成标准包 / 角色 Git 仓库、指导自定义构建并按版本维护 | 内置完整 `SKILL.md`（单一资源、哈希一致）；「新建角色」模板产线；「从已装角色生成」产线；仓库脚手架含构建/校验/更新清单/CI/Release | `homeport-pack/2` 不升版本；复用现有 `inspectEntries` 校验器与 `homeport-update/1`；本地生成优先 |

---

## 一、现状与差距

| 区域 | 现状（v0.2.9） | 要做 |
|---|---|---|
| open-vetta 灵坞侧 | `ingest-server.ts`、`pairing.ts`、`open-vetta-observer.ts`、`OpenVettaAdapter`；配对码/端口段/观察器都在 | 去掉 `pairing.ts`、`bridge.json`、token、`AgentPairing`、配对卡、`pairing-reset` IPC；去掉 observer；ingest 只保留自动连接协议 |
| open-vetta 插件 | 源码在 `plugins/lingwu-pet-bridge`（id `lingwu-pet-bridge`，状态页需要粘贴配对码）；目标仓库为空 | 迁移到 `lingwu-plugin-vetta` 并改名；去掉配对输入与 `storage` 配对文件；状态页只做连接诊断；补测试/CI/Release |
| Agent 链接 | `AgentSettings = { enabled, adapters?: Record<id,{enabled}> }`，可多开；`AgentHost` 跨适配器仲裁 | 单链接 `linkedAdapterId`；互斥切换、复位、去串扰、迁移 |
| 角色库 | 卡片有 使用/导出/更新通道/回退/检查更新；`buildExportPack` 可补 v2 清单；有公开校验器 | 加「复制完整 Skill 规则」「新建角色」「生成角色 Git 仓库」「复制带参数 Skill」；补模板资源、脚本和版本维护说明 |
| 文档 | 有 `Agent接入与场景动作完整方案.md`（含配对章节） | 本方案批准后以本方案为准；旧文档的 open-vetta 配对段落标注已被本方案取代 |

---

## 二、需求 1：open-vetta 桥接插件（`lingwu-plugin-vetta`）

### 2.1 单一仓库与命名

| 项 | 取值 | 理由 |
|---|---|---|
| 仓库 | `https://github.com/Bsheepcoder/lingwu-plugin-vetta` | 用户指定；插件独立发版，不跟主应用发版耦合 |
| npm package | `lingwu-plugin-vetta` | 与仓库一致 |
| `plugin.json` 的 `id` | `lingwu-plugin-vetta` | 配对存储已删除，没有旧 id 兼容包袱；旧 `lingwu-pet-bridge` 从未发布 |
| 显示名 | `灵坞桌宠桥接（open-vetta）` | 在 Vetta 插件列表可辨认 |
| 版本起点 | `0.1.0` | 严格 semver；`package.json.version === plugin.json.version === tag === latest.json.version` |
| 灵坞适配器 id | `open-vetta`（不变） | 与插件 id 无关；设置和状态显示不变 |
| 源码迁移 | 本仓 `plugins/lingwu-pet-bridge` 整体迁到新仓库后删除 | 禁止双源；本仓只保留桌面侧协议/适配器测试 |

### 2.2 仓库结构

```
lingwu-plugin-vetta/
├─ plugin.json                  # id=lingwu-plugin-vetta; permissions 见 2.4
├─ package.json                 # scripts: check/test/build/package
├─ tsconfig.json
├─ vite.config.ts               # vettaPluginFederation({ name:"lingwu_plugin_vetta", expose:"./plugin", package:true })
├─ src/
│  ├─ index.tsx                 # activate：注册 12 钩子 + conversation.on + 上报循环 + cleanup
│  ├─ reducer.ts                # 钩子/对话事件 → 8 态纯函数
│  ├─ protocol.ts               # lingwu-ingest/1 类型与事件字段校验
│  ├─ store.ts                  # 状态页 store（连接状态、最近事件）
│  ├─ StatusView.tsx            # 连接诊断（无配对输入）
│  └─ style.css
├─ test/
│  ├─ reducer.test.mjs          # 钩子映射、waiting 恢复集合、isInterrupt、未知 stopReason
│  ├─ protocol.test.mjs         # 事件字段约束、端口段、无 Authorization 头
│  └─ manifest.test.mjs         # 清单字段/权限/pluginApiVersion/网络白名单
├─ scripts/make-release-manifest.mjs
├─ .github/workflows/{ci.yml,release.yml}
├─ README.md / CHANGELOG.md / LICENSE / .gitattributes / .gitignore
```

### 2.3 状态页（唯一 UI，不含配对）

`ctx.ui.registerWorkspaceView`（`sidebar:false`）显示四块：

1. 连接状态：`已连接灵坞 <appVersion> · 端口 <p> · 往返 <ms>`，或 `未发现灵坞（请启动灵坞）`；
2. 最近一条事件（状态 / 证据 / 时间）；
3. 自动发现的端口（`18731–18740` 中第一个 `/v1/selftest` 通过的端口）；
4. “重新探测”按钮 + 双宠提示（若保留 open-vetta 自带桌宠，建议在 Vetta 设置里关闭）。

不再有：配对码输入框、保存配对按钮、`ctx.storage` 的 `pairing.json`、`storage.read/write` 权限。

### 2.4 清单要点

```jsonc
{
  "id": "lingwu-plugin-vetta",
  "name": "灵坞桌宠桥接（open-vetta）",
  "version": "0.1.0",
  "pluginApiVersion": "^2.0.0",
  "entry": "dist/mf-manifest.json",
  "moduleFederation": { "remoteName": "lingwu_plugin_vetta", "expose": "./plugin" },
  "styles": ["dist/style.css"],
  "permissions": [
    "agent.hooks.register",
    "agent.hookHandler.execute",
    "agent.session.read",
    "network.fetch",
    "ui.slot.workspace-view"
  ],
  "network": { "allowedHosts": ["127.0.0.1"] },
  "description": "把 open-vetta 的会话状态实时推给灵坞桌宠（只报状态，不选动作）"
}
```

- 不声明 `storage.*`（不再保存配对信息）、不声明 `secrets.*`；
- `network.allowedHosts` 必含 `127.0.0.1`，否则请求被宿主 `host-not-allowed` 拒绝；
- 入口必须是 Module Federation（不是普通 JS 入口）。

### 2.5 自动连接协议（无配对）

#### 端口与发现

- 灵坞 `IngestServer` 仍绑定 `127.0.0.1`，端口段固定 `18731–18740`（被占用顺延；端口释放/切换 Agent 时不更换端口段）。
- 插件启动与重试时按 `18731 → 18740` 顺序调用 `GET http://127.0.0.1:<port>/v1/selftest`，第一个返回 `schema === "lingwu-ingest/1"` 且 200 的端口即当前灵坞。
- 无 token、无 `Authorization`；端口归属由 `X-Lingwu-Bridge: 1` 请求头确认（宿主侧要求该头存在，防普通浏览器页面误打）。

#### 端点

| 端点 | 用途 | 行为 |
|---|---|---|
| `GET /v1/selftest` | 探测与诊断 | 200 `{ok:true,schema:"lingwu-ingest/1",appVersion,protocol,ports}` |
| `POST /v1/hello` | 插件握手（可重复） | 返回 `{ok:true,appVersion,protocol,ports}`；记录插件版本 |
| `POST /v1/events` | 状态批量上报 | 逐条校验、整批容错；200 `{ok:true,dropped:n}` |

请求头（全部必填）：`content-type: application/json`、`X-Lingwu-Bridge: 1`；**禁止出现 `Origin` 或 `Sec-Fetch-*`**（出现即 403，阻断浏览器网页伪造）。不需要 Cookie。

#### 事件体

```json
{
  "schema": "lingwu-ingest/1",
  "plugin": { "id": "lingwu-plugin-vetta", "version": "0.1.0" },
  "events": [{
    "session": "3f2a…", "cwd": "/Users/me/demo", "label": "demo",
    "state": "working", "confidence": "observed",
    "evidence": { "kind": "tool", "raw": "edit · src/app.ts", "src": "open-vetta" },
    "ts": 1765800000000, "seq": 42
  }]
}
```

响应/错误：

| 情况 | 状态码 | 插件行为 |
|---|---|---|
| 正常 | 200 | 清失败计数 |
| `schema` 不匹配 / JSON 坏 | 400 | 丢弃本批，不重试 |
| 请求体超 64KB | 413 | 丢弃本批 |
| 缺 `X-Lingwu-Bridge` 或带 `Origin` | 403 | 视为配置/环境错误，记录最后一次错误 |
| 限流 20/s 突发 60 | 429 | 退避 1s |
| 连接失败（灵坞没开/端口被占） | 无 | 1/2/5/15s 退避，封顶 15s；失败 3 次后重新扫端口 |

> 安全边界（写进文档）：本机同用户恶意进程可以伪造事件，但危害上限仅为“宠物状态乱动”，不触达文件、不触达 Agent、不提供审批/控制写回。

### 2.6 上报循环（与旧版一致的部分）

- 12 个钩子 + `ctx.conversation.on` 归约到 8 态；`scope_use` 列全 7 个场景；每个钩子注册绑定 `activate` 的 cleanup（热更新重叠激活不重复注册）。
- 四条铁律：钩子内永不 `await` 网络（120ms 合并）；只留最新不排队；终态不重发（`done/error/paused` 交状态机 3s 回落，心跳只发当前非终态）；handler 整体 try/catch 不向宿主抛错。
- 心跳 15s 仅在有活跃非终态会话时；空闲零定时器。
- 事件映射与恢复集合沿用 [Agent接入与场景动作完整方案.md](Agent接入与场景动作完整方案.md) §4.2；`PermissionRequest` 未在真机证实前不对外承诺“精确 waiting”。

### 2.7 灵坞侧改动：彻底删除配对

#### 删除/简化

| 文件/位置 | 动作 |
|---|---|
| `apps/desktop/src/main/agents/pairing.ts` | **删除**（配对码生成/比较/bridge.json 写入全部移除） |
| `apps/desktop/src/main/agents/open-vetta-observer.ts` + `open-vetta-observer.test.mjs` | **删除**（open-vetta 统一走插件，不再读 `~/.vetta` 日志） |
| `apps/desktop/src/main/agents/ingest-server.ts` | 删除 `token`/`Authorization`/`pairingCodeMatches`；新增 `X-Lingwu-Bridge:1` 校验、`Origin`/`Sec-Fetch-*` 403、403 响应；保留 64KB、20/s 限流、schema/事件校验 |
| `apps/desktop/src/main/agents/adapters/open-vetta.ts` | 删除 `code`、配对/重置方法、`bridge.json` 读写、observer 构造与 `emitObserved`；`start()` 只起 IngestServer；`detail`: `插件 v… · 已连接 · 端口 18731` / `等待 lingwu-plugin-vetta 插件连接` |
| `apps/desktop/src/shared/ipc.ts` | 删除 `AgentPairing`、`DebugStatus.agentPairing`、`resetAgentPairing`；保留 `AgentAdapterSummary.detail` |
| `apps/desktop/src/preload/debug.ts` | 删除 `resetAgentPairing`；新增插件管理 IPC（见 2.8） |
| `apps/desktop/src/main/main.ts` | 删除 `openVetta` 的 `bridgeFile` 参数与 `agents:pairing-reset` handler；`status()` 不再返回 `agentPairing` |
| `apps/desktop/src/renderer/debug/views.ts` | 删除「open-vetta 配对」卡片；Agent 页只保留适配器选择/插件状态/会话列表 |
| 测试 | 删除 `open-vetta-pairing.test.mjs`；更新 `open-vetta-ingest.test.mjs`（403/无 token）、`open-vetta-adapter.test.mjs`（无观察器/配对） |

#### 保留

- `ingest-server.ts` 的 transport 角色与 `lingwu-ingest/1` 协议（只认协议、不认 Agent）；
- `OpenVettaAdapter` 的别名映射（`waiting_input→waiting`、`success→done`）、证据截断、`AgentEvent` 产出；
- `open-vetta` 适配器 id 与 `AgentHost` 注册。

### 2.8 灵坞侧插件管理：`OpenVettaPluginService`（新）

参照 `DshPluginService` 的检查/校验模式，但不写 open-vetta 目录。

| 能力 | 行为 |
|---|---|
| `check()` | 拉取 `https://raw.githubusercontent.com/Bsheepcoder/lingwu-plugin-vetta/main/latest.json`（或 Release 资产），返回最新版本/notes/asset/sha256；网络失败写入 error |
| `status()` | 组合：握手得到的插件版本（只信 `/v1/hello`）与最新版本比较 `updateAvailable`；未连接时不臆测本机版本；`connected` / `boundPort` / `error` / `checkedAt` |
| `download()` | 下载 `.vettapkg` 到 `userData/plugin-downloads/open-vetta/<version>/`，校验 size + sha256，失败删除；返回本地路径；**不执行安装** |
| 安装引导 | 面板 open-vetta 卡片：下载并打开所在文件夹 → 文案引导到 Vetta Desktop「设置 → 插件 → 选择本地 `.vettapkg` 安装并授权」；不自动写 `~/.vetta/plugins` |

IPC/类型：

```ts
export interface OpenVettaPluginStatus {
  repo: string;
  connected: boolean;
  hostVersion?: string;
  boundPort?: number;
  installedVersion?: string; // 仅握手所得
  latestVersion?: string;
  updateAvailable: boolean;
  downloading?: boolean;
  downloadedPath?: string;
  error?: string;
  checkedAt?: number;
}
```

- `DebugStatus.openVettaPlugin?: OpenVettaPluginStatus`；
- `DebugBridge`: `checkOpenVettaPlugin()`、`downloadOpenVettaPlugin()`、`openOpenVettaPluginFolder()`（复用/新增主进程 `shell.showItemInFolder`）；
- 面板 Agent 页：仅当 `linkedAdapterId === "open-vetta"` 时展示 open-vetta 卡片（状态、检查更新、下载、安装步骤、已连接端口）；未链接时只显示一行 `open-vetta · 未链接`。

### 2.9 发布流水线（插件仓库）

- 产物：`lingwu-plugin-vetta-<version>.vettapkg`（`plugin.json` + `dist/`）、`latest.json`、发布说明。
- `latest.json` schema `lingwu-plugin-release/1`：

```jsonc
{
  "schema": "lingwu-plugin-release/1",
  "id": "lingwu-plugin-vetta",
  "version": "0.1.0",
  "pluginApiVersion": "^2.0.0",
  "minHostVersion": "2.20.0",
  "releasedAt": "2026-12-15",
  "notes": ["自动连接灵坞，无需配对"],
  "asset": {
    "name": "lingwu-plugin-vetta-0.1.0.vettapkg",
    "url": "https://github.com/Bsheepcoder/lingwu-plugin-vetta/releases/download/v0.1.0/lingwu-plugin-vetta-0.1.0.vettapkg",
    "size": 123456,
    "sha256": "64 位十六进制"
  }
}
```

- `ci.yml`：`npm ci` → `tsc --noEmit` → 单测 → 构建 → 校验 `dist/mf-manifest.json` 与 `plugin.json` 权限/白名单。
- `release.yml`：tag `v<version>` 必须与 `package.json.version`、`plugin.json.version` 一致；构建→打包→sha256→生成 `latest.json`→创建 GitHub Release（`.vettapkg`、`latest.json`）。
- 先推首提交到 `main` 并验证 CI，再打 `v0.1.0` 发布。

### 2.10 验收（需求 1）

| # | 断言 | 测法 |
|---|---|---|
| 1.1 | 插件仓库 CI 绿灯；tag `v0.1.0` 产出 `.vettapkg` + `latest.json`，sha256 一致 | Actions + 下载核对 |
| 1.2 | 安装插件并启用后，无需任何配对/输入，自动连接灵坞；状态页显示已连接、端口、最近事件 | 真机 |
| 1.3 | 重启灵坞/重启 Vetta/切换 Agent 后无需重新配置即可重连 | 真机 |
| 1.4 | 端口 18731 被占时灵坞顺延、插件自动找到可用端口 | 单测 + 真机 |
| 1.5 | 缺少 `X-Lingwu-Bridge` 或带 `Origin` 的请求被 403；超限 413；限流 429；坏 JSON 400 | 单测 + curl |
| 1.6 | 灵坞面板可检查更新、下载并校验 sha256、打开所在文件夹；篡改包被拒绝 | 单测 + 手动 |
| 1.7 | `open-vetta-observer.ts`、`pairing.ts`、`AgentPairing`、配对 UI、`pairing.json` 全部不存在；全量 typecheck/test/audit 通过 | 搜索 + CI |

---

## 三、需求 2：仅支持启用某一个 Agent 链接角色

### 3.1 目标与边界

- 当前角色任意时刻最多绑定 **0 或 1 个** Agent 适配器（`deepseek-harness` / `open-vetta` / 未来新增）。
- 同一 Agent 内部多会话仍进入 `SessionStore`，由 `AgentHost` 既有优先级/最新时间仲裁焦点。
- 不做：多 Agent 同时链接、跨 Agent 焦点仲裁产品化、按角色保存多套绑定（预留字段可扩展）。
- 选中 Agent 不可用/未安装插件时保持选中，显示原因，**不自动切到其他 Agent**；宠物走 AutoDirector 或无状态。

### 3.2 数据模型与迁移

```ts
export interface AgentSettings {
  /** 总闸；关闭时不启动任何适配器。 */
  enabled: boolean;
  /** 当前唯一链接的适配器 id；undefined/null 表示未链接。 */
  linkedAdapterId?: string | null;
  /** 旧多选开关：只读迁移用；写入时镜像为只有 linkedAdapterId 为 true。 */
  adapters?: Record<string, { enabled: boolean }>;
}
```

迁移规则（`settings.ts` `normalizeAgents`）：

1. 有合法 `linkedAdapterId` → 直接使用（即使当前未注册也保留，运行时显示未知适配器且不启动）。
2. 否则读旧 `adapters`：
   - 恰好一个 `enabled:true` → 取它；
   - 多个 true → 按固定优先级 `deepseek-harness → open-vetta → 其余字典序` 取第一个；
   - 无或全部 false → `null`；
   - 迁移后写回 `linkedAdapterId` + 兼容镜像；UI 首次提示一次“已迁移为单 Agent 链接”。
3. 保存时同步写 `linkedAdapterId` 与镜像 `adapters`（旧版本降级不会全开）。
4. Agent 设置不参与多端同步（维持现状）。

### 3.3 运行时行为

- `AgentHost.isEnabled(id)` → `settings.enabled === true && settings.linkedAdapterId === id`。
- `applySettings()` 串行化（promise 队列），避免连点切换造成 stop/start 交错或端口占用。
- 切换固定顺序：
  1. 旧适配器（运行中且不是目标）`await adapter.stop()`（释放 ingest 端口/观察器已无）；
  2. `store.removeByAdapter(oldId)` + `emitSessions()`；
  3. `sink.setAgentActive(false)` + `sink.resetAgent?.()`（清 waiting、让 AutoDirector 延迟接管）；
  4. 目标适配器未运行且已链接 → `probe()` 成功才 `start(context)`；失败写 `lastError`，不自动切别的；
  5. `emitFocus(焦点)` + `onChange`。
- 事件去串扰：`contextFor` 的 `emit` 先检查“适配器 id === 当前 linked 且总闸开”，否则丢弃（防旧适配器异步残留）。
- `AgentStatus` 增加 `linkedAdapterId`；适配器列表 `enabled` 语义变为“已链接”（仍保留字段名以减小 IPC 变动）。
- 关闭总闸：停全部、清会话、`resetAgent`；重开恢复 `linkedAdapterId`。

### 3.4 设置/IPC/面板

- `settings.setAgentLink(adapterId: string | null)`；保留 `setAgentAdapterEnabled` 兼容包装（true→setAgentLink(id)，false→仅当当前链接是该 id 时置 null）。
- `main.ts` 新 IPC `agents:set-link`；`shared/ipc.ts` `DebugBridge.setAgentLink(adapterId|null)`；`preload/debug.ts` 白名单加该方法；`AgentStatus.linkedAdapterId`。
- 面板 `createPluginsView`：
  - 顶部说明「同一时间仅一个 Agent 链接当前角色」；
  - 每行适配器：当前链接显示 badge「已链接」+「断开」；其他显示「切换为此 Agent」；不可用时可选中但显示 `不可用 · 原因`；
  - 切换按钮点击后 disabled，成功 toast「已切换由 X 驱动，旧 Agent 已断开」；
  - open-vetta 插件卡只在该 Agent 已链接时展开（DSH 卡同理），无关卡片不混入；
  - 改视图后跑 `npm run audit:ui -- --strict`。

### 3.5 测试与验收（需求 2）

| # | 断言 | 测法 |
|---|---|---|
| 2.1 | 链接 A 仅 A `start()`；切 B 时 A `stop()`、B `start()` | `agent-host.test.mjs` 假适配器 |
| 2.2 | 切换清旧会话、调用 `resetAgent`、旧适配器异步事件被丢弃 | 单测 |
| 2.3 | 快速连点切换 5 次只运行最后目标，无并发 start/stop | 串行队列测试 |
| 2.4 | 旧多开 `adapters` 迁移确定；镜像只有一项 true | `settings.test.mjs` |
| 2.5 | 选中适配器不可用时保持链接不自动切；AutoDirector 接管 | 单测 + 面板 |
| 2.6 | 重启保持链接；关闭总闸复位，重开恢复原链接 | 真机 + 单测 |
| 2.7 | 面板只有单选/断开；`typecheck && test && audit:ui --strict` 全绿 | CI |

---

## 四、需求 3：角色库——复制 Skill 规则、生成标准包 / 角色 Git 仓库、版本维护

### 4.1 角色创作 Skill（单一真相）

- 资源文件：`apps/desktop/resources/skills/lingwu-character/SKILL.md`（打包进 `extraResources`；应用内复制与生成仓库写入的 `SKILL.md` 必须同源，测试校验 sha256）。
- frontmatter：

```markdown
---
name: lingwu-character
description: 按 homeport-pack/2 构建、校验、发布并持续维护灵坞角色包
skillVersion: 1.0.0
packFormat: homeport-pack/2
---
```

- 正文必须完整覆盖（不能省略）：
  1. `homeport-pack/2` 全部字段与校验规则：`format/id/version/channel/name/description/author/license/homepage/minApp/update.url/portrait`；`id` 正则、semver、缺 id/version 的后果。
  2. 四个基础场景 `idle/working/resting/feedback` → 组 `idle/work/rest/alert` → 8 态映射与回落链；扩展场景 `binds`（显式绑定才参与、优先于基础、key 不与基础/key/core 组名冲突）；动作字段 `scene/animation/loop/states/autoDuration`；`states` 8 态子集、`states:[]` 仅手动；`loop:false` 仅 `done/error` 终态动作；媒体扩展名 `.webm/.mp4`（动作）、`portrait.png/jpg/jpeg/webp`、`master.*`；单包最多 500 动作；旧格式 `character-forge/1`、`pet-pack-state/1` 迁移到 v2。
  3. 目录模板：`states.json`、四个场景目录、`portrait.png`、`LICENSE-ZH.txt`/`LICENSE-EN.txt`、`README.md`。
  4. 校验：`npm run pack:validate -- <包> --strict`；检查项（缺场景警告、坏媒体、非法 `states`/`binds`、`autoDuration`、版本一致、`loop:false` 限制、严格模式零警告）。
  5. Git/发布工作流：LF 的 `.gitattributes`、`.gitignore`、CI 校验、tag 规范 `pack-<id>-v<version>`、Release 资产 `.petpkg` + `<id>.update.json`、`homeport-update/1` 清单字段与 sha256、`update.url`（jsDelivr 优先，raw 备选）。
  6. 版本维护循环：改内容 → `states.json.version` 按 semver 升级（patch 修正/替换素材，minor 新增场景或状态标签，major 破坏结构）→ CHANGELOG → 提交 → tag → CI 发布 → 灵坞检查更新 → 原子安装/回退；`id` 必须稳定才能原地更新。
  7. 合规与安全：素材自带许可文件；不得删除署名/许可；不放可执行文件/密钥；路径不含 `..`；包内路径 NFC/正斜杠。
  8. 验收清单与 Agent 执行步骤：先读后改、每次改动跑校验、不要凭空改版本号。

- 复制入口：
  - 角色库顶部「复制 Skill 规则（完整）」→ 主进程 `clipboard.writeText` 写入完整文件；toast「已复制完整规则（N 字）」；不截断。
  - 角色卡片「复制带参数 Skill」→ 完整规则 + 文档末尾附加 `## 当前角色` 块（id/name/version/场景摘要/更新通道）。
  - 复制失败提示并可「查看规则文件」（`openPath`/`showItemInFolder`）。

### 4.2 生成标准角色包

统一由纯逻辑模块 `character-scaffold.ts` 生成，与 `buildExportPack` 共用 `homeport-pack/2`，生成后必须用 `inspectEntries(readZipSafely(bytes))` 校验。

#### A. 从模板新建（角色库「新建角色」）

- 表单字段：`id`（必填，正则校验、检查目标占用）、`name`、`description`、`author`、`license`、`version`（默认 `1.0.0`）、输出目录。
- 输出目录下建 `<id>/`；目标已存在且非空则拒绝；staging + rename 原子写，失败不留半成品。
- 产物目录（可直接导入，也是 Git 仓库的初始内容）：
  - `states.json`：v2 最小合法清单，四个基础场景齐全各 ≥1 段，带推荐 `states`/`autoDuration`（idle `["offline","idle"]` [30–70s]；working `["thinking","working"]` [90–180s]；resting `["paused"]` [60–120s]；feedback `["waiting","done","error"]` [20–40s]）；
  - 占位动画：`resources/character-template/placeholder.webm`（应用自带 CC0 极小 WebM，≤几百 KB，四个场景各一份），场景名标「占位动作（请替换）」；保证生成的包立刻可导入验证；
  - `portrait.png` 可选占位（缺失只告警）；`LICENSE-ZH.txt`/`LICENSE-EN.txt` 模板（提示填写真实许可与署名）；`README.md`（id/version/结构/安装/发布）；`SKILL.md`（同 §4.1 全文）。
- 同时打一份 `<id>-<version>.petpkg`；完成后按钮：「立即导入」（复用现有 importPack 流程，默认设为当前角色）、「打开所在文件夹」。

#### B. 从已装角色导出标准包

- 复用现有 `buildExportPack`（优先使用 `pack.zip`，否则按角色视图重建 v2 清单并打包），增强：
  - 导出前跑 `inspectEntries` 并展示警告（缺场景、缺许可、跳过动作等）；
  - 旧角色缺 `id`/`version` 时向用户确认 id/version，不再静默默认；
  - 可选「导出时把版本号升到 x.y.z」（默认不改；改则写回新版本并提示上一版可回退）；
  - 完成后回执带校验结果与路径，可打开所在文件夹。

### 4.3 生成角色 Git 仓库

两条来源，共用同一模板与仓库骨架：

1. **从新建模板**：§4.2 A 的目录 + 仓库附加文件，`git init -b main` + 首次提交。
2. **从已装角色生成**（角色卡片「生成 Git 仓库」）：
   - 有原始 `pack.zip`：读出条目（保留原目录结构、许可、README、附加图片），只规范化/升级清单（确保 `format/id/version/update.url`，保留未知字段），排除 `index.json`、`pack.zip`、`.previous/`；
   - 无 `pack.zip`：按 `CharacterView.scenes` + `character.files` 重建场景目录，重写 `states.json` 的 `animation` 路径；重名按现有去重规则换名并同步清单；媒体二进制原样不改；
   - 路径统一 NFC/正斜杠；生成后跑严格校验。

仓库结构（对齐官方示例 `Bsheepcoder/lingwu-character-dafiyu`）：

```
<id>/
├─ states.json
├─ README.md
├─ SKILL.md                 # 与内置 Skill 同源
├─ AGENTS.md                # 仓库级 Agent 约定（引用/要点）
├─ LICENSE-ZH.txt / LICENSE-EN.txt
├─ portrait.png / three-view.png（可选）
├─ idle/ working/ resting/ feedback/
├─ scripts/
│  ├─ build-pack.mjs        # 打 <id>-<version>.petpkg（fflate devDependency）
│  └─ make-update-manifest.mjs # 生成 <id>.update.json（homeport-update/1 + sha256 + size）
├─ .github/workflows/
│  ├─ validate.yml          # push/PR：校验清单、版本、媒体引用、strict
│  └─ release.yml           # tag pack-<id>-v*：版本=tag → 打包+发布
├─ .gitattributes           # 文本 LF；*.webm/*.png 等 binary
├─ .gitignore               # dist/、.DS_Store、缓存
└─ package.json             # scripts: validate/build/update-manifest; devDependencies: fflate
```

- `update.url`：向导填写 `owner/repo` 时生成 `https://cdn.jsdelivr.net/gh/<owner>/<repo>@latest/<id>.update.latest.json`；未填省略 `update` 并在 README 指导后续补；用户也可回灵坞卡片手动粘贴更新通道。
- Git 初始化：检测本机 `git`；有则 `git init -b main`、写 `.gitattributes`、`git add -A`、尝试首次提交（无 `user.name/email` 时不改全局配置、不提交，只提示）；无 git 则生成完整文件并给出手动命令。
- 推送指引：输出 `git remote add origin <url> && git push -u origin main` 与打 tag 命令；**v1 不自动创建 GitHub 仓库**。后续（可选）才接入 GitHub token 建仓/推送，需显式确认、校验权限、不写凭据到仓库或日志。
- 版本维护：`README` 与 `SKILL.md` 写清 `version`/`package.json.version` 同步升级、CHANGELOG、tag `pack-<id>-v<version>`、CI 发布 `.petpkg` + update manifest → 灵坞角色库检查更新/自动下载/原子安装/回退上一版。

### 4.4 UI / IPC / 资源

- `shared/ipc.ts` 新增：

```ts
export interface CharacterSkillInfo {
  name: string;
  version: string;
  packFormat: string;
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
  kind: "pack" | "repo";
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

- `DebugBridge` 新方法（preload 白名单一一对应）：
  - `getCharacterSkill(): Promise<CharacterSkillInfo>`
  - `copyCharacterSkill(targetId?: string): Promise<{ ok: boolean; chars: number; message: string }>`（主进程 `clipboard.writeText`）
  - `createCharacterScaffold(input: CharacterScaffoldInput): Promise<CharacterScaffoldResult>`（主进程弹目录选择/校验/写盘/打包/导入联动）
  - `createCharacterRepoFrom(id: string): Promise<CharacterScaffoldResult>`
  - `showCharacterFolder(id: string): void`
- 主进程模块：`character-skill.ts`、`character-scaffold.ts`、`character-repo.ts`（纯生成，可单测）；`dev-panel.ts`/`main.ts` 接 IPC 和目录对话框。
- 资源目录：`resources/skills/lingwu-character/SKILL.md`、`resources/character-template/**`（列表/占位/许可/README/scripts/workflows/AGENTS）；`extraResources` 增加两项；开发态/打包态路径统一解析。
- 面板 `views.ts`：角色库顶部加「复制 Skill 规则」「新建角色」；角色卡加「复制带参数 Skill」「生成 Git 仓库」；操作后 toast + 打开文件夹；不新增未清理的 CSS 类，改完跑 `audit:ui -- --strict`。

### 4.5 测试与验收（需求 3）

| # | 断言 | 测法 |
|---|---|---|
| 3.1 | 一键复制写入完整 `SKILL.md`，字数/哈希与资源一致，无截断 | 单测 + 手动粘贴 |
| 3.2 | 新建标准包目录与 `.petpkg` 通过 `pack:validate --strict`，可导入且 8 态有动作 | 自动化 + 手动 |
| 3.3 | 非法 id/version、非空目录拒绝且不留下半成品 | 单测 |
| 3.4 | 三种来源（有 pack.zip / 无 pack.zip / 旧格式）生成仓库后重新打包通过严格校验，许可与署名不丢 | 单测 |
| 3.5 | 仓库含 Skill/README/LICENSE/CI/Release 脚本/workflow；有 git 时初始化+首提交成功 | 单测 + 手动 |
| 3.6 | 示例仓库打 `pack-<id>-v<version>` 后 workflow 产出 Release；版本不一致必失败 | 示例仓库跑通 |
| 3.7 | 生成角色的 `update.url`/手动通道可被灵坞检查更新，更新后可回退 | 真机 |
| 3.8 | 面板改动通过 `audit:ui -- --strict`；新增资源在打包产物中存在 | CI + 打包检查 |

---

## 五、文件级改动清单

### 5.1 新仓库 `Bsheepcoder/lingwu-plugin-vetta`

按 §2.2 建仓库并从本仓 `plugins/lingwu-pet-bridge` 迁移源码；改 id/包名/状态页/网络请求头/删除配对存储与权限；补测试/CI/Release；随后本仓删除 `plugins/lingwu-pet-bridge/`。

### 5.2 灵坞主仓

| 文件 | 改动 |
|---|---|
| 删除 `apps/desktop/src/main/agents/pairing.ts` | 配对机制移除 |
| 删除 `apps/desktop/src/main/agents/open-vetta-observer.ts` + 测试 | 统一走插件，不再日志观察 |
| `apps/desktop/src/main/agents/ingest-server.ts` | 去掉 token/Authorization；加 `X-Lingwu-Bridge` 与 `Origin` 403；保留端口段/限流/64KB/校验 |
| `apps/desktop/src/main/agents/adapters/open-vetta.ts` | 去 code/pairing/bridge.json/observer；detail 文案；仅 ingest |
| `apps/desktop/src/main/agents/agent-host.ts` | 单链接 `isEnabled`；`applySettings` 串行；切换清理/复位；丢弃非链接事件；`linkedAdapterId` |
| `apps/desktop/src/main/agents/plugin-vetta.ts`（新） | `OpenVettaPluginService`：check/status/download/open folder |
| `apps/desktop/src/main/settings.ts` | `linkedAdapterId` 迁移/归一/镜像；`setAgentLink`；兼容旧方法 |
| `apps/desktop/src/main/character-skill.ts`（新） | 读 Skill 资源、sha256、复制文本 |
| `apps/desktop/src/main/character-scaffold.ts` / `character-repo.ts`（新） | 标准包与仓库生成、zip、校验、git init 提示 |
| `apps/desktop/src/main/dev-panel.ts` | 目录选择对话框、复制/生成/打开文件夹 IPC |
| `apps/desktop/src/main/main.ts` | 去 pairing 参数/IPC；接 `OpenVettaPluginService`、`agents:set-link`、角色 Skill/生成 IPC；bundle 资源路径 |
| `apps/desktop/src/shared/ipc.ts` | 删 `AgentPairing`/`agentPairing`/`resetAgentPairing`；加 `linkedAdapterId`、`OpenVettaPluginStatus`、`CharacterSkillInfo/Scaffold*`、新 `DebugBridge` 方法 |
| `apps/desktop/src/preload/debug.ts` | 同步白名单（删 resetAgentPairing，加新方法） |
| `apps/desktop/src/renderer/debug/views.ts` | Agent 页单选链接 + open-vetta 插件卡（无配对）；角色库 Skill/新建/仓库入口 |
| `apps/desktop/resources/skills/lingwu-character/SKILL.md`（新） | 完整角色创作规则 |
| `apps/desktop/resources/character-template/**`（新） | 模板、占位素材、许可、脚本、workflows |
| `apps/desktop/package.json` | `extraResources` 加 skills/character-template |
| `apps/desktop/test/*` | 删配对测试/观察器测试；补 `agent-link.test.mjs`、`open-vetta-plugin.test.mjs`、`character-skill.test.mjs`、`character-scaffold.test.mjs`、`character-repo.test.mjs`；更新 ingest/adapter/settings/agent-host 测试 |
| `docs/design/README.md` | 加本方案索引；旧方案配对章节标注被本方案取代 |
| `docs/design/Agent接入与场景动作完整方案.md` | §4.2 标注：配对与日志观察已由本方案移除，统一 `lingwu-plugin-vetta` |

不改：`packages/core` 8 态与状态机；`homeport-pack/2` 格式版本；桌宠窗口渲染层；open-vetta 宿主文件。

---

## 六、里程碑与工作量（约 8–11 人日）

| 阶段 | 内容 | 估时 | 验收 |
|---|---|---:|---|
| P0 仓库初始化 | 建 `lingwu-plugin-vetta` 首提交/CI；迁移插件源码并去除配对；确认 open-vetta 真机安装与事件表 | 1d | 仓库 CI 绿灯；插件可安装；事件表有结论 |
| P1 open-vetta 自动连接与插件管理 | 灵坞删除配对/观察器、ingest 新协议、`OpenVettaPluginService`、面板卡、插件 Release `v0.1.0` | 2–2.5d | §2.10 1.1–1.7 |
| P2 单 Agent 链接 | 设置迁移、AgentHost 互斥串行、IPC/preload、面板单选、测试 | 1.5d | §3.5 2.1–2.7 |
| P3 角色 Skill 与生成器 | 完整 SKILL.md、模板资源、标准包/仓库生成、面板入口、复制、测试、audit | 3–4d | §4.5 3.1–3.8 |
| P4 端到端收尾 | 打包资源检查；示例仓库 tag→Release→灵坞更新；文档与发布说明 | 0.5–1d | 全量 typecheck/test/audit + 真机流转 |

---

## 七、风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 目标插件仓库为空/无推送权限 | 无法发布 | P0 先确认权限与默认分支；本地准备首提交与 workflow，权限到位推送 |
| 无配对后本机进程伪造状态 | 宠物乱动 | 威胁边界写入文档：仅 127.0.0.1 + `X-Lingwu-Bridge` + 拒绝 `Origin`；不提供写回/控制 |
| 插件 id 从 `lingwu-pet-bridge` 改为 `lingwu-plugin-vetta` | 若有人装过开发版会成新插件 | 旧 id 从未发布；README 说明卸载旧开发版重装；不做迁移逻辑 |
| 端口段被占满 | 插件无法连接 | 端口段 10 个；全占时面板/插件显示明确原因；可扩展端口段常量 |
| `PermissionRequest` 等钩子真实不触发 | 无法宣称精确 waiting | 沿用 M0b 门禁与降级路径；不夸大 |
| 单 Agent 迁移静默停掉多开 | 预期外 | 首次迁移提示 + 面板写明单选；兼容镜像回写 |
| 快速切换 Agent stop/start 竞态 | 端口/会话错乱 | `applySettings` 串行队列 + 丢弃非链接事件 + 连点测试 |
| 生成仓库从拍平目录重建路径出错 | 坏包 | 优先 `pack.zip`；重建去重 + 清单同步；生成后严格校验 |
| Skill 多份漂移 | 规则不一致 | 单一资源 + 生成物同源 + 哈希测试 |
| 占位素材许可/体积 | 合规/包体 | 自产 CC0 极小 WebM，明确标“请替换”，不引第三方素材 |

### 明确不做

- 不做多 Agent 同时链接/跨 Agent 焦点仲裁产品化；
- 不做在线角色商店、不自动转码/生成素材、不代写人格提示词；
- 不修改 `homeport-pack/2` 版本、状态机、桌宠渲染规则；
- v1 不自动创建 GitHub 仓库/推送（只本地生成与命令指引）；
- 不自动写 open-vetta `~/.vetta/plugins`，插件安装由宿主权限页完成。
