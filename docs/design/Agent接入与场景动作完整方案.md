# Agent 接入与场景动作完整方案

> v1.0 · 2026-12-15 · **实施基线**
> 合并并取代三份前序文档中可执行的部分：[open-vetta插件开发方案.md](open-vetta插件开发方案.md)、[状态流转与基础场景动作方案.md](状态流转与基础场景动作方案.md)、[方案审核-状态流转与open-vetta.md](方案审核-状态流转与open-vetta.md)。前序文档保留作背景与证据，**实施以本文为准**。
> 核对基线：本仓代码 + `openvetta/open-vetta@3a8af18`（2026-12-14）。
> 文中带 **【待验证】** 的项必须在 M0 真机门禁里得到结论，不能直接进入实现。

---

## 〇、结论摘要

1. **三层职责**：Adapter/插件只把 Agent 状态归一化成 8 态；`AgentHost` 只做会话仲裁；`StateHost` 负责状态机、场景选择与动作选择；渲染层只管交叉淡化。
2. **四个基础场景 `idle / working / resting / feedback` 是兼容层**，与 Vetta 的四个动作组一一对应。任何只有四个场景的包都能把八态演完（不空屏），不要求装插件或换 Agent。
3. **基础场景动作一对多**：一个基础场景目录可放任意多段动作；动作 `states` 标签把细状态（如 `thinking` / `working`）分到同一场景里的不同动作上。
4. **扩展场景必须显式 `binds`**：自定义场景写 `binds: ["error","waiting"]` 即参与映射并优先于基础场景；不写则保持“仅手动试播”。一个状态可被多个场景服务，一个场景也能绑多个状态。
5. **丝滑切换三层时序**：状态层 400ms 驻留 / 终态 3s；动作层 600ms 同场景切换窗口；帧层 120ms 双 video 交叉淡化。拖动、锁屏、休眠、窗口隐藏统一走暂停/延迟机制。
6. **无 Agent 时自己流转**：状态停在 `idle/offline` 时，`AutoDirector` 按 Vetta 同时段权重 + 每段时长轮换**基础场景**动作；Agent 一忙立即让位，干完后延迟 10s 恢复。
7. **open-vetta 插件是可选增强**：插件只报状态，不选动作；协议为 `lingwu-ingest/1`，配对码 + 固定端口段。`PermissionRequest` 等钩子是否对原生会话触发【待验证】，未验证前不对外宣称“精确 waiting”。
8. **先验证、再实现**：M0a 验证网络/权限/API 兼容，M0b 在真实原生会话采集钩子事件序列；任一硬门失败就降级为对话事件驱动方案，不硬上。

---

## 一、目标、范围与不做

### 1.1 目标

| # | 目标 | 验收口径 |
|---|---|---|
| G1 | DSH、open-vetta、面板调试、无 Agent 四条数据源都走同一套状态与动作规则 | 同一角色包在四个数据源下表现一致 |
| G2 | 只有四个基础场景的角色包八态都不空屏 | 面板状态树逐个点，每态有动作 |
| G3 | 扩展示例场景可以接入而不改 Agent、不改 core 状态机 | 新包写 `binds` 即生效，旧包无影响 |
| G4 | 高频状态切换不闪、不卡、不重播“完成” | 20 次工具切换无可见闪烁，CPU 低 |
| G5 | 不装任何插件、没有 Agent 时宠物仍然会动 | 默认 `autoPlay` 开启，5 分钟至少换 2 次 |
| G6 | open-vetta 接入后状态精度到 `observed`（在 M0 证实的前提下） | 工具前 thinking、工具中 working、审批 waiting、结束 done |

### 1.2 不做

- 不重写 core 的 8 态模型，不引入 Vetta 的 `waiting:Set` 并发叠层（改为插件/适配器补恢复事件 + 宿主焦点丢失复位）。
- 不做插件写回（审批 allow/deny、取消回合）为 v1 主线；`ctx.conversation.abort()` 的“取消”按钮放 M4，需额外 `agent.session.write`。
- 不要求用户修改 Vetta 配置来关闭它自带的桌宠；只在状态页与文档提示双宠问题。
- 不写/不改 open-vetta 的任何文件，不读取它的会话存储；唯一可选读取的是它自己暴露的 SDK 数据。
- 不修改角色包 `format` 版本；新增字段全部可选。

---

## 二、总体架构

```
Agent 侧（只报状态）                         灵坞主进程（唯一裁决）                         渲染层
┌─────────────────────────┐
│ DSH projcache / 桥插件   │──┐
│ open-vetta 桥接插件      │──┼─ AgentEvent(lingwu-agent/1, 8 态) ─► AgentHost ──► StateHost ──► pet 窗口
│ 面板调试/手动按钮        │──┘                                      │              │
└─────────────────────────┘                                  会话表 / 焦点      状态机 + 场景解析
                                                                                  + 动作选择
                                            AutoDirector（无 Agent 时）───────────┘
                                            只读状态，不写状态机；只改动作覆盖
```

### 2.1 三条硬边界

1. **Agent 侧不指定动作**：适配器与插件只产出 `AgentEvent`。场景、动作、过渡由 `StateHost` 与渲染层决定；角色包换素材不需要改 Agent 适配器。
2. **状态权属在主进程**：`StateHost` 是唯一状态写入口，渲染层只画 `set-state` 指令，不持有“当前状态”。
3. **open-vetta 插件只做“眼睛”**：插件跑在 renderer（Module Federation），够不到桌宠窗口；只能把归一化状态 POST 给灵坞，不能也不应该改 Vetta 自己的桌宠外观。

### 2.2 数据流

```
插件 / 适配器 ──► AgentHost.ingest ──► SessionStore ──► focus(cutoff)
                                                          │
                                                          ▼
                                         StateHost.apply(state) / 焦点丢失 reset
                                                          │
                              ┌───────────────────────────┴──────────────────────┐
                              ▼                                                  ▼
                    StateMachine（优先级/驻留/衰减）                    AutoDirector（仅 idle/offline）
                              │                                                  │
                              ▼                                                  ▼
                    resolve(state, pack, current) ──► set-state / auto 动作覆盖
                                                          │
                                                          ▼
                                          pet.ts 双 video 交叉淡化（120ms）
```

---

## 三、统一契约

### 3.1 八态与新的优先级

统一状态固定为 `offline idle thinking working waiting done paused error`。

```ts
export const STATE_PRIORITY = {
  waiting: 7,
  error: 6,
  working: 5,
  thinking: 4,
  done: 3,
  paused: 2,
  idle: 1,
  offline: 0,
} as const;
```

**本次改动**：`paused` 从 5 降到 2，使其与 Vetta 的 `waiting > error > working > thinking > success > paused > idle` 一致。只影响多会话并存时的焦点仲裁：用户中止的会话不应压住另一个正在干活的会话。`state-tree.ts` 的 `STATE_ORDER` 与相关断言同步改。

**保留**：本仓 `error` 也是终态、3s 后回 `idle`；Vetta 的 `error` 不会自动回 idle（`pet-session-presentation-controller.ts:202-213` 只为 success/paused 设了 terminalTimer）——这是我们主动保留的差异，不是“逐项一致”。

