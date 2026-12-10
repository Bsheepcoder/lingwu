/**
 * 面板的 preload。白名单只有这几个方法——渲染层拿不到 ipcRenderer 本身。
 */

import { contextBridge, ipcRenderer } from "electron";

import type {
  ApplyResult,
  DebugBridge,
  DebugStatus,
  PanelView,
  ThemePref,
  UnifiedState,
} from "../shared/ipc";

const bridge: DebugBridge = {
  setState: (state: UnifiedState) => {
    void ipcRenderer.invoke("state:apply", state);
  },
  playAction: (actionId: string) =>
    ipcRenderer.invoke("action:play", actionId) as Promise<DebugStatus>,
  flood: (count: number) => {
    void ipcRenderer.invoke("debug:flood", count);
  },
  getStatus: () => ipcRenderer.invoke("debug:status") as Promise<DebugStatus>,
  onStatus: (cb) => {
    ipcRenderer.on("debug:status", (_e, s: DebugStatus) => cb(s));
  },
  navigate: (view: PanelView) => ipcRenderer.invoke("panel:view", view) as Promise<DebugStatus>,
  setTheme: (theme: ThemePref) => ipcRenderer.invoke("settings:theme", theme) as Promise<DebugStatus>,
  setScale: (pos: number) => ipcRenderer.invoke("settings:scale", pos) as Promise<DebugStatus>,
  setAutostart: (on: boolean) =>
    ipcRenderer.invoke("settings:autostart", on) as Promise<DebugStatus>,
  setShowPet: (on: boolean) =>
    ipcRenderer.invoke("settings:show-pet", on) as Promise<DebugStatus>,
  useCharacter: (id: string) => ipcRenderer.invoke("characters:use", id) as Promise<DebugStatus>,
  importPack: () => ipcRenderer.invoke("debug:import") as Promise<{ ok: boolean; message: string }>,
  checkUpdate: () => ipcRenderer.invoke("update:check") as Promise<DebugStatus>,
  applyUpdate: () => ipcRenderer.invoke("update:apply") as Promise<ApplyResult>,
  openUpdateFolder: () => ipcRenderer.send("update:open-folder"),
  rollbackUpdate: () => ipcRenderer.invoke("update:rollback") as Promise<ApplyResult>,
  onToast: (cb) => {
    ipcRenderer.on("panel:toast", (_e, t: { text: string; kind: "ok" | "error" }) => cb(t));
  },
  minimizePanel: () => ipcRenderer.send("panel:minimize"),
  closePanel: () => ipcRenderer.send("panel:close"),
  quit: () => ipcRenderer.send("app:quit"),
};

contextBridge.exposeInMainWorld("debug", bridge);
