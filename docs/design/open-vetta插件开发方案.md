# 接入 open-vetta：桥接插件开发方案（源码核定版）

> **实施以 [Agent接入与场景动作完整方案.md](Agent接入与场景动作完整方案.md) 为准**；本文保留源码证据与背景。

> v2.0 · 2026-12-15 · 已对照 open-vetta 源码逐条核定
> 项目来源：knowthing 项目 #1971 → `openvetta/open-vetta`；核对提交 `3a8af18`（2026-12-14）
> 前置：[兼容优先.md](兼容优先.md)、[openvetta-分析.md](openvetta-分析.md)、[接入方式决策.md](接入方式决策.md)
> **一句话**：open-vetta 侧注册 12 个钩子把状态压成 8 态，向灵坞的 `127.0.0.1:18731` 推；配对只需粘一次 32 字符的配对码。

> **与 v1 的差别**：v1 有两条设计建立在未核实的假设上，读源码后全部推翻（自动发现文件、连接串）；备选的"让宠物轮询插件落盘"也被排除。本版每条结论都带 `文件:行号`，见第一节。

---

## 一、核定表：哪些假设成立，哪些被推翻

| # | v1 依赖的假设 | 源码证据 | 结论 |
|---|---|---|---|
| 1 | 有 12 个 Coding Agent 钩子 | `packages/plugins/plugin-sdk/src/agent.ts:215-228` | ✅ 完全一致 |
| 2 | 钩子带 sessionId / cwd / 工具名 / 失败原因 | `agent.ts:244-318` | ✅ 比预期多：`isInterrupt`、`durationMs`、`lastAssistantMessage`、`tool.kind` |
| 3 | 插件能出站 HTTP | `plugin-sdk/src/network.ts:34-42`、`apps/desktop/src/main/plugins/plugin-network-service.ts:60-74` | ✅ 成立，但**必须**在 `plugin.json` 声明 `network.allowedHosts` |
| 4 | 插件能监听本机端口 | SDK 无 listen API；只有 `providers.services` 与 `command.spawn({allocatePort})` 两条重路径 | ❌ **不成立**，只能由灵坞当 server |
| 5 | 插件读 `~/.lingwu/bridge.json` 自动配对 | `apps/desktop/src/main/filesystem/filesystem-service.ts:114-122`（路径必须在项目根内） | ❌ **不成立**，`ctx.fs` 出不了项目目录 |
| 6 | 插件把状态写成明文文件给宠物读 | ADR-0107：对象 + revision manifest + 原子 HEAD | ❌ **不成立**，`ctx.storage` 不是明文文件 |
| 7 | 插件跑在 renderer、够不到桌宠窗口 | 插件经 Module Federation 加载；`apps/desktop/src/main/pet-window.ts:476` 是独立 `BrowserWindow` | ✅ 成立 |
| 8 | `PermissionRequest` 给出精确 waiting | `agent.ts:269-275` | ✅ 成立，且可返回 allow/deny（我们不用） |
| 9 | 插件出错会拖累宿主 | 宿主默认 3s 超时、异常/超时 **fail-open**（`docs/plugin/conversation-and-agent.md` §注册 Hook） | ✅ 反向成立：宿主已兜底，但我们仍不 `await` 网络 |
| 10 | 用 `.vettapkg` 分发、装进宿主 | `docs/plugin/manifest.md`、`docs/plugin/getting-started.md` §7 | ✅ 成立，还能 `install-from-path` + sha256 校验 |
| 11 | 宿主自带桌宠会双宠 | `~/.vetta/pet-config.json` 有 `enabled`；`PET_PRESENTATION_MIN_HOLD_MS = 3_000` | ✅ 成立 |

**三条被否掉的捷径，直接决定了架构**：

1. 插件不能 listen → 不能像 dsh 插件那样当 server。
2. `ctx.fs` 锁在项目根 → 读不到家目录里的配对文件。
3. `ctx.storage` 是 revision 存储 → 宠物没法 tail。

所以只剩一条路：**灵坞监听、插件推送、配对码鉴权**。不是偏好，是排除法。