| 状态 | 优先级 | 终态 | 进入后的停留 | 说明 |
|---|---:|---|---|---|
| `waiting` | 7 | 否 | 不衰减 | 唯一需要人立刻行动的态；只能被新事件或焦点丢失复位解除 |
| `error` | 6 | 是 | 3s → idle | 回合级失败；单次工具失败不升级为 error |
| `working` | 5 | 否 | 400ms | 工具执行中 |
| `thinking` | 4 | 否 | 400ms | 模型推理中 |
| `done` | 3 | 是 | 3s → idle | 回合成功结束 |
| `paused` | 2 | 是 | 3s → idle | 用户主动中止 |
| `idle` | 1 | 否 | — | 待机 |
| `offline` | 0 | 否 | — | 无 Agent 活动；AutoDirector 可接管表现 |

时间参数不变：状态级最小驻留 **400ms**，终态窗口 **3000ms**，心跳 **90s → idle / 5min → offline**。`waiting` 永不衰减。

### 3.2 焦点丢失必须复位（修现有 bug）

现状问题：`AgentHost.emitFocus(undefined)` 只调用 `sink.setAgentActive(false)`，即关闭衰减；`waiting` 永不衰减，因此会话在 waiting 中消失后，宠物永远举手；`working` 在 sweep/tick 竞态下也可能卡住，且 AutoDirector 永远不会接管。

**修复契约**：

- `AgentSink` 增加 `resetAgent(): void`（或 `StateHost.resetAgent()`）。
- `StateHost.resetAgent()` 调用 `machine.reset("idle")`（在 `StateMachine` 新增强制复位方法，绕过驻留与 pending，记录一条 `agent-reset` 日志），然后 `recompute()`。
- `AgentHost` 在以下三条路径调用 `sink.resetAgent()`：
  1. 活跃窗口内无焦点（`emitFocus(undefined)` 且此前有 `focusKey`）；
  2. 停止/停用适配器导致该适配器会话被清空且焦点不在其他适配器；
  3. 关闭 Agent 总闸 `enabled=false`。
- `setAgentActive(false)` 仍保留，但不再单独承担复位职责；`resetAgent()` 内部可一并关闭衰减并让 AutoDirector 延迟恢复。
- 测试：waiting → 90s sweep 后变 idle；working → 焦点消失后不卡；关适配器后复位；重开 Agent 后焦点正常恢复。

### 3.3 状态机规则（保持既有，写清契约）

- 同态重复提交：只刷新心跳，不切换。
- 低优先级切换必须等当前状态驻留期满；高优先级可在驻留期内插队；`waiting` 插队会丢弃排队中的低优先级请求。
- 驻留期内只保留最新 pending。
- 终态在 3s 后由 tick 自动回 `idle`；`waiting`、`offline` 不衰减。
- 心跳由 Agent 事件与会话存活刷新；超过 90s 未刷新进 idle，超过 5min 进 offline。

### 3.4 `AgentEvent` 协议不变

沿用 `packages/core/src/agent.ts` 的 `lingwu-agent/1` 与 `parseAgentEvent`。插件 HTTP 上报进来后，先转成 `AgentEvent` 再喂 `ctx.emit`；core 不新增字段。事件包含：`schema, adapterId, agent{key,session,cwd,pid?,label?}, state, confidence, evidence?, ts, seq?`。

---

## 四、Agent 接入

### 4.1 DeepSeek Harness（已有，保持兼容）

- 主路径：`deepseek-harness` 适配器只读观察 `~/.dsh/storages/session_projcache/sessions/*.json`，推导出 `waiting/working/thinking/error/idle`。
- 可选增强：dsh 桥接插件（`lingwu-plugin-dsh`）通过本机桥接文件提供审批与会话过程；`DshBridgeClient` 仍为 poll 模式。
- 对场景动作的影响：**零改动**。DSH 只要能产出 8 态，就自动使用同一套基础场景与扩展场景解析；不要求 DSH 认识 `binds`/`states`。

### 4.2 open-vetta 桥接插件：`lingwu-pet-bridge`

#### 4.2.1 已由源码核定的 SDK 约束

| 事实 | 结论 |
|---|---|
| 12 个 Coding Agent 钩子存在（`plugin-sdk/src/agent.ts:215-228`） | 可注册；但**是否全部对原生会话触发【待验证】** |
| 钩子载荷有 `sessionId/cwd/model/tool/toolInput/toolResponse/error/isInterrupt/durationMs/lastAssistantMessage` | 足以做会话级归约 |
| 插件不能 `listen` 本机端口；只有 `ctx.network.request` | **灵坞当 server，插件 push** |
| `ctx.network.request` 需 `network.fetch` 权限 + `plugin.json` 的 `network.allowedHosts` | 必须声明 `["127.0.0.1"]` |
| `ctx.fs` 受项目根限制（`filesystem-service.ts:114-122`） | 不能读家目录配对文件 |
| `ctx.storage` 是 revision 对象存储（ADR-0107） | 可存配对码，不能当明文文件给宠物 tail |
| 插件入口是 Module Federation，不是普通 JS | `entry: dist/mf-manifest.json` + `moduleFederation` |
| 插件装在 `~/.vetta/plugins/<id>/versions/<version>/`，新版先 pending，reload 才生效 | 安装/升级由宿主管理 |
| 宿主插件 API 当前为 `2.20.0`，但插件读不到宿主版本（`PluginContext` 只有 `plugin.id/version`） | **`hello` 不要求插件填 hostApi**；宿主在响应里返回自己的版本 |

**结论**：不采用连接串、自动发现文件、文件桥；采用“配对码 + 固定端口段 18731–18740 + 灵坞 HTTP ingest”。

#### 4.2.2 插件清单

```jsonc
{
  "id": "lingwu-pet-bridge",
  "name": "灵坞桌宠桥接",
  "version": "0.1.0",
  "pluginApiVersion": "^2.0.0",
  "entry": "dist/mf-manifest.json",
  "moduleFederation": { "remoteName": "lingwu_pet_bridge", "expose": "./plugin" },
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
  "description": "把 open-vetta 的会话状态实时推给灵坞桌宠"
}
```

- 不声明 `secrets.*`（配对码不是密钥；如需更严可选加密存储，M4 再议）。
- `agent.hooks.register` 与 `agent.hookHandler.execute` 缺一不可；`scope_use` 必填且 fail-closed，要列全 7 个场景。
- 每个钩子注册绑定 `activate` 返回的 cleanup，热更新重叠激活不能重复注册。
- `pluginApiVersion` 用 `^2.0.0`（钩子/工作区视图在 2.0.0 引入）；宿主当前 2.20.0。

#### 4.2.3 钩子 → 8 态映射（可执行版）

先说明**验证门禁**：类型定义存在不等于运行时会 dispatch。M0b 必须记录每种事件在真实原生会话上是否到达；在结论出来前，`PermissionRequest` 只作为**候选来源**，不作为精确能力对外承诺。

