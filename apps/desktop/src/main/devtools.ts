/**
 * 面板调试入口。
 *
 * 渲染层就是 Chromium 页面，所以最直接的方式是复用 Electron 自带的
 * DevTools：F12 / Ctrl+Shift+I 开关，右键“检查元素”直接跳到对应的 DOM。
 * 打包态默认关闭，避免普通用户误触；需要线上排查时设
 * `DESKTOP_PET_DEVTOOLS=1` 再启动。
 */

import { app, BrowserWindow, Menu } from "electron";

function allowed(): boolean {
  return !app.isPackaged || process.env.DESKTOP_PET_DEVTOOLS === "1";
}

export function wireDevTools(win: BrowserWindow): void {
  if (!allowed()) return;

  const wc = win.webContents;

  wc.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = input.key.toLowerCase();
    const toggle =
      key === "f12" ||
      (input.control && input.shift && key === "i") ||
      (input.meta && input.alt && key === "i");
    if (!toggle) return;

    event.preventDefault();
    if (wc.isDevToolsOpened()) wc.closeDevTools();
    else wc.openDevTools({ mode: "detach" });
  });

  wc.on("context-menu", (_event, params) => {
    const menu = Menu.buildFromTemplate([
      {
        label: "检查元素",
        click: () => wc.inspectElement(params.x, params.y),
      },
      { type: "separator" },
      { role: "copy", enabled: params.selectionText.length > 0 },
      { role: "paste", enabled: params.isEditable },
      { role: "selectAll", enabled: params.isEditable },
      { type: "separator" },
      { label: "重新加载页面", click: () => wc.reload() },
    ]);
    menu.popup({ window: win });
  });
}
