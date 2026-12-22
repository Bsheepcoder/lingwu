# UI 材质系统：换肤之外的"材料"层

> 2026-12-15 · 基于 v0.4.0 源码核对（`renderer/debug/*.css`）
> 回答：除了配色，界面能不能换成水滴 / 毛茸茸 / 古堡砖 / 仙女芭比 / 变形金刚这类**材质**，并让不同角色各有合适的场景。

---

## 一、先给结论

**能，但要分成两层，而且材质只能长在"外壳"上，不能垫在文字下面。**

| 层 | 现在有什么 | 材质需要什么 | 是否要改组件 |
|---|---|---|---|
| 配色（已有） | 12 个色值 + 派生 | — | 不改 |
| **材质（本方案）** | 无 | 纹理、边缘、圆角、内阴影、模糊、裁切 | **不改 DOM**；需要给 3–5 个既有选择器各加一条声明 |
| 结构（不改） | 卡片 / 行 / 按钮 / 舞台 | — | 不动 |

代码事实：

- `components.css` 的 `.card` / `.button` / `.setting-row` / `.badge` 已经全部引用 `var(--panel)`、`var(--shadow)`、`var(--radius-*)`——**换材质就是换这些变量的值**，组件类名一个不用动。
- 目前没有任何 `backdrop-filter` / `clip-path` / `border-image` / `mask-image`（全仓 0 处）。所以"水滴、毛边、切角"这类效果需要**新增声明**，不是纯变量能变出来的。
- 舞台已经是四层（`stage-light / back / floor / vignette`，`stage.css:31-58`），天然可以承载"场景"——水波、砖墙、星尘都往这四层里塞纹理。

一句话：**配色是"换值"，材质是"换皮"**。换皮要允许我往既有选择器里加一条 `background-image`，但不需要动任何 `.tsx` 结构。

---

## 二、五种材质的可行性

| 材质 | 纯度（只改变量） | 需要新增的声明 | 判断 |
|---|---|---|---|
| 古堡砖头 | 70% | `background-image`（砖纹理）+ `background-blend-mode` | ✅ 最容易，纹理一贴就有 |
| 仙女芭比 | 60% | 多层 `radial-gradient` + `box-shadow` 光晕 | ✅ 纯渐变即可，不需要图片 |
| 变形金刚 | 55% | `clip-path` 切角 + `linear-gradient` 金属 + 1px 硬线 | ✅ 需要接受切角带来的点击区域变化 |
| 毛茸茸 | 40% | `border-image`（毛边 PNG，九宫格拉伸）或 `mask-image` 噪点 | ⚠️ 毛边靠图片，包体 +40–80KB |
| 水滴 | 30% | `backdrop-filter: blur() saturate()` + 高光 radial + 大圆角 | ⚠️ 现有背景是平色，玻璃/水需要"背后有东西"，必须同时给舞台加纹理 |

**共同前提**：材质只作用于标题栏、舞台边框、卡片外壳、按钮；正文所在的列保持实底（`--panel` 不透明）。否则 11px 中文压在砖纹/毛边/水光上，直接不合格。

---

## 三、材质令牌契约

在 `tokens.css` 里加一组**材质变量**（只增不改），默认值等于"无材质"，所以旧配置行为不变：

```css
:root {
  /* 材质：默认什么都没有 */
  --mat-image: none;          /* 纹理图 / 渐变，贴在容器上 */
  --mat-size: auto;
  --mat-repeat: repeat;
  --mat-blend: normal;        /* multiply / overlay / soft-light */
  --mat-opacity: 1;           /* 纹理整体强度 0–1 */
  --mat-edge: none;           /* 内阴影：受光/背光两条，模拟厚度 */
  --mat-backdrop: none;       /* blur(28px) saturate(160%) 之类 */
  --mat-clip: none;           /* 切角多边形 */
  --mat-stage: none;          /* 舞台纹理：水波 / 砖 / 星尘 */
  --mat-radius-md: var(--radius-md);   /* 材质可以收紧或放大圆角 */
  --mat-radius-lg: var(--radius-lg);
}
```

三种开关方式（互斥）：

| 方式 | 选择器 | 用途 |
|---|---|---|
| 全局材质 | `:root[data-material="brick"]` | 用户整屏换材质 |
| 角色推荐 | `:root[data-material-source="character"]` | 跟随角色包推荐 |
| 单块材质 | `.stage[data-material="water"]` | 只给舞台换（进阶，可选） |

**唯一需要改的 CSS（一次性，不是每个材质都改）**：

```css
.card,
.setting-row,
.button.field,
.badge {
  background-image: var(--mat-image);
  background-size: var(--mat-size);
  background-repeat: var(--mat-repeat);
  background-blend-mode: var(--mat-blend);
  box-shadow: var(--mat-edge), var(--shadow);
  border-radius: var(--mat-radius-md);
  backdrop-filter: var(--mat-backdrop);
  clip-path: var(--mat-clip);
}

.stage-light {
  background-image: var(--mat-stage), var(--stage-glow-image);
}
```

