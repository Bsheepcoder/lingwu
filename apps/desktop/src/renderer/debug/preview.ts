/**
 * 浏览器预览桥。
 *
 * `index.html` 被直接打开时没有 preload，`window.debug` 不存在。
 * 这里提供一份同形状的假桥，让六个视图、主题、滑条和回执都能在浏览器里
 * 单独验收；所有会改系统的操作都只回一句“预览模式”。
 */

import type {
  ActionView,
  AppearancePatch,
  AgentPluginActionId,
  AgentPluginView,
  AgentSessionSummary,
  CharacterScaffoldInput,
  AppUpdateStatus,
  CharacterView,
  CharacterSummary,
  DebugBridge,
  DebugStatus,
  ModelStatus,
  PanelView,
  PatternPref,
  PersonaUpdate,
  SceneView,
  SkinPref,
  ThemePref,
  UnifiedState,
} from "../../shared/ipc";
import {
  PERSONA_DIMENSIONS,
  PERSONA_PRESETS,
  createPersonaProfile,
  isPersonaType,
  personaType,
  updatePersonaTraits,
} from "@desktop-pet/core";
import type { PerceptionSnapshot } from "../../shared/perception";
import {
  CODEX_ICON,
  DEEPSEEK_HARNESS_ICON,
  OPEN_VETTA_ICON,
} from "../../shared/agent-icons";

/** 预览服务把 resources/characters 挂在 /media 下，所以浏览器里也能播真动画。 */
const MEDIA = "/media/dafiyu";

const ACTIONS: Record<string, ActionView[]> = {
  idle: [
    {
      id: "preview-idle-1",
      name: "东张西望",
      group: "idle",
      url: `${MEDIA}/idle/act_7edad9fdfef9.webm`,
      loop: true,
    },
  ],
  rest: [
    {
      id: "preview-rest-1",
      name: "抱腿坐着打盹",
      group: "rest",
      url: `${MEDIA}/resting/act_8b21cf2aa529.webm`,
      loop: true,
    },
  ],
  work: [
    {
      id: "preview-work-1",
      name: "放大镜",
      group: "work",
      url: `${MEDIA}/working/act_56dacc726cad.webm`,
      loop: true,
    },
  ],
  alert: [
    {
      id: "preview-alert-2",
      name: "跳跳举手",
      group: "alert",
      url: `${MEDIA}/feedback/act_617447a5d4c9.webm`,
      loop: true,
    },
  ],
};

const ALL_ACTIONS = [...ACTIONS.idle!, ...ACTIONS.rest!, ...ACTIONS.work!, ...ACTIONS.alert!];

const SCENES: SceneView[] = [
  { key: "idle", label: "待机", group: "idle", actions: ACTIONS.idle!, required: true },
  { key: "working", label: "工作", group: "work", actions: ACTIONS.work!, required: true },
  { key: "resting", label: "休息", group: "rest", actions: ACTIONS.rest!, required: true },
  { key: "feedback", label: "反馈", group: "alert", actions: ACTIONS.alert!, required: true },
];

const SUMMARY: CharacterSummary = {
  id: "builtin_dafiyu",
  name: "大肥鱼",
  groups: ["alert", "idle", "rest", "work"],
  sceneCount: SCENES.length,
  actions: ALL_ACTIONS.length,
  builtin: true,
  active: true,
  portrait: "assets/dafiyu.png",
  meta: {
    id: "builtin_dafiyu",
    packId: "dafiyu",
    version: "1.1.0",
    source: "builtin",
    legacy: false,
    updateUrl:
      "https://cdn.jsdelivr.net/gh/Bsheepcoder/lingwu-character-dafiyu@latest/dafiyu.update.latest.json",
  },
  updateSource:
    "https://cdn.jsdelivr.net/gh/Bsheepcoder/lingwu-character-dafiyu@latest/dafiyu.update.latest.json",
  canRollback: false,
};

const STATE_TO_GROUP: Record<UnifiedState, string> = {
  offline: "idle",
  idle: "idle",
  thinking: "work",
  working: "work",
  waiting: "alert",
  done: "idle",
  paused: "rest",
  error: "idle",
};

const GROUP_TRIED: Record<string, string[]> = {
  idle: ["idle"],
  rest: ["rest"],
  alert: ["alert"],
  work: ["work", "think", "idle"],
};

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const PREVIEW_SESSIONS: AgentSessionSummary[] = [
  {
    key: "deepseek-harness:s1",
    adapterId: "deepseek-harness",
    label: "niop-atsp-doc",
    cwd: "D:\\Code\\niop\\niop-atsp-doc",
    state: "working",
    confidence: "observed",
    updatedAt: Date.now(),
    evidence: "工具 x1",
    evidenceKind: "plugin",
    evidenceSource: "dsh-plugin",
    active: true,
  },
  {
    key: "open-vetta:v1",
    adapterId: "open-vetta",
    label: "vetta-demo",
    cwd: "/work/vetta-demo",
    state: "thinking",
    confidence: "observed",
    updatedAt: Date.now() - 4000,
    evidence: "生成实现方案",
    evidenceKind: "plugin",
    evidenceSource: "open-vetta",
    active: true,
  },
];

