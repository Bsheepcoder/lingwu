/**
 * 面板的 preload。白名单只有这几个方法——渲染层拿不到 ipcRenderer 本身。
 */

import { contextBridge, ipcRenderer } from "electron";

import type {
  AgentCommandResult,
  AgentCatalogSnapshot,
  AgentPluginActionId,
  AgentRecommendationInput,
  AgentRecommendationResult,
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
  DiagnosticsExportResult,
  ExportResult,
  FeedAddResult,
  FeedItemDetail,
  FeedPickResult,
  FeedReadClipboardResult,
  GitHubSyncConfig,
  GitHubSyncTestInput,
  GitHubSyncStatus,
  ImportResult,
  InitiativeFakeResult,
  InitiativeProposalResult,
  WindowSourceView,
  AuthorizationView,
  ChatSendResult,
  ChatSendInput,
  ChatView,
  IdentityCreateInput,
  IdentityPatch,
  LifecycleObserverPreference,
  LifecycleObserverStage,
  McpServerInput,
  McpServerPatch,
  McpVerificationResult,
  CaptureObservationResult,
  ObservationView,
  ModelCapabilityKey,
  ModelConfigInput,
  ModelImageInput,
  ModelListInput,
  ModelListResult,
  PanelView,
  AppearancePatch,
  ThemePref,
  UnifiedState,
  WorkHistoryResult,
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
  fakeInitiative: (text?: string) =>
    ipcRenderer.invoke("debug:initiative", text) as Promise<InitiativeFakeResult>,
  proposeInitiative: () =>
    ipcRenderer.invoke("debug:initiative:propose") as Promise<InitiativeProposalResult>,
  listWindows: () => ipcRenderer.invoke("debug:windows") as Promise<WindowSourceView[]>,
  listAuthorizations: () =>
    ipcRenderer.invoke("authorization:list") as Promise<AuthorizationView[]>,
  grantWindowAuthorization: (target, options) =>
    ipcRenderer.invoke("authorization:grant", target, options) as Promise<AuthorizationView>,
  revokeAuthorization: (id: string) =>
    ipcRenderer.invoke("authorization:revoke", id) as Promise<AuthorizationView | undefined>,
  getChat: () => ipcRenderer.invoke("chat:get") as Promise<ChatView>,
  sendChat: (input: string | ChatSendInput) =>
    ipcRenderer.invoke("chat:send", input) as Promise<ChatSendResult>,
  clearChat: (expected) => ipcRenderer.invoke("chat:clear", expected) as Promise<ChatView>,
  saveIdentity: (patch, expected) =>
    ipcRenderer.invoke("identity:save", patch, expected) as Promise<DebugStatus>,
  createIdentity: (input?: IdentityCreateInput) =>
    ipcRenderer.invoke("identity:create", input) as Promise<string>,
  updateIdentityProfile: (identityId: string, patch: IdentityPatch) =>
    ipcRenderer.invoke("identity:update", identityId, patch) as Promise<DebugStatus>,
  deleteIdentityProfile: (identityId: string) =>
    ipcRenderer.invoke("identity:delete", identityId) as Promise<DebugStatus>,
  bindRoleIdentity: (roleId: string, identityId: string | null) =>
    ipcRenderer.invoke("roles:bind-identity", roleId, identityId) as Promise<DebugStatus>,
  bindRolePackage: (roleId: string, packageId: string) =>
    ipcRenderer.invoke("roles:bind-package", roleId, packageId) as Promise<DebugStatus>,
  setProactive: (on: boolean) => ipcRenderer.invoke("settings:proactive", on) as Promise<DebugStatus>,
  setScreenObservation: (on: boolean) =>
    ipcRenderer.invoke("settings:screen-observation", on) as Promise<DebugStatus>,
  setProactiveInterval: (minutes: number) =>
    ipcRenderer.invoke("settings:proactive-interval", minutes) as Promise<DebugStatus>,
  setProactivePaused: (paused, expected) =>
    ipcRenderer.invoke("proactive:pause", paused, expected) as Promise<DebugStatus>,
  ignoreProactive: (expected) => ipcRenderer.invoke("proactive:ignore", expected) as Promise<DebugStatus>,
  stopWindowObservation: () =>
    ipcRenderer.invoke("proactive:stop-observe") as Promise<DebugStatus>,
  createRoleInstance: (packageId: string) =>
    ipcRenderer.invoke("roles:create", packageId) as Promise<DebugStatus>,
  useRoleInstance: (roleId: string) =>
    ipcRenderer.invoke("roles:use", roleId) as Promise<DebugStatus>,
  deleteRoleInstance: (roleId: string) =>
    ipcRenderer.invoke("roles:delete", roleId) as Promise<DebugStatus>,
  getLatestObservation: () =>
    ipcRenderer.invoke("observation:latest") as Promise<ObservationView | undefined>,
  captureWindowObservation: (expected) =>
    ipcRenderer.invoke("observation:capture", expected) as Promise<CaptureObservationResult>,
  getStatus: () => ipcRenderer.invoke("debug:status") as Promise<DebugStatus>,
  onStatus: (cb) => {
    const listener = (_e: unknown, s: DebugStatus): void => cb(s);
    ipcRenderer.on("debug:status", listener);
    return () => {
      ipcRenderer.removeListener("debug:status", listener);
    };
  },
  navigate: (view: PanelView) => ipcRenderer.invoke("panel:view", view) as Promise<DebugStatus>,
  loadCharacterDetail: (id: string) =>
    ipcRenderer.invoke("characters:detail", id) as Promise<CharacterView | undefined>,
  openCharacterTree: (id: string) =>
    ipcRenderer.invoke("characters:open-tree", id) as Promise<DebugStatus>,
  setTheme: (theme: ThemePref) => ipcRenderer.invoke("settings:theme", theme) as Promise<DebugStatus>,
  setAppearance: (patch: AppearancePatch) =>
    ipcRenderer.invoke("settings:appearance", patch) as Promise<DebugStatus>,
  setFollowRoleAppearance: (on: boolean) =>
    ipcRenderer.invoke("settings:follow-role-appearance", on) as Promise<DebugStatus>,
  useRoleAppearance: () =>
    ipcRenderer.invoke("settings:use-role-appearance") as Promise<DebugStatus>,
  setScale: (pos: number) => ipcRenderer.invoke("settings:scale", pos) as Promise<DebugStatus>,
  setAutostart: (on: boolean) =>
    ipcRenderer.invoke("settings:autostart", on) as Promise<DebugStatus>,
  setShowPet: (on: boolean) =>
    ipcRenderer.invoke("settings:show-pet", on) as Promise<DebugStatus>,
  setTray: (on: boolean) => ipcRenderer.invoke("settings:tray", on) as Promise<DebugStatus>,
  setPreviewCollapsed: (on: boolean) =>
    ipcRenderer.invoke("settings:preview-collapsed", on) as Promise<DebugStatus>,
  retrySaveSettings: () =>
    ipcRenderer.invoke("settings:retry-save") as Promise<DebugStatus>,
  setAutoPlay: (on: boolean) => ipcRenderer.invoke("settings:auto-play", on) as Promise<DebugStatus>,
  useCharacter: (id: string) => ipcRenderer.invoke("characters:use", id) as Promise<DebugStatus>,
  createPersona: (input) => ipcRenderer.invoke("persona:create", input) as Promise<string>,
  renamePersona: (personaId: string, name: string) =>
    ipcRenderer.invoke("persona:rename", personaId, name) as Promise<DebugStatus>,
  deletePersona: (personaId: string) =>
    ipcRenderer.invoke("persona:delete", personaId) as Promise<DebugStatus>,
  setPersona: (update) => ipcRenderer.invoke("persona:set", update) as Promise<DebugStatus>,
  bindPersona: (packageId: string, personaId: string | null) =>
    ipcRenderer.invoke("persona:bind", packageId, personaId) as Promise<DebugStatus>,
  bindRolePersona: (roleId: string, personaId: string | null) =>
    ipcRenderer.invoke("roles:bind-persona", roleId, personaId) as Promise<DebugStatus>,
  setLifecycleObserver: (
    stage: LifecycleObserverStage,
    patch: Partial<LifecycleObserverPreference>,
  ) => ipcRenderer.invoke("settings:lifecycle-observer", stage, patch) as Promise<DebugStatus>,
  addMcpServer: (input: McpServerInput) =>
    ipcRenderer.invoke("mcp:add", input) as Promise<DebugStatus>,
  updateMcpServer: (id: string, patch: McpServerPatch) =>
    ipcRenderer.invoke("mcp:update", id, patch) as Promise<DebugStatus>,
  removeMcpServer: (id: string) =>
    ipcRenderer.invoke("mcp:remove", id) as Promise<DebugStatus>,
  verifyMcpServer: (id: string) =>
    ipcRenderer.invoke("mcp:verify", id) as Promise<McpVerificationResult>,
  importPack: () => ipcRenderer.invoke("debug:import") as Promise<ImportResult>,
  importPackFromUrl: (url: string) =>
    ipcRenderer.invoke("import:url", url) as Promise<ImportResult>,
  checkUpdate: () => ipcRenderer.invoke("update:check") as Promise<DebugStatus>,
  applyUpdate: () => ipcRenderer.invoke("update:apply") as Promise<ApplyResult>,
  openUpdateFolder: () => ipcRenderer.send("update:open-folder"),
  openDiagnosticsFolder: () => ipcRenderer.send("diagnostics:open-folder"),
  exportDiagnostics: () =>
    ipcRenderer.invoke("diagnostics:export") as Promise<DiagnosticsExportResult>,
  openExternal: (url: string) => ipcRenderer.send("shell:open-external", url),
  openScreenSettings: () => ipcRenderer.send("system:open-screen-settings"),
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
    const listener = (_e: unknown, t: { text: string; kind: "ok" | "error" }): void => cb(t);
    ipcRenderer.on("panel:toast", listener);
    return () => {
      ipcRenderer.removeListener("panel:toast", listener);
    };
  },
  setAgentsEnabled: (on: boolean) =>
    ipcRenderer.invoke("agents:set-enabled", on) as Promise<DebugStatus>,
  setAgentLink: (adapterId: string | null) =>
    ipcRenderer.invoke("agents:set-link", adapterId) as Promise<DebugStatus>,
  setAgentAdapterEnabled: (id: string, on: boolean) =>
    ipcRenderer.invoke("agents:adapter-enabled", id, on) as Promise<DebugStatus>,
  getAgentCatalog: () =>
    ipcRenderer.invoke("agents:catalog") as Promise<AgentCatalogSnapshot>,
  recommendAgents: (input: AgentRecommendationInput) =>
    ipcRenderer.invoke("agents:recommend", input) as Promise<AgentRecommendationResult>,
  copyAgentTaskDraft: (text: string, expected) =>
    ipcRenderer.invoke("agents:copy-task-draft", text, expected) as Promise<AgentCommandResult>,
  getWorkHistory: (expected) =>
    ipcRenderer.invoke("work:history", expected) as Promise<WorkHistoryResult>,
  runAgentPluginAction: (
    pluginId: string,
    action: AgentPluginActionId,
    payload?: { sessionId?: string },
  ) =>
    ipcRenderer.invoke("agents:plugin-action", pluginId, action, payload) as Promise<AgentCommandResult>,
  getCharacterSkill: () => ipcRenderer.invoke("characters:skill") as Promise<CharacterSkillInfo>,
  copyCharacterSkill: (targetId?: string) =>
    ipcRenderer.invoke("characters:copy-skill", targetId) as Promise<CharacterSkillCopyResult>,
  createCharacterScaffold: (input: CharacterScaffoldInput) =>
    ipcRenderer.invoke("characters:create-scaffold", input) as Promise<CharacterScaffoldResult>,
  createCharacterRepoFrom: (id: string) =>
    ipcRenderer.invoke("characters:create-repo", id) as Promise<CharacterScaffoldResult>,
  showCharacterFolder: (id: string) => ipcRenderer.send("characters:show-folder", id),
  checkAppUpdate: () => ipcRenderer.invoke("app-update:check") as Promise<AppUpdateStatus>,
  downloadAppUpdate: () => ipcRenderer.invoke("app-update:download") as Promise<AppUpdateStatus>,
  installAppUpdate: () => ipcRenderer.invoke("app-update:install") as Promise<boolean>,
  openAppRelease: () => ipcRenderer.send("app-update:open-release"),
  setAppAutoUpdate: (on: boolean) =>
    ipcRenderer.invoke("settings:app-auto-update", on) as Promise<DebugStatus>,
  saveModelConfig: (input: ModelConfigInput) =>
    ipcRenderer.invoke("model:config", input) as Promise<DebugStatus>,
  setModelCredential: (credential: string) =>
    ipcRenderer.invoke("model:credential", credential) as Promise<DebugStatus>,
  clearModelCredential: () =>
    ipcRenderer.invoke("model:credential-clear") as Promise<DebugStatus>,
  checkModelCapability: (capability: ModelCapabilityKey, image?: ModelImageInput) =>
    ipcRenderer.invoke("model:check", capability, image) as Promise<DebugStatus>,
  testModelConnection: (image?: ModelImageInput) =>
    ipcRenderer.invoke("model:connection", image) as Promise<DebugStatus>,
  listModels: (input?: ModelListInput) =>
    ipcRenderer.invoke("model:list-models", input) as Promise<ModelListResult>,
  addFeed: (input, _roleId, stamp) => ipcRenderer.invoke("feed:add", input, stamp) as Promise<FeedAddResult>,
  pickFeedFiles: (_roleId, stamp) => ipcRenderer.invoke("feed:pick-files", stamp) as Promise<FeedPickResult>,
  getFeedDetail: (id, _roleId, stamp) => ipcRenderer.invoke("feed:detail", id, stamp) as Promise<FeedItemDetail | undefined>,
  removeFeedItem: (id, _roleId, stamp) => ipcRenderer.invoke("feed:remove", id, stamp) as Promise<DebugStatus>,
  setFeedMemoryPurpose: (id, purpose, stamp, modelTarget) =>
    ipcRenderer.invoke("feed:memory-purpose", id, purpose, stamp, modelTarget) as Promise<DebugStatus>,
  readFeedClipboard: (_roleId, stamp) => ipcRenderer.invoke("feed:clipboard", stamp) as Promise<FeedReadClipboardResult>,
  openFeedLink: (id, _roleId, stamp) => ipcRenderer.invoke("feed:open-link", id, stamp) as Promise<boolean>,
  minimizePanel: () => ipcRenderer.send("panel:minimize"),
  closePanel: () => ipcRenderer.send("panel:close"),
  quit: () => ipcRenderer.send("app:quit"),
};

contextBridge.exposeInMainWorld("debug", bridge);