---

## 二、定位与边界

| | 默认路径（S3–S5） | 本方案（S6 增强） |
|---|---|---|
| 形态 | 进程枚举 / 落盘 tail / PTY | open-vetta 内嵌插件 |
| 用户动作 | 无 | 装插件 + 粘一次配对码 |
| 置信度 | `presence` / `inferred` | **`observed`** |
| 独占能力 | — | 精确 `waiting`、工具级证据、用户中止识别 |
| 失败影响 | 该 Agent 退化 | 只有 open-vetta 退化 |

对 open-vetta 用户的价值不是"也有桌宠"（它自带 8 段 `stoat_*` 动作），而是：**跨 Agent 统一**、**用自己的角色包**。

**不装插件也不会静止**：没有 Agent 状态时由 `autoPlay` 接管，按时段权重自己换动作（[状态流转与基础场景动作方案.md](状态流转与基础场景动作方案.md) 第五节）。插件装上也只改"准不准"，不改"动不动"。

---

## 三、链路与延迟

```
┌────────────────── open-vetta（renderer） ──────────────────┐
│ 插件 lingwu-pet-bridge                                      │
│  12 个钩子 + 2 个对话事件 → 8 态 → 合并 120ms → 只留最新      │
│                    │ ctx.network.request（主进程代发）        │
└────────────────────┼────────────────────────────────────────┘
                     │ POST http://127.0.0.1:18731/v1/events
                     │ Authorization: Bearer <32 字符配对码>
┌────────────────────▼────────────────────────────────────────┐
│ 灵坞主进程                                                   │
│  ingest-server（新，transport）→ open-vetta adapter（新）     │
│        → AgentHost（已有）→ StateHost（已有）→ 桌宠窗口         │
└─────────────────────────────────────────────────────────────┘
```

| 环节 | 预算 | 备注 |
|---|---|---|
| 钩子 → 入队 | < 1ms | 同步，不碰网络 |
| 合并窗口 | 120ms | 一个回合里事件成串到达 |
| 本机 HTTP | 2–5ms | 127.0.0.1，无 TLS |
| 端到端 | **约 130–150ms** | 状态机另有 400ms 最小驻留 |

---

## 四、协议 `lingwu-ingest/1`

### 4.1 三个端点

| 端点 | 用途 | 鉴权 |
|---|---|---|
| `POST /v1/hello` | 插件 activate 时握手：插件 id/版本、宿主 API 版本 | 配对码 |
| `POST /v1/events` | 状态上报（单条或数组） | 配对码 |
| `GET /v1/selftest` | 返回协议版本、灵坞版本、最后收事件时间 | 配对码 |

`POST /v1/events`：

```json
{
  "schema": "lingwu-ingest/1",
  "plugin": { "id": "lingwu-pet-bridge", "version": "0.1.0", "hostApi": "2.20.0" },
  "events": [{
    "session": "3f2a…", "cwd": "/Users/me/demo", "label": "demo",
    "state": "working", "confidence": "observed",
    "evidence": { "kind": "tool", "raw": "edit · src/app.ts", "src": "open-vetta" },
    "ts": 1765800000000, "seq": 42
  }]
}
```

| 响应 | 语义 | 插件动作 |
|---|---|---|
| 200 `{ok:true, dropped:n}` | 收到；坏条目被逐条丢弃 | 清零失败计数 |
| 401 | 配对码不对 | 停止重试，状态页提示"重新配对" |
| 413 | 超 64KB | 丢弃本批（说明合并逻辑坏了） |
| 429 | 限流（20/s，突发 60） | 退避 1s |
| 连不上 | 灵坞没开 / 端口被占 | 1/2/5/15s 退避，封顶 15s |

### 4.2 配对：一个 32 字符配对码，不做连接串

```
lw_9tR2…（24 字节随机，base64url）
```

