# 灵坞 Lumi

**A little world of digital life.** 把角色放在桌面上。
定位与人群见 [产品定位分析](docs/产品定位分析.md)。**当前只做一阶段，发未签名内测包；打包脚本已就绪，不做签名/公证。**

## 核心定义

> **灵坞 Lumi 是一个拥有形象、性格和记忆，能够真正主动地观察情境、与用户交流，并帮助用户更方便地使用 AI 的轻量型桌面角色 Agent 平台。**

它有四大核心特性：

- **百变的数字人**：围绕角色的形象、性格系统、记忆与场景动作决策系统，创建并切换不同的数字角色。
- **真正主动的交流**：结合当前情境与角色设定，在合适时机主动观察、发起对话，而不是等待用户提问。
- **轻量 Agent 能力**：能够与用户自然对话，并按需接入 MCP、其他 Agent 及外部能力。
- **工作 Agent 管家**：帮助用户发现、了解和管理各类工作 Agent，协助选择与调度，兼容 DSH、Codex 等。

- Windows + macOS 同一份代码；面板/桌宠/拖拽/比例恢复已在两端做真窗口验证（Windows 侧 2026-12-11 复测）
- 角色包认三种清单：`homeport-pack/2`（`id/version`，支持原地更新）、`character-forge/1`（`character.json`）与 `pet-pack-state/1`（`states.json`）；**内测版内置 1 个官方角色（大肥鱼），开箱即用**
- **角色定调**：角色包可建议一套官方主题（`appearance`）；用户可一键采用或让切换数字人时跟随，桌宠菜单、气泡与面板共用同一套外观
- 角色包可以**手动导入覆盖**，也可以**配置远程更新地址**（提醒 / 自动下载 / 自动安装）；角色库支持**导出 v2 角色包**
- **应用本体自动更新**：Windows 在标题栏确认下载并静默重启安装；macOS 未签名时下载 DMG 后打开安装包
- **多端同步（实验性）**：只填 GitHub 仓库地址、分支与 Token；分支不存在会自动创建；测试连接失败会弹出原因；令牌只存本机钥匙串
- **用户模型（对话与主动层）**：设置里可接入 OpenAI-compatible 服务，分别验证文本、结构化 JSON 与视觉能力；模型由用户提供，远程服务必须填写凭据，本机回环服务可留空。凭据只存本机安全存储，不进入同步、诊断或模型上下文；凭据存储损坏或不可用时保持 fail-closed
- **Agent 接入**：每个 Agent 维护自己的连接插件——DeepSeek Harness（只读观察，可选 [lingwu-plugin-dsh](https://github.com/Bsheepcoder/lingwu-plugin-dsh) 桥接增强）、Codex（只读观察会话日志）、open-vetta（复制安装提示词，由对应 Agent 下载安装 lingwu-plugin-vetta 后主动上报）；观察者插件默认不安装，连接时按需安装；主动上报插件不在灵坞本机下载，握手后才视为已连接；灵坞统一插件接口，可在装配入口按 Agent 替换实现，点进详情查看对接会话、版本与操作。接入后的进度会同步到桌宠气泡、面板会话和对话信息；Lumi 对话可读取当前连接的受限只读摘要并分析回答，但不能据此控制、批准或派单 Agent
- **只读 Agent 管家**：在 Agent 页「帮我选」按任务、能力、数据范围、预算与交接方式筛选有来源的产品目录，展示来源、核对时间、费用未知项、本机接入状态、理由与限制；只在本地生成并允许编辑、复制手动交接说明，不连接、不派单、不自动执行
- **工作委托记录**。Lumi 面板 Agent 页的「委托记录」显示当前数字人的运行状态、回执核对进度和费用状态。当前可经「帮我选」复制任务说明，手动交给 Agent
- 面板左侧角色预览可在标题栏**收起/展开**，收起后内容区占满整宽
- 状态一律由面板灌入 —— "没有 Agent 也能验证渲染"是项目的第一条设计约束
- **互动层**：拖动（≥4px 才算拖）、右键菜单、悬停菜单、点击穿透的区域判定、位置记忆、系统托盘（隐藏图标区）。双击与自主行为未做，见 [MVP方案](docs/MVP方案.md) 第三节 S4

---

## 为什么先做表现层

三个原因：

1. **能验证**。若一开始就接 Agent，任何异常都同时有三个嫌疑人（观测错、映射错、渲染错），排查成本翻几倍。
2. **有复用**。表现层是唯一与"哪个 Agent"无关的部分，做完就固定下来。
3. **可停机**。停在任意阶段，产物都独立可用。

---

## 快速开始

```bash
npm install          # 中国大陆网络慢的话：cp npmrc.example .npmrc
npm run dev          # 构建并启动
npm test             # core 与桌面端全量单测（含运行时、授权、模型、更新、同步与 Agent 接入）
npm run typecheck
npm run verify:app-update:ui  # 真 Electron 回归：标题栏更新防双击、失败重试、返回状态合并
npm run verify:mock          # 离线 mock 自动化：面板、桌宠与应用更新交互
npm run verify:agent:work     # 隔离验收 Agent 目录、推荐、手动复制、委托记录与角色隔离
npm run verify:screen:magpie  # 本机 Magpie 实测：对话看图、定时主动观察、摘要与气泡、不落盘
```

启动就是一只大肥鱼在桌面上待机。**不需要导入任何东西**——内置角色在 [apps/desktop/resources/characters/dafiyu](apps/desktop/resources/characters/dafiyu)，开发态在 `resources/`，打包后走 electron-builder 的 `extraResources` 落在 `process.resourcesPath/characters`（不进 asar，否则 `pet-media://` 的 `stat` 读不到）。

**面板：一个固定窗口 1000×640，七个一级入口**（状态树与场景为二级页，右键宠物 → 打开面板）：

| 视图 | 里面有什么 |
|---|---|
| 概览 | 实时状态、当前动作、「它在哪里」位置卡与一个明确的下一步；一级入口常驻顶部主导航 |
| 对话 | 和当前角色说一句话；文本能力通过后可用，会话随角色切换或重启清空；可按轮查看当前授权画面、引用收藏，并结合当前已接入 Agent 的受限只读进度分析回答；「信息」逐项展示实际来源与阻断原因，回复同时显示在桌宠气泡 |
| 角色库 | 右上「新建角色」可从当前角色包创建新实例；每个实例有独立性格/身份；可切换或删除；点卡片进入状态树；最后一行是导入 |
| 状态树 | 角色的 8 个运行状态 → 场景映射，标出当前状态、命中/回落与实际拥有的状态（从角色进入） |
| 场景动作 | 当前角色的四个必备场景，每个挂 0..N 段动作；从概览进入，不再占主导航 |
| 身份 | 当前角色的身份名、一句话身份、背景与说话方式；保存后进入对话提示词 |
| 能力 | 顶部固定展示当前 Agent 的对话上下文（可用来源、阻断原因与不会带入的内容）；主动性开关/暂停/忽略与定时观察间隔；信息源（时间/空闲/刚回来、最近授权观察）；持续观察授权（选窗口或整屏/开启/撤销）；能力清单；MCP 状态 |
| Agent | 「接入」展示连接插件和会话详情。「帮我选」提供目录、硬约束推荐和可复制的手动交接说明。「委托记录」展示当前数字人的运行摘要和全局未结束委托数 |
| 设置 | 左侧分类 Tab：外观（明暗模式、6 套官方主题、角色定调、6 种背景纹理）/ 模型（服务、能力检查与窗口授权）/ 同步 / 更新 / 关于 |

**左侧角色在所有视图里都不变**——它在外壳上，不在任何一个视图里。窗口尺寸也固定，所以切页时它不会跳。顶部主导航在管理视图间直接切换；状态树保留「角色库 / 状态树」面包屑，设置保留分类侧栏，Agent 详情保留列表返回。标题栏的「收起预览」可以把它暂时收走，给角色库/设置让出整宽；状态写进设置，重启后保持。

**状态树怎么读**：主干是 core 的 8 个状态（顺序与状态机优先级一致），每个状态下面挂着它按回落链依次尝试的场景。叶子上的「N 段」是该场景的动作数，「缺素材」表示包声明了场景但没放视频；分支右侧显示最终命中的组，橙色表示发生了回落，`未覆盖` 表示这条链全空、运行到这里会冻结首帧。点分支展开：可以看到完整查找顺序，并直接试播该场景下的动作（仅对当前在用的角色开放）。顶部「拥有 x/8 个状态」只统计**直接命中**的，靠待机兜底的不算，所以数字能真实反映包的完成度。

**比例是一条轨道，没有数字**：`小 ——●—— 大`，中点 = 它本来的大小（= 最长边 320px，即 7.2 技术底线的测量口径）。实测 0 / 50 / 100 → 窗口 160 / 320 / 480px。位置在松手时写入 `userData/settings.json`，重启恢复；单击不会把它挪走（位移 ≥ 4px 才算拖）。

要换角色：右键宠物 → "导入角色包…"，选一个 zip 或 `.petpkg`。**导入的包优先于内置角色**；导入失败不会改变当前角色，也不会变成空窗。

> 内置角色现在带 `idle / working / resting / feedback` 四组：**思考/干活播放大镜**，`waiting` 播跳跳举手，`paused` 播打盹；`done / error` 仍回落到待机动画。

**冒烟测试**（带真窗口 + 逐态截图，不需要人看）：

```bash
npm run smoke -- "D:\path\to\pack.zip"
# → apps/desktop/.smoke-shots/{offline,idle,...}.png + report.json
```

它验三件单测验不了的事：Chromium 真能解 alpha WebM、窗口真的是透明的、8 个状态真的换画面。

**本地热更新**（内测通道，不联网、不签名）：

```bash
npm run update:pack -- --version 0.1.1 --notes "修好更新横幅"
# → apps/desktop/updates-out/{update.json, update-0.1.1.zip}
# 把这两个文件一起复制到 面板 → 设置 → 更新目录
```

放进去面板顶部就会自己出现横幅，点"立即更新"不关程序就换掉渲染层。
改了主进程的包在打包态只会说"请换安装包"——Electron 不支持热替换主进程，我们不假装能。详见 [运行时更新方案](docs/design/运行时更新方案.md)。

更新链路自己也有冒烟（真窗口 + 好包/坏包两趟）：

```bash
npm run smoke:update
# → apps/desktop/.smoke-update/{good,bad}/{report.json, panel.png, settings.png}
```

第 2 趟故意塞一个一执行就抛错的 `debug.js`，用来证明"坏更新会被回滚、桌面不会白屏"。

**面板 UI 审计**（可测量项的回归，不需要人看图）：

```bash
npm run audit:ui              # 视图与子区：溢出、字号、点击目标、对比度、截断 + 样式债
npm run audit:ui -- --strict  # 样式债不为零就失败（改完样式用它验收）
npm run audit:ui -- --banner  # 额外把更新横幅撑出来，量它带来的位移
# → apps/desktop/.ui-audit/{panel,chat,library,tree,identity,plugins,scenes,capabilities,settings,settings-model}.png + report.json
```

样式债扫六项：`:root` 以外的颜色字面量、非档位的圆角与字号、手写滚动条、`transition: all`。当前为 **0**。

**直接投喂桌面角色**。把文字、网页链接、文件或图片拖到角色本体，看到「松手投喂」后放开。复制文字、链接或图片后，也可以在角色悬停菜单或右键菜单选「粘贴投喂」。角色会在本机保存，面板「投喂」可以查看当前数字人的小记事本和藏宝箱。

**对话引用收藏**。打开一条收藏的详情，选择「允许对话引用」，再在要提问的一轮勾选「本轮引用收藏」。相关摘要只发给获准的模型，回复下方会显示参考收藏。撤回许可会移除依赖该收藏的问答，原收藏仍可查看。

**对话读取 Agent 进度**。接入 Codex 等 Agent 后，桌宠气泡、面板 Agent 详情和对话「信息」会同步当前活跃会话；发送问题时，主进程从 `AgentHost` 取一次当前快照，只把 Agent 名称、项目别名、八态、受限短证据、置信度和新鲜度交给模型；展示上限为四条详情，同时保留真实活跃会话总数。断开后下一轮立即移除并明确无法确认。证据采用 fail-closed 白名单，只保留固定进度词与应用内置工具名，其余统一显示“详情已隐藏”；项目名验证完整 basename 后才展示，可疑令牌或超长名称直接省略。完整路径、会话 UUID、原始日志与凭据不会进入模型上下文；摘要是不可信资料，不会增加工具、角色权限或派单能力。

**只读选择工作 Agent**。在 Agent 页切到「帮我选」，填写任务与硬条件后，主进程用本地确定性规则筛选有来源目录并叠加当前链接/连接状态：平台、必需能力、仅本机声明、预算的币种与计价单位无法核实或匹配时都不会进入候选；没有候选时会列出缺项。候选可逐字编辑并复制为手动交接说明，复制只写剪贴板，不创建任务、不修改 Agent 连接，也不调用推荐模型。目录当前只收录产品声明，无法可靠探测产品本体是否安装，因此会明确显示“本机安装状态未知”；费用未知不会被当作免费。

**查看工作委托记录**。在 Agent 页切到「委托记录」，可按更新时间查看当前数字人的最近 50 条运行。每条记录显示任务标题、运行状态、更新时间，以及适用的回执核对与费用状态。其他数字人的活动只计入全局未结束委托数。旧版桌面桥接缺少读取接口时，面板会显示暂不可查看，并提供通往「帮我选」的手动交接入口。

正常启动时，主进程只开放委托账本的读取。账本的计划确认、预算预留、幂等回执、启动恢复、取消终态和费用补核对由受控假执行器验证。界面当前显示执行器不可用。确认、派单、执行器查询和取消有待真实执行器提供幂等提交、可核对的受理结果、取消终态、费用证据和账户归属。 [核心架构方案](docs/design/灵坞核心架构方案.md)

**本地对话测试接口**（主进程启动后默认开启，独立于 Agent 桥接端口）：

```bash
curl http://127.0.0.1:18741/health -H "X-Lingwu-Bridge: 1"
curl http://127.0.0.1:18741/v1/chat -H "X-Lingwu-Bridge: 1"
curl -X POST http://127.0.0.1:18741/v1/chat/send -H "Content-Type: application/json" -H "X-Lingwu-Bridge: 1" -d '{"text":"你好"}'
curl -X POST http://127.0.0.1:18741/v1/chat/clear -H "X-Lingwu-Bridge: 1"
```

服务只监听 `127.0.0.1`，默认端口 `18741`（测试可用 `PET_CHAT_PORT` 覆盖），要求
`X-Lingwu-Bridge: 1`、回环 Host，且拒绝浏览器 `Origin`/跨站 Fetch Metadata。它只代理当前数字人的文字对话，可读与桌面相同的受限只读 Agent 摘要，但不暴露截屏、窗口观察、模型配置或任何工具调用；即使请求体带 `includeScreen`，本机 HTTP 入口也不会代用户截屏。HTTP 使用单独的短会话，查询和清空都不会读写面板与桌宠的对话；切换数字人会同时清空两条会话。

**角色看页面**：先在「设置 → 模型」保存模型并完成看图测试，再到「能力 → 授权」选择窗口或整屏。对话打开「看当前页面」后，每次发送只抓取该轮画面，经当前配置的 OpenAI-compatible 对话接口（实测环境为本机 Magpie `http://127.0.0.1:3425` 的 `/chat/completions`）生成回答；画面只留在内存，不落盘、不进日志，这一轮问答也不会附加到后续模型请求。授权必须属于当前数字人并匹配当前模型，多个可用目标时不会自行猜测；窗口失效或主屏无法精确匹配时不换目标、不重试。一次性授权只消费一次。

**主动看屏幕**：主动链路只有命中确定性机会、且当前模型通过结构化与看图检查后，才会在已获准的持续授权范围内观察一次；截图先由同一模型接口生成简短内存摘要，再把这份摘要交给第二轮判断与桌宠气泡。摘要不进入长期记忆或对话历史，失败时不会把固定文案伪装成画面分析，也不会自动重试或换目标。

**能力页对应当前对话上下文**：顶部「当前 Agent 的对话上下文」固定列出角色设定、当前会话历史、系统事实、已接入 Agent 进度、收藏引用、对话查看屏幕与主动观察屏幕七项来源，以及明确的排除项和当前阻断原因；它与对话「信息」、发送前的看图校验共用同一份主进程投影，只陈述真正进入模型提示词的字段。

**授权变化**：旧授权不自动取得外发许可。更换模型后如需发图请重新授权；重启后请重新选择普通窗口。后台观察还需在授权前勾选「允许该目标用于主动观察」，只使用明确允许的持续授权。关闭或暂停主动、锁屏、切换数字人会使原来的主动请求失效，恢复后不会补播。

**授权后仍无法截屏时**：先看“能力 → 授权”的系统权限提示和“最近观察”的失败原因。授权记录只表示允许向角色提供观察机会，真正的像素来自主进程 `desktopCapturer`；如果系统屏幕录制/显示捕获权限未生效、缩略图为空，或目标窗口已经关闭，授权不会绕过这些系统与平台条件。捕获失败不会退回整屏，也不会自动换目标。

样式按层拆在 `apps/desktop/src/renderer/debug/`，加载顺序固定为
`tokens.css`（令牌）→ `base.css`（骨架与图标）→ `chrome.css`（窗口 chrome）→
`stage.css`（左栏舞台）→ `components.css`（通用组件）→ `views.css`（各视图）。
新增样式按层归位，视图样式不要反向覆盖组件。

**离线 mock 自动化**（真实 Electron 渲染层 + 内存中的可控桥接，不联网、不读写用户目录）：

```bash
npm run verify:mock
# 面板 25 组 + 桌宠 12 组 + 应用更新确认/下载/安装回执
```

覆盖面板与桌宠的主交互、角色库与独立更新通道、状态树、多设备同步、Agent 插件与会话解析、open-vetta 连接，以及异常/空态回执；CI 在 Windows 与 macOS 两端运行。

打包与发布（两个平台分开打，产物由 CI 挂到同一个 Release）：

```bash
npm run dist:win     # NSIS，x64 —— 需在 Windows 上跑
npm run dist:mac     # dmg + zip，arm64 + x64
```

推一个 `v*` tag 就会触发 [release.yml](.github/workflows/release.yml)，在 windows-latest 与
macos-latest 上分别打包并发布。**在 Apple Silicon 上交叉打 Windows 包会失败**——electron-builder
自带的 wine 4.0.1 只有 x86 版本，`bad CPU type`。详细流程与检查清单见 [RELEASING.md](RELEASING.md)。

macOS 产物当前**未签名**：首次打开会被 Gatekeeper 拦下，需要
`xattr -dr com.apple.quarantine /Applications/Lumi.app` 放行。

---

## 仓库结构

```
packages/core/          纯 TS，零运行时依赖
  src/state.ts          8 个统一状态、优先级、驻留时长
  src/mapping.ts        状态 → 动作组（数据驱动，含回落链）
  src/machine.ts        优先级 + 两档驻留 + 心跳衰减
  src/agent-recommendation.ts 只读目录校验、硬约束推荐与手动交接说明
  src/work-ledger.ts    委托账本领域模型、预算不变量、回执校验与角色投影
  src/work-ledger-ops.ts 确认、发送、恢复、取消、费用调整与启动恢复原子操作
  test/                 node --test

apps/desktop/
  src/main/
    main.ts             入口：锁、IPC、菜单、冒烟钩子
    pet-window.ts       透明/置顶/穿透/拖动（平台差异全在这一个文件）
    media-protocol.ts   pet-media:// + Range
    media-url.ts        URL 拼装（不 import electron，所以能被单测）
    character-store.ts  角色包导入与恢复
    role-runtime.ts      实例激活、档案快照、选择提交和素材刷新
    work/                Agent 目录、手动交接、委托账本、历史投影和单执行器协调
    companion-runtime.ts 主动调度、暂停、取消和会话切换
    window-observer.ts   观察网关、用途与授权回执校验
    state-host.ts        表现状态宿主（唯一写入点）
    update.ts           本地热更新：发现/应用/回滚（不 import electron，可单测）
    remote-update.ts    角色远程更新：清单/semver/下载/校验/决策
    github.ts           GitHub API 与 Device Flow
    github-sync.ts      多端同步：Contents + Releases
    sync-merge.ts       设置字段级合并
    dev-panel.ts        面板窗口
    tray.ts             系统托盘（隐藏图标区/菜单栏）
  src/preload/          contextBridge 白名单
  src/renderer/pet/     桌宠页（无框架，两个 <video> 交叉淡化）
  src/renderer/debug/   面板渲染层（视图 / 组件 / 样式）
  src/shared/ipc.ts     两端共用的契约
  scripts/smoke.mjs     真窗口冒烟 + 截图
  scripts/build-update.mjs  打本地热更新包（可复现、带 sha256）
  scripts/pack-validate.mjs 角色包校验器（v2 规范）
  scripts/smoke-update.mjs  更新链路冒烟：好包热更 + 坏包回滚
  scripts/verify-mock-ui.mjs  面板离线 mock 自动化
  scripts/verify-mock-pet.mjs 桌宠离线 mock 自动化
  scripts/verify-agent-work.mjs 真实 Electron 的只读 Agent 管家验收
  scripts/build-icon.mjs    应用图标生成（PNG/ICO/ICNS + 托盘）
  test/                 导入链路单测
```

---

## 设计要点（先看这几条，能省一天）

**状态权属在主进程。** `RoleRuntime` 提供已提交的数字人快照；面板和桌宠提交涉及当前角色的操作时带回快照版本。`AgentHost` 提供工作会话事实：焦点与证据进入 `StateHost` 决定表现，每次发问时再投影当前会话的受限只读摘要给 Lumi 对话。提示使用同一会话的状态和证据，不从延迟播放的动画反推审批。见[核心架构方案](docs/design/灵坞核心架构方案.md)。

**动作组是数据，不是类型。** `character.json` 里的 `group_name` 原样带出，映射表在 `mapping.ts`。新增素材不改代码。

**绝不使用 `setIgnoreMouseEvents(true, { forward: true })`。** 它会把 `mousemove` 送进透明区域，把下层的鼠标样式抢成 `cursor-move`。本项目只有"穿透"和"不穿透"两态。

**交叉淡化用两个 `<video>`。** 单 `<video>` 直接换 `src` 会黑一帧。

**`focusable: false` 只默认开在 macOS。** 在 Windows 上它会伤及原生右键菜单与滚轮，属待实测项。

---

## 状态模型

| 状态 | 优先级 | 终态 | 默认组 |
|---|---|---|---|
| waiting | 7 | 否 | alert → work → idle |
| error | 6 | 是 | error → idle |
| paused | 5 | 是 | rest → idle |
| working | 4 | 否 | work → think → idle |
| thinking | 3 | 否 | think → work → idle |
| done | 2 | 是 | done → idle |
| idle | 1 | 否 | idle |
| offline | 0 | 否 | idle |

- 状态级最小驻留 400ms，终态 3000ms 后自动回 `idle`
- `waiting` 不衰减（它是唯一要人立刻行动的态）
- 90 秒无心跳 → `idle`，5 分钟 → `offline`

---

## 参与开发

```bash
npm run typecheck && npm test    # 合并前必须全绿
```

提交用 `git commit -s` 签署 DCO（不签 CLA），素材必须自带许可声明。
细节见 [CONTRIBUTING.md](CONTRIBUTING.md)。CI 在 macOS 与 Windows 两端跑类型检查、单测与离线 mock 回归，
面板 UI 审计的结果会作为 artifact 附在每次构建上。

---

## 许可


**代码与素材不是同一个许可**，用之前先看清楚：

| 范围 | 许可 | 能不能商用 |
|---|---|---|
| 源代码（`packages/`、`apps/`、`scripts/`） | [Apache-2.0](LICENSE) | ✅ 可以 |
| 文档（`docs/`、`README.md`） | CC BY 4.0 | ✅ 可以（须署名） |
| 内置角色「大肥鱼」（`resources/characters/dafiyu/`） | [CC BY-NC 4.0](apps/desktop/resources/characters/dafiyu/LICENSE-ZH.txt) | ❌ **不可以** |
| 字体（`src/renderer/debug/fonts/`） | 原厂许可，随应用打包使用 | 见 [LICENSE-ASSETS.md](LICENSE-ASSETS.md) |

也就是说：**你可以 fork 本项目做商业发行，但必须移除或替换内置角色**——它是非商业授权的素材。
完整的范围说明见 [LICENSE-ASSETS.md](LICENSE-ASSETS.md)。

---

## 文档

- [品牌规范](docs/品牌规范.md) —— 正式名称、定位语、品牌意象与兼容标识（**改名前先读**）
- [产品定位分析](docs/产品定位分析.md) —— 人群、两阶段定位、平台策略、取舍与风险（**定方向先读这份**）
- [MVP方案](docs/MVP方案.md) —— 范围、阶段、验收、工作量
- [运行时更新方案](docs/design/运行时更新方案.md) —— 本地热更新的边界、磁盘格式、回滚与验收
- [角色包标准 v2](docs/spec/homeport-pack-2.md) —— 公开包格式、字段与校验
- [远程更新与多端同步](docs/design/远程更新与多端同步方案.md) —— 两条更新通道、GitHub 同步、安全边界
- [感知模块方案](docs/design/感知模块方案.md) —— 位置/屏幕/系统信号怎么采、怎么给动作与 Agent 接入用，以及为什么感知不改 8 态
- [感知模块开发方案](docs/design/感知模块开发方案.md) —— P1 的逐文件改动、函数签名、测试用例与验收清单
- [RELEASING.md](RELEASING.md) —— 双平台打包、签名现状、发布检查清单
- `docs/design/` —— 表现层方案、架构设计、可行性评估等上游设计文档（接入类文档属于二阶段）

---

## 已经验过什么

| 项 | 结论 | 证据 |
|---|---|---|
| 状态机（优先级 / 驻留 / 衰减） | 过 | 23 项单测 |
| 角色包导入（穿越拦截 / NFC-NFD / 反斜杠条目 / 缺失动作） | 过 | 19 项单测 |
| `pet-pack-state/1`（states.json）+ 状态词表翻译 | 过 | 单测 + 空 userData 冒烟 |
| 内置角色开机即用 | 过 | 空 userData 冒烟，8 态全有画面、四角 `A=0` |
| Chromium 解 alpha WebM | 过 | 冒烟截图四角 `A=0`、中心 `A=255` |
| 窗口透明 | 过 | `capturePage` 输出真带 alpha |
| 拖拽能挪 + 位置落盘 | 过 | 合成 60px 拖拽：窗口 2237,1073 → 2183,1046，`settings.json` 同步 |
| 单击不会把它挪走 | 过 | 合成单击后设置的 mtime 与内容均不变 |
| 位置 + 比例在重启后恢复 | 过 | 比例 0/50/100 → 窗口 160/320/480px，重启后一致 |
| 多视图固定面板 | 过 | 1000×640 固定，左栏角色常驻，顶部主导航与深层页上下文导航；本次 10 个视图都在真窗口里截过 |
| 位置感知 | 过 | 12 项单测：贴边阈值/角落/负坐标副屏/可见比例/跨屏/节流/diff/降级；真机待双屏复测 |
| Agent 接入 | 过 | DSH / Codex 只读观察、open-vetta 复制提示词由 Agent 侧安装上报；统一插件动作分发、详情会话与桥接审批均有单测 |
| 皮肤与主题切换不挪布局 | 过 | 明暗、配色皮肤与背景纹理只换 CSS 变量和背景层，两屏叠图无位移 |
| 窗口观察授权界面 | 过 | mock 21 组：窗口列表、持续授权（窗口/整屏）、撤销与状态显示；真实屏幕录制权限待双端真机确认 |
| 能力页最近观察 | 过 | 真实 0.6.0：授权后捕获单个窗口（约 414KB PNG），只在内存展示；未授权时按钮禁用 |
| 设置文件的容错 | 过 | 6 项单测：缺文件 / 坏 JSON / 非法值 / 落盘读回 / 三档单调 |
| 热更新：发现 / 应用 / 版本比较 / 路径穿越 / zip 炸弹 / 角色随包 / 阶段与补查 / 产物自检 | 过 | 29 项单测（`test/update.test.mjs` + `test/update-artifact.test.mjs`） |
| 角色包 v2：id/version、同 id 原子更新、回退、重名/大小写折叠、非媒体跳过、导出 | 过 | 9 项单测（`test/character-store-v2.test.mjs`） |
| 角色远程更新：semver、清单校验、sha256、按角色通道、checkOne | 过 | 9 项单测（`test/remote-update.test.mjs`） |
| GitHub 同步：字段级合并 / Device Flow / Contents API / 降级保护 / 写权限 / 分支自动创建 | 过 | 29 项单测（`test/sync-merge.test.mjs` + `test/github.test.mjs` + `test/github-sync.test.mjs`） |
| 应用本体自动更新：全量下载 / 校验失败 / 故障恢复 / 状态防回退 / 静默重启 / 标题栏交互 | 过 | 30 项单测（含真实 `NsisUpdater` 本地 HTTP 下载与 NSIS 参数）+ 真 Electron UI 冒烟 + 发布清单校验 |
| 热更新：好包真机热更（窗口不退出、位置比例不丢） | 过 | `smoke:update` 第 1 趟：`phase: applied`，生效版本 0.1.1 |
| 热更新：坏渲染层自动回滚 | 过 | `smoke:update` 第 2 趟：故意抛错的 `debug.js` → 回滚，版本回到 0.1.0 |
| 打包态动了主进程只报"换安装包" | 过 | 单测 + 代码路径：`packaged` 时不写任何文件 |
| 更新横幅与设置页"更新目录"行 | 过 | 设置页按钮显示"已生效"/"重试"；成功后横幅自动收起，回执改走 toast |
| 8 态真的换画面 | **部分** | `idle` vs `waiting` 差异明显；thinking/working 播放大镜；done/error 仍回落 idle |
| macOS 面板六视图 | 过 | 本次 `audit:ui` 在 macOS 真窗口跑过，无溢出/低对比度/截断 |
| macOS 桌宠窗口 | 部分 | 有 `.verify/running.png` 实拍；`focusable`/`acceptFirstMouse` 等细节仍需逐项复测 |
| Windows 全部图形行为 | 过 | 2026-12-11 真机复测：透明（四角 A=0、中心 A=255）、8 态换画面、拖拽 + 位置落盘、单击不挪走、右键原生菜单、比例 0/50/100 → 窗口 264/424/584 且重启位置可复现 |
| 应用图标（任务栏/开始菜单/托盘） | 过 | `npm run icon` 自检：16–1024 四角 A=0、ICO 7 条、ICNS 11 条；打包后看 exe 与任务栏 |
| 定名灵坞 Lumi 与系统托盘 | 过 | 0.1.2：托盘左键开面板、右键菜单、设置页开关；0.4.x 起英文名 `Lumi`、产物名 `Lumi-*` |

---

## 已知限制

| 限制 | 状态 |
|---|---|
| macOS 侧的 `type:'panel'` / `focusable:false` / `acceptFirstMouse` / `roundedCorners` | 面板与桌宠基础窗口已在 macOS 跑通；这些细节仍需逐项复测 |
| 热更新的 Windows 侧（`fs.watch` 抖动、路径大小写冲突） | Windows 真机 `smoke:update` 已复测：好包热更、坏包回滚均通过 |
| 主进程 / preload 热替换 | **不做**。Electron 无此能力；打包态遇到这类包只提示换安装包 |
| 更新签名与验签 | 不做（内测不签名）；给了 `sha256` 就校验，没给只记日志 |
| 应用本体联网自动更新 | Windows 走 GitHub Releases 自动下载并静默重启安装；macOS 未签名只能打开 DMG 手动安装 |
| 角色远程更新签名 | 只强制 sha256；Ed25519 可选（未内置公钥时只校验哈希） |
| GitHub 多端同步 | 实验性：私库 Contents + Releases；单文件 100MB / 资产 512MB / 5000 请求/小时；删除不传播 |
| 角色远程更新/同步的网络 | 只有配置了更新地址或开启 GitHub 同步才会联网；没有配置就不发请求 |
| Windows 独占全屏（DirectX exclusive）之上不显示 | 技术无解，如实标注 |
| 签名与公证产物 | 必须在 macOS 上构建，且需 Apple Developer 账号；**内测阶段不做** |
| 多宠物并存 | 架构已留位（一宠一窗），MVP 只跑一只 |
| zip 里的符号链接 / 加密条目 | 未处理（`fflate` 不展开符号链接） |
