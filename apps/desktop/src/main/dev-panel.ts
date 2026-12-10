/**
 * 应用面板。**一个固定窗口，六个视图**。
 *
 * 四条尺寸规则（改之前先读）：
 *  1. **窗口尺寸固定 900×560**。切视图不改变窗口，所以左栏的角色永远是同一块、
 *     同一个位置——"所有面板左侧不变"是这么落地的，不是靠每个视图自己画一遍。
 *  2. **无边框**。不要系统标题栏：它是这个产品里唯一一块"不属于这里"的灰。
 *     拖拽靠页面顶部一条 `-webkit-app-region: drag` 的窄带，关闭按钮在右上角。
 *  3. **左栏由页面画，不由主进程画**。主进程只管窗口多大。
 *  4. `useContentSize`：这 900×560 是内容区。
 */

import { BrowserWindow, dialog } from "electron";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { PackError, importPack } from "./character-store";
import { wireDevTools } from "./devtools";
import type { StateHost } from "./state-host";
import type { CharacterSummary, DebugStatus, PanelView } from "../shared/ipc";

const WIDTH = 900;
const HEIGHT = 560;

export class DevPanel {
  private win: BrowserWindow | undefined;
  private view: PanelView = "panel";
  /** 渲染层入口。热更新后会指向 userData 里的那份。 */
  private htmlPath: string;

  constructor(
    private readonly opts: {
      preloadPath: string;
      htmlPath: string;
      charactersRoot: string;
      host: StateHost;
      onCharacterImported: () => void;
      /** 角色清单由主进程装配（要读两处目录，还要标出当前在用哪只）。 */
      listCharacters: () => Promise<CharacterSummary[]>;
      /** 设置页底部的版本号；热更后要显示实际生效版本。 */
      versionInfo?: () => { appVersion: string; effectiveVersion: string };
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
      title: "宠坞",
      show: false,
      backgroundColor: "#131210",
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        // 被遗住时 Chromium 会降频：状态推送会卡、主题过渡会停在半途。
        backgroundThrottling: false,
        preload: this.opts.preloadPath,
      },
    });

    this.win.setMenuBarVisibility(false);
    wireDevTools(this.win);
    // 和桌宠窗同一个坑：`ready-to-show` 不保证会来。两条路都铺。
    this.win.once("ready-to-show", () => this.show());
    void this.win.loadFile(this.htmlPath);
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

  setView(view: PanelView): void {
    this.view = view;
    void this.pushStatus();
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
   */
  async waitBooted(expr: string, timeoutMs = 2500): Promise<boolean> {
    if (!this.win || this.win.isDestroyed()) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await this.win.webContents.executeJavaScript(expr)) return true;
      } catch {
        /* 页面还在导航，下一轮再试 */
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    return false;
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
    if (!this.win || this.win.isDestroyed()) return undefined;
    const shot = await this.win.webContents.capturePage();
    return shot.toPNG();
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) this.win.close();
  }

  minimize(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.minimize();
  }

  /** 弹出文件选择 → 导入 → 通知主流程。 */
  async pickAndImport(): Promise<{ ok: boolean; message: string }> {
    const picked = await dialog.showOpenDialog({
      title: "选择角色包",
      filters: [{ name: "角色包", extensions: ["zip", "petpkg"] }],
      properties: ["openFile"],
    });

    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, message: "已取消" };
    }
    const first = picked.filePaths[0];
    if (!first) return { ok: false, message: "已取消" };
    return this.importFromPath(first);
  }

  async importFromPath(file: string): Promise<{ ok: boolean; message: string }> {
    try {
      const bytes = await readFile(file);
      const character = await importPack(new Uint8Array(bytes), this.opts.charactersRoot);
      this.opts.host.setCharacter(character);
      this.invalidateCharacters();
      this.opts.onCharacterImported();
      void this.pushStatus();
      return {
        ok: true,
        message: `已导入：${character.view.name}（${character.view.actions.length} 个动作，组：${character.view.groups.join(" / ")}）`,
      };
    } catch (e) {
      const message = e instanceof PackError ? e.message : `导入失败：${String(e)}`;
      void this.pushStatus();
      return { ok: false, message };
    }
  }

  /**
   * 组装完整状态：宿主的裁决结果 + 面板自己的两样东西（视图、角色清单）。
   *
   * 角色清单会读盘（内置角色要扫目录），而状态每 100ms 就可能推一次，
   * 所以缓存 1 秒：只有真的导入/切换角色时才需要重读。
   */
  private cache: { at: number; list: CharacterSummary[] } | undefined;

  async build(): Promise<DebugStatus> {
    const now = Date.now();
    if (!this.cache || now - this.cache.at > 1000) {
      this.cache = { at: now, list: await this.opts.listCharacters() };
    }
    return {
      ...this.opts.host.status(),
      view: this.view,
      characters: this.cache.list,
      ...(this.opts.versionInfo?.() ?? {}),
    };
  }

  /** 角色集合变了（导入 / 切换）时手动失效，不必等缓存过期。 */
  invalidateCharacters(): void {
    this.cache = undefined;
  }

  async pushStatus(): Promise<void> {
    if (!this.win || this.win.isDestroyed()) return;
    const status = await this.build();
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.send("debug:status", status);
  }
}