| 来源 | 事件 | 状态 | 置信度 | 备注 |
|---|---|---|---|---|
| Hook | `SessionStart` | `idle` | observed | |
| Hook | `UserPromptSubmit` | `thinking` | observed | |
| Hook | `PreToolUse` | `working` | observed | 工具名进 `evidence`；**实际时机【待验证】** |
| Hook | `PostToolUse` | `thinking` | inferred | 工具返回后模型推理 |
| Hook | `PostToolUseFailure` | `isInterrupt ? paused : working` | observed | 单次失败不升 `error`，失败证据保留 |
| Hook | `PermissionRequest` | `waiting` | observed | **仅当 M0b 证实该事件到达时启用**；否则删除该行的精确声明 |
| Hook | `PreCompact` / `PostCompact` | `working` / `thinking` | observed | 触发与否【待验证】 |
| Hook | `SubagentStart` / `SubagentStop` | `working` / `thinking` | observed | 不改变主会话归属 |
| Hook | `Stop` | `done` | observed | `Stop` 载荷只有 `stopHookActive` / `lastAssistantMessage`，**没有失败字段**，不能据此判 error |
| Hook | `SessionEnd` | `offline` | observed | 尽力 flush 后停表 |
| Conversation | `turn-start` | `thinking` | inferred | 钩子没有“思考中”的补丁 |
| Conversation | `turn-end.stopReason` | `aborted → paused`；实测为错误值时 → `error`；其余 → `done` | observed | 类型是 `string`；错误值集合【待验证】，未知值按 `done`，不猜 |
| Conversation | `tool-call-end.isError` | `thinking` / `working` 兜底 | observed | 钩子漏事件时的兜底；具体顺序【待验证】 |

**两条恢复契约（针对审核 A1/A2）**：

1. **waiting 的退出不能依赖不存在的 `PermissionResolved`**。插件 reducer 在 `waiting` 状态下收到下列任一后续事件即退出等待并重算：
   `PreToolUse / PostToolUse / PostToolUseFailure / Stop / SessionEnd / turn-start / turn-end / tool-call-start / tool-call-end`。
   其中 `turn-start`/`tool-call-start` 等来自 `ctx.conversation.on`，M0b 需确认它们确实在审批前后触发。
2. **如果 M0b 证明 `PermissionRequest` 不触发**：插件不伪造 waiting，不把推断标成 observed；降级为纯对话事件映射（`turn-start` = thinking，`tool-call-start` = working，`tool-call-end` = thinking，`turn-end` = done/paused，`conversation-changed` 维持 idle）。此时产品口径改为“open-vetta 接入可精确到回合与工具，审批等待取决于宿主是否暴露”。若连对话事件也不可用，则本插件不发布，回退默认日志/进程观察路径。

**插件 reducer 的会话状态**：每个 `sessionId` 维护 `{ state, confidence, evidence, turnId, seq, pendingFailure, lastAborted, updatedAt }`；`SessionStart`/`turn-start` 清空上一回合失败与中止标记；`turn-end` 依据 `stopReason` 一次性决定 `error/paused/done`（`Stop` 钩子只作 `done` 的兜底，不携带失败语义）。不要在单条失败事件上猜回合终态。

**单次工具失败策略**：默认 `PostToolUseFailure`（非中断）仍是 `working` + 失败证据；仅回合级失败或 `Stop` 失败语义才 `error`。`failFastToError` 只作为调试开关，不默认启用。这与 Vetta 桌宠的 `tool.end.isError → error` 不同，属于有意选择，需在验收中覆盖一次失败工具不弹庆祝/出错动画。

#### 4.2.4 上报循环

