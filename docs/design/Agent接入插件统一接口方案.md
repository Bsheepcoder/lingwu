# Agent 接入插件统一接口方案

> 2026-12-15 · 实施基线
> 目标：**每个 Agent 维护自己的连接插件，灵坞只提供统一接口；插件实现可以替换。**

## 一、结论

| 原则 | 落点 |
|---|---|
| 每个 Agent 维护自己的连接方式 | 适配器持有自己的 `pluginConnection`；连接协议、状态读取、安装/更新动作都由该 Agent 的插件实现负责 |
| 灵坞接口统一 | 所有插件都实现 `AgentConnectionPlugin`，面板统一消费 `AgentPluginView`，动作统一走 `agents:plugin-action` |
| 插件可更换 | 适配器构造参数和编排层都只依赖 `AgentConnectionPlugin` 接口；替换插件不改 AgentHost、IPC 或渲染层 |
| 不搞统一上报 | 观察者插件在连接时按需安装到灵坞本机；需要 Agent 侧配合的，由该 Agent 自己的桥接插件按各自协议上报 |
| 默认不安装 | 新用户安装记录为空；首次连接才调用插件 `prepare`、写入本机账本并启动适配器，卸载会先断开 |

当前是**进程内可替换实现 + 本机按需安装账本**：装配点在 `agents/index.ts` / `main.ts`，不运行时加载第三方 JS；`userData/agent-plugins/installed.json` 记录用户实际安装过的插件。后续若做插件市场或动态加载，只需在装配层新增加载器，统一接口、安装编排与面板保持不变。

## 二、统一接口

定义在 `apps/desktop/src/main/agents/types.ts`：

```ts
export interface AgentConnectionPlugin {
  readonly descriptor: AgentPluginDescriptor;
  inspect(runtime: AgentPluginRuntimeInfo):
    | Promise<AgentPluginInspection>
    | AgentPluginInspection;
  prepare?(): Promise<AgentCommandResult>;
  execute(
    action: AgentPluginActionId,
    payload?: AgentPluginActionPayload,
  ): Promise<AgentCommandResult>;
  uninstall?(): Promise<AgentCommandResult>;
}
```

- `descriptor`：插件类型（`observer` / `reporter`）、说明、观察位置或安装步骤、声明动作、动作文案、能力（`approvals` / `cancel-session`）。
- `inspect`：读取本插件状态；返回统一字段（状态文案、安装/连接态、版本、最新版本、可更新、待外部安装/重启、错误、审批、是否可终止会话）。插件内部自行决定读哪个文件、调哪个桥接或服务。
- `prepare`：首次连接时按需准备本机观察器；失败不写安装账本，也不改链接。open-vetta 是 `prompt` 模式，不调用 `prepare`，启用后只等待 Agent 侧安装并握手，通过 `copy-prompt` 单独提供安装提示词，不在灵坞本机下载或写入 `.vettapkg`。
- `execute`：执行该插件声明的增强动作（检查、下载/安装桥接、打开等）；`link` / `unlink` / `uninstall` 由安装生命周期总控处理，不进入插件通用动作分发。
- `uninstall`：卸载本机插件资源；总控会先断开并停止适配器，再删除安装账本。

编排层汇总为：

```ts
export interface AgentPluginDefinition {
  id: string;       // 稳定 Agent id，也是面板与 IPC 的 pluginId
  name: string;     // 展示名
  plugin: AgentConnectionPlugin;
}
```

每个适配器通过 `readonly pluginConnection: AgentConnectionPlugin` 暴露自己的唯一连接插件；`AgentHost.pluginDefinitions()` 只做汇总。

## 三、统一视图与动作路由

### 3.1 视图

`buildAgentPlugins({ agents, definitions })` 是**纯翻译层**：

1. 对每个定义调用 `plugin.inspect(runtime)`；
2. 合并安装账本、适配器可用性、链接态、连接态与该 Agent 的会话；
3. 输出 `AgentPluginView`。

`plugin-view.ts` 不出现任何具体 Agent 分支，也不直接读取 DSH / open-vetta 的专属状态字段。

### 3.2 动作

`dispatchAgentPluginAction(definitions, pluginId, action, payload)`：

