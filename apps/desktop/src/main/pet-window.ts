/**
 * 桌宠窗口：透明、无边框、置顶、点击穿透、可拖动。
 *
 * 所有平台差异集中在这一个文件里（共 4 处 process.platform 分支），
 * 其余模块都是两端同构的。
 */

import { BrowserWindow, Menu, screen } from "electron";
import path from "node:path";

import type { PetCommand, Rect, Size } from "../shared/ipc";

const isMac = process.platform === "darwin";

/** 光标轮询：近处 50ms，远处 100ms。 */
const POLL_NEAR_MS = 50;
const POLL_FAR_MS = 100;
/** 距窗口多少 DIP 内算"近"。 */
const NEAR_RADIUS = 240;

export class PetWindow {
  readonly win: BrowserWindow;
  private hitbox: Rect | undefined;
  private inside = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private pollInterval = POLL_FAR_MS;

  private dragOffset: { x: number; y: number } | undefined;

  constructor(preloadPath: string) {
    const width = 300;
    const height = 300;


    this.win = new BrowserWindow({
      width,
      height,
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
        // 被遮挡 / 不在当前 Space 时 Chromium 会降频，画面会定格在上一帧
        backgroundThrottling: false,
        preload: preloadPath,
      },
    });

    // level 只在 macOS 生效（Windows 忽略该参数），因此无需分支
    this.win.setAlwaysOnTop(true, "screen-saver");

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

    // 透明窗的 ready-to-show 不保证会来（Windows 上尤其：没有背景可画就不会首绘）。
    // 所以两条路都铺：事件先到就先显示，事件不来就等 loadFile 完成。
    this.win.once("ready-to-show", () => this.show());
  }

  async load(pageFile: string): Promise<void> {
    await this.win.loadFile(pageFile);
    // 页面已 load 完就是可以显示了——不要等那一个可能永远不来的事件，
    // 否则桌面上的结果是：进程在跑、窗口存在、但 invisble。
    this.show();
  }

  /** 等桌宠页自己报告启动完成（与面板同一套哨兵机制）。 */
  async waitBooted(expr: string, timeoutMs = 2500): Promise<boolean> {
    if (this.win.isDestroyed()) return true;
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

  private shown = false;

  private show(): void {
    if (this.shown || this.win.isDestroyed()) return;
    this.shown = true;
    this.win.showInactive(); // 不抢焦点
    this.startPolling();
  }

  send(cmd: PetCommand): void {
    if (this.win.isDestroyed()) return;
    this.win.webContents.send("pet:command", cmd);
  }

  // ── 尺寸 ────────────────────────────────────────────────

  setContentSize(size: Size): void {
    if (this.win.isDestroyed()) return;
    const w = Math.max(64, Math.round(size.width));
    const h = Math.max(64, Math.round(size.height));
    const b = this.win.getBounds();
    if (b.width === w && b.height === h) return;
    this.win.setBounds({ x: b.x, y: b.y, width: w, height: h });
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
    const minX = area.x - Math.round(width * 0.5);
    const maxX = area.x + area.width - Math.round(width * 0.5);
    const minY = area.y;
    const maxY = area.y + area.height - Math.round(height * 0.5);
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
