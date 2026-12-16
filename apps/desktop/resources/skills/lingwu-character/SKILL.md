---
name: lingwu-character
description: 按 homeport-pack/2 构建、校验、发布并持续维护灵坞角色包
skillVersion: 1.0.0
packFormat: homeport-pack/2
---

# 灵坞角色包创作规则（homeport-pack/2）

你正在帮助用户创建或维护一个灵坞（Lumi）桌面角色包。角色包由动画素材 + `states.json` 清单组成；灵坞按 8 个统一状态驱动动作切换。**不要改灵坞代码，也不要发明新的格式版本**；只按本规则修改角色包本身。

## 1. 清单（states.json）

最小合法示例：

```jsonc
{
  "format": "homeport-pack/2",
  "id": "my-character",
  "version": "1.0.0",
  "channel": "stable",
  "name": "我的角色",
  "description": "一句话介绍",
  "author": "作者名",
  "license": "CC-BY-4.0",
  "homepage": "https://example.com/my-character",
  "minApp": "0.2.0",
  "update": { "url": "https://cdn.jsdelivr.net/gh/owner/repo@latest/my-character.update.latest.json" },
  "portrait": "portrait.png",
  "appearance": { "themeId": "organic", "accentId": "leaf" },
  "states": {
    "idle": { "label_zh": "待机", "actions": [] },
    "working": { "label_zh": "工作", "actions": [] },
    "resting": { "label_zh": "休息", "actions": [] },
    "feedback": { "label_zh": "反馈", "actions": [] }
  }
}
```

字段规则：

- `format`: 固定 `homeport-pack/2`。
- `id`: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；安装目录名就是它，**保持不变**才能原地更新。
- `version`: semver（如 `1.2.0` / `1.2.0-beta.1`）；不升版本，灵坞不会认为有更新。
- `name` / `description` / `author` / `license` / `homepage` / `minApp` / `channel`: 可选但不建议省；`license` 缺失时应补。
- `appearance`（可选）：角色建议的主题定调，只引用六套官方主题之一（`native` / `glass` / `studio` / `organic` / `atelier` / `lab`）；`accentId` 必须是该主题自带的强调色，`mode` 只能写主题支持的 `light` / `dark`。不要写任意颜色、密度或动效——那是用户偏好，且会绕过主题的对比度与材质规则。不写就保持用户当前主题。
- 必填 `states`；每个状态目录是一个场景容器。

## 2. 四个基础场景与 8 态

基础场景唯一真相：

| 场景 key | 中文名 | core 组 | 直接负责的统一状态 |
|---|---|---|---|
| `idle` | 待机 | `idle` | `offline`、`idle` |
| `working` | 工作 | `work` | `thinking`、`working` |
| `resting` | 休息 | `rest` | `paused` |
| `feedback` | 反馈 | `alert` | `waiting`、`done`、`error` |

统一 8 态固定为：`offline idle thinking working waiting done paused error`。
优先级（高→低）：`waiting > error > working > thinking > done > paused > idle > offline`。

- 四个基础场景都应存在（缺了只告警不拒绝，但相关状态会回落）。
- 默认回落链：`offline→idle`、`idle→idle`、`thinking/working→work→idle`、`waiting→alert→work→idle`、`done/error→alert→idle`、`paused→rest→idle`。
- **基础场景动作一对多**：同一场景下可放任意多段动作；用动作级 `states` 把细状态分到不同动作上。
- **扩展场景**：任意非基础场景 key（不能叫 `work/rest/alert`）写顶层 `binds`（8 态数组）后才参与状态映射，并优先于基础场景；不写 `binds` 只能手动试播。
- `binds` 写基础场景 key 上无效；未知状态、非法 `binds` 会被告警过滤。
- 动作 `states` 是 8 态子集，只能在场景有效状态内再缩小；不写=该场景全部有效状态可用；`states: []` = 声明过但全部非法，仅手动试播。
- `autoDuration`：`[min,max]` 毫秒，非负且 min ≤ max；用于无 Agent 自动轮换停留时长。
- `loop: false` 只允许用于只标 `done` / `error` 的动作，其余会被告警并强制循环；一次性动作请控制在 3 秒内（终态窗口 3 秒）。

## 3. 动作与媒体

每个动作：

```jsonc
{
  "scene": "显示名",
  "animation": "working/type.webm",
  "pack_key": "type",
  "loop": true,
  "states": ["working"],
  "autoDuration": [90000, 180000]
}
```

- `animation` 必须是包内相对路径，**动作只接受 `.webm` / `.mp4`**。
- 同目录/跨目录同名文件会被安全重命名；单个动作缺失或格式不支持会被跳过，不让整个角色导入失败。
- 单包动作上限 500 段。
- 头像/母图：根目录 `portrait.png`（或 `portrait.jpg/jpeg/webp`、`master.*`）；`portrait` 字段可写相对路径。
- 推荐目录结构：

```text
<id>/
  states.json
  portrait.png
  three-view.png（可选）
  idle/
  working/
  resting/
  feedback/
  LICENSE-ZH.txt
  LICENSE-EN.txt
  README.md
```