```ts
let latest: Snap | null = null;
let timer: number | null = null;
let inflight = false;
let seq = 0;

function report(s: Snap) {                      // 钩子返回前只入队，绝不 await
  if (sameIgnoringTs(s, latest)) return;
  latest = s;
  if (timer == null) timer = setTimeout(flush, 120);
}

async function flush() {
  timer = null;
  const snap = latest;
  if (!snap) return;
  if (inflight) { timer = setTimeout(flush, 60); return; } // 不排队，只留最新
  inflight = true;
  try {
    const res = await ctx.network.request({
      url: `http://127.0.0.1:${currentPort}/v1/events`,
      method: "POST",
      timeoutMs: 1200,
      headers: { authorization: `Bearer ${pairingCode}` },
      body: { type: "json", value: { schema: "lingwu-ingest/1", plugin, events: [toEvent(snap, ++seq)] } },
      responseType: "json",
    });
    if (res.status === 401) markPortRejected(currentPort); // 继续扫描其余端口，不立即停止重试
  } catch {
    // 静默退避：1/2/5/15s，封顶 15s
  } finally {
    inflight = false;
    if (latest !== snap) timer = setTimeout(flush, 0);
  }
}
```

四条铁律：

1. **永不 `await` 网络**：钩子 handler 默认 3s 超时，一次 1.2s 请求就吃掉四成预算；`report()` 只入队。
2. **只留最新，不排队**：状态幂等，排队会让宠物滞后后跳变。
3. **终态不重发**：`done`/`error` 交给状态机 3s 回落；心跳只发当前非终态；`Stop` 后 4s 若没有新事件补一条 `idle`（不重复发 `done`）。
4. **永不向宿主抛错**：每个 handler 整体 `try/catch`；宿主虽然默认 fail-open，但抛错会在诊断里留噪音。

心跳与会话存活：

| 项 | 值 |
|---|---|
| 有心跳 | 仅存在活跃会话时每 **15s** 一次；内容为当前非终态 |
| 空闲 | 零定时器 |
| 失败退避 | 1/2/5/15s，封顶 15s |
| 端口扫描 | 启动与连续失败后按 18731→18740 顺序探测；**401 仅标记该端口不匹配，继续扫完** |
| 未配对判定 | 10 个端口全部无 200 后才置“未配对”并退避 |
| 401 处理 | 不立即停重试；仅当某端口 200 后记住它 |

#### 4.2.5 配对与存储

- **配对码**：`lw_` + 32 个 base64url 字符（24 字节随机），正则 `/^lw_[A-Za-z0-9_-]{32}$/`，共 35 字符。
- **端口**：固定段 `18731–18740`，双方硬编码；不在配对码里携带端口。
- **灵坞存储**：`userData/bridge.json`（`0600`，临时文件 + rename 原子写）；只给自己重启复用与诊断，插件不需要读。Windows 上 `chmod` 不保证等同 POSIX 0600，透明说明“依赖用户目录 ACL”，不把它描述成强制加密。
- **插件存储**：`ctx.storage` 中 `pairing.json`；首次安装后在 workspace view 中粘贴配对码。`storage.read/write` 缺权限时退化为每次输入。
- **重置配对码**：面板按钮生成新码，旧码立刻失效；插件下次上报收到 401 → 重新扫描端口 → 若全部失败进入未配对提示。
- **selftest**：`GET /v1/selftest` 返回 `{ schema, appVersion, protocolVersion, ports, lastEventAt }`；插件状态页显示“已连接灵坞 x · 端口 · 往返 ms”。

#### 4.2.6 状态页（唯一 UI）

注册一个 workspace view（`ui.slot.workspace-view`），四块内容：配对码输入与保存；连接状态；最近一条事件（状态 + 证据 + 时间）；重新探测端口。无权限或注册失败时，只用 `ctx.ui.notify` 提示用户去插件设置授权。没有这个页面，用户报“宠物不动”时无法区分未配对、灵坞没开、端口被占、钩子没触发四种原因。

#### 4.2.7 分发与安装

- 产物：`vettaPluginFederation({ package: true })` 生成 `.vettapkg`（`plugin.json` + `dist/`）；GitHub Releases 发布，tag `v<version>`，附 sha256。
- 安装：**用户在 Vetta 设置 → 插件选择本地 `.vettapkg` 安装并授权**；新版本先 pending，需 reload/重载才切换，配对码在 storage 中不丢，不用重配。
- 可选的 CLI 引导：文档给出 `vetta action run plugins.manage '{"operation":"install-from-path",...}'` 示例，但**灵坞应用不能直接调用 Vetta action**；若要一键装，必须另行声明“依赖本机 `vetta` CLI”并处理进程/权限失败，不在 v1 范围。
- 灵坞不写 `~/.vetta/plugins/`，避免绕过宿主的权限模型。

#### 4.2.8 协议 `lingwu-ingest/1`

端点：

| 端点 | 用途 | 鉴权 |
|---|---|---|
| `POST /v1/hello` | 插件 activate/重连握手：插件 id/version；**响应返回宿主 `appVersion` 与 `protocol`** | 配对码 |
| `POST /v1/events` | 状态上报，数组；逐条校验、整批容错 | 配对码 |
| `GET /v1/selftest` | 连接诊断 | 配对码 |

事件体字段与约束同 `AgentEvent` 映射：`session ≤200`、`state ∈ 8 态 + 别名`、`confidence ∈ 三档（缺省 observed）`、`evidence.raw ≤200`（灵坞再截一次）、`ts` epoch ms、`seq` 自增。`schema` 不匹配整批拒绝；单条坏事件丢弃并计入 `dropped`。响应：200 `{ok:true,dropped:n}`；401 配对码错；413 超 64KB；429 限流（20/s 突发 60）。

**别名表**：`waiting_input → waiting`、`success → done`、其余 8 态原样；未知状态整条丢弃。

#### 4.2.9 安全与隐私

- 监听 `127.0.0.1:18731-18740`，不监听 `0.0.0.0`；配对码比较使用常量时间；缺码与错码返回相同 401。
- 请求体积双限 64KB（`Content-Length` + 累计字节）；超限立即销毁连接。
- 插件上报不包含 prompt、模型输出、工具参数原文、环境变量密钥；`evidence.raw` 只允许工具名/一句摘要，灵坞再截 200 字符。
- 同用户恶意进程能读 `userData/bridge.json` 伪造状态，但上限只是“宠物乱动”；不触达文件、不触达 Agent。威胁模型要如实写入文档。
- 不落盘事件日志；诊断只在内存保留最近会话与最近事件。

---

## 五、角色包：基础场景、扩展场景与一对多动作

### 5.1 四个基础场景

| 包 key | 中文名 | core 组 | 主状态 | Vetta 组 |
|---|---|---|---|---|
| `idle` | 待机 | `idle` | idle | `idle` |
| `working` | 工作 | `work` | working | `working` |
| `resting` | 休息 | `rest` | paused | `resting` |
| `feedback` | 反馈 | `alert` | waiting | `feedback` |

四个基础场景目录名是兼容层的全部。缺少基础场景只告警不拒绝；自定义场景 key 原样保留。

### 5.2 状态 → 基础场景（新默认表）

```ts
DEFAULT_GROUP_MAPPING = {
  offline:  ["idle"],
  idle:     ["idle"],
  thinking: ["work", "idle"],     // 去掉旧的隐式 "think"
  working:  ["work", "idle"],
  waiting:  ["alert", "work", "idle"],
  done:     ["alert", "idle"],     // 改：先 feedback，再 idle
  paused:   ["rest", "idle"],
  error:    ["alert", "idle"],     // 改：先 feedback，再 idle
}
```

**去掉 `think / done / error` 三个隐式组名**：它们从未文档化，且与“自定义场景不会被状态机选中”的既有约定矛盾。名为这三个 key 的旧包导入后不再自动命中，保留手动试播；发布说明提示迁移到 `binds` 或动作 `states`。

### 5.3 扩展场景：显式 `binds`

任何非基础场景 key 都是扩展场景。写 `binds` 才参与状态映射：

```jsonc
"debugging": {
  "label_zh": "排查",
  "binds": ["error", "waiting"],
  "actions": [
    { "scene": "翻日志", "animation": "debugging/log.webm", "loop": true, "states": ["error"] },
    { "scene": "举手待命", "animation": "debugging/wait.webm", "loop": true, "states": ["waiting"] }
  ]
}
```

| 规则 | 说明 |
|---|---|
| `binds` 位置 | 场景对象顶层字段，仅扩展场景有效 |
| 取值 | 8 态名子集；未知值告警并过滤；过滤后为空 = 等同未写 |
| 基础场景写 `binds` | 告警并忽略；基础场景的状态范围由默认表决定 |
| key 冲突 | 扩展场景 key 不得等于基础场景 key 或 core 组名 `work/rest/alert`；校验器告警要求改名 |
| 无 `binds` | 可导入、场景页可见、面板可手动试播；不参与自动状态映射（旧行为） |
| 重复绑定 | 多个扩展场景绑定同一状态合法，合并候选池 |

### 5.4 一对多关系

| 方向 | 关系 | 表达方式 | 示例 |
|---|---|---|---|
| 场景 → 动作 | 一对多 | 场景 `actions[]` 多段 | `working` 放“敲键盘/伸懒腰/看窗外” |
| 状态 → 场景 | 一对多 | 扩展 `binds` 多状态；基础回落链 | `debugging` 同时服务 `error` 和 `waiting`；`waiting` 可同时被 `debugging` 与 `feedback` 服务 |
| 场景 → 状态 | 一对多 | 扩展 `binds: ["error","waiting"]` | 同目录下不同动作再按 `states` 细分 |
| 动作 → 状态 | 多对一/多对多 | 动作 `states` 限定可用状态 | `working` 的“思考”段 `["thinking"]`，“敲键盘”段 `["working"]` |

**基础场景动作一对多**是默认路径：`states.<base>.actions[]` 可任意多段；没写 `states` 的动作对“该基础场景负责的所有状态”都可用。扩展场景不是新状态机，只是新的场景目录绑定到同一 8 态，所以 Agent 适配器、open-vetta 插件完全不需要知道扩展场景存在。

### 5.5 动作字段

| 字段 | 类型 | 缺省 | 规则 |
|---|---|---|---|
| `states` | `string[]` | 不填 | 只列 8 态；未知值告警并过滤；**若声明后全部非法 → 动作不参与自动选择**（可手动试播），不把打错标签当通用动作 |
| `loop` | `boolean` | `true` | 见 5.7 |
| `autoDuration` | `[number, number]` | 按场景缺省 | 毫秒，`min <= max`；非法/缺省走场景默认 |

**有效状态集**：基础场景 = 默认映射表里落到该组的全部状态（如 `working` 负责 `thinking + working`）；扩展场景 = `binds`。动作 `states` 只能在该集合内再缩小，不能借标签把动作挂到场景未绑定的状态上。

**不新增 `weight`**：同标签下最多两三段，LRU 轮换足够；权重只会增加不可预测性。

### 5.6 选择算法（纯函数，放 core）

```
resolve(state, pack, current):
  1. 扩展池 E = 所有扩展场景中 binds 含 state 的动作，
                 且（动作未声明 states 或 states 含 state）
  2. E 非空 → pool = E
     否则沿 DEFAULT_GROUP_MAPPING[state] 找第一个存在可用动作的基础场景：
     可用 = 动作未声明 states 或 states 含 state
     pool = 该基础场景在 state 下的可用动作
  3. 没有 pool → 返回 undefined（保持首帧冻结，不弹错）
  4. current ∈ pool → 保留（幂等，心跳不换动作）
  5. 否则取 pool 中“最久没播过”的一段（LRU）
