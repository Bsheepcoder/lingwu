# 许可范围说明

本仓库**不是单一许可**。代码、文档、角色素材、字体各自走各自的许可，混用会造成真实的法律风险——所以这份文件是唯一的权威说明。

| 范围 | 路径 | 许可 |
|---|---|---|
| 源代码 | `packages/`、`apps/`（不含下两行）、`scripts/` | [Apache-2.0](LICENSE) |
| 文档 | `docs/`、`README.md`、`CONTRIBUTING.md` | CC BY 4.0 |
| 角色素材 | `apps/desktop/resources/characters/**` | **逐包单列**，见下 |
| 字体 | `apps/desktop/src/renderer/debug/fonts/**` | 按其原厂许可，见下 |

---

## 角色素材：逐包单列，不继承代码许可

角色包是**美术资产**，不能因为放在这个仓库里就默认变成 Apache-2.0。

规矩只有一条：**仓库里只允许存在"明确允许再分发"的素材。**

每个角色包目录必须自带一份 `LICENSE-ZH.txt` / `LICENSE-EN.txt`（现有格式已经是这个约定），并满足：

- 明确写出允许再分发（redistribute）
- 明确写出是否允许商用
- 写明权利人

### 当前状态：内置角色可随本软件公开分发

`apps/desktop/resources/characters/dafiyu/`（大肥鱼）由项目维护者生成并持有，采用
**CC BY-NC 4.0**：允许复制、修改、公开分发，**禁止商业使用**，须署名。
授权原文见该目录下的 `LICENSE-ZH.txt` / `LICENSE-EN.txt`。

这意味着：**代码可以商用（Apache-2.0），但内置角色不行。**
有人想基于本项目做商业发行，必须移除或替换 `dafiyu/` 目录——这条边界要在
README 里写清楚，否则用户会以为 Apache-2.0 覆盖了全部内容。

贡献新角色时的许可选项：

| 许可 | 含义 | 适合 |
|---|---|---|
| CC0 1.0 | 完全放弃权利 | 想让人随便用 |
| CC BY 4.0 | 保留署名 | 想被记住名字 |
| CC BY-NC 4.0 | 保留署名，禁止商用 | 想保留商业空间（注意：**不是**开源许可） |

## 字体：随应用打包可以，单独再分发要核对

`fonts/` 下的 Stack Sans 来自 Fontshare（Indian Type Foundry）。这类"免费字体"通常允许**嵌入到软件中随软件一起分发**，但**不允许把字体文件单独再分发或作为字体产品出售**。

行动项：

1. 把字体原厂的许可文本存到 `apps/desktop/src/renderer/debug/fonts/LICENSE.txt`
2. 确认"嵌入应用"这一用法被明确允许
3. 若不允许，换成 SIL OFL 字体（如 Inter、IBM Plex Sans），OFL 对嵌入与再分发都没有歧义

## 第三方依赖

`npm` 依赖的许可由各自的包声明（Electron MIT、fflate MIT、esbuild MIT 等），不并入本仓库的许可。
对外发布二进制前，应生成一份第三方许可清单（`THIRD-PARTY-NOTICES.md`）随发行物附上——这是 Apache-2.0 §4 对分发方的要求，也是桌面应用的常规做法。

## 关于"以后想换许可"

本项目采用 **DCO（Developer Certificate of Origin）** 而非 CLA：贡献者用 `git commit -s` 声明有权提交这段代码即可，不签署额外文件。

代价要说清楚：DCO **不授予**项目方单方面改许可的权利。所以如果将来想改成双许可 / 商业版，需要逐个贡献者的授权——这也是为什么现在就要选定一个能长期用下去的许可，而不是"先 MIT 以后再说"。