| 项 | 决定 | 理由 |
|---|---|---|
| 载体 | **只有配对码**，不是 URL | 插件读不到任何家目录文件（核定 #5） |
| 端口 | 固定段 **18731–18740**，双方硬编码 | 端口变了不用重新配对：插件按序探测，第一个认这枚 token 的就是灵坞；被别的程序占用也不影响 |
| 存储（灵坞） | `userData/bridge.json`，`0600`，原子写 | 只给自己重启复用与诊断；插件不需要知道路径 |
| 存储（插件） | `ctx.storage` 的 `pairing.json` | 有 `storage.read/write` 权限 |
| 重置 | 面板「重置配对码」→ 旧码立即失效 | 换机/怀疑泄露时用 |

**端口段探测**是这版最关键的小设计：配对码只含 token，端口变化不会让用户重新配对。代价是十次探测各一次连接尝试，都在本机、失败即立刻返回，用户感觉不到。

### 4.3 事件字段约束

| 字段 | 必填 | 约束 | 说明 |
|---|---|---|---|
| `session` | 是 | ≤200 字符 | 宿主 `sessionId` |
| `state` | 是 | 8 态 + 别名 | 别名表见 5.3 |
| `confidence` | 否 | 三档 | 缺省 `observed` |
| `evidence.raw` | 否 | ≤200 字符 | 灵坞侧再截一次，不只信插件 |
| `ts` / `seq` | 否 | epoch ms / 自增 | 旧 `ts` 不覆盖新状态（已有 `SessionStore.isStale`） |

---

## 五、插件侧：`lingwu-pet-bridge`

独立仓库，与 `lingwu-plugin-dsh` 同策略：单独发版、单独回滚，宿主升级只坏这一条链路。

### 5.1 清单（按真实 schema 写）

```json
{
  "id": "lingwu-pet-bridge",
  "name": "灵坞桌宠桥接",
  "version": "0.1.0",
  "pluginApiVersion": "^2.0.0",
  "entry": "dist/mf-manifest.json",
  "moduleFederation": { "remoteName": "lingwu_pet_bridge", "expose": "./plugin" },
  "styles": ["dist/style.css"],
  "permissions": [
    "agent.hooks.register",
    "agent.hookHandler.execute",
    "agent.session.read",
    "network.fetch",
    "storage.read",
    "storage.write",
    "ui.slot.workspace-view"
  ],
  "network": { "allowedHosts": ["127.0.0.1"] },
  "description": "把 open-vetta 的会话状态实时推给灵坞桌宠",
  "author": "…"
}
```

四个易错点（都是核定过的）：

| 点 | 正确写法 | 写错的后果 |
|---|---|---|
| 版本字段 | `pluginApiVersion` | 写 `apiVersion` 直接校验失败 |
| 网络白名单 | `network.allowedHosts` 必须含 `127.0.0.1` | 请求被 `host-not-allowed` 拒绝 |
| 入口 | MF 的 `dist/mf-manifest.json` + `moduleFederation` | 不是普通 JS 入口，打包工具会拒 |
| 权限名 | `network.fetch`、`agent.hooks.register` 等 | 未声明即不可用，调用抛错 |

### 5.2 钩子与对话事件的分工

12 个钩子全部注册（后台会话也要覆盖），另订两个对话事件补钩子表达不了的部分：

| 来源 | 事件 | 状态 | 置信度 | 说明 |
|---|---|---|---|---|
| Hook | `SessionStart` | `idle` | observed | 会话建立 |
| Hook | `UserPromptSubmit` | `thinking` | observed | 已提交、未调工具 |
| Hook | `PreToolUse` | `working` | observed | `tool.kind` + `hostName` 进证据 |
| Hook | `PostToolUse` | `thinking` | inferred | 工具返回后回到推理 |
| Hook | `PostToolUseFailure` | `isInterrupt` ? `paused` : `working`+失败证据 | observed | 单次失败不抢镜，见下 |
| Hook | `PermissionRequest` | `waiting` | observed | **唯一精确"等人"**，优先级最高、不衰减 |
| Hook | `PreCompact` / `PostCompact` | `working` / `thinking` | observed | |
| Hook | `SubagentStart` / `SubagentStop` | `working` / `thinking` | observed | 子代理不改主会话归属 |
| Hook | `Stop` | `done` | observed | 终态交给状态机 3s 回落 |
| Hook | `SessionEnd` | `offline` | observed | 尽力 flush 一次再停 |
| Conversation | `turn-start` | `thinking` | inferred | 钩子没有"思考中"的唯一补丁 |
| Conversation | `turn-end.stopReason` | `aborted`→`paused`，其余→`done` | observed | 类型是 `string`，完整枚举未公开；未知值一律按 `done`，不猜 |
| Conversation | `tool-call-end.isError` | `thinking` | observed | 兜底：钩子丢了也能跟上 |

