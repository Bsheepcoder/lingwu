/**
 * 桌宠窗口：透明、无边框、置顶、点击穿透、可拖动。
 *
 * 所有平台差异集中在这一个文件里（共 4 处 process.platform 分支），
 * 其余模块都是两端同构的。
 */

import { BrowserWindow, Menu, screen } from "electron";
import path from "node:path";

import { waitForFlag } from "./boot-wait";
import type { ContentAnchor, PetCommand, Rect, Size } from "../shared/ipc";

const isMac = process.platform === "darwin";

export interface PetWindowLayer {
  alwaysOnTop: boolean;
  level?: "screen-saver" | "floating";
}

/**
 * 桌宠窗口层级策略。
 *
 * 平时用 screen-saver 层级压在全屏应用之上；打开桌面对话框打字时让位给输入法：
 * macOS 候选窗是高于 floating 的系统浮层，Windows 的 IME 候选窗也会被 topmost
 * 窗口遮住。因此打字期间 macOS 降到 floating（仍高于普通窗口），Windows 取消置顶；
 * 关闭对话框后恢复。拆成纯函数便于单测。
 */
export function petWindowLayer(composerOpen: boolean, platform: NodeJS.Platform): PetWindowLayer {
  if (!composerOpen) return { alwaysOnTop: true, level: "screen-saver" };
  if (platform === "darwin") return { alwaysOnTop: true, level: "floating" };
  return { alwaysOnTop: false };
}

/** 光标轮询：近处 50ms，远处 100ms。 */
const POLL_NEAR_MS = 50;
const POLL_FAR_MS = 100;
/** 距窗口多少 DIP 内算"近"。 */
const NEAR_RADIUS = 240;
/** 角色四周的透明留白（悬停菜单用），必须与 pet.css 的 --ring-pad 一致。 */
const RING_PAD = 52;

export class PetWindow {
  readonly win: BrowserWindow;
  private hitbox: Rect | undefined;
  private inside = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private pollInterval = POLL_FAR_MS;
  /** 桌面对话框打开期间接管焦点与穿透，关闭后恢复"点宠物不抢焦点"。 */
  private composerOpen = false;

  private dragOffset: { x: number; y: number } | undefined;