## 4. 旧格式迁移

- `character-forge/1`（`character.json`，`actions[] + group_name`）：补 `format: homeport-pack/2`、`id`、`version`；没有原目录时按 group 反推四个基础场景；旧格式没有 id/version 只能一次性导入，不能原地更新。
- `pet-pack-state/1`（`states.json`）：补 `id`、`version`、`format: homeport-pack/2` 即升级为 v2。
- 不猜测语义：未知场景 key 保留但只有写 `binds` 才参与自动映射。

## 5. 校验（每次修改后必须跑）

在灵坞主仓运行：

```bash
npm run pack:validate -- path/to/character.petpkg --strict
npm run pack:validate -- path/to/character.petpkg --json
```

校验器只读、不落盘；检查清单格式、id/version、动作文件是否存在与媒体后缀、四个基础场景（缺失只警告）、未知 state、`binds` 冲突、`autoDuration`、`loop:false` 限制、`id/version` 缺失、包内缺少动作等。`--strict` 下任何警告都会失败；发布前必须零警告。

## 6. 远程更新与发布（Git 仓库）

`update.url` 指向 `homeport-update/1` 清单：

```jsonc
{
  "schema": "homeport-update/1",
  "id": "my-character",
  "version": "1.2.0",
  "channel": "stable",
  "minApp": "0.2.0",
  "releasedAt": "2026-12-15",
  "notes": ["修好尾巴"],
  "asset": {
    "url": "https://example.com/my-character-1.2.0.petpkg",
    "size": 123456,
    "sha256": "64 位十六进制"
  }
}
```

GitHub 仓库约定（对齐官方示例）：

```text
<id>/
  states.json
  README.md
  SKILL.md
  AGENTS.md
  LICENSE-ZH.txt / LICENSE-EN.txt
  idle/ working/ resting/ feedback/
  scripts/build-pack.mjs
  scripts/make-update-manifest.mjs
  .github/workflows/validate.yml
  .github/workflows/release.yml
  .gitattributes   # 文本 LF；媒体 binary
  .gitignore       # dist/
  package.json     # scripts + fflate devDependency
```

- 分支 `main`；tag 规范 `pack-<id>-v<version>`（或仓库约定 `v<version>`，但版本必须与清单一致）。
- 发布产物：`<id>-<version>.petpkg` 与 `<id>.update.json`；sha256 与 size 写入清单。
- `update.url` 推荐 jsDelivr：`https://cdn.jsdelivr.net/gh/<owner>/<repo>@latest/<id>.update.latest.json`；raw 地址大文件不稳定，作备选。
- 任何提交前先跑本地校验；CI 中 `pack:validate --strict` 必须通过；版本不一致不得发布。

## 7. 版本维护循环

1. 改素材/清单（保持 `id` 不变）。
2. 按 semver 升级 `states.json.version`（并与 `package.json.version` 同步）：修素材/改文案升 patch；加场景/状态标签/动作升 minor；破坏结构才升 major。
3. 更新 CHANGELOG/发布说明（告诉用户改了什么）。
4. 本地跑校验（`--strict`）。
5. 提交并打 tag `pack-<id>-v<version>`，推送触发 CI 发布 Release。
6. 灵坞角色库：检查更新 → 自动下载/安装 → 原子覆盖并保留上一版可回退。
7. 如果用户要求回退，使用角色库的「回退上一版」；不要直接删除 `.previous` 或手改安装目录。

## 8. 合规与安全

- 素材必须随包附带 `LICENSE-ZH.txt` / `LICENSE-EN.txt`，保留原作者署名、许可名称与链接；**不得删除或改写原许可**。
- 不得放入可执行文件、脚本恶意内容、密钥或 token。
- 路径不得含 `..` 或绝对路径；统一 NFC、正斜杠；文本统一 LF。
- 不自动转码/剪辑视频；不凭空编造素材来源与许可。

## 9. 验收清单

- [ ] `states.json` 是合法 JSON，`format=homeport-pack/2`、`id`/`version` 合法。
- [ ] 四个基础场景齐全，每场景至少一段可播放媒体。
- [ ] 状态树 8 态逐态有动作（`done`/`error` 至少落到 `feedback`）。
- [ ] `states`/`binds`/`autoDuration`/`loop:false` 符合第 2、3 节规则。
- [ ] `npm run pack:validate -- <包> --strict` 零警告。
- [ ] 许可文件齐全；`README.md` 说明安装/更新/目录结构。
- [ ] 若发布：版本号、tag、清单、sha256 一致；更新通道可被灵坞检查。

## 10. 给 Agent 的执行步骤

1. 先读现有 `states.json`、`README.md`、许可文件与目录结构，不要先改代码。
2. 只改用户要求的素材/清单；不要顺手重写无关文件。
3. 每次改完先跑校验，再向用户汇报改了什么、版本是否升级。
4. 不确定的字段查 `docs/spec/homeport-pack-2.md` 或本规则；不要猜未知格式。
5. 用户要求创建新角色时，优先生成标准包或 Git 仓库脚手架，再按第 7 节维护版本。
