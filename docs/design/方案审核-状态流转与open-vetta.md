# 方案审核：open-vetta 插件 + 状态流转 / 基础场景动作

> 2026-12-15 · 审核对象：[open-vetta插件开发方案.md](open-vetta插件开发方案.md)、[状态流转与基础场景动作方案.md](状态流转与基础场景动作方案.md)
> 核对基线：open-vetta `openvetta/open-vetta@3a8af18`（2026-12-14）+ 本仓当前代码
> **结论**：架构方向成立，但 **1 条阻断、3 条高优**必须先处理；另有 4 条中优设计与 4 条低优文档/事实问题。**建议暂缓排期，先做 M0 验证再拍板。**

---

## 一、结论摘要

| 级别 | 数量 | 核心问题 |
|---|---|---|
| 阻断 | 1 | `PermissionRequest` 等钩子是否对原生会话触发**未验证**，而方案把它当作"精确 waiting"的核心卖点 |
| 高 | 3 | 审批后的恢复事件没有来源；Agent 焦点丢失时状态会卡死（现有 bug）；多实例下 401 会打断端口探测 |
| 中 | 6 | 状态标签的 `kept` 逻辑与方案矛盾；AutoDirector 接入方式未定义；四场景下 waiting/done/error 不可区分；`plugins.manage` 不能由灵坞直接调用且 `hostApi` 取不到；Vetta 侧两处事实写错；文档/契约/测试未同步 |
| 低 | 4 | 配对码格式与平台权限表述不一致；"插件不能 listen" 措辞太绝对；M0 估算偏乐观；重试/多实例验收缺失 |

方向层面值得保留的三点：**四个基础场景作为兼容层**、**插件只报状态不选动作**、**用动作标签而不是新增目录表达细状态**。这三条在源码与现有结构上都站得住。

---

## 二、阻断与高优（必须先改）

### A1【阻断】把 `PermissionRequest` 当作"精确 waiting"没有证据

方案的差异化结论是"open-vetta 有 `PermissionRequest`，所以 waiting 是 observed"。但**类型定义存在 ≠ 宿主实际 dispatch**：

- `docs/agent/coding-agent/05-greenfield-rewrite/08-implementation-log/68-session-local-ecosystem-hook-runtime.md:206-210` 明确写着：
  - 未迁移 `PermissionRequest`，"Greenfield 尚无等价权限交互能力"；
  - 未迁移 `PreCompact/PostCompact`；
  - 未迁移 `SubagentStart/SubagentStop`。
- 新回合包装器 `packages/coding-agent/src/extensions/runtime/ecosystem-hook-tool-wrapper.ts:28-78` 只调用 `runPreToolUse / runPostToolUse / runPostToolUseFailure`，**没有** `runPermissionRequest`。
- `apps/desktop/src/main/plugins/coding-agent-hook-adapter.ts` 的 scope 匹配与事件映射齐全，但它只负责"收到事件后发给插件"，不负责"事件是否被产生"。
- `packages/ecosystem-adapter/src/hooks/runtime.ts:307` 有 `runPermissionRequest`，但已检出的新运行时路径里找不到调用点。

**影响**：如果原生会话不触发 `PermissionRequest`，方案里的 waiting 精确值、`"唯一精确等人"` 及其验收条目 2/3/8 全部落空；插件只能退化为 `turn-start` + 工具前后事件的推断。

**要求**：
1. M0 必须在**真实安装版 + 原生普通会话**（不是 Codex/Claude adapter）上验证 12 个钩子各自是否真的到达 handler，而不是只看 SDK 类型。
2. 验证前不要对外写"精确 waiting"；降级表述为"若 `PermissionRequest` 触发则 observed，否则回退推断"。
3. 若确认不触发，方案降级为"对话事件驱动版"（`turn-start` / `turn-end` / `tool-call-start` / `tool-call-end`），重估精度与卖点。

---

### A2【高】审批结束后的恢复事件没有来源，且 `PreToolUse` 的时机未验证

方案写了两句没有机制支撑的话：

- "用户允许 → 工具开始 → `working`（`PreToolUse` 自带）"
- "审批一结束，插件必须补一条状态事件"

问题：钩子列表里**没有 `PermissionResolved`**，方案没有说明插件怎么知道审批结束了。若 `PreToolUse` 在权限弹窗**之前**触发（或权限路径根本不经过 `PreToolUse`），允许之后直到 `PostToolUse` 之间都没有事件，工具跑 60 秒宠物就一直举手 60 秒。

**要求**：
1. M0 记录实际事件顺序：`PreToolUse` 与 `PermissionRequest` 谁先；允许/拒绝后下一个钩子是什么；拒绝时是否触发 `PostToolUseFailure` 或 `Stop`。
2. 给出兜底合同：例如产生 `PermissionRequest` 后只保留 waiting 到一个明确的恢复事件；若没有恢复事件，禁止用"无来源的补事件"作为设计。
3. 验收必须分开测"允许 / 拒绝 / 取消"三条路径，断言 approved 后不会卡在 waiting。

