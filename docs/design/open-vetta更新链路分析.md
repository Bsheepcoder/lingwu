# open-vetta 更新链路分析

> v1.0 · 2026-12-10 · 对象：`D:\PROJECT\open-vetta`（Electron + electron-updater + Squirrel.Mac / Inno Setup）
> 读的是源码与它自己的两份维护手册，**没有真机跑过它的更新流程**，实测数据引自其文档。

---

## 零、先纠正一个前提

**它不是热更新。** 没有任何一条路径能在不重启的情况下换掉应用代码：

| 平台 | 生效方式 | 用户可感知 |
|---|---|---|
| macOS | Squirrel.Mac 原地替换 `.app`，**退出后**由 ShipIt 助手完成解包与验签 | 必须重启 |
| Windows | Inno 静默展开到新版本目录 → 改指针 → 启动新 exe | 必须重启 |

这与本项目（宠坞）那条"解开 zip 换渲染层、两个窗口 reload、进程不动"的路径是**两种不同的东西**。只有"把新版本弄到用户机器上"这一层是共同问题。

它真正做对的是另一件事：**把"检查 → 下载 → 本地准备 → 激活"拆成四段，每段有独立状态、独立超时、独立失败语义**。这是可以借的。

---

## 一、三层，边界很硬

| 层 | 文件 | 只负责 | 不知道 |
|---|---|---|---|
| 状态机 | [updater-service.ts](<D:\PROJECT\open-vetta\apps\desktop\src\main\updater-service.ts>) | phase、自动下载、重试、超时、重查时机 | 任何平台细节 |
| 平台适配 | [updater-engine.ts](<D:\PROJECT\open-vetta\apps\desktop\src\main\updater-engine.ts>) | electron-updater 调用、进度压缩、等待原生暂存事件 | UI 与重试策略 |
| 安装器 | Squirrel.Mac / [inno-windows-update.ts](<D:\PROJECT\open-vetta\apps\desktop\src\main\inno-windows-update.ts>) | 解包、验签、写盘、切换版本 | 进度条怎么画 |

装配在 [updater.ts](<D:\PROJECT\open-vetta\apps\desktop\src\main\updater.ts>)：按平台注入 `InnoWindowsUpdateController` 或原生 `autoUpdater` 事件源，再交给同一个 `UpdaterService`。

**这条边界的实际收益**：`updater-service.ts` 完全平台无关，两端共用一套重试与超时；平台差异只落在"谁把文件装进去"。

---

## 二、状态机：七态 + 一组时间参数

```
idle → checking → available → downloading → ready → installing → error
```

| 参数 | 值 | 为什么是这个数 |
|---|---|---|
| 自动下载延迟 | 20s | 发现更新后不立刻抢带宽，用户可能正在开会 |
| 自动下载重试 | 30s / 120s / 600s | 三次递增，之后放弃 |
| 下载停滞超时 | 120s | 无任何进度事件即判卡死 |
| 本地准备超时 | 600s | 暂存阶段零事件，用长兜底而不是停滞超时 |
| 周期重查 | 2h | 长期不退出应用的人也要能收到更新 |
| 补查最小间隔 | 30min | 唤醒、开设置菜单都可能连发，太近就跳过 |

**自动与手动的失败语义不同**（这一点容易漏）：自动下载失败 → 退回 `available` 等下次重试；手动点击失败 → 进 `error` 并把消息显示出来。

`allowDowngrade = false`、`disableWebInstaller = true`、`autoDownload = false`（自己管那 20 秒）。Windows 上 `autoInstallOnAppQuit = false`——因为它自己管版本目录，不能交给 electron-updater 去"退出时装"。

---

## 三、两端的关键差异：能不能回退

**Windows 有回退，macOS 没有。** 这不是疏忽，是安装机制决定的。

Windows 用版本目录 + 指针：

```
%LOCALAPPDATA%\Vetta\
  current.json          { version, previousVersion, pending }
  versions\<version>\   Vetta.exe + resources/app.asar + .install-complete
```

激活只做三件事：原子写 `current.json`（`pending=true`）→ `app.relaunch({execPath: 新版 exe})` → 退出旧进程。新版本启动后 `markCurrentVersionHealthy()` 把 `pending` 置 false，并**只保留当前与上一版**。若新版本在健康确认前退出，下次启动读到 `pending` 就回退上一版。

macOS 是 Squirrel 原地替换 `.app`，装坏了只能重装——它自己的文档把这条列为"当前边界"。

---

## 四、进度语义：0–90 是网络，之后是本地

两端都把 electron-updater 的真实进度压缩进 `0–90%`：

```ts
percent: Math.min(90, progress.percent * 0.9)
```

| 区间 | 含义 |
|---|---|
| 0–90% | 网络下载 / 差分重建 |
| 91–99%（Win） | Inno 展开数千个文件 |
| 90% 静止（Mac） | Squirrel 解包验签，不上报进度 |
| 100% | 可重启 |

这么做的目的不是好看，是**排障语义**：用户说"卡在 90%"，就说明不是网络问题。项目文档反复引用这条。

---

## 五、差分下载的三个必要条件

