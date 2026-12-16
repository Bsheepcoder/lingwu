# 参与开发

欢迎提 issue 和 PR。这个项目只对一件事敏感：**桌面上的那只动物不能因为一次改动就白屏或消失**。所有规矩都是从这里长出来的。

## 环境

- Node.js ≥ 20（`package.json` 的 `engines` 会拦）
- Windows 10+ 或 macOS 13+
- 首次安装：

```bash
npm install          # 中国大陆网络慢的话：cp npmrc.example .npmrc
```

`.npmrc` 不进仓库——镜像源是本机选择，不该强加给其他贡献者。`package-lock.json` 里的地址指向官方 registry。

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 构建并启动（改渲染层会自动重建） |
| `npm run typecheck` | 三份 tsconfig：core / 主进程 / 渲染层 |
| `npm test` | 692 项单测（core 68 + 桌面 624） |
| `npm run smoke` | 真窗口 + 逐态截图，需要角色包参数 |
| `npm run smoke:update` | 热更新端到端：好包热更 + 坏包回滚 |
| `npm run verify:mock` | 离线 mock 自动化：面板 18 组 + 桌宠 10 组 + 应用更新交互回归 |
| `npm run verify:mock:ui` | 只跑面板与桌宠的离线 mock UI 回归 |
| `npm run audit:ui` | 面板六视图的尺寸/溢出/对比度/点击目标 + 样式债扫描；加 `-- --strict` 时样式债不为零就失败 |
| `npm run update:pack -- --version x.y.z` | 打一个本地热更新包（出包后自检：解压回读 + sha256） |
| `npm run pack:validate -- <zip>` | 校验角色包（v2 规范/必备场景/媒体文件/哈希） |
| `npm run probe:model` | 用真实 OpenAI-compatible 服务验收文本/结构化能力与一次主动方案；读 `LUMI_MODEL_BASE_URL` / `LUMI_MODEL_NAME` / `LUMI_MODEL_KEY`，不写用户目录 |
| `npm run dist:win` / `dist:mac` | 出安装包（详见 [RELEASING.md](RELEASING.md)） |

## 提交前必须全绿

```bash
npm run typecheck && npm test
```

改了 `panel.css`、`index.html` 或任何视图结构，**加跑** `npm run audit:ui -- --strict`，并把 `report.json` 里新增的问题说明清楚（是修好了，还是本来就在）。这个脚本会量出肉眼看不出的东西——上一轮它抓到过"按钮被长路径挤成两行"和"横幅按钮高 42px"。

改了窗口、拖拽、穿透、焦点，说明**在哪个平台验过**。当前状态：macOS 图形行为已实测；Windows 在 2026-12-11 做过一轮真机复测（见 README 的平台矩阵），新改动仍要写明本次在哪个平台验过，不要在 PR 里写“两端都没问题”。

## 提交信息与 DCO

提交信息用一句中文说清"改了什么、为什么"，不要写 `update`、`fix bug`。

本项目采用 **DCO**（Developer Certificate of Origin），不要求签 CLA：

```bash
git commit -s -m "修好更新横幅在长路径下被挤出窗口的问题"
```

`-s` 会自动追加一行：

```
Signed-off-by: 你的名字 <你的邮箱>
```

这一行表示"我有权提交这段代码，并同意它按本仓库的许可发布"。**没有这一行，PR 无法合并。**

> 为什么不用 CLA：你保留自己代码的版权，只需要声明来源合法。代价是项目方将来想单方面改许可时需要逐个征求贡献者同意——这是有意的取舍，见 [LICENSE-ASSETS.md](LICENSE-ASSETS.md)。

## 许可：素材与代码不同

| 你提交的内容 | 会被视为 |
|---|---|
| 源代码 | Apache-2.0 |
| 文档 | CC BY 4.0 |
| 角色素材 | **必须单独声明许可**，否则不予合并 |

**不要提交来路不明的角色素材。** 每个角色包目录必须自带 `LICENSE-ZH.txt` / `LICENSE-EN.txt`，写明权利人与是否允许再分发、是否允许商用。内置角色「大肥鱼」用的是 CC BY-NC 4.0（禁止商用），这是刻意的：代码可商用，官方角色不行。

## 代码风格

跟随现有代码，不要引入新范式：

- 注释写**为什么**，不写**做了什么**。`// 这里必须 await，否则窗口会先画出旧的一帧` 有价值；`// 调用 load()` 没有价值。
- 窗口、透明、穿透、拖动、焦点相关的平台差异集中在 `src/main/pet-window.ts`。托盘、应用菜单、退出行为这类天然分平台的代码可以留在各自模块，但**新增** `process.platform` 分支要在提交说明里写清为什么不能收敛。
- **动作组是数据，不是类型**。新增素材不改代码，改 `states.json` / `character.json`。
- 状态权属在主进程。渲染层只画收到的指令，不持有"当前状态"。
- 不轻易加依赖。`packages/core` 的约束是零运行时依赖。
- 严格遵守"不显示数字"这条产品口径：面板上不出现百分比、不出现像素值。

## 不要做的事

| 不要 | 原因 |
|---|---|
| 热替换主进程 | Electron 做不到，假装做到只会让版本号说谎 |
| 把签名产物提交进仓库 | 体积大，且私钥绝不能入库 |
| 用 `setIgnoreMouseEvents(true, { forward: true })` | 会把透明区域的 mousemove 送给下层，抢走鼠标样式 |
| 单 `<video>` 直接换 `src` | 会黑一帧，必须双 video 交叉淡化 |
| 提交 `node_modules/`、`.smoke-update/`、`.ui-audit/` | 已在 `.gitignore`，被提交说明权限或用例写错了 |

## PR 里请写清

1. 动机：什么现象让你觉得不对（贴截图或审计报告更有说服力）
2. 改了什么：涉及哪些模块
3. 怎么验的：跑了哪些命令、在哪个平台
4. 已知限制：这次没覆盖什么

小而完整的 PR 比大而模糊的 PR 更容易合。如果改动会动到状态机语义或更新流程，先开 issue 对齐再动手。