---

### A3【高】焦点丢失时状态会卡住（现有 bug，被本方案放大）

`AgentHost.emitFocus(undefined)` 只做 `sink.setAgentActive(false)`（`apps/desktop/src/main/agents/agent-host.ts:219-228`），而 `StateHost.setAgentActive(false)` 只是 `machine.setDecayEnabled(false)`（`apps/desktop/src/main/state-host.ts:100-102`）：

- `waiting` 按设计永不衰减（`packages/core/src/machine.ts:121`）；
- 在 90s 活跃窗口结束后，会话被 `sweep` 移除，焦点被清空，衰减被关掉，状态**没有任何代码复位为 idle**；
- 于是：会话在 waiting 中消失 → 宠物永远举手；会话在 working 中因竞态先 sweep 后 tick → 可能永远 working；
- 状态永远不是 `idle/offline`，`AutoDirector` 的接管条件（状态 ∈ {idle, offline}）也永远不成立。

**要求**：
1. 在 `AgentHost` 失去焦点、适配器停用、总开关关闭三条路径上显式 `sink.apply("idle")`（或提供等价的 `sink.reset()`），不能只关衰减。
2. 增加测试：waiting → sweep 后变 idle；working → 窗口过期后不卡；关适配器后复位。
3. 这条是本方案 "无 Agent 自动流转"的前置条件，不应等实现 AutoDirector 时才发现。

---

### A4【高】401 立即停止重试，与端口段探测矛盾

- §4.2 说端口段 18731–18740，插件按序探测，"第一个认这枚 token 的就是灵坞"；
- §5.4 却说"401 停止重试，状态页置未配对"。

如果两个灵坞实例同时存在（开发态 + 打包态，或不同用户数据目录），插件先扫到另一个实例，收到 401 就停，**永远找不到真正匹配的那个端口**。

**要求**：401 只代表"这个端口是灵坞，但不是我的配对码"，应继续探测其余端口；全部端口无 200 才进入未配对状态并退避。配对逻辑与重试逻辑必须用同一条状态机，并补一个两实例单测。

---

## 三、中优（需要补设计或改措辞）

### A5【中】动作标签的 `kept` 逻辑与方案自相矛盾

`状态流转与基础场景动作方案` §3.5 的 `pickAction` 是"current 在 pool 里才保留"，但改动清单又写"用 `pickAction` 替换随机 `pickCandidate`（**保留 `kept` 幂等语义**）"。当前 `state-host.ts:256-261` 是：

```ts
const candidates = actions.filter(a => a.group === group);
const kept = candidates.find(a => a.id === this.actionId);
const action = kept ?? pickCandidate(candidates);
```

若保留这段 `kept`，状态从 `thinking` 变 `working` 时，当前那段 `states:["thinking"]` 的动作仍在 `candidates` 里，会被继续保留，标签完全失效。

**要求**：
1. 明确 `kept` 只在"current 属于新状态的 pool"时保留；实现要按 §3.5 重排，而不是套旧代码。
2. `unchanged` 目前只比较 `group + actionId`（`state-host.ts:261`）；状态变化但动作不变时 `recompute` 直接 return，不 `onStatus()`。要么把 `state` 纳入比较，要么保证状态变化另有 `onStatus`。
3. 补两个用例：`thinking`/`working` 双标签切换；只有一个 idle 场景的包切状态。

---

### A6【中】AutoDirector 的接入方式未定义

方案说"没有 Agent 时按时段权重换动作"，但没有回答：

- 用哪条路径切换动作？现有 `playAction(actionId)`（`state-host.ts:134-143`）会同时把 `this.group` 设为该动作组、`this.tried = [action.group]`，并向外发 `set-state`。自动流转若复用它，面板/状态树会把"自动播放"误标成**手动试播**；与调试面板的手动试播也互相覆盖。
- 手动试播 → "停表，直到下一次状态变化"，但 `StateHost` 没有给 AutoDirector 的"手动发生"通知。
- 选中的时段场景在当前包里没有动作（例如只剩 idle）时如何降级？方案未写。
- 换角色（`setCharacter`）时如何重置计时器？方案未写。
- 计时器需要可注入时钟，否则无法单测。

**要求**：补一节 `AutoDirector` 接口与归属（建议放 `StateHost` 内，暴露 `autoPick` / `manualHold` 信号；状态树区分 `auto` 与 `manual`），定义无场景时的回落、换角色重置、锁屏/拖动取消，并给出纯函数部分的测试用例。

---

### A7【中】四场景下 waiting / done / error 实际不可区分