**插件只负责把状态报准，不决定播哪段动作。** 八态落到哪个场景、哪段视频、怎么过渡，由 [状态流转与基础场景动作方案.md](状态流转与基础场景动作方案.md) 统一规定——DSH、open-vetta、面板调试三个数据源共用同一套表现规则。

注册时有两个必填项（源码 `agent.ts:361-380`）：`scope_use` **必填且 fail-closed**——不写或写空，钩子在任何会话都不触发，必须列全 `conversation / project / im-claw / batch / automation / kb-processing / cli`；`toolNames` 是可选的额外过滤轴（我们不填，要拿所有工具）。注册与注销都绑定 `activate` 返回的 cleanup——宿主热更新会产生**重叠激活**，不清理就会重复上报。

**故意与 open-vetta 不同的一处**：它的桌宠把单次工具失败映射成 `error`（优先级 50）。我们在长回合里把它降为 `working` + 失败证据，只有 `turn-end` 带错误才 `error`——一次 `grep` 没匹配到就播"出错"动画是噪音。常量 `failFastToError` 可翻。

别名表（适配器兜底）：`waiting_input→waiting`、`success→done`、其余 8 态原样。

### 5.3 上报循环：四条铁律

```ts
let latest: Snap | null = null, timer: number | null = null, inflight = false, seq = 0;

function report(s: Snap) {                     // 钩子返回前只入队
  if (sameIgnoringTs(s, latest)) return;
  latest = s;
  if (timer == null) timer = setTimeout(flush, 120);
}

async function flush() {
  timer = null;
  const snap = latest; if (!snap) return;
  if (inflight) { timer = setTimeout(flush, 60); return; }   // 不排队，只留最新
  inflight = true;
  try {
    const res = await ctx.network.request({
      url: `http://127.0.0.1:${await port()}/v1/events`,
      method: "POST", timeoutMs: 1200,
      headers: { authorization: `Bearer ${token}` },
      body: { type: "json", value: { schema, plugin, events: [toEvent(snap, ++seq)] } },
      responseType: "json",
    });
    if (res.status === 401) paired = false;
  } catch { /* 退避，不打扰宿主 */ }
  finally { inflight = false; if (latest !== snap) timer = setTimeout(flush, 0); }
}
```

1. **永不 `await` 网络**：钩子 handler 默认只有 3s 预算，一次 1.2s 超时就吃掉四成；而且宿主 fail-open 只保证 Agent 不死，不保证宠物不滞后。
2. **只保留最新，不排队**：状态幂等，排队只会让宠物滞后 20 步再跳变。
3. **终态不重发**：`done`/`error` 由状态机 3s 回落，心跳重发会让宠物每 15 秒重播一次"完成"。`Stop` 后 4s 发一次 `idle`（任何新事件取消它），之后心跳只发 `idle`。
4. **永不向宿主抛错**：每个 handler 整体 `try/catch`；宿主虽然 fail-open，但抛错会在诊断里留噪音。

### 5.4 心跳与存活

| 项 | 值 | 理由 |
|---|---|---|
| 心跳 | 15s，仅会话存活时 | 灵坞 90s 衰减，6 倍余量 |
| 空闲 | **零定时器** | 常驻程序不为没发生的事醒着 |
| 端口探测 | 只在启动与连续失败后按序试 18731–18740 | 不每次上报都探 |
| 401 | 停止重试，状态页置"未配对" | 重试一万次也没用 |

### 5.5 状态页（配对与诊断）

注册一个 **workspace view**（`ui.slot.workspace-view`），内容只有四块：

1. 配对码输入框 + 保存（写 `ctx.storage`）；
2. 连接状态：`已连接灵坞 0.1.3 · 18731 · 3ms`；
3. 最近一条事件（状态 + 证据 + 时间）；
4. "重新探测端口"按钮。

这是插件唯一的 UI。没有它，用户报"宠物不动"时无法区分：没配对 / 灵坞没开 / 端口被占 / 钩子没触发。

### 5.6 分发与安装

| 项 | 做法 |
|---|---|
| 产物 | `vettaPluginFederation({ package: true })` 产出的 `.vettapkg`（`plugin.json` + `dist/`） |
| 分发 | GitHub Releases，tag `v<version>`，附 sha256 |
| 安装 | GUI：设置 → 插件 → 选本地 `.vettapkg`；或灵坞侧调 `plugins.manage install-from-path`（带 `expectedSha256`） |
| 落盘 | `~/.vetta/plugins/lingwu-pet-bridge/versions/<version>/` |
| 升级 | 新版本先是 **pending**，要 `reload` 才切换；配对码保存在 storage，不用重配 |
| 回滚 | 重装上一版 tag，同样不用重配 |

**灵坞不做"写宿主目录"的安装**：`install-from-path` 会弹宿主的权限确认，这是它的权限模型，绕过就失去合法性（核定 #10）。

### 5.7 双宠问题

open-vetta 自带桌宠（`~/.vetta/pet-config.json` 的 `enabled`，本机当前就是 `false`）。装上后桌面上可能同时有两只，反映同一会话。

处理：**不改它的配置**，在插件状态页与灵坞适配器说明各写一句"若保留 open-vetta 自带桌宠，建议在其设置里关闭，否则同一会话会被画两遍"。

---

## 六、灵坞侧改造（文件级）

### 6.1 新增

| 文件 | 职责 |
|---|---|
| `apps/desktop/src/main/agents/ingest-server.ts` | 监听 127.0.0.1 的端口段、配对码鉴权、限流、64KB 上限、逐条校验；只认协议，不认 Agent |
| `apps/desktop/src/main/agents/pairing.ts` | 配对码生成（24 字节）、常量时间比较、`userData/bridge.json`（0600）原子写、端口段选择 |
| `apps/desktop/src/main/agents/adapters/open-vetta.ts` | `AgentAdapter`：持 server 生命周期，事件 → `AgentEvent`；别名映射、证据截断 |
| `apps/desktop/test/open-vetta-ingest.test.mjs` | 鉴权 / 坏 JSON / 超限 / 限流 / 端口顺延 |
| `apps/desktop/test/open-vetta-adapter.test.mjs` | 别名映射、陈旧丢弃、别名会话、`isInterrupt` 路径 |
| `apps/desktop/test/open-vetta-pairing.test.mjs` | 码往返、常量时间比较、0600、换端口后旧码仍可用 |

### 6.2 改动

| 文件 | 改什么 | 风险 |
|---|---|---|
| `agents/index.ts` | 注册 `OpenVettaAdapter` | 无 |
| `agents/types.ts` | `AdapterRuntimeStatus.detail?: string`（泛化字段，不写死 open-vetta） | 低 |
| `shared/ipc.ts` | `AgentAdapterSummary.detail?`、`AgentPairing`、`DebugStatus.agentPairing?`、方法声明 | 契约文件，两端编译期报错 |
| `preload/debug.ts` | `getAgentPairing()`、`resetAgentPairing()`、`copyText()` | 白名单只加这三个 |
| `renderer/debug/views.ts` | 适配器行显示 `detail`；桥接区加"配对"卡（配对码、复制、重置、端口） | **改渲染层 → 跑 `audit:ui -- --strict`** |
| `main.ts` | 装配 adapter；`will-quit` 释放端口 | 确认端口释放 |

UI 复用现有 `card`/`settingRow`/`button`/`badge`，**不新增 CSS 类**，`audit:ui` 不用加白名单。

### 6.3 不碰

`packages/core/`（8 态与解析器已够）、`state-host.ts`、`machine.ts`、桌宠窗口、渲染层状态权属、open-vetta 的任何文件。

### 6.4 接口形状

```ts
export interface AdapterRuntimeStatus {
  // …现有字段
  detail?: string;        // "插件 v0.1.0 · 已连接 · 18731" / "等待连接（未配对？）"
}

