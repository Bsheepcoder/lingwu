/**
 * 主进程的小型纯函数与平台装配：位置感知投影、视图白名单、macOS 应用菜单。
 *
 * 拆出 main.ts 让我门更容易单测，也不让入口文件继续膨胀。
 */

import { Menu } from "electron";

import type { PlacementCommand, PerceptionSnapshot } from "../shared/perception";
import type { PanelView } from "../shared/ipc";

/** 把快照收敛成桌宠页真正会用的那几项。 */
export function placementOf(snapshot: PerceptionSnapshot): PlacementCommand {
  const display = snapshot.displays.find((d) => d.id === snapshot.pet.displayId);
  return {
    edges: snapshot.pet.edges,
    corner: snapshot.pet.corner,
    visibleRatio: snapshot.pet.visibleRatio,
    space: snapshot.pet.space,
    displayWidth: display?.workArea.width ?? 0,
    displayHeight: display?.workArea.height ?? 0,
  };
}

/** 面板视图的白名单。`unknown` 从 IPC 过来，不能直接信。 */
export function isPanelView(v: unknown): v is PanelView {
  return (
    v === "panel" ||
    v === "chat" ||
    v === "library" ||
    v === "tree" ||
    v === "plugins" ||
    v === "scenes" ||
    v === "identity" ||
    v === "capabilities" ||
    v === "feed" ||
    v === "settings"
  );
}

/**
 * macOS 必须有应用菜单：Cmd+Q / Cmd+C / Cmd+V 由菜单 role 提供，
 * 没有菜单这些快捷键全部失效。Windows 上 frameless 窗口看不见菜单，置空无妨。
 */
export function installAppMenu(): void {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "editMenu" },
      { role: "windowMenu" },
    ]),
  );
}