"四场景齐全，每场景 ≥1 段 → 八态都有动作"是字面成立，但语义不成立：

- 若包里只有一个 `feedback` 动作（内置大肥鱼就是这种），`waiting`、`done`、`error` 三个状态会播**同一段**动作；
- 尤其 `error` 会播"跳跳举手"这类庆祝动作，比原来的回落 idle 更容易误导用户。

方案虽然提供了 `states` 标签，但示例包里仍把 waiting/done/error 都标在同一段"跳跳举手"上，且没有在验收里要求区分。**要求**：
1. 明确"无标签包"只保证**不空屏**，不保证语义可区分；把这一点写进兼容矩阵；
2. 默认示例至少在 `feedback` 给出两段（如 `waiting` 一段、`done/error` 各一段或合并一段中性的）；
3. 给出内置大肥鱼的推荐标签分配：error 不应与 done 共用庆祝动作，或明确接受这一视觉妥协。

---

### A8【中】`plugins.manage install-from-path` 不能由灵坞直接调用；`hostApi` 取不到

- 方案 §5.6 写"或灵坞侧调 `plugins.manage install-from-path`（带 expectedSha256）"。这是 **Vetta Desktop 自己的 action RPC**（`vetta action run plugins.manage ...`），不是灵坞进程能调用的 API。灵坞若要一键安装，必须依赖本机存在 Vetta CLI 并 shell out，这属于额外集成契约，方案当前没有声明。
- `hello` 里带 `"hostApi": "2.20.0"`：插件 SDK 的 `PluginContext` 只暴露 `plugin.id / version / iconUrl`（`packages/plugins/plugin-sdk/src/context.ts:38-48`），**没有读取宿主 Plugin API 版本的 API**。插件无法填写这个字段。

**要求**：
1. 安装路径改为"用户在 Vetta 设置→插件安装本地 `.vettapkg`"，或在方案里明确声明"调用本机 `vetta` CLI"的依赖与失败处理；
2. `hello` 去掉 `hostApi`，或改成宿主在响应里返回自己的版本，插件记录响应即可。

---

### A9【中】对 Vetta 行为的两处事实错误

1. **终态回落并非"逐项一致"**：`pet-session-presentation-controller.ts:202-213` 只有 `success` 与 `paused` 设置 3s terminalTimer；`error` 不自动回 idle。方案表格写"success/paused → idle | done/error/paused → idle | ✅ 已一致"是错的；应写明差异并说明"我们保留 error 3s 回落"是主动选择。
2. **动作名写错**：Vetta 的 feedback 动作是 `stoat_stand_lift_barbell_one_hand_fast`（举杠铃，35–70s）和 `stoat_wave_backflip_smoke_fade_exit`（再见，20–40s），方案写成"举手 35–70 / 再见 20–40"。

另外，`架构设计.md:42-44` 写着"`waiting > error > paused > working > thinking > done > idle > offline` 与 openVetta 的 `STATE_PRIORITY` 逐项一致"——实际 Vetta 是 `waiting > error > working > thinking > success > paused > idle`，**这条声明本来就是错的**，本次改优先级正好应一并修正。

---

### A10【中】文档、契约、测试没有同步（违反"先改文档再改代码"）

按 `docs/design/README.md` 的约定"文档与代码不一致时，先改文档再改代码"，当前方案改了三处行为但只写在新文档里：

| 位置 | 现状 | 需要 |
|---|---|---|
| `docs/design/架构设计.md:29-58` | 优先级仍是旧顺序，且错误地声称与 Vetta 一致；`paused` 描述为 `sleep/alert` | 改优先级、改说明、去掉错误声明 |
| `docs/design/表现层方案.md:374-388` | 映射表仍是 `thinking: think / done: done / paused: idle / error: error` | 改成新映射，否则新旧文档冲突 |
| `docs/spec/homeport-pack-2.md` / `.schema.json` | 无 `states` / `autoDuration` 字段说明；schema 动作项是 `additionalProperties: true` 只是碰巧放行 | 声明两个新字段及校验规则（未知状态告警、`autoDuration` 区间、非终态 `loop:false` 的降级） |
| 校验器路径 | 方案写 `scripts/validate-pack.mjs（或等价）` | 实际是 `apps/desktop/scripts/pack-validate.mjs`，直接写清楚 |
| 测试 | 方案只笼统说"单测断言" | `packages/core/test/mapping.test.mjs` 断言 `thinking→think`、`error→idle`；`apps/desktop/test/state-tree.test.mjs:66-69` 断言 `done→idle`、`covered=4`。这些都会失败，必须在改动清单里列名 |

另外，删除 `think/done/error` 三个隐式组名会影响现有自定义包（虽然文档说自定义场景不会被选中）；兼容说明只提了 `think`，应补 `done/error` 的迁移提示。