export interface AgentPairing {
  adapterId: string;
  code: string;           // lw_xxx，32 字符
  ports: number[];        // [18731, …, 18740]
  boundPort: number | undefined;
}
```

### 6.5 验证

```bash
npm run build -w @desktop-pet/core
npm run typecheck && npm test
npm run audit:ui -- --strict
PET_USER_DATA=/tmp/lingwu-bridge npm run dev -- --panel   # 隔离验证
```

不装插件也能验灵坞侧：

```bash
curl -sS -X POST http://127.0.0.1:18731/v1/events \
  -H "authorization: Bearer $CODE" -H "content-type: application/json" \
  -d '{"schema":"lingwu-ingest/1","plugin":{"id":"lingwu-pet-bridge","version":"0.1.0"},"events":[{"session":"t1","label":"demo","state":"waiting","confidence":"observed","ts":0}]}'
```

---

## 七、安全与隐私

| 威胁 | 对策 |
|---|---|
| 本机其他进程伪造事件 | 配对码鉴权；失败不区分"错码/缺码" |
| 端口被别的程序抢占 | 插件按序探测 + 校验 token，抢到也收不到我们的数据 |
| 超大请求 | `Content-Length` + 累计字节双限 64KB |
| 协议注入 | `schema` 精确匹配；逐条 `parseAgentEvent`；8 态之外整条丢弃 |
| 配对码泄露 | 面板一键重置，旧码立即失效；文件 `0600` |
| 插件把对话内容带进来 | 协议里没有正文字段；`evidence.raw` 只收短摘要，灵坞再截 200 字符 |

数据最小化：只传状态、会话 id、cwd、项目名（basename）、工具名与一句摘要。**不传** prompt、模型输出、工具参数原文、环境变量。全部走 `127.0.0.1`，不出机器、不落盘、不写日志文件。

---

## 八、里程碑（3.5–4.5 人日）

| 阶段 | 内容 | 验收 |
|---|---|---|
| **M0**（0.5d） | hello 插件：注册 1 个钩子 + POST 一次 + 一个 workspace view | 四个未核定项有结论（见 §十一） |
| **M1**（1d） | 灵坞侧 ingest + pairing + adapter + 3 个测试 | `curl` 灌 `waiting`，宠物立即进"等人"且不衰减 |
| **M2**（1–2d） | 12 钩子映射 + 心跳 + 退避 + 状态页 | 真实回合：工具前 `thinking`、工具中 `working`、审批 `waiting`、结束 `done` |
| **M3**（1d） | 面板配对卡 + `detail` + 安装引导（可选 CLI 一键装） | 新用户两步配对；面板能区分已连接/未连接 |
| **M4**（不排期） | `ctx.conversation.abort()` 的"取消回合"按钮（需 `agent.session.write`） | 只在用户明确要求时做 |

M1 不依赖 open-vetta：`curl` 与单测就能把服务端全部覆盖。

---

## 九、验收（可测）

| # | 断言 | 怎么测 |
|---|---|---|
| 1 | 工具调用后 200ms 内 `working`，证据含工具名 | 真实回合 |
| 2 | `PermissionRequest` → `waiting`，90s 内盖不住 | 灌事件 |
| 3 | `turn-end=aborted` → `paused`，不是 `error` | 用户点停止 |
| 4 | 连续 20 次工具切换不闪，CPU < 1% | 资源监视器 |
| 5 | 杀掉 open-vetta → 90s `idle`、5min `offline` | 故障注入 |
| 6 | 端口 18731 被占 → 顺延，配对码不变仍可用 | 先占端口再启动 |
| 7 | 插件抛异常/断网，open-vetta 功能不受影响 | handler 注入 throw |
| 8 | 关掉适配器 → 端口释放，dsh 适配器不受影响 | `lsof -i :18731` |
| 9 | `typecheck && test && audit:ui --strict` 全绿 | CI |

第 7 条是形态 B 的生死线，比第 1 条更重要。

---

## 十、风险与对策

| 风险 | 概率 | 对策 |
|---|---|---|
| SDK 私有字段随版本变 | 中 | 只依赖 12 钩子 + 对话事件 + network 三个面；`hostApi` 随 hello 上报，坏了能定位 |
| 后台窗口定时器被节流 | 中 | 90s 阈值留 6 倍余量；状态由 IPC 事件驱动，心跳只保活 |
| 端口段被占满 | 低 | 10 个端口；全占则 `detail` 明确报"端口段不可用" |
| 用户只装插件不装灵坞 | 低 | 退避封顶 15s，静默，不打扰宿主 |
| 用户拒绝 workspace-view 权限 | 低 | 状态页是配对入口，缺权限时用 `ctx.ui.notify` 提示去授权 |
| 双宠同屏 | 高 | 状态页 + 灵坞说明各一句，不代改配置 |

---

## 十一、仍未核定（只剩四条）

1. `activate` 的时机：应用启动即激活，还是首个会话？多窗口是否重复激活（会重复注册钩子）。
2. 窗口隐藏/失焦时，钩子 dispatch 与 `setTimeout` 是否被节流。
3. Electron `net.fetch` 对 `127.0.0.1` 是否有额外限制（`security-probe` 的清单已把 `127.0.0.1`/`::1` 写进白名单，倾向"没有"，但未真机跑）。
4. 第三方插件使用 `agent.hooks.register` 是否还有额外开关/策略。

这四条全部有退路：1 用 `conversation-changed` 兜底、2 靠 90s 阈值、3 是硬失败（M0 第一件验）、4 退化为对话事件驱动。

---

## 十二、这次核定改了什么

| 位置 | v1 写法 | v2 修正 | 依据 |
|---|---|---|---|
| §4.2 | 连接串 `lingwu://<base64>` | **配对码 + 固定端口段** | 插件读不到家目录文件 |
| §4.2 | `~/.lingwu/bridge.json` 自动发现 | 删除；该文件只给灵坞自己诊断 | `filesystem-service.ts:114` |
| §5.1 | `apiVersion`、`permissions: ["network.request", …]` | `pluginApiVersion`、`network.fetch` 等真实名字 | `manifest.md`、`permissions.ts` |
| §5.1 | 普通 `lib/index.js` 入口 | Module Federation 入口 + `network.allowedHosts` | `manifest.md` |
| §5.2 | `PostToolUseFailure → error`（未提 isInterrupt） | `isInterrupt → paused`，其余降为 `working` | `agent.ts:284-293` |
| §5.2 | 只用钩子 | 钩子 + `turn-start`/`turn-end` 两个对话事件 | `conversation.ts:27-44` |
| §5.6 | "灵坞不参与安装" | 可选 `plugins.manage install-from-path`（带 sha256），仍由宿主确认 | `getting-started.md` §7 |
| §十一 | 六个待确认 | 四条 | 其余已由源码回答 |

同时修正 [openvetta-分析.md](openvetta-分析.md) 的一处：它写"插件把状态 POST 给我们的桌宠进程"，此前灵坞**没有**这个端点，本方案补上；`ctx.network.request` 还需 `network.allowedHosts` 声明，原文未提。

---

## 附：给实现者的最小清单

1. `ingest-server.ts`：`/v1/hello`、`/v1/events`、`/v1/selftest`；端口段、token、64KB、20/s。
2. `pairing.ts`：24 字节码、常量时间比较、`userData/bridge.json`（0600）。
3. `adapters/open-vetta.ts`：`probe()` 恒真（除非端口段全占）；`start()` 起 server；别名映射。
4. `index.ts` + `main.ts`：注册与释放。
5. 插件：12 钩子 + 2 对话事件 → `report()` → `flush()`；状态页粘贴配对码。
6. 面板：配对卡 + `detail` 一行。
7. 测试：鉴权、别名映射、端口顺延。