```

两条补充：

- **扩展优先、基础兜底**：扩展场景有可用动作时先选它；扩展动作被删或 `states` 不匹配当前状态时自动落回基础回落链。
- **`kept` 只在 pool 内**：旧的 `kept = candidates.find(a => a.id === actionId)` 只是在同一组内找当前动作；状态从 `thinking` 变 `working` 时，旧动作虽仍在 `working` 目录，但**不属于新 pool 就必须换掉**。实现必须按 `resolve` 重排，不能保留旧 `kept` 语义。

### 5.7 一次性动作

`loop: false` 只允许出现在 `states` 非空且全部属于 `{done, error}` 的动作上；其余情况校验器告警并强制循环。终态窗口只有 3s，播完停住没关系；非终态停住就是“宠物卡住”。作者须知：一次性动作请控制在 3 秒内，超出部分会被回 idle 截断。渲染层不需要新增 `ended` 逻辑。

### 5.8 降级矩阵

| 包的情况 | 结果 |
|---|---|
| 四基础场景齐全，每场景 ≥1 段 | 八态全部有动作；`done/error` 播反馈 |
| 扩展场景 `binds` 某状态且有可用动作 | 该状态走扩展场景；扩展失效自动落回基础 |
| 扩展场景没写 `binds` | 不参与自动映射；场景页可见、面板可手动试播 |
| 扩展场景写了 `binds`，动作 `states` 全不匹配当前状态 | 该扩展场景无候选，继续走基础回落链 |
| 两个扩展场景绑定同一状态 | 合并为一个 pool，保留当前或 LRU，不报错 |
| 缺 `feedback`，但扩展场景绑定 `waiting` | `waiting` 由扩展场景服务；仍保留缺基础场景告警 |
| 缺 `feedback` 且无扩展覆盖 | `waiting` 回落 `work`；`done/error` 回落 `idle` |
| 缺 `working` | `thinking/working` 回 `idle`（除非扩展绑定） |
| 缺 `resting` | `paused` 回 `idle`（除非扩展绑定） |
| 只有一个场景（idle） | 所有状态播 idle，不弹提示框 |
| 某场景所有动作都标了别的状态 | 该状态按 5.6 找 pool；无候选再按回落链，不强制“全场景通吃” |
| 扩展场景 key 与基础 key/core 组名重名 | 校验器告警要求改名，不参与自动映射 |

**四场景的语义限制（必须写进兼容说明）**：只有一个 `feedback` 动作的包，`waiting`、`done`、`error` 会播同一段。基础四场景只保证“不空屏”，不保证语义可区分；要区分请加动作 `states` 标签或至少给 `feedback` 多段动作。内置包升级示范应为 `feedback` 提供能区分 `waiting` 与 `done/error` 的动作；`error` 不应与 `done` 共用庆祝类动作，否则在文档中明确接受该视觉妥协。

### 5.9 规范与兼容

- `format` 仍是 `homeport-pack/2`；`binds`、`states`、`autoDuration` 都可选。旧应用忽略未知字段；旧包无新字段行为不变（由四基础场景保底）。
- 同步更新 `docs/spec/homeport-pack-2.md` 与 `.schema.json`（动作项 schema 目前靠 `additionalProperties: true` 碰巧放行，需补充显式定义）；校验器实际路径是 `apps/desktop/scripts/pack-validate.mjs`。
- 校验器新增：未知状态告警；扩展场景 key 重名告警；基础场景 `binds` 告警；`autoDuration` 区间校验；非终态 `loop:false` 告警；声明 `states` 全非法告警。

---

## 六、丝滑切换

### 6.1 三层时序

| 层 | 参数 | 值 | 位置 |
|---|---|---|---|
| 状态层 | 最小驻留 / 终态窗口 / 衰减 | 400ms / 3000ms / 90s→idle、5min→offline | `packages/core/src/state.ts` |
| 动作层 | 同场景换动作最小间隔 | **600ms（新增）** | 渲染层 `pet.ts` |
| 动作层 | 交叉淡化 | 120ms（已有） | 渲染层 `pet.ts` |
| 帧层 | 双 video 预载、从 0 播、不 seek | 已有 | 渲染层 `pet.ts` |

600ms 放渲染层：状态该变就变（面板如实显示），画面不必跟着 400ms 的工具交替闪。实现复用现有 `userHoldUntil` + `pendingAction` 机制：`crossfadeTo` 记 `switchHoldUntil = now + 600`，窗口内新动作存入 `pendingAction`，到点补播最新一个。

### 6.2 切换情形

| 情形 | 行为 |
|---|---|
| 同一动作重复下发 | 不动（已有） |
| 同场景、同标签、同动作 | 不动 |
| 同场景换动作（thinking ↔ working） | 等 600ms 窗口结束，120ms 淡化 |
| 跨场景（work → feedback） | 状态机驻留期满后，120ms 淡化 |
| `waiting` 插队 | 立即淡化（优先级 7，不等驻留） |
| 终态 → idle | 3s 后淡化 |
| 一次性动作播完 | 停在末帧，等终态窗口结束 |
| 拖动/点击中 | 渲染层记下最新动作，松手后补播（已有） |
| 窗口隐藏 → 显示 | 暂停解码，显示时从当前动作继续（已有） |
| 锁屏/休眠 | `powerMonitor` 暂停解码并暂停 AutoDirector；解锁/唤醒恢复并重新计时 |

### 6.3 反抖动三条

1. 状态机只保留最新 pending（已有）。
2. 动作层只保留最新 pending（600ms 窗口，新增）。
3. 同组不随机：`resolve` 的“保留当前 + LRU”，避免每 100ms 心跳换脸。

---

## 七、没有 Agent 时的默认流转（AutoDirector）

### 7.1 归属与边界

`AutoDirector` 是 `StateHost` 内的调度组件（或由 `StateHost` 独占的模块），**只改动作覆盖，不改 `StateMachine` 状态，不写状态日志，不调用手动 `playAction`**。`status()` 增加 `auto` 诊断块：`{ active, sceneKey, actionId, since }`。渲染层收到的 `set-state` 允许来自自动覆盖，但需带 `auto: true`（或独立字段）供面板区分手动试播与自动表演。

### 7.2 接管条件

```
当前状态 ∈ {idle, offline}
且 settings.autoPlay === true（默认开）
且 桌宠窗口可见、系统未锁屏/休眠
```

只看状态，不看“是否开过会话”：会话开着但一直待机，宠物照样该动；一旦出现 thinking/working/waiting/... 立刻停表。拖动期间不切换动作由渲染层既有 `userHoldUntil` 延迟保证，AutoDirector 无需感知拖动。手动试播动作会置 `manualHold` 直到下一次真实状态变化或角色切换。

### 7.3 时段权重（照 Vetta）

| 时段 | 权重 |
|---|---|
| 深夜 0–7 | resting 4 · idle 1 |
| 工作 9–18 | working 4 · resting 2 · idle 1 · feedback 1 |
| 傍晚 18–23 | resting 3 · idle 2 · feedback 1 · working 1 |
| 夜间 23–24 / 7–9 | resting 4 · idle 1 · feedback 1 |

先按权重抽**四个基础场景**之一，再从中挑一段可循环动作。**扩展场景不参与自动轮换**；无 Agent 时即使状态是 idle，自动表演也不借用扩展场景。标了终态标签的一次性动作不参与自动流转。

### 7.4 每段停留时长（缺省）

| 场景 | 缺省区间 | 来源（Vetta 实测值） |
|---|---|---|
| idle | 30–70s | 转呼啦圈 35–70 / 跳绳 30–60 |
| working | 90–180s | 敲键盘 |
| resting | 60–180s | 喝茶 60–120 / 听音乐 80–160（睡觉可到 300） |
| feedback | 20–60s | 举手 35–70 / 再见 20–40 |

动作自带 `autoDuration` 用它，否则用场景缺省。时间到 → 换下一段 → 循环；同一轮不连播同一段，一轮结束重新抽。选中场景在当前包中没有可循环动作时按权重表跳过它重新抽；全部为空则停表。

### 7.5 与 Agent 的让位

| 事件 | AutoDirector |
|---|---|
| 状态离开 `idle/offline`（Agent 忙） | 立即停表，清除自动动作覆盖 |
| 状态回到 `idle/offline` | 延迟 **10s** 恢复（刚干完活不立刻跳舞） |
| 手动试播 | `manualHold`，状态变化/换角色后解除 |
| 换角色 | 清空计时器和 LRU，重新开始 |
| 锁屏 / 休眠 | 暂停；解锁 / 唤醒重新计时（不补播期间动作） |
| 窗口隐藏 | 暂停；显示后恢复 |
| 系统时间跳变 | 按 `now` 重算剩余时间，不累积 |
| 看门狗 | 所有计时器可注入时钟，纯调度逻辑可单测 |

### 7.6 设置与面板

`PanelSettings.autoPlay?: boolean`（默认 `true`）；设置页加“自动换动作”开关；`HostStatus` 增加 `auto` 诊断块。场景动作页对每个场景显示：是否基础/扩展、`binds`、动作 `states` 标签、`autoDuration`，以及“仅手动”标记。

---

## 八、改动清单

### 8.1 `packages/core`

| 文件 | 改动 |
|---|---|
| `state.ts` | 新 `STATE_PRIORITY`；`TERMINAL_STATES`/`dwellFor` 保持；导出 `STATE_ORDER` 或由 state-tree 同步 |
| `mapping.ts` | 去隐式组，`done/error → alert`，`thinking → work` |
| `scenes.ts` | 表加 Vetta 组名；增加扩展场景 `binds` 类型与校验基础（可选） |
| 新增 `actions.ts` | 纯函数 `resolve(state, pack, current)`、`pickPool`、类型 `ActionCandidate`；可脱离 Electron 单测 |
| 新增 `state-machine.reset(state)` | 强制复位（绕过驻留/pending，清 pending，记录 transition reason `agent-reset`） |

对应测试（必须写进实施单）：`packages/core/test/mapping.test.mjs` 更新 `thinking→work`、`error→idle` 断言；新增 `actions.test.mjs`；`machine.test.mjs` 加 reset。

### 8.2 `apps/desktop` 主进程

| 文件 | 改动 |
|---|---|
| `main/character-store.ts` | 解析扩展场景 `binds`、动作 `states`/`autoDuration`/`loop`；写入 `SceneView`/`ActionView`；非法值告警不拒绝 |
| `main/state-host.ts` | 用 `resolve` 替换随机 `pickCandidate`；只在当前动作属于新 pool 时保留；新增 `resetAgent()`；接入 `AutoDirector` 与 `auto` 状态 |
| 新增 `main/auto-director.ts` | 时段权重、时长、LRU、让位、锁屏/隐藏暂停；注入时钟 |
| `main/main.ts` | 装配 AutoDirector；`powerMonitor` 锁屏/休眠；`will-quit` 释放 ingest 端口 |
| `main/agents/ingest-server.ts`（新） | 127.0.0.1 端口段、鉴权、限流、64KB、逐条校验、`/hello` `/events` `/selftest`；只认协议不认 Agent |
| `main/agents/pairing.ts`（新） | 24 字节配对码、常量时间比较、`userData/bridge.json`（0600/ACL 说明）、端口选择 |
| `main/agents/adapters/open-vetta.ts`（新） | `AgentAdapter`：持 server 生命周期、事件 → `parseAgentEvent` → `ctx.emit`、别名映射、证据截断 |
| `main/agents/agent-host.ts` | 焦点丢失/停用/总闸关闭时 `sink.resetAgent()`；新增 `AgentSink.resetAgent` |
| `main/agents/index.ts` | 注册 `OpenVettaAdapter` |
| `main/settings.ts` | `autoPlay` 默认 true，只认布尔 |
| `shared/ipc.ts` | `SceneView.binds?`、`ActionView.states?/autoDuration?`、`AgentAdapterSummary.detail?`、`AgentPairing`、`DebugStatus.agentPairing?`、`PanelSettings.autoPlay?`、`HostStatus.auto?`、`DebugBridge` 新方法 |
| `preload/debug.ts` | `getAgentPairing` / `resetAgentPairing` / 复制配对码（白名单只加需要的） |

对应测试：`apps/desktop/test/open-vetta-ingest.test.mjs`、`open-vetta-adapter.test.mjs`、`open-vetta-pairing.test.mjs`、`auto-director.test.mjs`、`state-host-reset.test.mjs`；更新 `state-tree.test.mjs`（`done→feedback` 与 `covered` 断言）。

### 8.3 渲染层与面板

| 文件 | 改动 |
|---|---|
| `renderer/pet/pet.ts` | 600ms `switchHoldUntil` 窗口（复用 `pendingAction`）；`auto` 指令识别；锁屏 playback 已有接口 |
| `renderer/debug/views.ts` | 场景页显示 `binds`/`states`/自动时长/仅手动标记；自动开关；Agent 接入页配对卡和适配器 `detail` |
| `shared/state-tree.ts` | `STATE_ORDER` 跟随新优先级；标注命中来源（扩展/基础）与自动覆盖 |

`views.ts` 改动后必须跑 `npm run audit:ui -- --strict`。

### 8.4 插件仓库与规范

- 独立插件仓库 `lingwu-pet-bridge`：`plugin.json`、`src/`、`dist/`、`README.md`；构建 `vettaPluginFederation({ package: true })`。
- `docs/spec/homeport-pack-2.md` + `.schema.json`：`binds`/`states`/`autoDuration`/`loop` 规则、四个基础场景与 Vetta 组对应、保留 key。
- `apps/desktop/scripts/pack-validate.mjs`：上述校验告警。
- 内置包 `apps/desktop/resources/characters/dafiyu/states.json`：补四段动作的 `states` 与 `autoDuration`，行为不变；可加一个 `binds` 示例扩展场景。

### 8.5 接口形状（示意）

```ts
// core/actions.ts
export interface ActionCandidate {
  id: string;               // ActionView.id
  sceneKey: string;         // 场景 key（基础或扩展）
  effectStates: readonly UnifiedState[] | undefined; // 动作 states
}
export interface SceneBinding {
  key: string;
  kind: "base" | "extended";
  binds: readonly UnifiedState[]; // 基础由默认表推导；扩展由场景 binds 给出
}
export function resolveAction(
  state: UnifiedState,
  scenes: readonly SceneBinding[],
  actions: readonly ActionCandidate[],
  currentId: string | undefined,
  lru: readonly string[],
): ActionCandidate | undefined;