  constructor(preloadPath: string, iconPath?: string) {
    const width = 300;
    const height = 300;


    this.win = new BrowserWindow({
      width,
      height,
      // 开发态任务栏/Alt-Tab 用应用图标；打包态由 exe 自带图标接管。
      ...(iconPath ? { icon: iconPath } : {}),
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      ...(isMac
        ? {
            type: "panel" as const,
            enableLargerThanScreen: true,
            // 非激活面板：点宠物不抢编辑器焦点。【待实测】macOS
            focusable: false,
            // 透明窗里默认圆角会在精灵四周留一圈硬边【待实测】
            roundedCorners: false,
            // 首次点击同时完成"激活 + 按下"
            acceptFirstMouse: true,
          }
        : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        // preload 只用 contextBridge/ipcRenderer，沙箱下即可工作；渲染层拿不到 Node。
        sandbox: true,
        // 被遮挡 / 不在当前 Space 时 Chromium 会降频，画面会定格在上一帧
        backgroundThrottling: false,
        preload: preloadPath,
      },
    });

    this.applyWindowLayer();

    // 首次启动没有保存位置时，默认落在主屏右下角。文案说“住在桌面右下角”
    // 必须有代码保证，不能靠用户先拖一次。
    const area = screen.getPrimaryDisplay().workArea;
    const margin = 24;
    this.win.setBounds({
      x: area.x + area.width - width - margin,
      y: area.y + area.height - height - margin,
      width,
      height,
    });

    if (isMac) {
      this.win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        // 不加会让 transformProcessType 反复切换进程类型：闪一下、Dock 图标消失
        skipTransformProcessType: true,
      });
    }

    this.win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    this.win.webContents.on("will-navigate", (e) => e.preventDefault());

    // 透明窗的 ready-to-show 不保证会来（Windows 上尤其：没有背景可画就不会首绘）。
    // 所以两条路都铺：事件先到就先显示，事件不来就等 loadFile 完成。
    this.win.once("ready-to-show", () => this.show());
  }

  async load(pageFile: string): Promise<void> {
    await this.win.loadFile(pageFile);
    // 页面已 load 完就是可以显示了——不要等那一个可能永远不来的事件，
    // 否则桌面上的结果是：进程在跑、窗口存在、但 invisble。
    this.ready = true;
    this.show();
  }

  /** 等桌宠页自己报告启动完成（与面板同一套哨兵机制）。 */
  async waitBooted(expr: string, timeoutMs = 2500): Promise<boolean> {
    return waitForFlag(this.win, expr, timeoutMs);
  }

  private shown = false;
  private ready = false;
  /** 用户设置里的“在桌面显示角色”。隐藏时只停窗口，不销毁。 */
  private visible = true;

  private show(): void {
    if (!this.ready || !this.visible || this.shown || this.win.isDestroyed()) return;
    this.shown = true;
    this.applyWindowLayer();
    // 隐藏期间命中框可能已经变了；先按穿透显示，再由 syncPassthrough 校正，
    // 避免重新出现时整块透明窗把鼠标吃掉。
    this.inside = false;
    this.win.setIgnoreMouseEvents(true);
    this.win.showInactive(); // 不抢焦点
    // 窗口隐藏期间首次 play() 可能被自动播放策略拒绝，画面会停在第一帧。
    // 每次真正显示时补一条播放指令，桌宠才会继续动。
    this.send({ type: "set-playback", playing: true });
    this.send({ type: "set-ring", open: false });
    this.send({ type: "set-composer", open: false });
    this.startPolling();
    this.syncPassthrough();
  }

  /** 显示/隐藏桌面上的角色。隐藏不销毁窗口，动作与状态都还在。 */
  setVisible(visible: boolean): void {
    if (this.win.isDestroyed()) return;
    this.visible = visible;
    if (!visible) {
      this.shown = false;
      this.dragOffset = undefined;
      this.composerOpen = false;
      this.applyWindowLayer();
      this.stopPolling();
      // 隐藏期间不空转解码，也避免下次出现时菜单还停在上次的状态。
      this.send({ type: "set-playback", playing: false });
      this.send({ type: "set-ring", open: false });
      this.send({ type: "set-composer", open: false });
      this.win.hide();
      return;
    }
    this.show();
  }

  send(cmd: PetCommand): void {
    if (this.win.isDestroyed()) return;
    this.win.webContents.send("pet:command", cmd);
  }

  /** 桌宠页 webContents id；窗口销毁后为 undefined（用于 IPC 来源校验）。 */
  webContentsId(): number | undefined {
    if (this.win.isDestroyed()) return undefined;
    return this.win.webContents.id;
  }

  // ── 尺寸 ────────────────────────────────────────────────

  /**
   * 调整窗口尺寸。
   * - `center`：以中心为锚点缩放，面板调比例时角色不会整体跳位（默认）。
   * - `topLeft`：保持左上角不动。启动恢复期用——渲染层会分两次上报尺寸，
   *   中心缩放会在两次之间把窗口挪一下，按下瞬间的位移会误触拖拽。
   * - `bottom`：底边不动。桌宠对话框从角色上方长出来时用，角色本身视觉上不动。
   */
  setContentSize(size: Size, anchor: ContentAnchor = "center"): void {
    if (this.win.isDestroyed()) return;
    const w = Math.max(64, Math.round(size.width));
    const h = Math.max(64, Math.round(size.height));
    const b = this.win.getBounds();
    if (b.width === w && b.height === h) return;
    const want =
      anchor === "topLeft"
        ? { x: b.x, y: b.y }
        : anchor === "bottom"
          ? { x: b.x - Math.round((w - b.width) / 2), y: b.y + b.height - h }
          : {
              x: b.x - Math.round((w - b.width) / 2),
              y: b.y - Math.round((h - b.height) / 2),
            };
    const next = this.clampToWorkArea(want, w, h);
    this.win.setBounds({ ...next, width: w, height: h });
  }

  /** 恢复到上次记住的位置（已夹进 workArea，屏幕拔了也不会飞出去）。 */
  moveTo(pos: { x: number; y: number }): void {
    if (this.win.isDestroyed()) return;
    const b = this.win.getBounds();
    const clamped = this.clampToWorkArea(pos, b.width, b.height);
    this.win.setBounds({ ...clamped, width: b.width, height: b.height });
  }

  setVideoHitbox(hitbox: Rect | undefined): void {
    this.hitbox = hitbox ? clampToWindow(hitbox, this.win.getBounds()) : undefined;
    // 立刻重算一次，避免"改了尺寸但穿透状态还滞后一个轮询周期"
    this.syncPassthrough();
  }

  // ── 只读访问器（感知模块用）──────────────────────────────

  getBoundsRect(): Rect {
    return this.win.getBounds();
  }

  /** 角色本体在窗口内的矩形；还没有上报过就是 undefined。 */
  getVideoHitbox(): Rect | undefined {
    return this.hitbox;
  }

  isDragging(): boolean {
    return this.dragOffset !== undefined;
  }

  // ── 桌面对话框 ──────────────────────────────────────────

  /**
   * 对话框开合。
   *
   * 打开时要把窗口从"穿透 + 非激活面板"切回可交互：先恢复可聚焦、再强制
   * 不吃穿透并聚焦，否则输入框拿不到键盘。关闭时整段回退，桌面上的
   * 宠物仍是"点一下不抢编辑器焦点"的老行为。
   */
  setComposerOpen(open: boolean): void {
    if (this.win.isDestroyed() || this.composerOpen === open) return;
    this.composerOpen = open;
    if (open) {
      if (isMac) this.win.setFocusable(true);
      this.win.setIgnoreMouseEvents(false);
      // 先降层级再聚焦：输入法候选窗需要显示在对话窗之上，不能被 screen-saver 级盖住。
      this.applyWindowLayer();
      this.win.focus();
      return;
    }
    this.syncPassthrough();
    if (isMac) this.win.setFocusable(false);
    this.applyWindowLayer();
  }

  /** 按是否打开对话框切换置顶层级；level 只在 macOS 生效，Windows 用取消置顶让出 IME。 */
  private applyWindowLayer(): void {
    if (this.win.isDestroyed()) return;
    const layer = petWindowLayer(this.composerOpen, process.platform);
    if (layer.level) this.win.setAlwaysOnTop(layer.alwaysOnTop, layer.level);
    else this.win.setAlwaysOnTop(layer.alwaysOnTop);
  }

  // ── 穿透 ────────────────────────────────────────────────

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.tick(), this.pollInterval);
  }

  private tick(): void {
    if (this.win.isDestroyed()) {
      this.stopPolling();
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    const b = this.win.getBounds();
    const near =
      cursor.x >= b.x - NEAR_RADIUS &&
      cursor.x <= b.x + b.width + NEAR_RADIUS &&
      cursor.y >= b.y - NEAR_RADIUS &&
      cursor.y <= b.y + b.height + NEAR_RADIUS;

    const want = near || this.dragOffset !== undefined ? POLL_NEAR_MS : POLL_FAR_MS;
    if (want !== this.pollInterval) {
      this.pollInterval = want;
      this.stopPolling();
      this.startPolling();
      return;
    }

    this.syncPassthrough();
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private syncPassthrough(): void {
    if (this.win.isDestroyed()) return;
    if (this.composerOpen) {
      // 对话框在打字：窗口必须整体可交互，否则输入框收不到键盘与点击。
      if (!this.inside) {
        this.inside = true;
        this.win.setIgnoreMouseEvents(false);
        this.win.webContents.send("pet:command", { type: "set-hover", inside: true });
      }
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    const b = this.win.getBounds();
    const h = this.hitbox;

    const inside =
      h !== undefined &&
      cursor.x - b.x >= h.x &&
      cursor.x - b.x <= h.x + h.width &&
      cursor.y - b.y >= h.y &&
      cursor.y - b.y <= h.y + h.height;

    if (inside === this.inside) return;
    this.inside = inside;

    // 绝对不要用 { forward: true }：它会把 mousemove 送进透明区，
    // 把下层的鼠标样式抢成 cursor-move / cursor-pointer。
    this.win.setIgnoreMouseEvents(!inside);
    // 渲染层自己看不到“系统什么时候把鼠标移出窗口”，由主进程告诉它。
    this.win.webContents.send("pet:command", { type: "set-hover", inside });
  }

  // ── 拖动 ────────────────────────────────────────────────

  beginDrag(): void {
    const cursor = screen.getCursorScreenPoint();
    const b = this.win.getBounds();
    this.dragOffset = { x: cursor.x - b.x, y: cursor.y - b.y };
  }

  dragMove(): void {
    if (!this.dragOffset || this.win.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const b = this.win.getBounds();

    const target = {
      x: Math.round(cursor.x - this.dragOffset.x),
      y: Math.round(cursor.y - this.dragOffset.y),
    };
    const clamped = this.clampToWorkArea(target, b.width, b.height);
    this.win.setBounds({ ...clamped, width: b.width, height: b.height });
  }

  endDrag(): void {
    this.dragOffset = undefined;
  }

  private clampToWorkArea(
    pos: { x: number; y: number },
    width: number,
    height: number,
  ): { x: number; y: number } {
    const area = screen.getDisplayMatching({ ...pos, width, height }).workArea;
    // 允许透明留白出屏，但角色本体必须完整留在工作区内——
    // 否则贴边缩放后，脚会被任务栏/屏幕边缘切掉。
    const minX = area.x - RING_PAD;
    const maxX = area.x + area.width - width + RING_PAD;
    const minY = area.y - RING_PAD;
    const maxY = area.y + area.height - height + RING_PAD;
    return {
      x: Math.min(Math.max(pos.x, minX), maxX),
      y: Math.min(Math.max(pos.y, minY), maxY),
    };
  }

  // ── 菜单 ────────────────────────────────────────────────

  popupMenu(items: Parameters<typeof Menu.buildFromTemplate>[0]): void {
    Menu.buildFromTemplate(items).popup({ window: this.win });
  }

  destroy(): void {
    this.stopPolling();
    if (!this.win.isDestroyed()) this.win.destroy();
  }
}

function clampToWindow(h: Rect, b: { width: number; height: number }): Rect {
  const x = Math.max(0, Math.min(h.x, b.width));
  const y = Math.max(0, Math.min(h.y, b.height));
  const width = Math.max(0, Math.min(h.width, b.width - x));
  const height = Math.max(0, Math.min(h.height, b.height - y));
  return { x, y, width, height };
}