const previewSessionsFor = (id: string): AgentSessionSummary[] =>
  PREVIEW_SESSIONS.filter((session) => session.adapterId === id);

/** 预览用的接入插件列表：两条观察者 + 一条主动上报。 */
const PREVIEW_PLUGINS: AgentPluginView[] = [
  {
    id: "deepseek-harness",
    name: "DeepSeek Harness",
    icon: DEEPSEEK_HARNESS_ICON,
    kind: "observer",
    summary: "连接时按需安装本机观察插件，只读会话投影；可另装桥接插件读取审批与过程。",
    location: "~/.dsh/storages/session_projcache/sessions",
    install: { type: "local" },
    installed: true,
    connected: true,
    linked: true,
    available: true,
    running: true,
    status: "只读观察 · 最近事件 3s 前 · 桥接插件 v0.1.0（有更新 v0.1.1）",
    version: "0.1.0",
    latestVersion: "0.1.1",
    updateAvailable: true,
    actions: ["link", "unlink", "uninstall", "check", "install", "open", "cancel-session"],
    actionLabels: {
      check: "检查插件更新",
      install: "安装桥接插件",
      open: "打开 DeepSeek Harness",
    },
    approvals: [
      {
        id: "ap-preview-1",
        sessionId: "session-s1",
        toolName: "bash",
        detail: "bash · 运行测试 · npm test",
        reason: "需要在工作区外执行命令",
        askedAt: Date.now(),
      },
    ],
    canCancelSessions: true,
    sessions: previewSessionsFor("deepseek-harness"),
  },
  {
    id: "codex",
    name: "Codex",
    icon: CODEX_ICON,
    kind: "observer",
    summary: "连接时按需安装本机观察插件，只读 Codex 的会话日志，不修改 Codex 配置。",
    location: "~/.codex/sessions",
    install: { type: "local" },
    installed: false,
    connected: false,
    linked: false,
    available: true,
    running: false,
    status: "连接插件尚未安装 · 连接时按需准备",
    actions: ["link", "unlink", "uninstall"],
    sessions: [],
  },
  {
    id: "open-vetta",
    name: "open-vetta",
    icon: OPEN_VETTA_ICON,
    kind: "reporter",
    summary: "由 open-vetta Agent 安装 lingwu-plugin-vetta 并主动上报；灵坞只提供可复制的安装提示词。",
    install: {
      type: "prompt",
      steps: [
        "点击「复制安装提示词」，把提示词粘贴给 open-vetta Agent",
        "由 Agent 按仓库说明下载并校验插件包，在 open-vetta 中安装并授权",
        "插件握手成功后自动连接，无需配对码或令牌",
      ],
      prompt:
        "请为本机的灵坞安装 open-vetta 主动上报插件 lingwu-plugin-vetta：\n1. 打开插件仓库并阅读安装说明。\n2. 下载并校验最新安装包，在 open-vetta 中安装并授权。\n3. 完成后回复插件版本与连接结果。",
    },
    installed: false,
    connected: false,
    linked: false,
    available: true,
    running: false,
    status: "尚未启用 · 复制安装提示词交给 open-vetta Agent 安装插件",
    actions: ["link", "unlink", "check", "copy-prompt"],
    actionLabels: {
      check: "检查插件更新",
      "copy-prompt": "复制安装提示词",
    },
    sessions: previewSessionsFor("open-vetta"),
  },
];

/** 预览用的固定快照：一块主屏、角色落在右下角。 */
const PERCEPTION: PerceptionSnapshot = {
  schema: 1,
  seq: 1,
  at: Date.now(),
  stale: false,
  pet: {
    bounds: { x: 2183, y: 1046, width: 320, height: 320 },
    body: { x: 52, y: 0, width: 216, height: 320 },
    displayId: 1,
    normalized: { x: 0.95, y: 0.93 },
    margins: { left: 2183, right: 8, top: 1046, bottom: 12 },
    edges: { horizontal: "right", vertical: "bottom" },
    corner: "br",
    visibleRatio: 1,
    dragging: false,
    space: { left: 2183, right: 8, top: 1046, bottom: 12 },
  },
  displays: [
    {
      id: 1,
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      workArea: { x: 0, y: 0, width: 2560, height: 1400 },
      scaleFactor: 1.25,
      rotation: 0,
      primary: true,
      label: "主屏",
    },
  ],
  system: {
    platform: "win32",
    idleSeconds: 0,
    onBattery: undefined,
    darkMode: true,
    locale: "zh-CN",
    timezone: "Asia/Shanghai",
  },
  agents: [],
};

