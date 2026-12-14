# 发布流程

两个平台**分开打**，产物挂到同一个 GitHub Release 上。

## 一次发布

```bash
# 1. 改版本（两处要一致）
#    apps/desktop/package.json 的 version
#    apps/desktop/src/main/update.ts 的 APP_VERSION
vim apps/desktop/package.json apps/desktop/src/main/update.ts

# 2. 本地验一遍
npm run typecheck && npm test

# 3. 打 tag 并推
git commit -am "release: v0.2.0"
git tag v0.2.0
git push github main --follow-tags
```

首次需要先加远端：

```bash
git remote add github https://github.com/Bsheepcoder/lingwu.git
```

## 应用自动更新（electron-updater）

- 发布源固定为 GitHub Releases；`apps/desktop/package.json` 的 `build.publish` 指向 `Bsheepcoder/lingwu`，打包会生成 `resources/app-update.yml`。改仓库名必须同步这里。
- 客户端行为：启动后延迟 3s 自动检查（可在「设置 → 更新」关闭/手动检查），此后每 6 小时一次；发现新版后**由用户确认**下载与重启安装，不静默强装。
- Windows 走 NSIS 完整安装；macOS 未签名时不自动安装，界面只给“打开发布页”。
- 发布前确保 `apps/desktop/package.json` 的 `version` 与 `apps/desktop/src/main/update.ts` 的 `APP_VERSION` 一致；Release 上须带 `latest.yml` / `latest-mac.yml`（CI 已自动上传）。
- 发布后验收：装旧版 → 发新版 → 旧版启动能发现、下载、重启后版本变新版。
- 二进制升级后，`update.ts` 会在启动时丢弃旧版本的热更 `applied/previous/state`，避免旧渲染层盖住新包。

推送 tag 会触发 [release.yml](.github/workflows/release.yml)：

```
windows-latest  → npm run dist:win  → Lingwu-0.2.0-win-x64.exe
macos-latest    → npm run dist:mac  → Lingwu-0.2.0-mac-arm64.dmg / -mac-x64.dmg
                                    → Lingwu-0.2.0-mac-arm64.zip / -mac-x64.zip
  ↓ 两个 job 各自上传 artifact
publish job     → 合并产物 → 创建 Release → 附上下载表与 mac 放行说明
```

## 为什么不在 Mac 上交叉打 Windows 包

试过，会失败：

```
⨯ cannot execute cause=fork/exec .../wine-4.0.1-mac/bin/wine64: bad CPU type in executable
```

electron-builder 改写 `.exe` 的版本信息需要 wine，而它自带的 wine 4.0.1 只有 x86 版本，
在 Apple Silicon 上跑不了。让 `windows-latest` 打 Windows 包更简单，也更接近用户实际环境。

## 版本号有两个地方

| 位置 | 作用 |
|---|---|
| `apps/desktop/package.json` → `version` | 产物文件名、安装包元数据 |
| `apps/desktop/src/main/update.ts` → `APP_VERSION` | 热更新的版本基准，`compareVersion` 拿它比 |

**两处必须一致**，否则用户装了 0.2.0 的包，热更新却按 0.1.0 判定，会出现"更新到更旧的版本也不提示"。
CI 只校验 `package.json` 与 tag 一致，第二处靠人核对——这是当前已知的薄弱点。

## macOS 签名

现在 `identity: null`，即**显式不签名**。后果：

| 影响 | 说明 |
|---|---|
| 首次打开被拦 | Gatekeeper 提示"无法验证开发者"或"已损坏" |
| 放行方式 | `xattr -dr com.apple.quarantine /Applications/Lingwu.app`，或右键 → 打开 |
| electron-updater 自动安装不可用 | 这是硬限制，不是配置问题 |

拿到 Apple Developer ID 之后要改三处：

1. `build.mac.identity` 改成证书名（而不是 `null`）
2. 加 `build.mac.notarize`（或 `afterSign` 钩子调 `notarytool`）
3. CI 里注入 `CSC_LINK` / `CSC_KEY_PASSWORD` / `APPLE_ID` 等 secrets

证书与私钥**绝不能入库**，只放 GitHub Secrets。

## Windows 签名

现在没有签名，用户装的时候会看到 SmartScreen "未知发布者"，需要点"仍要运行"。
每次更新都会再提示一次。要消除就得买 OV/EV 代码签名证书。

## 产物命名

由 `build.artifactName` 决定：

```
Lingwu-${version}-${os}-${arch}.${ext}
  → Lingwu-0.2.0-win-x64.exe
  → Lingwu-0.2.0-mac-arm64.dmg
  → Lingwu-0.2.0-mac-x64.zip
```

`latest.yml` / `latest-mac.yml` / `*.blockmap` 是给将来接 `electron-updater` 用的，现在一并发布，
省得到时候回头补历史版本。

## 包里带了什么

| 内容 | 位置 | 为什么要 |
|---|---|---|
| `dist/**`、`src/renderer/**` | `app.asar` | 程序本体 |
| `resources/characters/**` | `Contents/Resources/characters`（mac）/ `resources/characters`（win） | 不进 asar，`pet-media://` 才能 `stat` 到 |
| `LICENSE`、`LICENSE-ASSETS.md` | 应用根目录 | Apache-2.0 §4 要求分发时附许可副本 |
| 大肥鱼的中英文授权 | `LICENSES/` | CC BY-NC 4.0 要求署名与许可随附 |

## 产物落在哪儿

`build.directories.output` 是 `release`，相对 **app 目录**解析，所以真实路径是：

```
apps/desktop/release/Lingwu-0.1.0-win-x64.exe
apps/desktop/release/Lingwu-0.1.0-mac-arm64.dmg
```

CI 的 upload-artifact 路径必须写成 `apps/desktop/release/*`，写成仓库根的 `release/*` 会
"No files were found"——这个错误很难看出来，因为打包阶段是成功的。

## 检查清单

发布前：

- [ ] `package.json` 与 `APP_VERSION` 版本一致
- [ ] 根脚本的 `dist:*` 结尾保留 `--`：没有它，`-- --publish never` 里的
      `--publish` 会被内层 npm 吃掉，只剩 `never`，报 `Unknown argument: never`
- [ ] `npm run typecheck && npm test` 全绿
- [ ] 本机跑过一次 `npm run dist:mac`，安装包能打开（未签名时记得 `xattr`）
- [ ] Release 说明里的下载表与实际文件名对得上

发布后：

- [ ] 在 Windows 上真机装一次（**每次发版都做**，这是唯一能证明 Windows 没坏的证据）
- [ ] 在 macOS 上装一次，确认 Gatekeeper 文案与说明一致
- [ ] 面板 → 设置 → 更新目录，路径存在且可写