// main/agents/types.ts
export interface AdapterRuntimeStatus {
  // ...现有字段
  detail?: string; // 泛化字段："插件 v0.1.0 · 已连接 · 18731" / "等待连接"
}

// shared/ipc.ts
export interface AgentPairing {
  adapterId: string;
  code: string; // /^lw_[A-Za-z0-9_-]{32}$/
  ports: number[];
  boundPort?: number;
}
export interface AutoStatus {
  active: boolean;
  sceneKey?: string;
  actionId?: string;
  since?: number;
}
```

### 8.6 根脚本验证

```bash
npm run build -w @desktop-pet/core        # 干净树先建 core
npm run typecheck && npm test
npm run audit:ui -- --strict              # 改 views.ts 后
PET_USER_DATA=/tmp/lingwu-bridge npm run dev -- --panel   # 隔离验证
```

不装插件也可以 `curl` 验证灵坞侧：

```bash
curl -sS -X POST http://127.0.0.1:18731/v1/events \
  -H "authorization: Bearer $CODE" -H "content-type: application/json" \
  -d '{"schema":"lingwu-ingest/1","plugin":{"id":"lingwu-pet-bridge","version":"0.1.0"},"events":[{"session":"t1","label":"demo","state":"waiting","confidence":"observed","ts":0}]}'