function initialStatus(
  view: PanelView,
  theme: ThemePref,
  skin: SkinPref,
  pattern: PatternPref,
): DebugStatus {
  const persona = createPersonaProfile("ENFP");
  const steady = createPersonaProfile("ISTJ");
  return {
    view,
    state: "offline",
    pending: undefined,
    group: "idle",
    actionFile: ACTIONS.idle![0]!.name,
    actionId: ACTIONS.idle![0]!.id,
    tried: ["idle"],
    character: {
      id: SUMMARY.id,
      name: SUMMARY.name,
      description: "一条住在桌面右下角的大肥鱼。",
      groups: SUMMARY.groups,
      scenes: SCENES,
      portrait: SUMMARY.portrait,
      actions: ALL_ACTIONS,
      actionFile: ACTIONS.idle![0]!.name,
      actionId: ACTIONS.idle![0]!.id,
    },
    settings: {
      theme,
      skin,
      pattern,
      scale: 50,
      autostart: false,
      showPet: true,
      tray: true,
      previewCollapsed: false,
      updateCheck: true,
      updateBehavior: "download",
      deviceId: "preview",
    },
    autostartEffective: false,
    update: {
      phase: "idle",
      version: "0.1.1",
      current: "0.1.1",
      releasedAt: undefined,
      notes: [],
      requiresRestart: false,
      changes: { renderer: 0, characters: 0, main: 0, preload: 0 },
      previous: undefined,
      appliedAt: undefined,
      error: undefined,
      inboxDir: "~/Library/Application Support/Lumi/updates",
      stage: undefined,
      stageStartedAt: undefined,
      stuck: false,
    },
    bubble: {
      id: "preview:working",
      state: "working",
      title: "正在干活",
      detail: "niop-atsp-doc · 工具 x1",
      tone: "accent",
      autoHideMs: 3500,
    },
    log: [
      { at: Date.now() - 4200, from: "offline", to: "idle", reason: "preview" },
      { at: Date.now() - 1800, from: "idle", to: "thinking", reason: "preview" },
      { at: Date.now() - 900, from: "thinking", to: "idle", reason: "preview" },
    ],
    characters: [SUMMARY],
    appVersion: "0.1.1",
    effectiveVersion: "0.1.1",
    characterUpdates: { enabled: true, behavior: "download", lastCheckAt: undefined, entries: [] },
    personaStudio: {
      personas: [
        {
          id: "preview-persona-enfp",
          name: "好奇联结",
          type: personaType(persona),
          profile: persona,
        },
        {
          id: "preview-persona-istj",
          name: "稳当执行",
          type: personaType(steady),
          profile: steady,
        },
      ],
      bindings: [
        {
          packageId: SUMMARY.id,
          roleId: "preview-role",
          personaId: "preview-persona-enfp",
        },
      ],
      presets: PERSONA_PRESETS.map((preset) => ({
        ...preset,
        traits: { ...preset.traits },
      })),
      axes: PERSONA_DIMENSIONS.map((axis) => ({
        id: axis.id,
        lowLabel: axis.lowLabel,
        highLabel: axis.highLabel,
      })),
    },
    sync: { configured: false, connected: false, syncing: false },
    model: {
      configured: true,
      hasCredential: true,
      credentialState: "stored",
      config: {
        adapterId: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
        model: "example-model",
      },
      capabilities: {
        text: { status: "verified", checkedAt: Date.now() - 60_000 },
        structured: { status: "verified", checkedAt: Date.now() - 50_000 },
        vision: { status: "unverified" },
      },
    },
    perception: PERCEPTION,
    appUpdate: {
      enabled: true,
      currentVersion: "0.1.1",
      phase: "idle",
      canInstall: true,
      releaseUrl: "https://github.com/Bsheepcoder/lingwu/releases/latest",
    },
    agents: {
      enabled: true,
      linkedAdapterId: "deepseek-harness",
      focusKey: "deepseek-harness:s1",
      adapters: [
        { id: "deepseek-harness", displayName: "DeepSeek Harness", enabled: true, available: true, running: true },
        { id: "codex", displayName: "Codex", enabled: false, available: true, running: false, detail: "只读观察 · 最近事件 12s 前" },
        {
          id: "open-vetta",
          displayName: "open-vetta",
          enabled: false,
          available: true,
          running: false,
          detail: "等待 lingwu-plugin-vetta 插件连接",
        },
      ],
      sessions: PREVIEW_SESSIONS,
      plugins: PREVIEW_PLUGINS,
    },
  };
}

