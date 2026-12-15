# 发布流程

两个平台**分开打**，产物挂到同一个 GitHub Release 上。

## 一次发布

```bash
# 1. 改版本（三处要一致）
#    apps/desktop/package.json 的 version
#    apps/desktop/src/main/update.ts 的 APP_VERSION
#    package-lock.json 的 apps/desktop.version
vim apps/desktop/package.json apps/desktop/src/main/update.ts package-lock.json

# 2. 本地验一遍
npm run typecheck && npm test && npm run verify:app-update:ui

# 3. 打 tag 并推
git commit -sam "release: v0.3.5"
git tag v0.3.5
git push origin main --follow-tags
git push github main --follow-tags
```

推送 tag 会触发 [release.yml](.github/workflows/release.yml)：

```
windows-latest  → npm run dist:win  → Lumi-0.2.0-win-x64.exe
macos-latest    → npm run dist:mac  → Lumi-0.2.0-mac-arm64.dmg / -mac-x64.dmg
                                    → Lumi-0.2.0-mac-arm64.zip / -mac-x64.zip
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

## 版本号有三个地方

| 位置 | 作用 |
|---|---|
| `apps/desktop/package.json` → `version` | 产物文件名、安装包元数据 |
| `apps/desktop/src/main/update.ts` → `APP_VERSION` | 热更新的版本基准，`compareVersion` 拿它比 |
| `package-lock.json` → `packages["apps/desktop"].version` | workspace 锁文件版本 |

**三处必须一致**，否则用户装新包后，热更新或应用更新仍可能按旧版本判断。
单测会核对三处一致，Release 工作流还会核对 `package.json` 与 tag、`APP_VERSION` 以及更新清单中的版本。

## macOS 签名

现在 `identity: null`，即**显式不签名**。后果：

| 影响 | 说明 |
|---|---|
| 首次打开被拦 | Gatekeeper 提示"无法验证开发者"或"已损坏" |
| 放行方式 | `xattr -dr com.apple.quarantine /Applications/Lumi.app`，或右键 → 打开 |
| electron-updater 自动安装不可用 | 这是硬限制，不是配置问题 |

拿到 Apple Developer ID 之后要改三处：

1. `build.mac.identity` 改成证书名（而不是 `null`）
2. 加 `build.mac.notarize`（或 `afterSign` 钩子调 `notarytool`）
3. CI 里注入 `CSC_LINK` / `CSC_KEY_PASSWORD` / `APPLE_ID` 等 secrets

证书与私钥**绝不能入库**，只放 GitHub Secrets。

## Windows 签名

现在没有签名，用户装的时候会看到 SmartScreen "未知发布者"，需要点"仍要运行"。
每次更新都会再提示一次。要消除就得买 OV/EV 代码签名证书。

## Electron 二进制与架构

Electron 42+ 不在 `npm install` 时下载二进制。打包时 electron-builder 会按目标架构分别下载；**不要**把 `node_modules/electron/dist` 配成 `electronDist` 跨架构复用，否则 x64 产物会装进 arm64 二进制。

国内网络可以在本地打包时临时指定镜像：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm run dist:mac -- --publish never
```

CI（GitHub Actions）直连官方源即可。

## 产物命名

由 `build.artifactName` 决定：

```
Lumi-${version}-${os}-${arch}.${ext}
  → Lumi-0.2.0-win-x64.exe
  → Lumi-0.2.0-mac-arm64.dmg
  → Lumi-0.2.0-mac-x64.zip
```

`latest.yml` / `latest-mac.yml` 是 `electron-updater` 的更新源；Windows 当前禁用差分下载，
始终下载完整安装包并校验 sha512，避免差分回退导致的进度重置。打包后 `verify:release`
会逐个核对清单版本、文件名、大小与 sha512。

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
apps/desktop/release/Lumi-0.1.0-win-x64.exe
apps/desktop/release/Lumi-0.1.0-mac-arm64.dmg
```

CI 的 upload-artifact 路径必须写成 `apps/desktop/release/*`，写成仓库根的 `release/*` 会
"No files were found"——这个错误很难看出来，因为打包阶段是成功的。

## 检查清单

发布前：

- [ ] `package.json` 与 `APP_VERSION` 版本一致
- [ ] 根脚本的 `dist:*` 结尾保留 `--`：没有它，`-- --publish never` 里的
      `--publish` 会被内层 npm 吃掉，只剩 `never`，报 `Unknown argument: never`
- [ ] `npm run typecheck && npm test` 全绿
- [ ] `npm run verify:app-update:ui` 通过；Release 工作流的 Windows job 也会执行
- [ ] `npm run verify:release` 在正式打包后通过
- [ ] 本机跑过一次 `npm run dist:mac`，安装包能打开（未签名时记得 `xattr`）
- [ ] Release 说明里的下载表与实际文件名对得上

发布后：

- [ ] 在 Windows 上从上一版本真实升级一次：确认标题栏下载后进入“重启安装”，点击后旧进程退出、新版自动启动且设置保留
- [ ] 在 macOS 上装一次，确认 Gatekeeper 文案与说明一致
- [ ] 面板 → 设置 → 更新目录，路径存在且可写