---

## 四、低优（措辞/一致性问题）

### A11 配对码格式自相矛盾

§4.2 示例是 `lw_` + 24 字节 base64url（`lw_` 后 32 字符，总长 35），§6.4 类型注释写 `lw_xxx，32 字符`。请定死：`/^lw_[A-Za-z0-9_-]{32}$/`（或去掉前缀），并在 `pairing.ts` 测试里用正则断言。

另：`0600` 在 Windows 上不会由 Node 的 `chmod` 强制生效；方案面向双端，`userData/bridge.json` 的保护应说明 Windows 的边界（或改为不落盘）。

### A12 "插件不能 listen" 的措辞太绝对

SDK 里确实没有轻量的 `listen` API，但有两个宿主能力：`ctx.services`（`plugin.json#providers.services` 的受管本地服务，`service-provider.ts:60`）和 `command.spawn({ allocatePort })`（`command.ts:45`）。结论"不适合作为配对通道"仍成立，但应写成"**没有轻量内嵌监听 API；现有的本地服务能力需要宿主托管可执行文件，不适合这个桥接**"，避免读者拿源码反例质疑。

### A13 M0 的半天估算与未核定项不匹配

方案 §十一列了四条未核定，但 A1/A2 又新增了"是否触发 / 事件顺序 / 审批恢复"三个最关键的未知；M0 只做 `hello` + 一个 POST，无法覆盖这些。建议把 M0 拆成两个硬门：

- **M0a（半天）**：网络可达 + 权限 + `pluginApiVersion` 兼容；
- **M0b（半天）**：在**真实原生会话**上采集完整事件序列，输出一张"实际触发事件表"；若 `PermissionRequest` 不触发，当场决定降级方案再继续。

### A14 插件侧 "等待心跳" 与重试状态机应写进验收

方案 §5.4 写了"401 停止重试"和"端口探测"，但没有"两实例/端口被占/灵坞未启动/插件被停用"四种故障的验收条目；建议补进 §九，与 A4 一起改。

---

## 五、已核实成立的部分（可保留）

| 结论 | 证据 |
|---|---|
| 12 个钩子名与载荷字段（含 `isInterrupt`、`durationMs`、`lastAssistantMessage`） | `plugin-sdk/src/agent.ts:215-318` |
| `ctx.network.request` 需要 `network.fetch` + `network.allowedHosts`，主进程代发 | `plugin-sdk/src/network.ts`、`plugin-network-service.ts:60-74` |
| `ctx.fs` 不能读项目根之外的路径 | `apps/desktop/src/main/filesystem/filesystem-service.ts:114-122` |
| `ctx.storage` 是 revision 对象存储，不能给宠物 tail | ADR-0107 |
| 插件经 Module Federation 加载、装到 `~/.vetta/plugins/<id>/versions/<version>/` | `docs/plugin/manifest.md`、`getting-started.md` §7 |
| 权限名 `agent.hooks.register` / `agent.hookHandler.execute` / `agent.session.read` / `ui.slot.workspace-view` 准确 | `permissions.ts`、`docs/plugin/permissions.md` |
| 四场景 key 与 Vetta 四个动作组一一对应 | 两边的 `states.json` / `pet-actions.ts` |
| Vetta 用 3s 全局驻留、会话级 failed/aborted、自增序号与 actionId 去重 | `pet-session-presentation-controller.ts` |
| Vetta 锁屏/休眠暂停解码，我们目前只有窗口隐藏暂停 | `pet-idle-guard.ts`、本仓 `pet-window.ts` |

---

## 六、建议修订顺序

1. 先补/改 A1–A4 的方案文字，并跑 M0b 的实机事件采集；没有结论前不要进入 M1 排期。
2. 修正 A5–A7 的接口与语义设计（状态标签、AutoDirector 归属、四场景区分）。
3. 修正 A8–A10 的事实与文档/契约/测试清单。
4. 最后处理 A11–A14 的措辞与验收补漏。

**通过条件**：以上 A1–A4 全部有书面结论（验证结果 + 兜底方案 + 对应测试名），A5–A10 在方案中体现为明确的条款而不是口头约定，方可按 3.5–4.5 人日的估算开工。

---

## 附：审核用到的命令/位置（便于复核）

- open-vetta 源码：`/tmp/open-vetta`（`openvetta/open-vetta@3a8af18`，sparse checkout）
- 本仓：`apps/desktop/src/main/state-host.ts:100-102, 246-268`、`apps/desktop/src/main/agents/agent-host.ts:219-228`、`packages/core/src/machine.ts:121`
- 测试：`packages/core/test/mapping.test.mjs`、`apps/desktop/test/state-tree.test.mjs:66-69`、`apps/desktop/test/agent-host.test.mjs`