这几条加完之后，**每新增一种材质 = 一个 CSS 变量块 +（可选）一张纹理图**，不碰组件、不碰布局。

---

## 四、五种材质怎么做（可直接落地的配方）

### 1. 古堡砖头 · `brick`

```css
:root[data-material="brick"] {
  --mat-image: url("materials/brick.webp");   /* 灰砖 + 深色勾缝，无缝平铺 */
  --mat-size: 128px 96px;
  --mat-blend: multiply;
  --mat-opacity: 0.55;
  --mat-edge: inset 0 2px 0 color-mix(in srgb, var(--fg) 10%, transparent),
              inset 0 -3px 0 rgba(0, 0, 0, 0.55);
  --mat-radius-md: 3px;
  --mat-radius-lg: 4px;
  --mat-stage: url("materials/brick-dark.webp");
}
```

要点：圆角压到 3–4px（砖不会圆角）；受光边 + 背光边一起给，砖才有厚度；`multiply` 让砖纹吃进皮肤底色，不会变成贴纸。

### 2. 仙女芭比 · `fairy`

```css
:root[data-material="fairy"] {
  --mat-image:
    radial-gradient(60% 50% at 18% 6%, color-mix(in srgb, var(--primary) 26%, transparent), transparent 70%),
    radial-gradient(48% 44% at 88% 14%, color-mix(in srgb, var(--fg) 18%, transparent), transparent 72%),
    radial-gradient(1.5px 1.5px at 24% 32%, color-mix(in srgb, var(--fg) 65%, transparent) 99%, transparent),
    radial-gradient(1.5px 1.5px at 68% 18%, color-mix(in srgb, var(--fh, var(--fg)) 55%, transparent) 99%, transparent);
  --mat-size: 100% 100%, 100% 100%, 96px 96px, 128px 128px;
  --mat-repeat: no-repeat, no-repeat, repeat, repeat;
  --mat-edge: inset 0 1px 0 color-mix(in srgb, #fff 22%, transparent);
  --mat-radius-md: 18px;
  --mat-radius-lg: 24px;
  --mat-stage: radial-gradient(50% 40% at 50% 100%, color-mix(in srgb, var(--primary) 22%, transparent), transparent 72%);
}
```

要点：**闪粉只做两层 1.5px 点阵**，多了像脏点；粉紫渐变是被明令禁止的"生成感"配色，这套材质只允许在**强调色已有的皮肤**上开（青玉、香槟、樱雾），不要自带紫粉。

### 3. 变形金刚 · `mech`

```css
:root[data-material="mech"] {
  --mat-image: repeating-linear-gradient(
    135deg,
    color-mix(in srgb, var(--fg) 4%, transparent) 0 2px,
    transparent 2px 10px
  );
  --mat-blend: overlay;
  --mat-edge: inset 0 1px 0 color-mix(in srgb, var(--fg) 14%, transparent),
              inset 0 -2px 0 rgba(0, 0, 0, 0.6);
  --mat-radius-md: 2px;
  --mat-radius-lg: 2px;
  --mat-clip: polygon(0 8px, 8px 0, calc(100% - 8px) 0, 100% 8px, 100% 100%, 0 100%);
}
```

要点：切角只在**卡片与舞台**上用，按钮不用（按钮切角后点击区域会缩，且圆角悬停会跳）；金属感靠"硬高光 + 硬背光"，不要加模糊。

### 4. 毛茸茸 · `plush`

```css
:root[data-material="plush"] {
  --mat-image: url("materials/fur-noise.webp");   /* 半透明绒毛噪点，可无缝 */
  --mat-size: 160px 160px;
  --mat-blend: soft-light;
  --mat-opacity: 0.85;
  --mat-edge: inset 0 0 18px color-mix(in srgb, var(--fg) 10%, transparent),
              inset 0 -10px 24px rgba(0, 0, 0, 0.35);
  --mat-radius-md: 22px;
}
```

要点：**毛边靠 `border-image`**（毛边 PNG 九宫格），不要对整块用 `filter: blur`（会把文字一起糊掉）。绒毛噪点必须自己做，别从网上抓——素材许可会卡住发布。

### 5. 水滴 · `water`

```css
:root[data-material="water"] {
  --mat-backdrop: blur(26px) saturate(170%);
  --mat-image:
    radial-gradient(120% 80% at 22% 0%, color-mix(in srgb, #fff 26%, transparent), transparent 58%),
    radial-gradient(80% 60% at 78% 100%, color-mix(in srgb, var(--primary) 18%, transparent), transparent 66%);
  --mat-edge: inset 0 1px 0 rgba(255, 255, 255, 0.4),
              inset 0 -2px 6px rgba(0, 0, 0, 0.24);
  --mat-radius-md: 24px;
  --mat-radius-lg: 32px;
  --mat-stage: url("materials/ripple.webp");   /* 必须给舞台水纹，否则背后没东西可折射 */
}
```