| 需要 | 来源 | 坑 |
|---|---|---|
| 新版 blockmap | 随产物发布 | 缺 blockmap 就退化为全量 |
| **旧版** blockmap | 由新版 URL 推出版本号替换 | **旧版本的 blockmap 不能从 CDN 删** |
| 本地基线 `update.zip` | electron-updater 下载完成后自留一份 | DMG 首装没有基线，第一次必全量 |

Windows 实测：250 MB 只下 741 KB。macOS 同样改动却下 29%——公证要求每个 Mach-O 带 Apple 安全时间戳，每次重新签名都会让所有二进制尾部变化。它的文档明确写"不要拿 Windows 的比例做 mac 的验收标准"。

---

## 六、发布侧：清单最后传，版本化对象不可覆盖

- 先传产物（`immutable`，一年缓存）→ 公网 HEAD 验证 → **最后**传 `latest.yml`（60s 短缓存）→ 再验证。
- 版本化对象已存在时：大小与 `sha512` 一致视为幂等跳过；内容不同则**拒绝覆盖**。"改了代码必须换版本号"。
- 双架构各自构建、各自改名 `latest-mac-<arch>.yml`，发布前合并——因为 electron-builder 两次构建会互相覆盖同名清单。

---

## 七、前端呈现：只在 ready 时提示，从不自动弹窗

[useSidebarUpdateButtonModel.ts](<D:\PROJECT\open-vetta\apps\desktop\src\renderer\domains\project\components\sidebar\update\useSidebarUpdateButtonModel.ts>) 整个返回值只有一句判断：

```ts
if (state.phase !== "ready") return null;
```

下载中、可更新、出错——侧栏都不出现图标。只有"装好了、等你重启"才提示。状态变化通过 `onStateChanged` 镜像进 jotai atom，对话框按 phase 显示不同内容。

开发期还有一个 `__previewUpdate()` 开关，用仓库里的发布说明模拟"更新已就绪"，专门用来调这个 UI——生产构建不含这段。

---

## 八、五个最值得看的真机坑

它的两份文档列了 19 个历史问题，其中五个是"代码看着对、真机全错"的典型：

| # | 现象 | 根因 |
|---|---|---|
| 1 | 点"重启"后应用不退出，版本没变 | Squirrel 走 `NSApp terminate`，任一窗口 `preventDefault()` 取消整个终止；其窗口 close 守卫默认改成隐藏 |
| 2 | 重启后应用不露面，只有进程在跑 | ShipIt 以 launchd daemon 拉起，窗口 `show()` 了但不激活；靠退出前打标记、启动时消费一次来抢焦点 |
| 3 | 进度到 100% 却报"下载失败"，其实已装好 | electron-updater 在喂完 ZIP 时就 resolve，之后无进度事件，120s 停滞超时误判 |
| 4 | 提示重启过早 | 在 electron-updater resolve 时就置 ready，而 Squirrel 还没暂存完 |
| 5 | Intel 机器报 `ERR_UPDATER_ZIP_FILE_NOT_FOUND` | 只构建了 arm64，清单被按架构过滤空 |

共同点：**每一条都不是逻辑错误，而是"某一层的完成信号不可靠"**。所以它的修法从来不是加判断，而是换信号源（等原生事件 / 加阶段回调 / 打标记）。

---

## 九、对宠坞的取舍

### 9.1 我们已经比它"热"

| 维度 | open-vetta | 宠坞 |
|---|---|---|
| 换渲染层 | 要重启 | **进程不动**，两个窗口 reload |
| 回滚 | Windows 有、macOS 无 | **两个平台都有**（启动哨兵 + broken 目录） |
| 安装包 / 签名 | 必需（未签名 mac 根本不能更新） | 不需要（只发内测） |
| 差分下载 | 有（收益大，包 240 MB） | 无（渲染层包只有几百 KB，收益近零） |
| 发布流水线 | R2 + 公网校验 + 清单后置 | 本地目录投递 |

结论：**它的"整包更新"那套不该抄**——那需要签名、公证、安装器、CDN，与一阶段"不签名、只内测"的定位直接冲突。

### 9.2 该抄的四条

| 条目 | 宠坞现状 | 要补什么 |
|---|---|---|
| **状态机粒度** | `available / applied / error` 三个字段 | 补 `downloading / verifying / applying`，让界面能说清"在干什么" |
| **两档超时** | 没有超时 | 停滞超时（打包/下载无进展）+ 解压兜底，否则一次卡死就永远挂着 |
| **周期重查** | 只在启动与手动 | 投放箱里丢包不会自己出现，用户以为没生效 |
| **清单最后落地 + 版本不可覆盖** | `update.json` 指向同名 zip | 同名覆盖是隐患；按版本命名，清单最后写 |

### 9.3 明确不抄

- electron-updater / Squirrel / Inno：一阶段不做签名与安装包。
- R2 / GitHub Releases 流水线：内测走本地目录就够。
- 差分下载：包太小，收益抵不上复杂度。
- 自动下载 20 秒延迟：我们本来就是用户手动点，没有"抢带宽"问题。

---

## 十、这份分析的边界

- **没有真机验证**。所有平台行为引自它的源码与文档，我未在 macOS / Windows 上跑过它的更新。
- **没有跑它的 e2e**（`e2e/updater.e2e.ts` 需要打包产物与测试 feed）。
- 文档里的实测数字（741 KB / 29% / 3.4 秒）是它自己记录的，不是本次测量。
- 我读的是当前工作副本，若上游有更新，结论需重核。