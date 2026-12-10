/**
 * 桌宠页的 preload：只暴露必要的方法。
 * contextIsolation 开着，渲染层拿不到 Node。
 */

import { contextBridge, ipcRenderer } from "electron";

import type { PetCommand, PetBridge } from "../shared/ipc";

const bridge: PetBridge = {
  reportContentSize: (size) => ipcRenderer.send("pet:content-size", size),
  reportVideoHitbox: (hitbox) => ipcRenderer.send("pet:video-hitbox", hitbox),
  beginWindowMove: () => ipcRenderer.send("pet:drag-begin"),
  moveWindow: () => ipcRenderer.send("pet:drag-move"),
  endWindowMove: () => ipcRenderer.send("pet:drag-end"),
  openMenu: () => ipcRenderer.send("pet:open-menu"),
  openDebugPanel: () => ipcRenderer.send("pet:open-debug"),
  openPanel: (view) => ipcRenderer.send("pet:open-panel", view),
  hidePet: () => ipcRenderer.send("pet:hide"),
  onCommand: (cb) => {
    ipcRenderer.on("pet:command", (_e, cmd: PetCommand) => cb(cmd));
  },
  getCharacter: () => ipcRenderer.invoke("pet:character"),
};

contextBridge.exposeInMainWorld("pet", bridge);