```

---

## 九、实施阶段与 M0 门禁

### 阶段 0：M0 验证（1 天，必须先做）

**M0a · 基础设施门禁（0.5 天）**

写最小插件：注册一个钩子 + 一个 workspace view + `ctx.network.request` 到 `127.0.0.1`。回答：

1. `pluginApiVersion: ^2.0.0` 能否在宿主 2.20.0 上安装并激活；
2. `network.allowedHosts` 写 `127.0.0.1` 后 POST 是否成功，能否带 Authorization header，`timeoutMs` 是否生效；
3. 第三方插件 `agent.hooks.register`/`agent.hookHandler.execute` 是否有额外授权步骤；
4. `ctx.storage` 能否保存并读回 `pairing.json`；
5. `ctx.ui.registerWorkspaceView` 是否正常显示；
6. **硬失败**：本机请求不可用 → 方案改为“插件无法直连灵坞”的备选（若 `ctx.fs` 也不可用则本插件不成立，不进入后续阶段）。

**M0b · 真实事件序列门禁（0.5 天）**

在真实安装版 Vetta 上，用原生普通会话跑一轮真实需求，记录所有到达的钩子与 `ctx.conversation.on` 事件及顺序，特别验证：

| # | 问题 | 失败后果 |
|---|---|---|
| 1 | 12 个钩子中哪些对原生会话真的 dispatch，特别 `PermissionRequest`、`PreCompact`、`SubagentStart/Stop` | 未触发的从映射表删除；`waiting` 降级为推断或不出 |
| 2 | `PermissionRequest` 与 `PreToolUse` 的先后；允许/拒绝/取消后到达什么事件 | 若允许后无事件，waiting 恢复策略改为 conversation 事件，否则不得启用 waiting |
| 3 | `turn-end.stopReason` 的实际取值集合 | 未知值按 `done`，`aborted` 才 `paused` |
| 4 | `tool-call-start/end`、`turn-start` 是否在审批/工具前后稳定触发 | 决定降级路径是否可行 |
| 5 | 插件 activate 时机、是否多窗口重复激活 | 重复激活需按 session/activation 去重 |

产出：`事件实际触发表`。**M0b 未完成前，不进入 M1，也不对外承诺“精确 waiting”。**

### 阶段 1：core 与角色包规范（1.5 天）

- 改 `state.ts` 优先级、`mapping.ts`、`state-machine.reset`、`actions.ts resolve`；
- 改 schema/校验器、补内置包示例、更新旧测试断言；
- 验收：core 单测、pack-validate 全绿；四场景包八态不空屏；扩展场景单测通过。

### 阶段 2：StateHost、AutoDirector、渲染层（1.5 天）

- `StateHost` 用 `resolve`；接入 AutoDirector；修焦点丢失复位；锁屏/休眠；
- `pet.ts` 600ms 窗口与 auto 指令；`views.ts` 场景页/设置页；`state-tree`；
- 验收：无 Agent 5 分钟轮换、拖动延迟、锁屏暂停、四场景显隐、扩展场景绑定。

### 阶段 3：灵坞 ingest、配对、适配器（1 天）

- `ingest-server` + `pairing` + `open-vetta adapter` + 三个测试；
- 验收：`curl` 灌 waiting、401/413/429/坏 JSON、端口占用顺延、两实例探测、关适配器释放端口。

### 阶段 4：插件与联调（1.5–2 天）

- 插件 12 钩子 + 对话事件 + reducer + 心跳/退避/端口扫描 + 状态页；
- 打包 `.vettapkg`、README、双宠提示；与 M0b 实际事件表对齐（触发了什么映射什么）；
- 验收：真实回合 thinking→working→waiting→done→idle；允许/拒绝/取消不卡 waiting；插件抛错/断网不影响 Vetta；安装后权限页可见。

**总计约 6.5–7.5 人日**（M0 1d + 1.5d + 1.5d + 1d + 1.5–2d）；M4 写回（`ctx.conversation.abort()` 的取消按钮，需要 `agent.session.write`）不排期。比旧估算增加的部分就是 M0 门禁、焦点复位、AutoDirector 与扩展场景设计，不是可砍项。

---

## 十、验收矩阵

### 10.1 状态与场景动作

| # | 断言 | 测法 |
|---|---|---|
| 1 | 四场景齐全包，八态逐个点每个都有动作 | 面板状态树 |
| 2 | `done`/`error` 首落 `feedback`，3s 回 idle | 点按钮看画面 |
| 3 | 只有四基础场景的旧包行为不变（无 `binds` 扩展不参与） | 旧包 + 状态树 |
| 4 | 扩展场景 `debugging` 绑 `error/waiting`，两状态播它，其余走基础 | 灌状态 |
| 5 | 扩展场景 `states` 全不匹配 → 自动落回基础，不空屏 | 改包重导 |
| 6 | 两个扩展场景绑同一状态 → 都能进入候选，LRU 不报错 | 单测 |
| 7 | 同场景 thinking/working 切换，旧动作不在新 pool 必须换 | 单测 `resolve` |
| 8 | 无 Agent 5 分钟至少换 2 次，连播不重复，且仅基础场景 | 观察 + `auto` 诊断块 |
| 9 | 锁屏 30s 暂停解码，解锁从同一动作继续 | 真机 |
| 10 | 拖动期间不换动作，松手补播最新 | 真机 |
| 11 | 删掉 `feedback` 无扩展覆盖，`waiting` 回落 `work` | 改包重导 |
| 12 | 4 场景单 feedback 包，waiting/done/error 播同一段时文档说明 | 手工核对 |

### 10.2 Agent 与插件

| # | 断言 | 测法 |
|---|---|---|
| 13 | 真实回合：工具前 thinking、工具中 working、审批 waiting、结束 done | 真机 + M0b 表 |
| 14 | 审批允许/拒绝/取消三路径都不卡 waiting | 真机各一次 |
| 15 | 单次工具失败不升 error；回合失败才 error | 注入失败 |
| 16 | 焦点丢失/停用适配器/关 Agent 总闸 → 状态回 idle（不卡 waiting） | 单测 + 真机 |
| 17 | 杀掉 open-vetta 90s→idle、5min→offline | 故障注入 |
| 18 | 两实例/端口被占：401 继续扫端口，配对码不变可用 | 先占端口 + 双实例 |
| 19 | 插件抛异常/断网，Vetta 功能不受影响 | handler 注入 throw |
| 20 | 关闭适配器，ingest 端口释放，DSH 适配器不受影响 | `lsof -i :18731` |
| 21 | 安全：坏 JSON/超限/限流/缺码/错码全部拒绝且不崩 | 单测 + curl |
| 22 | `typecheck && test && audit:ui --strict` 全绿 | CI |

### 10.3 降级门禁

| 条件 | 结果 |
|---|---|
| M0a 网络硬失败 | 停止插件链路，回到日志/进程观察路径，记录原因 |
| M0b `PermissionRequest` 不触发 | 删除精确 waiting 承诺；插件只用实际触发事件，waiting 标 inferred 或不做 |
| M0b 对话事件也不可用 | 本插件不发布；已做的灵坞 ingest 可留给 future adapter，但默认路径不受影响 |

---

## 十一、风险与未决

| 风险 | 影响 | 对策 |
|---|---|---|
| `PermissionRequest`/压缩/子代理钩子不触发（审核阻断） | 精确 waiting/上下文丢失 | M0b 实机事件表；未证实即降级，不写进卖点 |
| 审批恢复没有直接事件 | 卡 waiting | 恢复集合 + conversation 事件兜底；90s 心跳/焦点复位兜底；三路径验收 |
| 焦点丢失后状态卡死（现有 bug） | 永久举手 | `resetAgent()` 三条路径 + 测试，阶段 2 前置 |
| 401 即停导致多实例找不到端口 | 连不上 | 扫完端口段再判未配对；单测两实例 |
| 旧 `kept` 逻辑让 `states` 标签失效 | thinking/working 不分 | `resolve` pool 语义；单测当前动作不在新 pool 必换 |
| 四场景无标签误差 | error 播庆祝动作 | 文档声明 + 内置包示例分段；不承诺无语义区分 |
| 扩展场景 key/绑定写错 | 不生效或误抢基础 | 校验器告警；仅显式 `binds` 且动作匹配才生效 |
| 配对文件权限在 Windows 非 0600 | 披露不实 | 文档按用户目录 ACL 表述；本机 127.0.0.1 + 随机码为主防线 |
| 插件无法读宿主版本 | hello 缺字段 | 宿主响应返回版本；插件不填 hostApi |
| 无 Agent 自动流转与 Agent 状态打架 | 画面错乱 | AutoDirector 只在状态 idle/offline 触发；状态变化立即停表；手动试播 manualHold |
| 无 Agent 轮换只选基础场景 | 扩展场景想参与自动 | v1 明确不参与；M4 再议单独开关 |

**开工前必须满足的通过条件**：

1. M0a 六项全部有结论（硬失败项不存在）；
2. M0b 产出真实事件表，并据此锁定插件映射表与降级路径；
3. 本文档、规范 schema、旧测试断言（`mapping.test.mjs`、`state-tree.test.mjs`）同步更新；
4. 焦点复位、401 扫描、`resolve` pool、AutoDirector 归属在实现单中各有测试名，不是口头约定。

---

## 十二、附录

### A. 内置包四段示例（仅标状态，不改变行为）

```jsonc
"idle": {
  "actions": [
    { "scene": "东张西望", "animation": "idle/act_7edad.webm", "loop": true,
      "states": ["idle", "offline"], "autoDuration": [35000, 70000] }
  ]
},
"working": {
  "actions": [
    { "scene": "放大镜", "animation": "working/act_56da.webm", "loop": true,
      "states": ["thinking", "working"], "autoDuration": [90000, 180000] }
  ]
},
"resting": {
  "actions": [
    { "scene": "抱腿坐着打盹", "animation": "resting/act_8b21.webm", "loop": true,
      "states": ["paused"], "autoDuration": [60000, 120000] }
  ]
},
"feedback": {
  "actions": [
    { "scene": "跳跳举手", "animation": "feedback/act_6174.webm", "loop": true,
      "states": ["waiting", "done", "error"], "autoDuration": [20000, 40000] }
  ]
}
```

示例包仍只有四段动作；要区分 `error` 与 `done`，在 `feedback` 增加新视频并分别标 `states` 即可，不改代码。

### B. 事件协议示例

```json
POST /v1/events
{
  "schema": "lingwu-ingest/1",
  "plugin": { "id": "lingwu-pet-bridge", "version": "0.1.0" },
  "events": [{
    "session": "3f2a…",
    "cwd": "/Users/me/demo",
    "label": "demo",
    "state": "working",
    "confidence": "observed",
    "evidence": { "kind": "tool", "raw": "edit · src/app.ts", "src": "open-vetta" },
    "ts": 1765800000000,
    "seq": 42
  }]
}
```

`POST /v1/hello` 响应示例：

```json
{ "ok": true, "appVersion": "0.1.3", "protocol": "lingwu-ingest/1", "ports": [18731, 18732] }
```

### C. 关键源码参照

- open-vetta：`packages/plugins/plugin-sdk/src/agent.ts:215-318`（12 钩子）、`context.ts:38-92`（插件上下文无 hostApi）、`network.ts:34-42`、`manifest-schema.ts`/`manifest.md`；`apps/desktop/src/main/filesystem/filesystem-service.ts:114-122`（fs 根限制）；`apps/desktop/src/main/plugins/plugin-network-service.ts:60-74`（allowedHosts）；`docs/adr/0107-plugin-private-storage-is-transactional-files.md`；`apps/desktop/src/main/pet/pet-session-presentation-controller.ts`（Vetta 展示控制器）；`docs/agent/coding-agent/05-greenfield-rewrite/08-implementation-log/68-session-local-ecosystem-hook-runtime.md:204-210`（未迁移事件）。
- 本仓：`apps/desktop/src/main/agents/agent-host.ts:219-228`、`apps/desktop/src/main/state-host.ts:100-102, 246-268`、`packages/core/src/machine.ts:121`、`packages/core/test/mapping.test.mjs`、`apps/desktop/test/state-tree.test.mjs`。
