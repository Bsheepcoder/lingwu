/**
 * 应用面板。**一个固定窗口，六个视图**。
 *
 * 四条尺寸规则（改之前先读）：
 *  1. **窗口尺寸固定 1000×640**。切视图不改变窗口，所以左栏的角色永远是同一块、
 *     同一个位置——"所有面板左侧不变"是这么落地的，不是靠每个视图自己画一遍。
 *  2. **无边框**。不要系统标题栏：它是这个产品里唯一一块"不属于这里"的灰。
 *     拖拽靠页面顶部一条 `-webkit-app-region: drag` 的窄带，关闭按钮在右上角。
 *  3. **左栏由页面画，不由主进程画**。主进程只管窗口多大。
 *  4. `useContentSize`：这 1000×640 是内容区。
 */

import { app, BrowserWindow, dialog } from "electron";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { capturePngWithTimeout, waitForFlag } from "./boot-wait";
import {
  PackError,
  buildExportPack,
  importPack,
  toImportResult,
  type ImportedCharacter,
} from "./character-store";
import { wireDevTools } from "./devtools";
import { DEFAULT_ZIP_LIMITS } from "./zip-safe";
import type { StateHost } from "./state-host";
import type {
  CharacterSummary,
  CharacterUpdateStatus,
  DebugStatus,
  ExportResult,
  GitHubSyncStatus,
  ImportResult,
  PanelView,
} from "../shared/ipc";

const WIDTH = 1000;
const HEIGHT = 640;

export class DevPanel {
  private win: BrowserWindow | undefined;
  private view: PanelView = "panel";
  /** 状态树观察的角色；切到别的视图后仍保留，回来时不至于丢上下文。 */
  private treeCharacterId: string | undefined;
  /** 渲染层入口。热更新后会指向 userData 里的那份。 */
  private htmlPath: string;

  constructor(
    private readonly opts: {
      preloadPath: string;
      /** 应用图标（开发态任务栏用；打包态由 exe 图标接管）。 */
      iconPath?: string;
      htmlPath: string;
      charactersRoot: string;
      host: StateHost;
      beginImport: () => (character: ImportedCharacter) => Promise<void>;
      onCharacterUpdated: (character: ImportedCharacter) => Promise<void>;
      /** 角色清单由主进程装配（要读两处目录，还要标出当前在用哪只）。 */
      listCharacters: () => Promise<CharacterSummary[]>;
      /** 按 id 取完整角色（导出时用）。 */
      loadCharacter: (id: string) => Promise<ImportedCharacter | undefined>;
      /** 设置页底部的版本号；热更后要显示实际生效版本。 */
      versionInfo?: () => { appVersion: string; effectiveVersion: string };
      /** 角色更新状态（服务在 main 里）。 */
      characterUpdates: () => CharacterUpdateStatus;
      /** GitHub 同步状态（服务在 main 里）。 */
      sync: () => GitHubSyncStatus;
      /** 按 URL 导入（网络实现在 main 里，面板只负责回执）。 */
      importUrl: (url: string) => Promise<ImportResult>;
      /** 面板获得焦点时通知主进程；用于节流刷新应用更新状态。 */
      onFocus?: () => void;
      /**
       * 只有 main 能装配的那几块状态（感知、Agent、应用更新）。
       *
       * 为什么必须放在 build() 里：pushStatus() 走 build() 推给渲染层，
       * 漏掉这些字段时渲染层会拿到“少一块”的状态——例如应用更新按钮因为
       * `appUpdate` 为空而直接 return，点了没有任何反应。
       */
      statusExtra: (characters: CharacterSummary[]) => Promise<Partial<DebugStatus>>;
    },
  ) {
    this.htmlPath = opts.htmlPath;
  }

