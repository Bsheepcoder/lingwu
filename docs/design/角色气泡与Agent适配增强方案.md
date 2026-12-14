# 角色气泡与 Agent 适配增强方案

> v1.0 · 2026-12-15 · 状态：已实施（随 v0.3.1 发布）
> 前置：[Agent插件与角色创作完整方案.md](Agent插件与角色创作完整方案.md)、[状态流转与基础场景动作方案.md](状态流转与基础场景动作方案.md)

## 一、目标

让桌宠不只“换动作”，还能**用人话说明当前 Agent 在做什么、卡在哪里**。不改状态机 8 态与场景/动作规则，只在表现层增加轻量的会话气泡与系统提示。

## 二、设计原则

1. **一个焦点**：同一时刻只跟当前上屏焦点会话（`AgentHost.focusKey`）显示一条气泡，多会话不刷屏。
2. **规则在纯函数**：`buildAgentBubble(state, focus)` 放 `shared/bubble.ts`，状态 → 标题/语气/停留时长的映射可独立单测。
3. **上下文来自 Agent 事件**：`AgentHost` 把焦点会话的 `label/cwd/evidence/confidence/adapterName` 传给 `StateHost`；适配器不直接画 UI。
4. **安静**：气泡 `pointer-events: none`，不挡拖动/右键；悬停菜单打开时让位；自动隐藏，`waiting` 等需要人处理的态常驻到状态变化。
5. **双端同源**：桌宠窗口与面板舞台都渲染同一个 `PetBubble` 数据；配色走亮暗主题。

## 三、气泡规则

| 状态 | 标题 | 语气 | 停留 |
|---|---|---|---|
| `waiting` | 需要你确认 | warning | 常驻（直到状态变化/焦点丢失） |
| `error` | 出错了 | danger | 5s |
| `working` | 正在干活 | accent | 3.2s |
| `thinking` | 思考中 | accent | 2.6s |
| `done` | 完成了 | accent | 3.4s |
| `paused` | 已暂停 | default | 3.6s |
| `idle` | 待机中 | default | 2.2s |
| `offline` / 无焦点 | 不显示 | — | — |

详情行 = `项目名（label 或 cwd basename）· 证据（evidence）`；没有 label 时用 cwd 目录名；证据截断 48 字符，项目截断 24 字符。气泡 `id` 由 `adapter:session:state:detail:persistent` 组成，主进程按 id 去重，重复事件不重复下发。

## 四、链路

```
适配器事件 → AgentHost.emitFocus(rec) ──► StateHost.apply(state, source, focus)
                                               │  buildAgentBubble(state, focus)
                                               ▼  events.onBubble(bubble)
                                         main.ts ──► pet.send({type:"set-bubble", bubble})
                                               │        └─► 系统通知（仅 waiting/error，按 key 去重）
                                               └─► 面板 status.bubble → 舞台气泡（自动隐藏）
```

- `AgentSink.apply` 新增第三个参数 `focus?: AgentFocusView`。
- `StateHost` 保存最近焦点上下文；`apply` 每次（包括同态证据变化）重新计算气泡并去重；非 Agent 来源（面板调试/手动）清空。
- 焦点丢失/适配器停用/关闭总闸 → `resetAgent()` 清空焦点与气泡。
- 终态回落/心跳衰减在 `tick` 里转换后也会重算气泡（到 idle 显示“待机中”或清空）。
- 重载桌宠页面时 `reapplyPetState` 会补发当前气泡。

## 五、界面

- **桌宠窗口**：`#pet-bubble` 固定在角色上方透明留白内（顶部 5px，居中，最大宽度占窗口），不改变窗口尺寸/命中框；`data-tone` 控制圆点与边框；`body.ring-open` 时淡出；亮色主题换底色与文字。
- **面板舞台**：`#stage-bubble` 叠加在 `.stage-art` 顶部，和时间线一致；自动隐藏时长与桌宠一致；切换角色/视图仍在。
- **系统提示**：仅会话进入 `waiting` 或 `error` 时发一条原生通知（同一 key 不重复），不会为 `working/thinking` 打扰用户。
- **Agent 接入页**：会话行继续显示 `state/confidence` 徽标与 `evidence`；单选链接卡与插件卡保留。

## 六、验收

| # | 断言 | 测法 |
|---|---|---|
| 1 | `waiting` 焦点显示“需要你确认 + 项目 · 证据”，且不自动消失 | 真机/单测 |
| 2 | `working` 证据变化时气泡内容更新；相同事件不重复刷新 | `bubble.test.mjs` |
| 3 | 手动面板调试/切换角色后气泡清空 | `bubble.test.mjs` |
| 4 | 悬停菜单打开时气泡淡出，菜单收起恢复 | 真机 |
| 5 | 桌宠窗口尺寸、拖动、命中框不变 | `smoke` + 手动 |
| 6 | 面板舞台与桌宠显示同一气泡；`waiting/error` 触发一次系统通知 | 真机 |
| 7 | `typecheck && test && audit:ui --strict` 全绿 | CI |

## 七、不做

- 不做多会话气泡堆叠/列表（保持单一焦点，列表在「Agent 接入」页）。
- 不做气泡点击交互（避免抢占桌宠点击/拖动/右键手势）。
- 不把气泡文案写进角色包（属于表现层，不属于素材）。
