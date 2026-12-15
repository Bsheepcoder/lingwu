/**
 * 面板的 preload。白名单只有这几个方法——渲染层拿不到 ipcRenderer 本身。
 */

import { contextBridge, ipcRenderer } from "electron";

import type {
  AgentCommandResult,
  AgentPluginActionResult,
  AppUpdateStatus,
  ApplyResult,
  CharacterScaffoldInput,
  CharacterScaffoldResult,
  CharacterSkillCopyResult,
  CharacterSkillInfo,
  CharacterView,
  CharacterUpdateBehavior,
  CharacterUpdateStatus,
  DebugBridge,
  DebugStatus,
  ExportResult,
  GitHubSyncConfig,
  GitHubSyncTestInput,
  GitHubSyncStatus,
  ImportResult,
  OpenVettaPluginStatus,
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
  loadCharacterDetail: (id: string) =>
    ipcRenderer.invoke("characters:detail", id) as Promise<CharacterView | undefined>,
  openCharacterTree: (id: string) =>
    ipcRenderer.invoke("characters:open-tree", id) as Promise<DebugStatus>,
  setTheme: (theme: ThemePref) => ipcRenderer.invoke("settings:theme", theme) as Promise<DebugStatus>,
  setScale: (pos: number) => ipcRenderer.invoke("settings:scale", pos) as Promise<DebugStatus>,
  setAutostart: (on: boolean) =>
    ipcRenderer.invoke("settings:autostart", on) as Promise<DebugStatus>,
  setShowPet: (on: boolean) =>
    ipcRenderer.invoke("settings:show-pet", on) as Promise<DebugStatus>,
  setTray: (on: boolean) => ipcRenderer.invoke("settings:tray", on) as Promise<DebugStatus>,
  setPreviewCollapsed: (on: boolean) =>
    ipcRenderer.invoke("settings:preview-collapsed", on) as Promise<DebugStatus>,
  setAutoPlay: (on: boolean) => ipcRenderer.invoke("settings:auto-play", on) as Promise<DebugStatus>,
  useCharacter: (id: string) => ipcRenderer.invoke("characters:use", id) as Promise<DebugStatus>,
  importPack: () => ipcRenderer.invoke("debug:import") as Promise<ImportResult>,
  importPackFromUrl: (url: string) =>
    ipcRenderer.invoke("import:url", url) as Promise<ImportResult>,
  checkUpdate: () => ipcRenderer.invoke("update:check") as Promise<DebugStatus>,
  applyUpdate: () => ipcRenderer.invoke("update:apply") as Promise<ApplyResult>,
  openUpdateFolder: () => ipcRenderer.send("update:open-folder"),
  openExternal: (url: string) => ipcRenderer.send("shell:open-external", url),
  rollbackUpdate: () => ipcRenderer.invoke("update:rollback") as Promise<ApplyResult>,
  checkCharacterUpdates: () =>
    ipcRenderer.invoke("characters:check-updates") as Promise<CharacterUpdateStatus>,
  checkCharacterUpdate: (id: string) =>
    ipcRenderer.invoke("characters:check-update", id) as Promise<CharacterUpdateStatus>,
  applyCharacterUpdate: (id: string) =>
    ipcRenderer.invoke("characters:apply-update", id) as Promise<ImportResult>,
  importCharacterUpdate: (id: string) =>
    ipcRenderer.invoke("characters:import-update", id) as Promise<ImportResult>,
  setCharacterUpdateSource: (id: string, url: string) =>
    ipcRenderer.invoke("characters:update-source", id, url) as Promise<DebugStatus>,
  rollbackCharacter: (id: string) =>
    ipcRenderer.invoke("characters:rollback", id) as Promise<ImportResult>,
  exportCharacter: (id: string) =>
    ipcRenderer.invoke("characters:export", id) as Promise<ExportResult>,
  setUpdatePrefs: (patch: {
    updateCheck?: boolean;
    updateBehavior?: CharacterUpdateBehavior;
  }) => ipcRenderer.invoke("settings:update-prefs", patch) as Promise<DebugStatus>,
  syncConnect: () => ipcRenderer.invoke("sync:connect") as Promise<GitHubSyncStatus>,
  syncSetToken: (token: string) =>
    ipcRenderer.invoke("sync:set-token", token) as Promise<GitHubSyncStatus>,
  syncTest: (input: GitHubSyncTestInput) =>
    ipcRenderer.invoke("sync:test", input) as Promise<GitHubSyncStatus>,
  syncPoll: () => ipcRenderer.invoke("sync:poll") as Promise<GitHubSyncStatus>,
  setSyncConfig: (config: GitHubSyncConfig) =>
    ipcRenderer.invoke("sync:config", config) as Promise<DebugStatus>,
  syncNow: () => ipcRenderer.invoke("sync:now") as Promise<GitHubSyncStatus>,
  syncDisconnect: () => ipcRenderer.invoke("sync:disconnect") as Promise<DebugStatus>,
  onToast: (cb) => {
    ipcRenderer.on("panel:toast", (_e, t: { text: string; kind: "ok" | "error" }) => cb(t));
  },
  setAgentsEnabled: (on: boolean) =>
    ipcRenderer.invoke("agents:set-enabled", on) as Promise<DebugStatus>,
  setAgentLink: (adapterId: string | null) =>
    ipcRenderer.invoke("agents:set-link", adapterId) as Promise<DebugStatus>,
  setAgentAdapterEnabled: (id: string, on: boolean) =>
    ipcRenderer.invoke("agents:adapter-enabled", id, on) as Promise<DebugStatus>,
  checkOpenVettaPlugin: () =>
    ipcRenderer.invoke("agents:vetta-plugin-check") as Promise<OpenVettaPluginStatus>,
  downloadOpenVettaPlugin: () =>
    ipcRenderer.invoke("agents:vetta-plugin-download") as Promise<OpenVettaPluginStatus>,
  openOpenVettaPluginFolder: () =>
    ipcRenderer.invoke("agents:vetta-plugin-folder") as Promise<boolean>,
  getCharacterSkill: () => ipcRenderer.invoke("characters:skill") as Promise<CharacterSkillInfo>,
  copyCharacterSkill: (targetId?: string) =>
    ipcRenderer.invoke("characters:copy-skill", targetId) as Promise<CharacterSkillCopyResult>,
  createCharacterScaffold: (input: CharacterScaffoldInput) =>
    ipcRenderer.invoke("characters:create-scaffold", input) as Promise<CharacterScaffoldResult>,
  createCharacterRepoFrom: (id: string) =>
    ipcRenderer.invoke("characters:create-repo", id) as Promise<CharacterScaffoldResult>,
  showCharacterFolder: (id: string) => ipcRenderer.send("characters:show-folder", id),
  checkAgentPlugin: () =>
    ipcRenderer.invoke("agents:plugin-check") as Promise<AgentPluginActionResult>,
  installAgentPlugin: () =>
    ipcRenderer.invoke("agents:plugin-install") as Promise<AgentPluginActionResult>,
  cancelAgentSession: (sessionId: string) =>
    ipcRenderer.invoke("agents:dsh-cancel", sessionId) as Promise<AgentCommandResult>,
  openDsh: () => ipcRenderer.invoke("agents:open-dsh") as Promise<AgentCommandResult>,
  checkAppUpdate: () => ipcRenderer.invoke("app-update:check") as Promise<AppUpdateStatus>,
  downloadAppUpdate: () => ipcRenderer.invoke("app-update:download") as Promise<AppUpdateStatus>,
  installAppUpdate: () => ipcRenderer.invoke("app-update:install") as Promise<boolean>,
  openAppRelease: () => ipcRenderer.send("app-update:open-release"),
  setAppAutoUpdate: (on: boolean) =>
    ipcRenderer.invoke("settings:app-auto-update", on) as Promise<DebugStatus>,
  minimizePanel: () => ipcRenderer.send("panel:minimize"),
  closePanel: () => ipcRenderer.send("panel:close"),
  quit: () => ipcRenderer.send("app:quit"),
};

contextBridge.exposeInMainWorld("debug", bridge);