  open(view?: PanelView): void {
    if (view) this.view = view;

    if (this.win && !this.win.isDestroyed()) {
      this.win.show();
      this.win.focus();
      void this.pushStatus();
      return;
    }

    this.win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      useContentSize: true,
      // 无系统标题栏：顶部那条灰和这个产品无关。拖拽与关闭由页面自己提供。
      frame: false,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      title: "灵坞",
      show: false,
      backgroundColor: "#131210",
      ...(this.opts.iconPath ? { icon: this.opts.iconPath } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // 被遗住时 Chromium 会降频：状态推送会卡、主题过渡会停在半途。
        backgroundThrottling: false,
        preload: this.opts.preloadPath,
      },
    });

    this.win.setMenuBarVisibility(false);
    wireDevTools(this.win);
    // 面板不应该被页面导航到别处：外部链接统一走 shell:open-external。
    this.win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    this.win.webContents.on("will-navigate", (e) => e.preventDefault());
    this.win.webContents.on("will-prevent-unload", (event) => {
      const owner = this.win;
      if (!owner || owner.isDestroyed()) return;
      // 同步对话框会卡死整个主进程（状态推送/桌宠都停转）；改成异步确认。
      event.preventDefault();
      void dialog
        .showMessageBox(owner, {
          type: "warning",
          buttons: ["继续退出", "留在此页"],
          defaultId: 1,
          cancelId: 1,
          message: "有尚未保存的修改",
          detail: "继续退出会丢失未保存的身份或性格名称修改。",
        })
        .then(({ response }) => {
          if (response !== 0) return;
          if (!this.win || this.win.isDestroyed()) return;
          this.discardDraftsAndClose();
        })
        .catch(() => undefined);
    });
    // 和桌宠窗同一个坑：`ready-to-show` 不保证会来。两条路都铺。
    this.win.once("ready-to-show", () => this.show());
    void this.win.loadFile(this.htmlPath);
    this.win.on("focus", () => this.opts.onFocus?.());
    this.win.webContents.on("did-finish-load", () => {
      this.show();
      void this.pushStatus();
      if (this.pendingToast) {
        const t = this.pendingToast;
        this.pendingToast = undefined;
        this.win?.webContents.send("panel:toast", t);
      }
    });
    this.win.on("closed", () => {
      this.win = undefined;
      this.shown = false;
    });
  }

  private shown = false;
  /** 页面还没加载完时收到的回执，先存着——直接 send 会丢。 */
  private pendingToast: { text: string; kind: "ok" | "error" } | undefined;

  private show(): void {
    if (this.shown || !this.win || this.win.isDestroyed()) return;
    this.shown = true;
    this.win.show();
    this.win.focus();
  }

  getView(): PanelView {
    return this.view;
  }

  /** 当前面板窗口的 webContents id；窗口未创建时为 undefined（用于 IPC 来源校验）。 */
  webContentsId(): number | undefined {
    if (!this.win || this.win.isDestroyed()) return undefined;
    return this.win.webContents.id;
  }

  /** 面板窗口是否还开着（macOS 点 Dock 图标时据此重新打开）。 */
  isOpen(): boolean {
    return Boolean(this.win && !this.win.isDestroyed());
  }

  setView(view: PanelView): Promise<void> {
    this.view = view;
    return this.pushStatus();
  }

  /** UI 审计期间屏蔽鼠标命中，避免用户指针或其它自动化误点导航干扰测量。 */
  isolatePointerForAudit(): void {
    if (this.win && !this.win.isDestroyed()) this.win.setIgnoreMouseEvents(true);
  }

  setTreeCharacter(id: string): void {
    this.treeCharacterId = id;
  }

  /** 状态树观察的角色；没指定时由渲染层退回当前角色。 */
  getTreeCharacter(): string | undefined {
    return this.treeCharacterId;
  }

  /** 热更新后重新加载渲染层（不重建窗口，位置与尺寸不变）。 */
  reload(htmlPath?: string): Promise<void> {
    if (htmlPath) this.htmlPath = htmlPath;
    if (!this.win || this.win.isDestroyed()) return Promise.resolve();
    this.shown = false;
    return this.win.loadFile(this.htmlPath).then(() => undefined);
  }

  /**
   * 等渲染层自己报告启动完成。
   *
   * 不用 `did-fail-load`：语法错、运行时异常、缺资源导致的黑屏都不会触发它。
   * 每轮探测自己带超时（见 boot-wait.ts）——否则脚本抛错时
   * `executeJavaScript` 会挂住，这里就永远不会返回 false，回滚也不会发生。
   */
  async waitBooted(expr: string, timeoutMs = 2500): Promise<boolean> {
    return waitForFlag(this.win, expr, timeoutMs);
  }

  /**
   * 在隐藏窗口里验证一份面板渲染层。
   *
   * 启动时面板通常是关着的，不能靠“用户下次打开”才发现 debug.js 坏了。
   * 只更新真正走到这一步时才会调用，不会影响日常启动。
   */
  async probe(htmlPath: string, timeoutMs = 3000): Promise<boolean> {
    const win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      useContentSize: true,
      frame: false,
      show: false,
      backgroundColor: "#131210",
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        preload: this.opts.preloadPath,
      },
    });
    try {
      await win.loadFile(htmlPath);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          if (await win.webContents.executeJavaScript("window.__PANEL_BOOTED__ === true")) {
            return true;
          }
        } catch {
          /* 页面还在执行，下一轮再试 */
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      return false;
    } catch {
      return false;
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  }

  /**
   * 让面板弹一句回执。用于主进程自己发起的操作（双击坏包、切换角色失败）：
   * 这些路径不走 IPC 返回，没有它用户就只能看到"什么都没发生"。
   */
  toast(text: string, kind: "ok" | "error" = "ok"): void {
    // 窗口还没建、或刚建还在导航：直接 send 会被静默丢弃。
    // 这两种情况都必须排队——开机导入失败时面板根本没开过。
    if (!this.win || this.win.isDestroyed() || !this.shown) {
      this.pendingToast = { text, kind };
      return;
    }
    this.win.webContents.send("panel:toast", { text, kind });
  }

  /** 冒烟/诊断用：在页面里求一个表达式，原样返回结果（可以取 DOM 尺寸）。 */
  async evaluate(expr: string): Promise<unknown> {
    if (!this.win || this.win.isDestroyed()) return undefined;
    try {
      return await this.win.webContents.executeJavaScript(expr);
    } catch (e) {
      // 探针失败时必须留下原因，否则报告只会写“没有数据”，没法修。
      console.error(`[panel] evaluate failed: ${String(e)}`);
      return undefined;
    }
  }

  /** 冒烟用：截当前面板（热更新后能直接看到横幅处于哪个阶段）。 */
  async capturePng(): Promise<Buffer | undefined> {
    // 渲染层坏掉时 capturePage 会挂住，报告就永远写不出来——带超时。
    return capturePngWithTimeout(this.win);
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) this.win.close();
  }

  /** 用户在“未保存修改”确认里选择继续退出时使用：绕过 beforeunload 守卫直接关闭。 */
  private discardDraftsAndClose(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.removeAllListeners("will-prevent-unload");
    this.win.close();
  }

  minimize(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.minimize();
  }

  /** 弹出文件选择 → 导入 → 通知主流程。 */
  async pickAndImport(): Promise<ImportResult> {
    const activate = this.opts.beginImport();
    const picked = await dialog.showOpenDialog({
      title: "选择角色包",
      filters: [{ name: "角色包", extensions: ["zip", "petpkg"] }],
      properties: ["openFile"],
    });

    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, code: "CANCELED", message: "已取消", warnings: [] };
    }
    const first = picked.filePaths[0];
    if (!first) return { ok: false, code: "CANCELED", message: "已取消", warnings: [] };
    return this.importFromPath(first, { activate });
  }

  /** 给某个已安装角色手动导入新版本；只有当前正在用它时才切换。 */
  async pickAndImportUpdate(summary: CharacterSummary): Promise<ImportResult> {
    const picked = await dialog.showOpenDialog({
      title: `更新「${summary.name}」`,
      filters: [{ name: "角色包", extensions: ["zip", "petpkg"] }],
      properties: ["openFile"],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, code: "CANCELED", message: "已取消", warnings: [] };
    }
    const first = picked.filePaths[0];
    if (!first) return { ok: false, code: "CANCELED", message: "已取消", warnings: [] };
    return this.importFromPath(first, {
      expectedPackId: summary.meta.packId,
      targetId: summary.builtin
        ? `hot_${summary.id.startsWith("builtin_") ? summary.id.slice("builtin_".length) : summary.id}`
        : summary.id,
    });
  }

  /** 把角色包另存为 v2 包；默认落到下载目录。 */
  async exportCharacter(id: string): Promise<ExportResult> {
    const character = await this.opts.loadCharacter(id);
    if (!character) {
      return { ok: false, message: "找不到这个角色", warnings: [] };
    }
    const packed = await buildExportPack(character);
    const saved = await dialog.showSaveDialog({
      title: `导出「${character.view.name}」`,
      defaultPath: path.join(app.getPath("downloads"), packed.filename),
      filters: [{ name: "角色包", extensions: ["petpkg", "zip"] }],
    });
    if (saved.canceled || !saved.filePath) {
      return { ok: false, message: "已取消", warnings: [] };
    }
    const target = /\.(zip|petpkg)$/i.test(saved.filePath)
      ? saved.filePath
      : `${saved.filePath}.petpkg`;
    await writeFile(target, packed.bytes);
    return {
      ok: true,
      message: `已导出 ${path.basename(target)}`,
      path: target,
      warnings: [...new Set([...character.warnings, ...packed.warnings])],
    };
  }

  async importFromPath(
    file: string,
    opts: {
      expectedPackId?: string;
      targetId?: string;
      activate?: (character: ImportedCharacter) => Promise<void>;
    } = {},
  ): Promise<ImportResult> {
    const activate = opts.targetId ? this.opts.onCharacterUpdated : opts.activate ?? this.opts.beginImport();
    try {
      // 先 stat 再读：超大文件不应该先吃满内存。上限与 zip 解压上限保持同一口径。
      const info = await stat(file);
      if (info.size > DEFAULT_ZIP_LIMITS.maxTotalBytes) {
        const maxMb = Math.round(DEFAULT_ZIP_LIMITS.maxTotalBytes / 1024 / 1024);
        throw new PackError(`角色包超过 ${maxMb}MB，已拒绝`, "TOO_LARGE");
      }
      const bytes = await readFile(file);
      const character = await importPack(new Uint8Array(bytes), this.opts.charactersRoot, {
        expectedPackId: opts.expectedPackId, targetId: opts.targetId,
      });
      this.invalidateCharacters();
      await activate(character);
      void this.pushStatus();
      const version = character.meta.version ? ` ${character.meta.version}` : "";
      return {
        ok: true,
        code: character.updated ? "UPDATED" : "IMPORTED",
        message: `${character.updated ? "已更新" : "已导入"}：${character.view.name}${version}（${character.view.actions.length} 个动作）`,
        meta: character.meta,
        warnings: character.warnings,
        updated: character.updated,
        previousVersion: character.previousVersion,
      };
    } catch (e) {
      void this.pushStatus();
      return toImportResult(e);
    }
  }

  /** 按 URL 导入；网络与校验在 main 里，这里只回执。 */
  importFromUrl(url: string): Promise<ImportResult> {
    return this.opts.importUrl(url);
  }

  /**
   * 组装完整状态：宿主的裁决结果 + 面板自己的两样东西（视图、角色清单）。
   *
   * 角色清单会读盘（内置角色要扫目录），而状态每 100ms 就可能推一次，
   * 所以缓存 1 秒：只有真的导入/切换角色时才需要重读。
   */
  private cache: { at: number; list: CharacterSummary[] } | undefined;
  private characterRevision = 0;
  private statusRevision = 0;
  /** 状态组装是异步的；只让最后一次请求落到窗口，避免旧视图晚到把新页切回去。 */
  private pushSeq = 0;

  async build(): Promise<DebugStatus> {
    const revision = this.characterRevision;
    const statusRevision = ++this.statusRevision;
    const now = Date.now();
    if (!this.cache || now - this.cache.at > 1000) {
      const list = await this.opts.listCharacters();
      if (revision !== this.characterRevision) return this.build();
      this.cache = { at: now, list };
    }
    const characters = this.cache.list;
    const extra = await this.opts.statusExtra(characters);
    if (revision !== this.characterRevision) return this.build();
    return {
      ...this.opts.host.status(),
      view: this.view,
      treeCharacterId: this.treeCharacterId,
      characters,
      characterUpdates: this.opts.characterUpdates(),
      sync: this.opts.sync(),
      ...(this.opts.versionInfo?.() ?? {}),
      ...extra,
      statusRevision,
    };
  }

  /** 角色集合变了（导入 / 切换）时手动失效，不必等缓存过期。 */
  invalidateCharacters(): void {
    this.characterRevision += 1;
    this.cache = undefined;
  }

  /** 正在进行的推送；并发调用合并为一次后续补推，避免重复 build。 */
  private pushInflight: Promise<void> | undefined;
  private pushPending = false;

  async pushStatus(): Promise<void> {
    if (!this.win || this.win.isDestroyed()) return;
    if (this.pushInflight) {
      // 已有推送在构建：只记一笔“结束了再推一次最新状态”，不并发重复扫盘。
      this.pushPending = true;
      return this.pushInflight;
    }
    this.pushInflight = this.pushStatusOnce();
    try {
      await this.pushInflight;
    } finally {
      this.pushInflight = undefined;
      if (this.pushPending && this.win && !this.win.isDestroyed()) {
        this.pushPending = false;
        void this.pushStatus();
      }
    }
  }

  private async pushStatusOnce(): Promise<void> {
    if (!this.win || this.win.isDestroyed()) return;
    const seq = ++this.pushSeq;
    const status = await this.build();
    if (seq !== this.pushSeq) return;
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.send("debug:status", {
      ...status,
      view: this.view,
      treeCharacterId: this.treeCharacterId,
    });
  }
}