export interface PreviewBridge {
  bridge: DebugBridge;
  preview: boolean;
}

export function createPreviewBridge(): PreviewBridge {
  const params = new URLSearchParams(window.location.search);
  const requestedView = params.get("view");
  const requestedTheme = params.get("theme");
  const requestedSkin = params.get("skin");
  const requestedPattern = params.get("pattern");
  const view: PanelView =
    requestedView === "library" ||
    requestedView === "tree" ||
    requestedView === "plugins" ||
    requestedView === "scenes" ||
    requestedView === "settings"
      ? requestedView
      : "panel";
  const theme: ThemePref = requestedTheme === "light" || requestedTheme === "dark" ? requestedTheme : "auto";
  const skin: SkinPref =
    requestedSkin === "dusk" ||
    requestedSkin === "blossom" ||
    requestedSkin === "tide" ||
    requestedSkin === "violet" ||
    requestedSkin === "silver"
      ? requestedSkin
      : "jade";
  const pattern: PatternPref =
    requestedPattern === "dots" ||
    requestedPattern === "grid" ||
    requestedPattern === "waves" ||
    requestedPattern === "diagonal" ||
    requestedPattern === "aurora"
      ? requestedPattern
      : "none";
  let status = initialStatus(view, theme, skin, pattern);
  const statusListeners: ((s: DebugStatus) => void)[] = [];
  const toastListeners: ((t: { text: string; kind: "ok" | "error" }) => void)[] = [];

  const snapshot = (): DebugStatus => clone(status);
  const emit = (): void => {
    const next = snapshot();
    queueMicrotask(() => {
      for (const listener of statusListeners) listener(next);
    });
  };
  const toast = (text: string, kind: "ok" | "error" = "ok"): void => {
    queueMicrotask(() => {
      for (const listener of toastListeners) listener({ text, kind });
    });
  };
  const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const setState = (state: UnifiedState): void => {
    const from = status.state;
    const group = STATE_TO_GROUP[state];
    const actions = ACTIONS[group] ?? ACTIONS.idle!;
    const action = actions[0]!;
    status = {
      ...status,
      state,
      pending: undefined,
      group,
      actionFile: action.name,
      actionId: action.id,
      tried: GROUP_TRIED[group] ?? [group],
      log: [...status.log, { at: Date.now(), from, to: state, reason: "preview" }].slice(-30),
    };
    if (status.character) {
      status.character = {
        ...status.character,
        actionFile: action.name,
        actionId: action.id,
      };
    }
    emit();
  };

  let previewChatMessages: { id: string; role: "user" | "assistant"; text: string; at: number }[] = [];

  let previewAuthorizations: {
    id: string;
    status: "available" | "consumed" | "revoked" | "expired";
    actionId: string;
    target: string;
    targetName?: string;
    issuedAt: number;
    expiresAt: number;
  }[] = [];

  const bridge: DebugBridge = {
    setState,
    async loadCharacterDetail(id: string): Promise<CharacterView | undefined> {
      if (id !== SUMMARY.id) return undefined;
      return status.character ? clone(status.character) : undefined;
    },
    async openCharacterTree(id: string): Promise<DebugStatus> {
      status = { ...status, view: "tree", treeCharacterId: id };
      emit();
      return snapshot();
    },
    async playAction(actionId: string): Promise<DebugStatus> {
      const action = status.character?.actions.find((a) => a.id === actionId);
      if (!action) return snapshot();
      status = {
        ...status,
        group: action.group,
        actionFile: action.name,
        actionId: action.id,
        character: { ...status.character!, actionFile: action.name, actionId: action.id },
      };
      emit();
      return snapshot();
    },
    flood(count: number): void {
      const states: UnifiedState[] = ["thinking", "working", "idle", "waiting", "done"];
      for (let i = 0; i < Math.max(1, Math.min(20, count)); i += 1) {
        setState(states[i % states.length]!);
      }
    },
    async fakeInitiative() {
      return { ok: false, reason: "preview" };
    },
    async proposeInitiative() {
      return { ok: false, code: "preview", message: "预览模式不调用模型" };
    },
    async listWindows() {
      return [{ id: "window:preview", name: "预览窗口" }];
    },
    async listAuthorizations() {
      return [...previewAuthorizations];
    },
    async grantWindowAuthorization(target: string) {
      const item = {
        id: `auth-preview-${previewAuthorizations.length + 1}`,
        status: "available" as const,
        actionId: "window.observe",
        target,
        targetName: "预览窗口",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 10 * 60_000,
      };
      previewAuthorizations = [item, ...previewAuthorizations];
      return item;
    },
    async revokeAuthorization(id: string) {
      const found = previewAuthorizations.find((item) => item.id === id);
      if (!found) return undefined;
      found.status = "revoked";
      return { ...found };
    },
    async getChat() {
      return { messages: [...previewChatMessages], modelReady: false, personaName: "大肥鱼" };
    },
    async sendChat() {
      return {
        ok: false,
        code: "preview",
        message: "预览模式不调用模型",
        chat: { messages: [...previewChatMessages], modelReady: false, personaName: "大肥鱼" },
      };
    },
    async clearChat() {
      previewChatMessages = [];
      return { messages: [], modelReady: false, personaName: "大肥鱼" };
    },
    async saveIdentity() {
      return snapshot();
    },
    async setProactive(on: boolean) {
      status = {
        ...status,
        settings: { ...status.settings, proactive: on },
        proactive: { enabled: on, paused: false },
      };
      emit();
      return snapshot();
    },
    async setProactivePaused(paused: boolean) {
      status = {
        ...status,
        proactive: { enabled: status.proactive?.enabled ?? true, paused },
      };
      emit();
      return snapshot();
    },
    async ignoreProactive() {
      return snapshot();
    },
    async stopWindowObservation() {
      return snapshot();
    },
    async createRoleInstance() {
      return snapshot();
    },
    async useRoleInstance() {
      return snapshot();
    },
    async deleteRoleInstance() {
      return snapshot();
    },
    async getLatestObservation() {
      return undefined;
    },
    async captureWindowObservation() {
      return { ok: false, code: "preview", message: "预览模式不观察窗口" };
    },
    async getStatus(): Promise<DebugStatus> {
      return snapshot();
    },
    onStatus(cb): void {
      statusListeners.push(cb);
    },
    async navigate(view: PanelView): Promise<DebugStatus> {
      status = { ...status, view };
      emit();
      return snapshot();
    },
    async setTheme(theme: ThemePref): Promise<DebugStatus> {
      status = { ...status, settings: { ...status.settings, theme } };
      emit();
      return snapshot();
    },
    async setAppearance(patch: AppearancePatch): Promise<DebugStatus> {
      status = { ...status, settings: { ...status.settings, ...patch } };
      emit();
      return snapshot();
    },
    async setScale(scale: number): Promise<DebugStatus> {
      status = { ...status, settings: { ...status.settings, scale } };
      emit();
      return snapshot();
    },
    async setAutostart(on: boolean): Promise<DebugStatus> {
      status = { ...status, settings: { ...status.settings, autostart: on } };
      toast("预览模式：不会写入系统登录项");
      emit();
      return snapshot();
    },
    async setShowPet(on: boolean): Promise<DebugStatus> {
      status = { ...status, settings: { ...status.settings, showPet: on } };
      toast(on ? "预览模式：桌宠会重新出现" : "预览模式：桌宠只在面板里预览");
      emit();
      return snapshot();
    },
    async setAutoPlay(on: boolean): Promise<DebugStatus> {
      status = { ...status, settings: { ...status.settings, autoPlay: on } };
      emit();
      return snapshot();
    },
    async setAgentsEnabled(on: boolean): Promise<DebugStatus> {
      const agents = status.agents ?? { enabled: on, adapters: [], sessions: [], plugins: [] };
      status = { ...status, agents: { ...agents, enabled: on } };
      emit();
      return snapshot();
    },
    async setAgentLink(adapterId: string | null): Promise<DebugStatus> {
      if (status.agents) {
        status = {
          ...status,
          agents: {
            ...status.agents,
            linkedAdapterId: adapterId,
            focusKey: adapterId === "deepseek-harness" ? status.agents.focusKey : undefined,
            adapters: status.agents.adapters.map((a) => ({
              ...a,
              enabled: adapterId === a.id,
              running: adapterId === a.id,
            })),
            plugins: status.agents.plugins.map((p) => ({
              ...p,
              linked: adapterId === p.id,
              running: adapterId === p.id,
              status:
                p.kind === "reporter"
                  ? adapterId === p.id
                    ? "等待 open-vetta Agent 安装并连接 lingwu-plugin-vetta 插件"
                    : "尚未启用 · 复制安装提示词交给 open-vetta Agent 安装插件"
                  : p.status,
            })),
          },
        };
        emit();
      }
      return snapshot();
    },
    async setAgentAdapterEnabled(id: string, on: boolean): Promise<DebugStatus> {
      return bridge.setAgentLink(on ? id : status.agents?.linkedAdapterId === id ? null : status.agents?.linkedAdapterId ?? null);
    },
    async getCharacterSkill() {
      return {
        name: "lingwu-character",
        version: "1.0.0",
        packFormat: "homeport-pack/2",
        content: "# 灵坞角色包创作规则（预览模式）",
        sha256: "0".repeat(64),
      };
    },
    async copyCharacterSkill(targetId?: string) {
      const chars = targetId ? 512 : 480;
      toast(`预览模式：已复制完整规则（${chars} 字）`);
      return { ok: true, chars, message: `已复制完整规则（${chars} 字）` };
    },
    async runAgentPluginAction(
      pluginId: string,
      action: AgentPluginActionId,
      payload?: { sessionId?: string },
    ) {
      const plugin = status.agents?.plugins.find((p) => p.id === pluginId);
      if (!plugin) return { ok: false, message: "找不到这个插件" };
      if (action === "check") {
        return { ok: true, message: `预览模式：${plugin.name} 插件已是最新版本` };
      }
      if (action === "copy-prompt") {
        return { ok: true, message: "预览模式：已模拟复制安装提示词，请交给对应 Agent 安装" };
      }
      if (action === "install") {
        return { ok: false, message: "预览模式：不会写入 dsh profile" };
      }
      if (action === "open") {
        return { ok: true, message: `预览模式：已模拟打开 ${plugin.name}` };
      }
      if (action === "open-folder") {
        return { ok: false, message: "预览模式：不会打开文件夹" };
      }
      if (action === "cancel-session") {
        return { ok: false, message: `预览模式：不会终止会话 ${payload?.sessionId ?? ""}` };
      }
      return { ok: false, message: `预览模式不支持动作：${action}` };
    },
    async createCharacterScaffold(input: CharacterScaffoldInput) {
      toast(`预览模式：会生成 ${input.kind === "repo" ? "角色 Git 仓库" : "标准角色包"}`);
      return {
        ok: false,
        message: "预览模式：不会写入磁盘",
        warnings: [],
      };
    },
    async createCharacterRepoFrom() {
      toast("预览模式：会生成角色 Git 仓库");
      return { ok: false, message: "预览模式：不会写入磁盘", warnings: [] };
    },
    showCharacterFolder(): void {
      toast("预览模式：不会打开文件夹");
    },
    async checkAppUpdate(): Promise<AppUpdateStatus> {
      const base: AppUpdateStatus = status.appUpdate ?? {
        enabled: true,
        currentVersion: "0.1.1",
        phase: "idle",
        canInstall: true,
        releaseUrl: "https://github.com/Bsheepcoder/lingwu/releases/latest",
      };
      const next: AppUpdateStatus = { ...base, phase: "not-available", error: undefined };
      status = { ...status, appUpdate: next };
      emit();
      return next;
    },
    async downloadAppUpdate(): Promise<AppUpdateStatus> {
      const base: AppUpdateStatus = status.appUpdate ?? {
        enabled: true,
        currentVersion: "0.1.1",
        phase: "idle",
        canInstall: true,
        releaseUrl: "https://github.com/Bsheepcoder/lingwu/releases/latest",
      };
      const next: AppUpdateStatus = { ...base, phase: "ready", progress: 100 };
      status = { ...status, appUpdate: next };
      emit();
      return next;
    },
    async installAppUpdate(): Promise<boolean> {
      toast("预览模式：不会真的重启安装");
      return false;
    },
    openAppRelease(): void {
      toast("预览模式：会打开 GitHub Releases 下载页");
    },
    async setAppAutoUpdate(on: boolean): Promise<DebugStatus> {
      if (status.appUpdate) {
        status = {
          ...status,
          settings: { ...status.settings, appAutoUpdate: on },
          appUpdate: { ...status.appUpdate, enabled: on },
        };
        emit();
      }
      return snapshot();
    },
    async setTray(on: boolean): Promise<DebugStatus> {
      status = { ...status, settings: { ...status.settings, tray: on } };
      emit();
      return snapshot();
    },
    async setPreviewCollapsed(on: boolean): Promise<DebugStatus> {
      status = { ...status, settings: { ...status.settings, previewCollapsed: on } };
      emit();
      return snapshot();
    },
    async retrySaveSettings(): Promise<DebugStatus> {
      toast("预览模式：设置只会保存在当前会话");
      return snapshot();
    },
    async useCharacter(id: string): Promise<DebugStatus> {
      const hit = status.characters.find((c) => c.id === id);
      if (hit) toast(`预览模式：继续用「${hit.name}」`);
      return snapshot();
    },
    async createPersona(input): Promise<string> {
      const studio = status.personaStudio;
      if (!studio) return "";
      const preset = isPersonaType(input?.preset) ? input.preset : "ENFP";
      const profile = createPersonaProfile(preset);
      const id = `preview-persona-${Date.now()}`;
      const used = new Set(studio.personas.map((item) => item.name));
      let name = input?.name?.trim() || studio.presets.find((item) => item.id === preset)?.name || "新性格";
      if (used.has(name)) {
        let index = 2;
        while (used.has(`${name} ${index}`)) index += 1;
        name = `${name} ${index}`;
      }
      status = {
        ...status,
        personaStudio: {
          ...studio,
          personas: [
            ...studio.personas,
            { id, name, type: personaType(profile), profile },
          ],
        },
      };
      emit();
      return id;
    },
    async renamePersona(personaId: string, name: string): Promise<DebugStatus> {
      const studio = status.personaStudio;
      const clean = name.trim();
      if (studio && clean) {
        status = {
          ...status,
          personaStudio: {
            ...studio,
            personas: studio.personas.map((persona) =>
              persona.id === personaId ? { ...persona, name: clean } : persona,
            ),
          },
        };
        emit();
      }
      return snapshot();
    },
    async deletePersona(personaId: string): Promise<DebugStatus> {
      const studio = status.personaStudio;
      if (studio) {
        status = {
          ...status,
          personaStudio: {
            ...studio,
            personas: studio.personas.filter((persona) => persona.id !== personaId),
            bindings: studio.bindings.map((binding) =>
              binding.personaId === personaId ? { ...binding, personaId: undefined } : binding,
            ),
          },
        };
        emit();
      }
      return snapshot();
    },
    async setPersona(update: PersonaUpdate): Promise<DebugStatus> {
      const studio = status.personaStudio;
      const target = studio?.personas.find((persona) => persona.id === update.personaId);
      if (studio && target) {
        let profile = target.profile;
        if ("preset" in update && isPersonaType(update.preset)) {
          profile = createPersonaProfile(update.preset);
        } else if ("traits" in update) {
          profile = updatePersonaTraits(profile, update.traits);
        }
        status = {
          ...status,
          personaStudio: {
            ...studio,
            personas: studio.personas.map((persona) =>
              persona.id === update.personaId
                ? { ...persona, type: personaType(profile), profile }
                : persona,
            ),
          },
        };
        emit();
      }
      return snapshot();
    },
    async bindPersona(packageId: string, personaId: string | null): Promise<DebugStatus> {
      const studio = status.personaStudio;
      if (studio) {
        const exists = studio.bindings.some((binding) => binding.packageId === packageId);
        const next = studio.bindings.map((binding) =>
          binding.packageId === packageId
            ? { ...binding, personaId: personaId ?? undefined }
            : binding,
        );
        if (!exists) {
          next.push({
            packageId,
            roleId: `preview-role-${packageId}`,
            personaId: personaId ?? undefined,
          });
        }
        status = {
          ...status,
          personaStudio: { ...studio, bindings: next },
        };
        emit();
      }
      return snapshot();
    },
    async importPack() {
      await delay(260);
      return {
        ok: false,
        code: "PREVIEW",
        message: "预览模式不支持导入；桌面版里选一个 zip 或 petpkg",
        warnings: [],
      };
    },
    async importPackFromUrl() {
      await delay(200);
      return {
        ok: false,
        code: "PREVIEW",
        message: "预览模式不支持网络导入",
        warnings: [],
      };
    },
    async checkUpdate(): Promise<DebugStatus> {
      toast("预览模式没有更新通道");
      return snapshot();
    },
    async applyUpdate() {
      return { ok: false, phase: "idle" as const, message: "预览模式没有更新通道", restarted: false };
    },
    openUpdateFolder(): void {
      toast("预览模式：桌面版会打开更新目录");
    },
    openDiagnosticsFolder(): void {
      toast("预览模式：桌面版会打开诊断日志目录");
    },
    async exportDiagnostics() {
      toast("预览模式：不会导出诊断包", "error");
      return { ok: false, error: "预览模式不会写入磁盘" };
    },
    openExternal(): void {
      toast("预览模式：不会打开浏览器");
    },
    async checkCharacterUpdates() {
      toast("预览模式没有角色更新通道");
      return snapshot().characterUpdates;
    },
    async checkCharacterUpdate() {
      toast("预览模式没有角色更新通道");
      return snapshot().characterUpdates;
    },
    async applyCharacterUpdate() {
      return {
        ok: false,
        code: "PREVIEW",
        message: "预览模式没有角色更新通道",
        warnings: [],
      };
    },
    async importCharacterUpdate() {
      await delay(200);
      return {
        ok: false,
        code: "PREVIEW",
        message: "预览模式不支持手动导入角色更新",
        warnings: [],
      };
    },
    async setCharacterUpdateSource() {
      toast("预览模式不保存角色更新通道");
      return snapshot();
    },
    async rollbackCharacter() {
      return {
        ok: false,
        code: "PREVIEW",
        message: "预览模式没有可回退的角色",
        warnings: [],
      };
    },
    async exportCharacter() {
      await delay(160);
      return {
        ok: false,
        message: "预览模式不导出角色包",
        warnings: [],
      };
    },
    async setUpdatePrefs(patch) {
      status = {
        ...status,
        settings: { ...status.settings, ...patch },
        characterUpdates: {
          ...status.characterUpdates,
          enabled: patch.updateCheck ?? status.characterUpdates.enabled,
          behavior: patch.updateBehavior ?? status.characterUpdates.behavior,
        },
      };
      toast("预览模式：偏好不会写入");
      emit();
      return snapshot();
    },
    async syncConnect() {
      toast("预览模式不连接 GitHub");
      return {
        configured: false,
        connected: false,
        syncing: false,
        error: "预览模式不连接 GitHub",
      };
    },
    async syncPoll() {
      return status.sync;
    },
    async syncSetToken() {
      toast("预览模式不连接 GitHub");
      return {
        configured: false,
        connected: false,
        syncing: false,
        error: "预览模式不连接 GitHub",
      };
    },
    async syncTest() {
      toast("预览模式不连接 GitHub");
      return {
        configured: false,
        connected: false,
        syncing: false,
        error: "预览模式不连接 GitHub",
      };
    },
    async setSyncConfig(config) {
      status = { ...status, settings: { ...status.settings, sync: config } };
      toast("预览模式：配置不会写入磁盘");
      emit();
      return snapshot();
    },
    async syncNow() {
      toast("预览模式不同步");
      return status.sync;
    },
    async syncDisconnect() {
      status = { ...status, settings: { ...status.settings, sync: undefined } };
      toast("预览模式不同步");
      emit();
      return snapshot();
    },
    async rollbackUpdate() {
      return {
        ok: false,
        phase: "idle" as const,
        message: "预览模式没有可回退的版本",
        restarted: false,
      };
    },
    onToast(cb): void {
      toastListeners.push(cb);
    },
    async saveModelConfig(input) {
      const previous = status.model;
      const addressChanged = previous?.config?.baseUrl !== input.baseUrl.trim();
      const next: ModelStatus = {
        configured: true,
        hasCredential: addressChanged ? false : Boolean(previous?.hasCredential),
        credentialState: addressChanged ? "missing" : previous?.credentialState ?? "missing",
        config: {
          adapterId: "openai-compatible",
          baseUrl: input.baseUrl.trim(),
          model: input.model.trim(),
        },
        capabilities: {
          text: { status: "unverified" },
          structured: { status: "unverified" },
          vision: { status: "unverified" },
        },
      };
      status = { ...status, model: next };
      toast(
        addressChanged
          ? "预览模式：已保存配置并清除旧凭据"
          : "预览模式：模型配置只保存在当前会话",
      );
      emit();
      return snapshot();
    },
    async setModelCredential(credential) {
      if (!credential.trim()) {
        toast("请输入模型凭据", "error");
        return snapshot();
      }
      const current = status.model;
      if (!current?.configured) {
        toast("请先保存模型配置", "error");
        return snapshot();
      }
      status = {
        ...status,
        model: {
          ...current,
          hasCredential: true,
          credentialState: "stored",
          capabilities: {
            text: { status: "unverified" },
            structured: { status: "unverified" },
            vision: { status: "unverified" },
          },
        },
      };
      toast("预览模式：凭据不会写入磁盘，也不会回显");
      emit();
      return snapshot();
    },
    async clearModelCredential() {
      const current = status.model;
      if (!current) return snapshot();
      status = {
        ...status,
        model: {
          ...current,
          hasCredential: false,
          credentialState: "missing",
          capabilities: {
            text: { status: "unverified" },
            structured: { status: "unverified" },
            vision: { status: "unverified" },
          },
        },
      };
      toast("预览模式：已模拟移除凭据");
      emit();
      return snapshot();
    },
    async checkModelCapability(capability, image) {
      const current = status.model;
      if (!current?.configured || !current.hasCredential) {
        toast("先保存模型配置和凭据", "error");
        return snapshot();
      }
      if (capability === "vision" && !image) {
        toast("视觉能力检查需要测试图", "error");
        return snapshot();
      }
      status = {
        ...status,
        model: {
          ...current,
          capabilities: {
            ...current.capabilities,
            [capability]: { status: "verified", checkedAt: Date.now() },
          },
        },
      };
      toast("预览模式：已模拟能力检查通过");
      emit();
      return snapshot();
    },
    minimizePanel(): void {
      toast("预览模式：窗口不会最小化");
    },
    closePanel(): void {
      toast("预览模式：窗口不会关闭");
    },
    quit(): void {
      toast("预览模式：应用不会退出");
    },
  };

  return { bridge, preview: true };
}

export function getDebugBridge(): PreviewBridge {
  const real = (window as Window & { debug?: DebugBridge }).debug;
  if (real) return { bridge: real, preview: false };
  return createPreviewBridge();
}