1. 拒绝 `link` / `unlink`（由总控处理）；
2. 按 `pluginId` 找到对应 `AgentPluginDefinition`；
3. 校验动作已在 `descriptor.actions` 中声明；
4. 调用该插件的 `execute(action, payload)`，异常统一收敛成 `{ ok: false, message }`。

IPC `agents:plugin-action` 只调用这个分发器，主进程不再维护按 Agent id 写死的动作 handler 表。

## 四、内置 Agent 的连接归属

| Agent | 插件类型 | 连接实现 | 动作 | 状态/版本来源 |
|---|---|---|---|---|
| DeepSeek Harness | `observer` | `plugins/deepseek-harness.ts`：按需安装本机观察插件，只读 `~/.dsh/storages/session_projcache/sessions`，可选 `lingwu-plugin-dsh` 桥接增强 | `link` / `unlink` / `uninstall` / `check` / `install` / `open` / `cancel-session` | 本地 profile + `DshBridgeClient` 实时快照 |
| Codex | `observer` | `plugins/observer.ts`（默认）：按需安装本机观察插件，只读 `~/.codex/sessions/rollout-*.jsonl` | `link` / `unlink` / `uninstall` | 适配器文件观察状态 |
| open-vetta | `reporter` | `plugins/open-vetta.ts`：复制安装提示词，由 Agent 按仓库说明获取 `lingwu-plugin-vetta`、在 Vetta 宿主安装后主动上报 | `link` / `unlink` / `uninstall` / `check` / `copy-prompt` | 仅信插件握手返回的版本 + Release 清单 |

边界：

- 适配器只负责把 Agent 观测翻译成统一 `AgentEvent`；状态权属仍在 `AgentHost` / `StateHost`。
- 连接插件的状态、安装与动作都跟随该 Agent 自己的协议；不共享跨 Agent 的提示词、令牌或写入目录。
- `DebugStatus` 只暴露统一的 `agents.plugins`，不再携带 `agentPlugin` / `agentBridge` / `openVettaPlugin` 等单 Agent 专属字段。

## 五、替换插件

替换某个 Agent 的连接方式时，只做两件事之一：

1. 在 `src/main/agents/plugins/` 替换或新增该 Agent 的工厂实现；
2. 在 `createAgentHost({ plugins })` 按 Agent id 传入 `AgentConnectionPlugin`；直接构造适配器时也支持用 `plugin` 覆盖默认实现。

以下位置无需改动：

- `AgentHost` 的会话仲裁与生命周期；
- `plugin-view.ts` 的视图组装；
- `plugin-actions.ts` 的分发逻辑；
- `shared/ipc.ts`、`preload/debug.ts` 的白名单契约；
- 渲染层 Agent 接入列表与详情页。

单测覆盖：用自定义连接插件替换 Codex 的默认插件后，`AgentPluginView` 的说明、位置、状态、版本、动作文案以及 `dispatchAgentPluginAction` 的结果都会自动跟随。

## 六、验收

| # | 断言 | 测法 |
|---|---|---|
| 1 | 三个内置 Agent 各自声明唯一连接方式与动作 | `agent-plugins.test.mjs` |
| 2 | 视图与动作分发不出现具体 Agent 分支 | 代码检查 + 替换插件单测 |
| 3 | 总闸关闭不下发 `link` / `unlink`；桥接断开隐藏审批与终止能力 | `agent-plugins.test.mjs` |
| 4 | 未声明动作不执行、插件异常收敛为回执 | `plugin-actions.test.mjs` |
| 5 | 插件可仅替换实现而不改编排层、IPC、渲染层 | `agent-plugins.test.mjs` 替换插件用例 |
| 6 | 类型检查、全量单测、UI strict 审计通过 | `npm run typecheck && npm test && npm run audit:ui -- --strict` |
| 7 | 新用户默认无安装记录、无链接、适配器不运行；旧悬空链接启动时清理 | `plugin-store.test.mjs` / `plugin-lifecycle.test.mjs` / `agent-link.test.mjs` |
| 8 | 首次连接按 prepare → 安装账本 → 链接启动；失败不改账本/链接；卸载先断开再清理 | `plugin-lifecycle.test.mjs` |
