# 角色包标准 v2（`homeport-pack/2`）

Homeport 认三种清单，优先级从高到低：

1. `homeport-pack/2`（本规范，推荐）
2. `pet-pack-state/1`（`states.json`，产品包旧格式）
3. `character-forge/1`（`character.json`，旧格式）

v2 只是在旧结构上增加了**身份与版本**，动作/场景结构与 `pet-pack-state/1` 相同；因此旧的 `states.json` 只要补上 `id`/`version` 就是 v2。

## 最小示例

```jsonc
{
  "format": "homeport-pack/2",
  "id": "dafiyu",
  "version": "1.2.0",
  "channel": "stable",
  "name": "大肥鱼",
  "description": "一条住在桌面右下角的大肥鱼。",
  "author": "husile",
  "license": "CC-BY-NC-4.0",
  "homepage": "https://example.com/dafiyu",
  "minApp": "0.2.0",
  "update": { "url": "https://example.com/dafiyu.update.json" },
  "states": {
    "idle": {
      "label_zh": "待机",
      "actions": [
        { "scene": "东张西望", "animation": "idle/a.webm", "loop": true }
      ]
    },
    "working": { "label_zh": "工作", "actions": [] },
    "resting": { "label_zh": "休息", "actions": [] },
    "feedback": { "label_zh": "反馈", "actions": [] }
  },
  "portrait": "portrait.png"
}
```

## 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `format` | 是 | 固定 `homeport-pack/2` |
| `id` | 是（想要原地更新/同步时） | `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`；安装目录就是它 |
| `version` | 是（想要自动更新时） | semver，如 `1.2.0` / `1.2.0-beta.1` |
| `channel` | 否 | `stable` / `beta`（目前只展示，不参与筛选） |
| `name` | 否 | 显示名，缺省「未命名角色」 |
| `description` | 否 | 一句话介绍 |
| `author` / `license` / `homepage` | 否 | 展示与合规用 |
| `minApp` | 否 | 低于此版本的应用不装（远程更新时校验） |
| `persona` | 否 | 默认性格预设，16 型之一（如 `ENFP` / `ISTJ`）。只在创建角色实例时作为初值；包升级不覆盖已有性格 |
| `appearance` | 否 | 角色自带的世界气质建议：`{ themeId, accentId?, mode? }`。只引用官方主题与它审核过的强调色；不写就保持用户当前主题 |
| `update.url` | 否 | 远程更新清单地址（HTTPS） |
| `states` | 是 | 场景 → 动作列表，见下 |
| `portrait` | 否 | 面板头像；也认根目录的 `portrait.png` / `master.png` |

`appearance.themeId` 必填且必须是官方主题（`native` / `glass` / `studio` / `organic` / `atelier` / `lab`）；
`accentId` 必须属于该主题，非法时回退主题默认色；`mode` 仅接受该主题支持的 `light` / `dark`。
角色包只提供建议，实际是否采用由用户在「外观」里决定；密度与动效属于用户偏好，角色包不能覆盖。

## 场景与动作

- 四个基础场景：`idle`（等待）、`working`（工作）、`resting`（休息）、`feedback`（反馈）。
  它们分别映射到状态机的 `idle / work / rest / alert` 组。
- 缺少基础场景**只警告不拒绝**；相关状态会按回落链播放。
- 自定义场景 key 原样保留。**扩展场景**可写顶层 `binds`（统一状态名数组），
  写了才参与状态映射并优先于基础场景；不写则只能在场景页查看与面板手动试播。
  基础场景写 `binds` 会被忽略（基础场景的服务状态由默认映射决定）。
- 每个动作：
  ```jsonc
  { "scene": "显示名", "animation": "idle/a.webm", "loop": true,
    "states": ["thinking"], "autoDuration": [90000, 180000] }
  ```
  `animation` 必须是包内相对路径，扩展名仅限
  `.webm / .mp4 / .png / .jpg / .jpeg / .webp / .svg / .gif`。
  `states` 为可选的 8 态子集（`offline idle thinking working waiting done paused error`），
  只在所属场景的有效状态内再缩小；`states: []` 视为声明过但全部非法，动作不参与自动选择。
  `autoDuration` 可选，`[min, max]` 毫秒，用于无 Agent 自动流转停留时长。
  `loop: false` 只允许出现在只标 `done` / `error` 的动作上，其余会被告警并强制循环。
- 同目录/不同目录下的同名文件会被安全重命名，不会互相覆盖。
- 单个动作找不到或格式不支持会被跳过，不会让整只角色导入失败。
- 缺失基础场景只告警不拒绝；扩展场景绑定失效时自动落回基础场景回落链。

## 旧格式兼容

- `character-forge/1`：`actions[]` + `group_name`；没有 `id/version`，按一次性角色导入（不能原地更新）。
- `pet-pack-state/1`：`states` 结构；补上 `id/version/format` 即升级为 v2。

## 安装与更新语义

- 有 `id` 的包装到 `characters/<id>/`；同 id 再导入是**原子覆盖更新**，旧版保留一格可回退。
- 没有 `id` 的包装到随机目录，不参与更新/同步。
- 导入时会在角色目录留一份 `pack.zip`，供多端同步上传。

## 远程更新清单

`update.url` 指向：

```jsonc
{
  "schema": "homeport-update/1",
  "id": "dafiyu",
  "version": "1.2.0",
  "channel": "stable",
  "minApp": "0.2.0",
  "releasedAt": "2026-12-11",
  "notes": ["修好尾巴"],
  "asset": {
    "url": "https://example.com/dafiyu-1.2.0.petpkg",
    "size": 123456,
    "sha256": "64 位十六进制",
    "signature": "ed25519:base64（可选）"
  }
}
```

也可以提供一个 registry：

```jsonc
{
  "characters": {
    "dafiyu": "https://example.com/dafiyu.update.json"
  }
}
```

## 校验

```bash
npm run pack:validate -- path/to/pack.zip
npm run pack:validate -- path/to/pack.zip --strict --json
```

校验器只读、不落盘；第三方产线可以直接接它做发布前检查。
