# 设计文档

上游决策文档，从 `../agent-pet/` 迁入。**代码行为以这些文档为准；文档与代码不一致时，先改文档再改代码。**

| 文档 | 作用 | 什么时候看 |
|---|---|---|
| [灵坞核心架构方案.md](灵坞核心架构方案.md) | 运行时、陪伴和工作域架构，含 [实施进度与剩余项](灵坞核心架构方案.md#8-实施进度与剩余项) | 查当前阶段、待验收项和后续依赖 |
| [可行性评估.md](可行性评估.md) | 五个接入路径、风险、kill criteria | 决定"要不要做"时 |
| [架构设计.md](架构设计.md) | 三模块单向依赖、8 态、优先级、两档驻留 | 改状态模型时 |
| [接入方式决策.md](接入方式决策.md) | 适配器 ≠ 进程内插件、四种出口、adapter-sdk | 将来接 Agent 时 |
| [兼容优先.md](兼容优先.md) | 零协作观测的三条通道、YAML 解析、合并规则 | 将来接 Agent 时 |
| [表现层方案.md](表现层方案.md) | 窗口形态、双端 9 处差异、技术骨架、12 项验收 | **改代码前必读** |
| [openvetta-分析.md](openvetta-分析.md) | openVetta 桌宠实现的源码实证 | 找参照实现时 |
| [Agent接入与场景动作完整方案.md](Agent接入与场景动作完整方案.md) | **实施基线**：状态流转、基础/扩展场景、一对多动作、open-vetta 插件、无 Agent 自动流转 | 开工前先读这一份 |
| [Agent接入插件统一接口方案.md](Agent接入插件统一接口方案.md) | **新增基线**：每个 Agent 维护自己的连接插件，灵坞统一 `AgentConnectionPlugin` 接口，视图/动作通用分发且插件可替换 | 改 Agent 接入或替换插件前 |
| [open-vetta插件开发方案.md](open-vetta插件开发方案.md) | 内嵌桥接插件：协议、配对、双向改造与验收（背景，完整方案取代其可执行部分） | 查证据时 |
| [Agent插件与角色创作完整方案.md](Agent插件与角色创作完整方案.md) | **新增基线**：open-vetta 插件独立仓库与分发、单 Agent 链接角色、角色库 Skill 复制与角色包/Git 仓库生成及版本维护 | 实施这三项前 |
| [角色气泡与Agent适配增强方案.md](角色气泡与Agent适配增强方案.md) | 桌宠/面板会话气泡、焦点上下文、等待与错误提示 | 改 Agent 展示时 |
| [外观主题分析.md](外观主题分析.md) | 仅换肤的可行边界、推荐的 3+1 套主题与落地配方 | 做皮肤/主题时 |
| [UI材质系统方案.md](UI材质系统方案.md) | 换肤之外的材质层：令牌契约、五种材质配方、舞台场景与角色推荐主题 | 做材质/场景主题时 |
| [主动灵坞完整架构与实施方案.md](主动灵坞完整架构与实施方案.md) | **完整架构与 P0 唯一基线**：角色分层、模型主动闭环，以及统一管理外部信息与行动的 MCP 层 | 设计、实现或评审主动灵坞前 |
| [方案审核-状态流转与open-vetta.md](方案审核-状态流转与open-vetta.md) | 审核发现与证据（A1–A14） | 评审时 |
| [状态流转与基础场景动作方案.md](状态流转与基础场景动作方案.md) | 八态 → 基础/扩展场景 → 动作，一对多映射、丝滑切换与无 Agent 自动流转（背景，完整方案取代其可执行部分） | 查设计推导时 |
| [远程更新与多端同步方案.md](远程更新与多端同步方案.md) | 角色包 v2、两条更新通道、GitHub 同步 | 改导入/更新/同步时 |

> **按阶段阅读**（见 [../产品定位分析.md](../产品定位分析.md)）：
> - **一阶段（纯桌宠，玩具为主：展示 + 互动）**：只需读 `表现层方案.md`（它的交互/穿透/拖动章节直接对应 S4 互动层）。`接入方式决策.md`、`兼容优先.md`、`openvetta-分析.md` 属于**二阶段**，现在读会误导排期。
> - `可行性评估.md` 的"只做换肤新鲜感一个月"仍然成立，但一阶段的答案不是接 Agent，而是**互动**（小工具已拍板暂缓）。
>
> **编号冲突提醒**：本目录多份文档里的 `S1–S6`（架构设计 §三、接入方式决策、兼容优先 §排期）是**二阶段接入工作的排期**，与 [../MVP方案.md](../MVP方案.md) 的 `S0–S4`（一阶段表现层 + 互动）**不是同一套**。引用时请连文件名一起写。

## 与代码的对应关系

| 文档章节 | 代码位置 |
|---|---|
| 表现层方案 §4.1 窗口 | `apps/desktop/src/main/pet-window.ts` |
| 表现层方案 §4.2 媒体协议 | `apps/desktop/src/main/media-protocol.ts` |
| 表现层方案 §6.2 状态→组 | `packages/core/src/mapping.ts` |
| 表现层方案 §6.3 状态机权属 | `apps/desktop/src/main/state-host.ts` + `packages/core/src/machine.ts` |
| 表现层方案 §7 验收 | 调试面板 + `docs/MVP方案.md` 第八节 |
| 四轴性格、16 型提示词 | `packages/core/src/persona.ts` + `apps/desktop/src/main/character-profile-store.ts` |
| 主动裁决、临时会话、一次性授权与身份校验 | `packages/core/src/decision.ts` + `packages/core/src/initiative.ts` |
| 表现协调器（唯一气泡出口） | `apps/desktop/src/main/presence-coordinator.ts` |
| 阶段三假运行时（固定假方案接协调器） | `apps/desktop/src/main/initiative-runtime.ts` |
| 模型上下文白名单（性格、有效事实、动作与约束） | `packages/core/src/model-context.ts` |
| OpenAI-compatible 适配器、能力检查与严格方案校验 | `apps/desktop/src/main/model-adapter.ts` + `apps/desktop/src/main/model-target.ts` |
| 用户模型配置、能力状态与凭据失效规则 | `apps/desktop/src/main/model-service.ts` |
| 模型凭据安全存储（safeStorage） | `apps/desktop/src/main/model-credential-store.ts` |

## 证据边界

`表现层方案.md` 顶部有正式声明：**mac 侧结论均为"按源码实证 + 平台文档推导"，开发机为 Windows，尚无真机跑过。** 凡标【待实测】的项，代码里也照此标注，不允许在文档或提交信息里声称已验证。