要点：**水滴 = 高光 + 折射 + 大圆角**。没有背后纹理时，`backdrop-filter` 只会糊成一层灰——所以这套材质必须同时开舞台纹理；面板填充要降到 60–70% 不透明度，但**正文列不动**。

---

## 五、舞台场景：让材质"有地方发生"

材质如果只贴在卡片上，会像贴纸；贴纸感来自"背后没有世界"。舞台已经是四层结构，直接把纹理接进去：

| 材质 | `--mat-stage`（贴在 `stage-light` 层） | 附加 |
|---|---|---|
| 砖 | 砖墙平铺 + 顶部一盏灯 | 地面投影加深，像院子里 |
| 仙女 | 星尘点阵 + 暖光 | 地面加一圈柔光晕 |
| 变形 | 网格地平线 + 冷光 | 地面一道硬切线 |
| 毛茸 | 极细噪点 | 舞台底改绒布色 |
| 水滴 | 水波纹（同心圆） | 底部反光带 |

这样角色就**站在材质里**，而不是被贴在一块材质卡上。

---

## 六、让"每个角色有合适的场景"：角色推荐主题

### 数据

角色包 `states.json` 增一个可选字段（`homeport-pack/2` 不升版本）：

```jsonc
"theme": {
  "palette": "champagne",     // 皮肤 id
  "material": "water",        // 材质 id
  "stage": "ripple"           // 舞台预设
}
```

缺省不写 = 不推荐，回到用户设置。

### 优先级（写死，不给配置项）

```
用户手动锁定 > 角色包推荐 > 全局默认
```

设置页加一行「跟随角色切换主题」（已有 `setting-row` + `toggle`，不新增组件）。它只在**切换角色时**生效，不覆盖用户手动改过的选择；用户手动改一次即视为"锁定"，直到再次打开该开关。

### 为什么这条值得做

- 角色包本来就是"美术 + 场景"的载体，主题推荐属于包的一部分，不是应用配置。
- 对创作者是卖点：包作者能决定"我的角色站在水里"，这是现在没有的表达。
- 对用户是零成本：换角色 = 换场景，不需要理解"材质"这个词。

---

## 七、必须守住的四条线

1. **文字区域永远是实底。** 材质只上外壳、舞台、按钮；正文列保持 `--panel` 不透明。11px 中文在纹理上不可读，这是硬约束。
2. **材质与配色正交。** 材质不引入自己的色相，全部用 `color-mix(var(--primary)/var(--fg))` 派生——否则"砖 + 樱雾"会撞成脏粉色。唯一的例外是砖的灰，也要从 `--fg` 混出来。
3. **对比度按纹理最不利处测。** 半透明纹理下，背景会变亮或变暗，验收要按纹理的极值算，不按平均色算。
4. **`audit:ui --strict` 必须仍然 0 债。** 圆角只能引用 `--radius-*`（材质改的是 `--mat-radius-*` 的值，不是字面量）；纹理一律用 `color-mix` 或图片，不写死 hex。

---

## 八、成本与排期

| 阶段 | 内容 | 估时 | 产出 |
|---|---|---|---|
| M1 | 材质令牌 + 5 种材质（先做砖 / 仙女 / 变形，纯 CSS）+ 设置页一行切换 | 2–3d | 不新增组件，`data-material` 可切 |
| M2 | 舞台纹理 5 套 + 水滴的 backdrop 与不透明度分层 | 1–2d | 角色"站在材质里" |
| M3 | 角色包 `theme` 字段 + 「跟随角色」开关 + 校验器告警 | 0.5d | 换角色即换场景 |

素材成本：砖 / 毛边 / 水纹三张纹理需要**自制**（各 40–80KB，`webp`），不能从网上抓——角色包已经要求自带许可，UI 素材同理。

---

## 九、做不了、也不该做的

| 想法 | 判断 |
|---|---|
| 真实折射的水滴（能看见倒影） | 需要 3D / 实时渲染，Electron 面板做不了；高光 + 模糊是天花板 |
| 会动的毛毛（每根毛独立飘） | 需要 canvas/WebGL 与额外 DOM，超出"换皮"范畴 |
| 砖块有真实凹凸光影 | 需要法线贴图 + 着色器；静态纹理 + 双向内阴影足够 |
| 每种材质换一套布局 | 那是改版不是换肤；一旦允许，组件与验收都会失控 |

---

## 十、一句话

**配色可以让同一块面板换气氛，材质可以让它换"世界"**——只要材质长在外壳与舞台上，正文保持实底，这件事在现有架构里就是"一个变量层 + 五张纹理"，不需要动任何组件。而"每个角色有合适的场景"最自然的落法，是让角色包自己推荐主题，用户手动选择永远优先。
