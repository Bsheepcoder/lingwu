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
  AgentCatalogSnapshot,
  AgentPluginActionId,
  AgentPluginView,
  AgentRecommendationInput,
  AgentRecommendationResult,
  AgentSessionSummary,
  CharacterScaffoldInput,
  ChatVisionBlockCode,
  AppUpdateStatus,
  CharacterView,
  CharacterSummary,
  DebugBridge,
  DebugStatus,
  FeedAddInput,
  FeedAddResult,
  FeedItemDetail,
  FeedItemView,
  FeedPickResult,
  FeedReadClipboardResult,
  FeedStatus,
  ModelStatus,
  McpVerificationResult,
  PanelView,
  PatternPref,
  PersonaUpdate,
  SceneView,
  SkinPref,
  ThemePref,
  UnifiedState,
} from "../../shared/ipc";
import { migrateLegacyAppearance, normalizeAppearance } from "../../shared/appearance";
import {
  AGENT_BRIEF_MAX_CHARS,
  buildAgentCatalogSnapshot,
  PERSONA_DIMENSIONS,
  PERSONA_PRESETS,
  createPersonaProfile,
  isPersonaType,
  parseAgentCatalog,
  personaType,
  recommendAgents,
  updatePersonaTraits,
  workRoleStampEquals,
} from "@desktop-pet/core";
import { BUILTIN_AGENT_CATALOG_RAW } from "../../shared/agent-catalog-data";
import type { PerceptionSnapshot } from "../../shared/perception";
import {
  CODEX_ICON,
  DEEPSEEK_HARNESS_ICON,
  OPEN_VETTA_ICON,
} from "../../shared/agent-icons";

/** 预览服务把 resources/characters 挂在 /media 下，所以浏览器里也能播真动画。 */
const MEDIA = "/media/dafiyu";
const PREVIEW_RUNTIME_NONCE = "preview-runtime-1";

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

function previewAgentPlatform(status: DebugStatus): "macos" | "windows" | "linux" {
  const platform = status.perception?.system.platform;
  return platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
}

function bumpPreviewProfileRevision(previous: DebugStatus, next: DebugStatus): DebugStatus {
  if (!previous.roleStamp) return next;
  return {
    ...next,
    roleStamp: {
      ...previous.roleStamp,
      profileRevision: previous.roleStamp.profileRevision + 1,
    },
  };
}

function previewAgentCatalog(status: DebugStatus, now = Date.now()): AgentCatalogSnapshot {
  const entries = parseAgentCatalog(BUILTIN_AGENT_CATALOG_RAW, now);
  const agents = status.agents;
  const plugins = agents?.plugins ?? [];
  const adapters = agents?.adapters ?? [];
  const enabled = agents?.enabled === true;
  const facts = entries.map((entry) => {
    const plugin = plugins.find((item) => item.id === entry.id);
    const adapter = adapters.find((item) => item.id === entry.id);
    const linked = enabled && agents?.linkedAdapterId === entry.id;
    return {
      catalogId: entry.id,
      connectorSupported: Boolean(plugin || adapter),
      connectorInstalled: plugin?.installed === true,
      linked,
      connected: linked && (plugin ? plugin.connected === true : adapter?.running === true),
      productInstalled: "unknown" as const,
      observedAt: now,
    };
  });
  return buildAgentCatalogSnapshot({
    entries,
    facts,
    now,
    platform: previewAgentPlatform(status),
  });
}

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
  const now = Date.now();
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
      appearance: { themeId: "glass", accentId: "ether", mode: "dark" },
      actions: ALL_ACTIONS,
      actionFile: ACTIONS.idle![0]!.name,
      actionId: ACTIONS.idle![0]!.id,
    },
    settings: {
      appearance: migrateLegacyAppearance(theme, skin, true),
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
      proactive: true,
      permissions: { screenObservation: true },
      agents: { enabled: true, linkedAdapterId: null, adapters: {} },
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
    roleInstances: [
      {
        roleId: "preview-role",
        packageId: SUMMARY.id,
        packageName: SUMMARY.name,
        personaId: "preview-persona-enfp",
        personaName: "好奇联结",
        personaType: "ENFP",
        identityId: "preview-identity-xiaofei",
        identityName: "小肥",
        active: true,
        createdAt: now - 86_400_000 * 3,
      },
      {
        roleId: "preview-role-2",
        packageId: SUMMARY.id,
        packageName: SUMMARY.name,
        personaId: "preview-persona-istj",
        personaName: "稳当执行",
        personaType: "ISTJ",
        identityId: "preview-identity-wenwen",
        identityName: "稳稳",
        active: false,
        createdAt: now - 3_600_000,
      },
    ],
    roleStamp: {
      roleId: "preview-role",
      activationEpoch: 1,
      profileRevision: 0,
      runtimeNonce: PREVIEW_RUNTIME_NONCE,
    },
    identityProfiles: [
      {
        id: "preview-identity-xiaofei",
        name: "小肥",
        title: "桌面上的小邻居",
        description: "住在桌面右下角，喜欢在我专注时安静陪着，也偶尔冒个泡。",
        style: "温和、好奇、句子短一点，不催促。",
        createdAt: now - 86_400_000 * 12,
        updatedAt: now - 7_200_000,
      },
      {
        id: "preview-identity-wenwen",
        name: "稳稳",
        title: "把小事收好的搭档",
        description: "不急着给建议，先确认眼前的事情有没有被好好收住。",
        style: "简洁、可靠，偶尔提醒休息。",
        createdAt: now - 86_400_000 * 5,
        updatedAt: now - 3_600_000,
      },
    ],
    identity: {
      roleId: "preview-role",
      identityId: "preview-identity-xiaofei",
      packageId: SUMMARY.id,
      characterName: SUMMARY.name,
      personaName: "好奇联结",
      personaType: "ENFP",
      name: "小肥",
      title: "桌面上的小邻居",
      description: "住在桌面右下角，喜欢在我专注时安静陪着，也偶尔冒个泡。",
      style: "温和、好奇、句子短一点，不催促。",
      updatedAt: now - 7_200_000,
    },
    capabilities: {
      sources: [
        {
          id: "system.time",
          name: "系统时间",
          kind: "system",
          category: "default",
          layer: "lumi",
          provider: "Lumi 系统观察",
          description: "提供当前本地时间与日期，用于理解作息与时机。",
          status: "active",
          detail: "默认开启，只读，进程内直接读取",
          requiresAuthorization: false,
        },
        {
          id: "system.idle",
          name: "空闲状态",
          kind: "system",
          category: "default",
          layer: "lumi",
          provider: "Lumi 系统观察",
          description: "判断用户是否离开或刚回到桌面，不读取键盘输入。",
          status: "active",
          detail: "默认开启，只读，只提供空闲时长与返回事件",
          requiresAuthorization: false,
        },
        {
          id: "system.returned",
          name: "回到桌面",
          kind: "system",
          category: "default",
          layer: "lumi",
          provider: "Lumi 系统观察",
          description: "捕捉从离开到返回桌面的确定性机会。",
          status: "active",
          detail: "默认开启，只读，仅在本次会话内有效",
          requiresAuthorization: false,
        },
        {
          id: "window.authorized",
          name: "当前屏幕",
          kind: "window",
          category: "extension",
          layer: "mcp",
          provider: "lingwu-window · 官方 MCP 网关",
          description: "在设置 → 权限开启后，可按轮查看当前主显示器，或由主动陪伴机会读取屏幕；画面只在内存中。",
          status: "ready",
          detail: "已接入，由统一权限控制，按轮或按次读取",
          requiresAuthorization: false,
          interfaceName: "lumi.source.window@1",
        },
        {
          id: "application.context",
          name: "应用上下文",
          kind: "application",
          category: "extension",
          layer: "extension",
          provider: "只读来源扩展接口",
          description: "未来可读取当前应用名称、文档标题等最小上下文。",
          status: "extensible",
          detail: "接口已预留，尚未接入具体应用适配器",
          requiresAuthorization: true,
          interfaceName: "lumi.source.application@1",
        },
        {
          id: "web.page",
          name: "网页内容",
          kind: "web",
          category: "extension",
          layer: "extension",
          provider: "只读来源扩展接口",
          description: "未来可读取用户主动授权的页面摘要。",
          status: "extensible",
          detail: "接口已预留，浏览器来源不在当前版本开放",
          requiresAuthorization: true,
          interfaceName: "lumi.source.web@1",
        },
        {
          id: "agent.sessions",
          name: "Agent 会话",
          kind: "agent",
          category: "extension",
          layer: "extension",
          provider: "Agent 接入插件",
          description: "目录声明统一会话来源；当前对话是否带入、为何没有带入，以顶部上下文明细为准。",
          status: "extensible",
          detail: "实际读取当前已链接 Agent 的受限只读进度摘要，不读取原始日志",
          requiresAuthorization: false,
          interfaceName: "lumi.source.agent@1",
        },
      ],
      components: [
        {
          id: "orchestrator",
          name: "表现协调器",
          role: "唯一表现出口",
          description: "合并桌宠气泡、动作与面板展示，避免旧路径和主动链路重复发言。",
          source: "Lumi 内置组件",
          state: "ready",
        },
        {
          id: "decision",
          name: "主动裁决器",
          role: "硬条件 + 性格一次裁决",
          description: "先检查授权、有效期与能力，再按性格权重决定行动或明确不行动。",
          source: "Lumi 内置组件",
          state: "ready",
        },
        {
          id: "executor",
          name: "动作执行器",
          role: "执行已登记动作",
          description: "只执行通过裁决且已经登记的动作，不替模型创造能力。",
          source: "Lumi 内置组件",
          state: "ready",
        },
        {
          id: "authorization",
          name: "一次性授权守卫",
          role: "绑定数字人与目标窗口",
          description: "只在真正开始观察时原子消耗授权，撤销、失效或切换角色后拒绝旧结果。",
          source: "Lumi 内置组件",
          state: "ready",
        },
        {
          id: "observers",
          name: "生命周期观察器",
          role: "记录而不改变结果",
          description: "在观察、模型、裁决、行动四个节点解释输入输出；可关闭或只保留摘要。",
          source: "Lumi 内置组件",
          state: "ready",
        },
      ],
      facts: [
        {
          id: "time",
          kind: "time",
          summary: "现在 14:32",
          observedAt: now - 20_000,
          expiresAt: now + 40_000,
          sourceId: "system.time",
          sourceName: "系统时间",
        },
        {
          id: "idle",
          kind: "idle",
          summary: "用户已空闲 3 分钟",
          observedAt: now - 10_000,
          expiresAt: now + 50_000,
          sourceId: "system.idle",
          sourceName: "空闲状态",
        },
        {
          id: "returned",
          kind: "returned",
          summary: "用户刚回到桌面",
          observedAt: now - 5_000,
          expiresAt: now + 55_000,
          sourceId: "system.returned",
          sourceName: "回到桌面",
        },
      ],
      chatContext: {
        capturedAt: now,
        roleName: "小肥",
        modelName: "example-model",
        modelBaseUrl: "https://api.example.com/v1",
        agentName: "DeepSeek Harness",
        agentState: "active",
        activeSessionCount: 1,
        sources: [
          {
            id: "profile",
            label: "角色设定与身份",
            mode: "automatic",
            state: "included",
            source: "当前角色实例 · 系统提示词",
            detail: "性格类型 ENFP（含四轴倾向与行为说明） · 身份名称 小肥 · 身份定位 桌面上的小邻居 · 背景设定「住在桌面右下角，喜欢在我专注时安静陪着，也偶尔冒个泡。」 · 说话方式「温和、好奇、句子短一点，不催促。」；每轮作为系统提示词发送，并随角色、性格与身份切换更新。",
            reason:
              "角色显示名、角色包名与性格档案显示名只用于界面；这里列出的性格字段与已填写的身份字段才会实际进入系统提示词。",
          },
          {
            id: "history",
            label: "当前会话历史",
            mode: "automatic",
            state: "empty",
            source: "ChatService 当前内存会话",
            detail: "当前还没有会带入下一轮的普通对话消息。",
            reason: "还没有可带入的历史；发出第一条普通对话后开始累积，重启或切换角色、性格会清空。",
          },
          {
            id: "facts",
            label: "系统事实",
            mode: "automatic",
            state: "included",
            source: "SystemFacts.snapshot() · 每轮实时读取",
            detail: "本轮带入 3 条有效事实：系统时间、空闲状态、回到桌面。",
            reason: "只读且带有效期；过期后自动移除，不读取窗口内容或键鼠输入。",
          },
          {
            id: "agent",
            label: "已接入 Agent 进度",
            mode: "automatic",
            state: "included",
            source: "AgentHost.status() → buildAgentChatContext · 只读投影",
            detail: "DeepSeek Harness：正在执行 · niop-atsp-doc · 工具 x1",
            reason: "每轮提问时实时读取；仅保留固定进度词、内置工具名与校验过的项目名，不进入长期历史。",
          },
          {
            id: "memory",
            label: "收藏引用",
            mode: "on-demand",
            state: "empty",
            source: "已允许对话引用的收藏 · 按角色与当前模型隔离",
            detail: "当前没有绑定到该角色与当前模型的对话收藏。",
            reason: "收藏需逐条设为“可用于对话”并绑定当前模型；请到收藏管理允许引用。",
          },
          {
            id: "screen",
            label: "对话查看屏幕",
            mode: "on-demand",
            state: "blocked",
            source: "设置 → 权限中的屏幕观察 · 当前主显示器 · 按轮读取",
            detail: "本轮无法附带屏幕画面。",
            reason: "对话看图能力尚未完成测试；请先在设置 → 模型完成对应检查。",
          },
          {
            id: "proactive-screen",
            label: "主动观察屏幕",
            mode: "triggered",
            state: "blocked",
            source: "主动观察链路 · 仅内存摘要",
            detail: "主动链路当前无法取得授权画面。",
            reason: "主动看图能力尚未完成测试；请先在设置 → 模型完成对应检查。",
          },
        ],
        excluded: [
          {
            id: "files",
            label: "本机文件、命令与任意工具",
            reason: "Lumi 对话不接工具、不读取文件、不执行命令或 MCP；上下文只来自上方列出的来源。",
          },
          {
            id: "unauthorized-screen",
            label: "未开启或未成功读取的屏幕",
            reason: "屏幕观察关闭、系统未授权、模型未通过看图测试或捕获失败时不会截图，也不会改读其他来源或重试。",
          },
          {
            id: "agent-raw",
            label: "Agent 的原始日志、路径、会话键与提示词",
            reason: "只读取字段白名单校验后的进度摘要；完整路径、会话键、原始日志、外部指令与凭据都不会进入模型。",
          },
          {
            id: "other-role",
            label: "其他数字人的设定、历史、收藏与授权",
            reason: "角色实例、投喂、观察、对话与委托按 RoleStamp 隔离；切换角色或重启后旧上下文不会串入。",
          },
          {
            id: "extensions",
            label: "应用标题、网页正文与其他扩展来源",
            reason: "应用与网页只读适配器尚未接入对话；不会静默抓取窗口文字或网页，只能读取本轮明确开启的当前屏幕。",
          },
        ],
        nextAction: {
          label: "完成看图测试",
          view: "settings",
          section: "model",
        },
      },
      actions: [
        {
          id: "bubble.say",
          label: "说一句话",
          kind: "play",
          description: "在桌宠气泡中说一句由模型提出的话。",
          origin: "lumi",
          component: "表现协调器",
          requiresAuthorization: false,
          available: true,
        },
        {
          id: "pet.approach",
          label: "靠近一点",
          kind: "play",
          description: "播放靠近动作，不抢占 Agent 必达提示。",
          origin: "lumi",
          component: "动作执行器",
          requiresAuthorization: false,
          available: true,
        },
        {
          id: "window.observe",
          label: "观察当前屏幕",
          kind: "observe",
          description: "可在设置 → 权限开启后按轮查看，或由主动陪伴机会调用；画面只在内存中，不进入历史。",
          origin: "mcp",
          component: "屏幕观察守卫",
          requiresAuthorization: false,
          available: true,
        },
      ],
      window: {
        available: 1,
        standing: 1,
        once: 0,
        consumed: 0,
        captureReady: true,
        screenPermission: "granted",
      },
      mcp: {
        official: { name: "lingwu-window", status: "ready" },
        thirdParty: false,
        customConfig: true,
        servers: [
          {
            id: "mcp-preview-files",
            name: "本地文档索引",
            transport: "stdio",
            endpoint: "node ./mcp-docs.js",
            enabled: false,
            state: "disabled",
            createdAt: now - 86_400_000,
            updatedAt: now - 3_600_000,
          },
        ],
      },
    },
    proactive: {
      enabled: true,
      paused: false,
      last: {
        at: now - 45_000,
        ok: true,
        actionId: "window.observe",
        reason: "刚回到桌面，且想看看当前屏幕",
        summary: "它刚刚想看看你在做什么",
      },
    },
    lifecycle: {
      events: [
        {
          id: "preview-event-4",
          at: now - 4_000,
          stage: "act",
          status: "success",
          title: "轻轻说了一句",
          detail: "“看起来你刚忙完，要不要先喝口水？”",
          actionId: "bubble.say",
          model: "example-model",
        },
        {
          id: "preview-event-3",
          at: now - 6_000,
          stage: "decide",
          status: "success",
          title: "性格裁决通过",
          detail: "体察度 0.72 · 决定靠近，但不打断",
          actorName: "小肥",
        },
        {
          id: "preview-event-2",
          at: now - 8_000,
          stage: "model",
          status: "success",
          title: "理解当前情境",
          detail: "观察到用户刚回到桌面，建议轻量互动",
          model: "example-model",
          usage: { promptTokens: 412, completionTokens: 48, totalTokens: 460 },
        },
        {
          id: "preview-event-1",
          at: now - 10_000,
          stage: "observe",
          status: "success",
          title: "观察当前屏幕",
          detail: "代码编辑器 · 正在编辑 README",
          targetName: "README.md — VS Code",
        },
      ],
      observers: [
        {
          stage: "observe",
          label: "观察",
          enabled: true,
          detail: "full",
          source: "系统事实 + 当前屏幕",
          input: "当前事实、有效期与授权",
          output: "短期观察摘要",
          description: "看见机会与可用的上下文，不保存成长期记忆。",
          eventCount: 1,
          lastAt: now - 10_000,
          lastStatus: "success",
          configTarget: "capabilities",
        },
        {
          stage: "model",
          label: "理解",
          enabled: true,
          detail: "full",
          source: "用户配置的模型",
          input: "性格说明、有效事实与动作声明",
          output: "受限方案与 token 用量",
          description: "模型只能理解情境并提出方案，不能创造动作或改权限。",
          eventCount: 2,
          lastAt: now - 8_000,
          lastStatus: "success",
          configTarget: "model",
        },
        {
          stage: "decide",
          label: "裁决",
          enabled: true,
          detail: "full",
          source: "性格规则 + 硬条件守卫",
          input: "模型方案、性格权重、授权与时机",
          output: "唯一的执行或不行动结果",
          description: "先检查硬条件，再应用一次性格阈值，不重复计分。",
          eventCount: 1,
          lastAt: now - 6_000,
          lastStatus: "success",
          configTarget: "personas",
        },
        {
          stage: "act",
          label: "行动",
          enabled: true,
          detail: "full",
          source: "Lumi 表现协调器 + 能力执行器",
          input: "裁决结果与动作参数",
          output: "气泡、动作或明确的静默",
          description: "唯一协调出口负责展示，不覆盖 Agent 必达提示。",
          eventCount: 1,
          lastAt: now - 4_000,
          lastStatus: "success",
          configTarget: "capabilities",
        },
      ],
      totals: { calls: 3, promptTokens: 1180, completionTokens: 126, totalTokens: 1306 },
      observing: {
        target: "window:preview",
        targetName: "README.md — VS Code",
        summary: "正在编辑 README，标签页还开着项目文档。",
        observedAt: now - 10_000,
        expiresAt: now + 110_000,
        bytes: 48_210,
      },
      updatedAt: now,
    },
    appVersion: "0.1.1",
    effectiveVersion: "0.1.1",
    chatHttp: { port: 18741, protocol: "lingwu-chat-http/1" },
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
    feed: {
      roleId: "preview-role",
      aiReady: true,
      visionReady: false,
      modelName: "example-model",
      notebook: [
        {
          id: "feed-preview-1",
          roleId: "preview-role",
          kind: "text",
          destination: "notebook",
          category: "灵感",
          title: "周末的小计划",
          summary: "去河边走走，把没看完的书读完。",
          tags: ["周末"],
          source: {},
          createdAt: now - 120_000,
          analyzedBy: "ai",
          analysisModel: "example-model",
          hasContent: true,
          hasAsset: false,
        },
        {
          id: "feed-preview-2",
          roleId: "preview-role",
          kind: "link",
          destination: "notebook",
          category: "知识",
          title: "如何整理读书笔记",
          summary: "一篇讲卡片笔记法的文章。",
          tags: ["读书", "笔记"],
          source: { url: "https://example.com/notes" },
          createdAt: now - 600_000,
          analyzedBy: "ai",
          analysisModel: "example-model",
          hasContent: true,
          hasAsset: false,
        },
      ],
      treasure: [
        {
          id: "feed-preview-3",
          roleId: "preview-role",
          kind: "image",
          destination: "treasure",
          category: "图片",
          title: "桌面截图",
          summary: "图片 · PNG · 48 KB",
          tags: ["截图"],
          source: { name: "桌面截图.png", mime: "image/png", size: 48_210 },
          createdAt: now - 300_000,
          analyzedBy: "local",
          analysisNote: "视觉能力尚未通过检查，先按来源整理",
          hasContent: false,
          hasAsset: true,
        },
        {
          id: "feed-preview-4",
          roleId: "preview-role",
          kind: "link",
          destination: "treasure",
          category: "工具",
          title: "在线配色工具",
          summary: "一个可以生成配色方案的网页工具。",
          tags: ["设计"],
          source: { url: "https://example.com/colors" },
          createdAt: now - 900_000,
          analyzedBy: "ai",
          analysisModel: "example-model",
          hasContent: true,
          hasAsset: false,
        },
      ],
    },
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
  const requestedAppearance = params.get("appearance");
  const requestedAccent = params.get("accent");
  const requestedDensity = params.get("density");
  const requestedMotion = params.get("motion");
  const view: PanelView =
    requestedView === "library" ||
    requestedView === "tree" ||
    requestedView === "plugins" ||
    requestedView === "scenes" ||
    requestedView === "feed" ||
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
  if (requestedAppearance) {
    status.settings.appearance = normalizeAppearance({
      ...status.settings.appearance,
      themeId: requestedAppearance as never,
      ...(requestedAccent ? { accentId: requestedAccent } : {}),
      ...(requestedDensity === "compact" ? { density: "compact" as const } : {}),
      ...(requestedMotion === "reduce" ? { motion: "reduce" as const } : {}),
    });
  }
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
  const activeRole = () =>
    status.roleInstances?.find((role) => role.active) ?? status.roleInstances?.[0];
  const activeRoleContext = () => {
    const role = activeRole();
    return {
      characterName: role?.identityName || role?.packageName || SUMMARY.name,
      packageName: role?.packageName || SUMMARY.name,
      personaName: role?.personaName || "未关联性格",
      personaType: role?.personaType || "—",
      identityName: role?.identityName,
      identityTitle: status.identity?.title,
      info: ["当前时间", "屏幕观察已开启", "模型连通正常"],
    };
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

  let previewChatMessages: Awaited<ReturnType<DebugBridge["getChat"]>>["messages"] = [];
  let previewFeedSeq = 0;
  const previewFeeds = new Map<string, FeedStatus>();
  if (status.feed?.roleId) previewFeeds.set(status.feed.roleId, status.feed);
  const previewFeedFor = (roleId: string): FeedStatus => previewFeeds.get(roleId) ?? {
    roleId,
    notebook: [],
    treasure: [],
    aiReady: status.feed?.aiReady ?? false,
    visionReady: status.feed?.visionReady ?? false,
    modelName: status.feed?.modelName,
  };
  const currentPreviewFeed = (expectedRoleId?: string): FeedStatus | undefined => {
    const feed = status.feed;
    if (!feed?.roleId || activeRole()?.roleId !== feed.roleId) return undefined;
    return expectedRoleId === undefined || expectedRoleId === feed.roleId ? feed : undefined;
  };
  status = { ...status, modelTarget: "preview-model" };
  const previewMemories = (): FeedItemView[] => {
    const feed = currentPreviewFeed();
    return feed ? [...feed.notebook, ...feed.treasure]
      .filter(item => item.memoryPurpose === "chat" && item.memoryModelTarget === status.modelTarget) : [];
  };
  let previewAuthorizations: {
    id: string;
    status: "available" | "consumed" | "revoked" | "expired";
    actionId: string;
    target: string;
    targetName?: string;
    issuedAt: number;
    expiresAt: number;
    usage: "once" | "standing";
    scope: "window" | "screen";
    lastUsedAt?: number;
    roleId?: string;
  }[] = [];
  const previewChatVision = () => {
    const screenObservation = status.settings.permissions?.screenObservation !== false;
    const visionReady = status.model?.capabilities.vision.status === "verified";
    const screenPermission = status.capabilities?.window.screenPermission ?? "unknown";
    const systemAllowed =
      status.capabilities?.window.captureReady === true &&
      (screenPermission === "granted" || screenPermission === "not-required");
    const ready = screenObservation && systemAllowed && visionReady;
    const blockedCode: ChatVisionBlockCode | undefined = !screenObservation
      ? "permission_disabled"
      : !visionReady
        ? "vision_unverified"
        : !systemAllowed
          ? "screen_permission"
          : undefined;
    const blockedMessage = !screenObservation
      ? "屏幕观察权限已在设置 → 权限中关闭；开启后才能查看屏幕。"
      : !visionReady
        ? "对话看图能力尚未完成测试；请先在设置 → 模型完成对应检查。"
        : !systemAllowed
          ? "系统屏幕录制权限未开启；请到设置 → 权限打开系统设置。"
          : undefined;
    return {
      authorizationId: screenObservation && systemAllowed ? "preview-screen-primary" : undefined,
      visionReady,
      authorizationReady: screenObservation && systemAllowed,
      targetNames: screenObservation && systemAllowed ? ["整屏（主显示器）"] : [],
      ready,
      captureReady: systemAllowed,
      screenPermission,
      authorizationCount: ready ? 1 : 0,
      targetScope: "screen" as const,
      blockedCode,
      blockedMessage,
    };
  };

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
    async grantWindowAuthorization(
      target: string,
      options?: { scope?: "window" | "screen"; usage?: "once" | "standing" },
    ) {
      const item = {
        id: `auth-preview-${previewAuthorizations.length + 1}`,
        status: "available" as const,
        actionId: "window.observe",
        target,
        targetName: target.startsWith("screen:") ? "整屏" : "预览窗口",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 24 * 60 * 60_000,
        usage: options?.usage === "once" ? ("once" as const) : ("standing" as const),
        scope: options?.scope === "screen" || target.startsWith("screen:") ? ("screen" as const) : ("window" as const),
        roleId: activeRole()?.roleId,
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
      const screen = previewChatVision();
      return {
        messages: [...previewChatMessages],
        modelReady: true,
        memoryAvailableCount: previewMemories().length,
        memoryTarget: status.modelTarget,
        memoryRevision: status.feed?.memoryRevision,
        personaName: activeRoleContext().personaName,
        context: activeRoleContext(),
        vision: screen,
      };
    },
    async sendChat(input) {
      const text = typeof input === "string" ? input : input.text;
      const includeScreen = typeof input === "object" && input.includeScreen === true;
      const screen = previewChatVision();
      if (includeScreen && !screen.ready) {
        return {
          ok: false,
          code: screen.blockedCode ?? "vision_required",
          message: screen.blockedMessage ?? "预览模式暂时无法查看屏幕",
        };
      }
      const at = Date.now();
      const context = activeRoleContext();
      const reference = typeof input === "object" && input.allowMemory === true && input.memoryTarget === status.modelTarget
        ? previewMemories()[0] : undefined;
      previewChatMessages = [
        ...previewChatMessages,
        { id: `preview-chat-user-${at}`, role: "user" as const, text, at },
        {
          id: `preview-chat-reply-${at}`,
          role: "assistant" as const,
          text:
            context.identityName === "稳稳"
              ? "收到。先把这一件小事收好，其他的我们一件件来。"
              : "我在呢。刚才看到你在忙，就先用最轻的方式回你一句。",
          at: at + 1,
          ...(reference ? { memorySources: [{ id: reference.id, title: reference.title }] } : {}),
        },
      ];
      return {
        ok: true,
        chat: {
          messages: [...previewChatMessages],
          modelReady: true,
          memoryAvailableCount: previewMemories().length,
          memoryTarget: status.modelTarget,
          memoryRevision: status.feed?.memoryRevision,
          personaName: context.personaName,
          context,
          vision: screen,
        },
        reply: previewChatMessages[previewChatMessages.length - 1],
        ...(includeScreen
          ? { includedScreen: true, screenTargetName: screen.targetNames[0] ?? "预览页面" }
          : {}),
      };
    },
    async clearChat() {
      previewChatMessages = [];
      const screen = previewChatVision();
      return {
        messages: [],
        modelReady: true,
        memoryAvailableCount: previewMemories().length,
        memoryTarget: status.modelTarget,
        personaName: activeRoleContext().personaName,
        context: activeRoleContext(),
        vision: screen,
      };
    },
    async saveIdentity(patch) {
      const role = activeRole();
      const current = status.identity ?? {
        roleId: role?.roleId ?? "preview-role",
        packageId: role?.packageId ?? SUMMARY.id,
        characterName: role?.packageName ?? SUMMARY.name,
      };
      const identityProfiles = status.identityProfiles ?? [];
      const targetId = current.identityId ?? role?.identityId;
      status = bumpPreviewProfileRevision(status, {
        ...status,
        identityProfiles: targetId
          ? identityProfiles.map((profile) =>
              profile.id === targetId
                ? { ...profile, ...patch, updatedAt: Date.now() }
                : profile,
            )
          : identityProfiles,
        identity: {
          ...current,
          ...patch,
          updatedAt: Date.now(),
        },
        roleInstances: status.roleInstances?.map((item) =>
          item.roleId === current.roleId
            ? { ...item, identityName: patch.name?.trim() || undefined }
            : item,
        ),
      });
      emit();
      return snapshot();
    },
    async createIdentity(input = {}) {
      const id = `preview-identity-${Date.now()}`;
      const now = Date.now();
      const profile = {
        id,
        name: input.name?.trim() || "新身份",
        title: input.title?.trim(),
        description: input.description?.trim(),
        style: input.style?.trim(),
        createdAt: now,
        updatedAt: now,
      };
      status = {
        ...status,
        identityProfiles: [...(status.identityProfiles ?? []), profile],
      };
      emit();
      return id;
    },
    async updateIdentityProfile(identityId, patch) {
      const now = Date.now();
      const affectsActive =
        status.identity?.identityId === identityId ||
        status.roleInstances?.some((role) => role.active && role.identityId === identityId) === true;
      const next = {
        ...status,
        identityProfiles: (status.identityProfiles ?? []).map((profile) =>
          profile.id === identityId ? { ...profile, ...patch, updatedAt: now } : profile,
        ),
        roleInstances: status.roleInstances?.map((role) =>
          role.identityId === identityId ? { ...role, identityName: patch.name ?? role.identityName } : role,
        ),
        identity:
          status.identity?.identityId === identityId
            ? { ...status.identity, ...patch, updatedAt: now }
            : status.identity,
      };
      status = affectsActive ? bumpPreviewProfileRevision(status, next) : next;
      emit();
      return snapshot();
    },
    async deleteIdentityProfile(identityId) {
      const affectsActive =
        status.identity?.identityId === identityId ||
        status.roleInstances?.some((role) => role.active && role.identityId === identityId) === true;
      const next = {
        ...status,
        identityProfiles: (status.identityProfiles ?? []).filter((profile) => profile.id !== identityId),
        roleInstances: status.roleInstances?.map((role) =>
          role.identityId === identityId
            ? { ...role, identityId: undefined, identityName: undefined }
            : role,
        ),
        identity:
          status.identity?.identityId === identityId
            ? {
                ...status.identity,
                identityId: undefined,
                name: undefined,
                title: undefined,
                description: undefined,
                style: undefined,
              }
            : status.identity,
      };
      status = affectsActive ? bumpPreviewProfileRevision(status, next) : next;
      emit();
      return snapshot();
    },
    async bindRoleIdentity(roleId, identityId) {
      const profile = status.identityProfiles?.find((item) => item.id === identityId);
      const affectsActive =
        status.roleInstances?.some(
          (role) => role.active && role.roleId === roleId,
        ) === true;
      const roles = status.roleInstances?.map((role) =>
        role.roleId === roleId
          ? {
              ...role,
              identityId: identityId ?? undefined,
              identityName: profile?.name,
            }
          : role,
      );
      const active = roles?.find((role) => role.active);
      const next = {
        ...status,
        roleInstances: roles,
        identity:
          active && status.identity
            ? {
                ...status.identity,
                identityId: active.identityId,
                name: profile?.name,
                title: profile?.title,
                description: profile?.description,
                style: profile?.style,
              }
            : status.identity,
      };
      status = affectsActive ? bumpPreviewProfileRevision(status, next) : next;
      emit();
      return snapshot();
    },
    async bindRolePackage(roleId, packageId) {
      const packageName = status.characters.find((item) => item.id === packageId)?.name ?? packageId;
      const roles = status.roleInstances?.map((role) =>
        role.roleId === roleId ? { ...role, packageId, packageName } : role,
      );
      const active = roles?.find((role) => role.active);
      status = {
        ...status,
        roleInstances: roles,
        identity:
          active && status.identity
            ? { ...status.identity, packageId, characterName: packageName }
            : status.identity,
      };
      emit();
      return snapshot();
    },
    async setLifecycleObserver(stage, patch) {
      const currentPreferences = status.settings.lifecycleObservers ?? {};
      status = {
        ...status,
        settings: {
          ...status.settings,
          lifecycleObservers: {
            ...currentPreferences,
            [stage]: {
              enabled: currentPreferences[stage]?.enabled ?? true,
              detail: currentPreferences[stage]?.detail ?? "full",
              ...patch,
            },
          },
        },
        lifecycle: status.lifecycle
          ? {
              ...status.lifecycle,
              observers: status.lifecycle.observers.map((observer) =>
                observer.stage === stage
                  ? {
                      ...observer,
                      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
                      ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
                    }
                  : observer,
              ),
            }
          : status.lifecycle,
      };
      emit();
      return snapshot();
    },
    async addMcpServer(input) {
      const cap = status.capabilities;
      if (!cap) return snapshot();
      const now = Date.now();
      const server = {
        id: `mcp-preview-${now}`,
        name: input.name.trim(),
        transport: input.transport,
        endpoint: input.endpoint.trim(),
        enabled: input.enabled ?? true,
        state: input.enabled === false ? ("disabled" as const) : ("configured" as const),
        createdAt: now,
        updatedAt: now,
      };
      status = {
        ...status,
        capabilities: {
          ...cap,
          mcp: { ...cap.mcp, customConfig: true, servers: [server, ...cap.mcp.servers] },
        },
      };
      emit();
      return snapshot();
    },
    async updateMcpServer(id, patch) {
      const cap = status.capabilities;
      if (!cap) return snapshot();
      status = {
        ...status,
        capabilities: {
          ...cap,
          mcp: {
            ...cap.mcp,
            servers: cap.mcp.servers.map((server) => {
              if (server.id !== id) return server;
              const enabled = patch.enabled ?? server.enabled;
              return {
                ...server,
                ...patch,
                enabled,
                state: enabled ? ("configured" as const) : ("disabled" as const),
                updatedAt: Date.now(),
              };
            }),
          },
        },
      };
      emit();
      return snapshot();
    },
    async removeMcpServer(id) {
      const cap = status.capabilities;
      if (!cap) return snapshot();
      status = {
        ...status,
        capabilities: {
          ...cap,
          mcp: { ...cap.mcp, servers: cap.mcp.servers.filter((server) => server.id !== id) },
        },
      };
      emit();
      return snapshot();
    },
    async verifyMcpServer(id): Promise<McpVerificationResult> {
      const checkedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 450));
      const cap = status.capabilities;
      const server = cap?.mcp.servers.find((item) => item.id === id);
      if (!server) {
        return { ok: false, code: "invalid_endpoint", message: "MCP 配置不存在。", checkedAt };
      }
      if (server.transport === "stdio") {
        return {
          ok: false,
          code: "stdio_not_runnable",
          message: "当前版本只验证 HTTP(S) MCP；stdio 配置仅登记，不会启动本机命令。",
          checkedAt,
        };
      }
      let url: URL;
      try {
        url = new URL(server.endpoint);
      } catch {
        return { ok: false, code: "invalid_endpoint", message: "MCP 地址格式不正确。", checkedAt };
      }
      const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname.toLowerCase());
      if (url.protocol === "http:" && !loopback) {
        return {
          ok: false,
          code: "insecure_endpoint",
          message: "远程 MCP 地址需要 HTTPS；只有本机 localhost 允许使用 http://。",
          checkedAt,
        };
      }
      if (/fail|invalid|不存在的域名/i.test(server.endpoint)) {
        return {
          ok: false,
          code: "network",
          message: "无法连接 MCP 服务，请检查地址、网络与证书。",
          checkedAt,
        };
      }
      return {
        ok: true,
        message: "握手成功；只读发现 3 个工具、2 个资源、1 个提示模板。发现结果不会自动注册，也不会进入模型上下文或执行。",
        checkedAt,
        protocolVersion: "2026-07-28",
        serverName: `${server.name} · Demo`,
        serverVersion: "1.0.0",
        tools: 3,
        resources: 2,
        prompts: 1,
      };
    },
    async setProactive(on: boolean) {
      status = {
        ...status,
        settings: { ...status.settings, proactive: on },
        proactive: { enabled: on, paused: false, intervalMin: status.proactive?.intervalMin ?? 0 },
      };
      emit();
      return snapshot();
    },
    async setScreenObservation(on: boolean) {
      status = {
        ...status,
        settings: {
          ...status.settings,
          permissions: {
            ...status.settings.permissions,
            screenObservation: on,
          },
        },
      };
      emit();
      return snapshot();
    },
    async setProactiveInterval(minutes: number) {
      status = {
        ...status,
        settings: { ...status.settings, proactiveIntervalMin: minutes },
        proactive: {
          enabled: status.proactive?.enabled ?? false,
          paused: status.proactive?.paused ?? false,
          intervalMin: minutes,
        },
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
    async createRoleInstance(packageId: string) {
      const studio = status.personaStudio;
      const persona = studio?.personas[0];
      const identity = status.identityProfiles?.[0];
      const roleId = `preview-role-${Date.now()}`;
      const next = {
        roleId,
        packageId,
        packageName: status.characters.find((c) => c.id === packageId)?.name ?? packageId,
        personaId: persona?.id,
        personaName: persona?.name,
        personaType: persona?.type,
        identityId: identity?.id,
        identityName: identity?.name,
        active: false,
        createdAt: Date.now(),
      };
      status = {
        ...status,
        roleInstances: [...(status.roleInstances ?? []), next],
      };
      emit();
      return snapshot();
    },
    async useRoleInstance(roleId: string) {
      const target = status.roleInstances?.find((role) => role.roleId === roleId);
      if (target) {
        status = {
          ...status,
          feed: previewFeedFor(roleId),
          roleInstances: status.roleInstances?.map((role) => ({
            ...role,
            active: role.roleId === roleId,
          })),
          identity: {
            ...(status.identity ?? {
              roleId: target.roleId,
              packageId: target.packageId,
              characterName: target.packageName,
            }),
            roleId: target.roleId,
            packageId: target.packageId,
            characterName: target.packageName,
            personaName: target.personaName,
            personaType: target.personaType,
            identityId: target.identityId,
            name: target.identityName,
            title: status.identityProfiles?.find((item) => item.id === target.identityId)?.title,
          },
          roleStamp: {
            roleId: target.roleId,
            activationEpoch: (status.roleStamp?.activationEpoch ?? 0) + 1,
            profileRevision: status.roleStamp?.profileRevision ?? 0,
            runtimeNonce: status.roleStamp?.runtimeNonce ?? PREVIEW_RUNTIME_NONCE,
          },
        };
        emit();
      }
      return snapshot();
    },
    async deleteRoleInstance(roleId: string) {
      const list = status.roleInstances ?? [];
      if (list.length <= 1 || list.some((role) => role.roleId === roleId && role.active)) {
        return snapshot();
      }
      status = { ...status, roleInstances: list.filter((role) => role.roleId !== roleId) };
      previewFeeds.delete(roleId);
      emit();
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
    onStatus(cb): () => void {
      statusListeners.push(cb);
      return () => {
        const index = statusListeners.indexOf(cb);
        if (index >= 0) statusListeners.splice(index, 1);
      };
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
      const legacy = { ...status.settings };
      if (patch.skin) legacy.skin = patch.skin;
      if (patch.pattern) legacy.pattern = patch.pattern;
      const appearance = normalizeAppearance({
        ...legacy.appearance,
        ...(patch.themeId ? { themeId: patch.themeId } : {}),
        ...(patch.mode ? { mode: patch.mode } : {}),
        ...(patch.accentId ? { accentId: patch.accentId } : {}),
        ...(patch.density ? { density: patch.density } : {}),
        ...(patch.motion ? { motion: patch.motion } : {}),
      });
      status = {
        ...status,
        settings: { ...legacy, appearance, followRoleAppearance: false },
      };
      emit();
      return snapshot();
    },
    async setFollowRoleAppearance(on: boolean): Promise<DebugStatus> {
      status = {
        ...status,
        settings: { ...status.settings, followRoleAppearance: on },
      };
      emit();
      return snapshot();
    },
    async useRoleAppearance(): Promise<DebugStatus> {
      const hint = status.character?.appearance;
      if (!hint) {
        toast("这个角色包没有附带主题");
        return snapshot();
      }
      status = {
        ...status,
        settings: {
          ...status.settings,
          appearance: normalizeAppearance({
            ...status.settings.appearance,
            themeId: hint.themeId,
            accentId: hint.accentId,
            ...(hint.mode ? { mode: hint.mode } : {}),
          }),
          followRoleAppearance: true,
        },
      };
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
    async getAgentCatalog(): Promise<AgentCatalogSnapshot> {
      return previewAgentCatalog(status);
    },
    async getWorkHistory(expected) {
      const roleStamp = status.roleStamp;
      if (!roleStamp || !workRoleStampEquals(roleStamp, expected)) return { kind: "role-changed" };
      return { kind: "ready", roleStamp: { ...roleStamp }, runs: [], totalRuns: 0, globalActiveRuns: 0 };
    },
    async recommendAgents(input: AgentRecommendationInput): Promise<AgentRecommendationResult> {
      const expected = input.expectedRoleStamp;
      if (
        !status.roleStamp ||
        expected.roleId !== status.roleStamp.roleId ||
        expected.activationEpoch !== status.roleStamp.activationEpoch ||
        expected.profileRevision !== status.roleStamp.profileRevision ||
        expected.runtimeNonce !== status.roleStamp.runtimeNonce
      ) {
        throw new Error("当前数字人或设定已切换，请刷新后重试");
      }
      const { expectedRoleStamp: _expectedRoleStamp, ...request } = input;
      const snapshot = previewAgentCatalog(status);
      return recommendAgents(request, {
        items: snapshot.items,
        now: snapshot.generatedAt,
        platform: snapshot.platform,
      });
    },
    async copyAgentTaskDraft(text, expected) {
      if (
        !status.roleStamp ||
        expected.roleId !== status.roleStamp.roleId ||
        expected.activationEpoch !== status.roleStamp.activationEpoch ||
        expected.profileRevision !== status.roleStamp.profileRevision ||
        expected.runtimeNonce !== status.roleStamp.runtimeNonce
      ) {
        return { ok: false, message: "当前数字人或设定已切换，请刷新后重试" };
      }
      if (!text.trim() || [...text].length > AGENT_BRIEF_MAX_CHARS) {
        return { ok: false, message: "任务说明为空或过长" };
      }
      toast("预览模式：已模拟复制任务说明，未创建任务或发送给 Agent");
      return { ok: true, message: "已复制任务说明；未创建任务，也未发送给 Agent" };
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
        const affectsActive =
          status.roleInstances?.some(
            (role) => role.active && role.personaId === personaId,
          ) === true;
        const next = {
          ...status,
          personaStudio: {
            ...studio,
            personas: studio.personas.map((persona) =>
              persona.id === personaId ? { ...persona, name: clean } : persona,
            ),
          },
        };
        status = affectsActive ? bumpPreviewProfileRevision(status, next) : next;
        emit();
      }
      return snapshot();
    },
    async deletePersona(personaId: string): Promise<DebugStatus> {
      const studio = status.personaStudio;
      if (studio) {
        const affectsActive =
          status.roleInstances?.some(
            (role) => role.active && role.personaId === personaId,
          ) === true;
        const next = {
          ...status,
          personaStudio: {
            ...studio,
            personas: studio.personas.filter((persona) => persona.id !== personaId),
            bindings: studio.bindings.map((binding) =>
              binding.personaId === personaId ? { ...binding, personaId: undefined } : binding,
            ),
          },
        };
        status = affectsActive ? bumpPreviewProfileRevision(status, next) : next;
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
        const affectsActive =
          status.roleInstances?.some(
            (role) => role.active && role.personaId === update.personaId,
          ) === true;
        const next = {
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
        status = affectsActive ? bumpPreviewProfileRevision(status, next) : next;
        emit();
      }
      return snapshot();
    },
    async bindPersona(packageId: string, personaId: string | null): Promise<DebugStatus> {
      const studio = status.personaStudio;
      if (studio) {
        const exists = studio.bindings.some((binding) => binding.packageId === packageId);
        const nextBindings = studio.bindings.map((binding) =>
          binding.packageId === packageId
            ? { ...binding, personaId: personaId ?? undefined }
            : binding,
        );
        if (!exists) {
          nextBindings.push({
            packageId,
            roleId: `preview-role-${packageId}`,
            personaId: personaId ?? undefined,
          });
        }
        const affectsActive =
          status.roleInstances?.some(
            (role) => role.active && role.packageId === packageId,
          ) === true;
        const next = {
          ...status,
          personaStudio: { ...studio, bindings: nextBindings },
        };
        status = affectsActive ? bumpPreviewProfileRevision(status, next) : next;
        emit();
      }
      return snapshot();
    },
    async bindRolePersona(roleId: string, personaId: string | null): Promise<DebugStatus> {
      const persona = status.personaStudio?.personas.find((item) => item.id === personaId);
      const affectsActive =
        status.roleInstances?.some((role) => role.active && role.roleId === roleId) === true;
      const nextRoles = status.roleInstances?.map((role) =>
        role.roleId === roleId
          ? {
              ...role,
              personaId: personaId ?? undefined,
              personaName: persona?.name,
              personaType: persona?.type,
            }
          : role,
      );
      const active = nextRoles?.find((role) => role.active);
      const next = {
        ...status,
        roleInstances: nextRoles,
        identity:
          active && status.identity
            ? {
                ...status.identity,
                personaName: active.personaName,
                personaType: active.personaType,
              }
            : status.identity,
      };
      status = affectsActive ? bumpPreviewProfileRevision(status, next) : next;
      emit();
      return snapshot();
    },
    async testModelConnection(image) {
      const checkedAt = Date.now();
      const model = status.model;
      if (model) {
        status = {
          ...status,
          model: {
            ...model,
            capabilities: {
              text: { status: "verified", checkedAt },
              structured: { status: "verified", checkedAt },
              vision: image
                ? { status: "verified", checkedAt }
                : model.capabilities.vision,
            },
          },
          lifecycle: status.lifecycle
            ? {
                ...status.lifecycle,
                events: [
                  {
                    id: `preview-model-check-${checkedAt}`,
                    at: checkedAt,
                    stage: "model" as const,
                    status: "success" as const,
                    title: "模型连通测试通过",
                    detail: image ? "文本、结构化与视觉均可用" : "文本与结构化可用",
                    model: model.config?.model,
                    usage: { promptTokens: 32, completionTokens: 12, totalTokens: 44 },
                  },
                  ...status.lifecycle.events,
                ].slice(0, 80),
                totals: {
                  calls: status.lifecycle.totals.calls + 1,
                  promptTokens: status.lifecycle.totals.promptTokens + 32,
                  completionTokens: status.lifecycle.totals.completionTokens + 12,
                  totalTokens: status.lifecycle.totals.totalTokens + 44,
                },
                updatedAt: checkedAt,
              }
            : status.lifecycle,
        };
      }
      emit();
      return snapshot();
    },
    async listModels(input) {
      const baseUrl = input?.baseUrl ?? status.model?.config?.baseUrl ?? "";
      if (!baseUrl.trim()) {
        return { ok: false, models: [], message: "请先填写接口地址" };
      }
      return {
        ok: true,
        models: ["example-model", "gpt-4.1-mini", "qwen-plus", "deepseek-chat"],
      };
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
    openScreenSettings(): void {
      toast("预览模式：不会打开系统设置");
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
    onToast(cb): () => void {
      toastListeners.push(cb);
      return () => {
        const index = toastListeners.indexOf(cb);
        if (index >= 0) toastListeners.splice(index, 1);
      };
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
      status = { ...status, model: next, modelTarget: JSON.stringify(next.config) };
      previewChatMessages = [];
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
    async addFeed(input: FeedAddInput, expectedRoleId?: string): Promise<FeedAddResult> {
      const feed = currentPreviewFeed(expectedRoleId);
      if (!feed?.roleId) return { ok: false, message: "预览模式：当前数字人的收藏不可用" };
      const destination = input.kind === "text" ? "notebook" : "treasure";
      const category =
        destination === "notebook"
          ? "摘录"
          : input.kind === "image"
            ? "图片"
            : input.kind === "link"
              ? "网页"
              : "文件";
      const name =
        input.kind === "text"
          ? input.text.trim().split(/\r?\n/)[0]?.slice(0, 24) || "一段文字"
          : input.kind === "link"
            ? input.url.replace(/^https?:\/\//, "").slice(0, 24) || "网页链接"
            : input.name || (input.kind === "image" ? "一张图片" : "一个文件");
      previewFeedSeq += 1;
      const item: FeedItemView = {
        id: `feed-preview-added-${previewFeedSeq}`,
        roleId: feed.roleId,
        kind: input.kind,
        destination,
        category,
        title: name,
        summary: "预览模式：已收进角色的收藏。",
        tags: [],
        source:
          input.kind === "link"
            ? { url: input.url }
            : "name" in input && input.name
              ? { name: input.name }
              : {},
        createdAt: Date.now(),
        analyzedBy: "ai",
        analysisModel: "example-model",
        hasContent: input.kind !== "image",
        hasAsset: input.kind === "image" || input.kind === "file",
      };
      const nextFeed = { ...feed, [destination]: [item, ...feed[destination]] };
      status = { ...status, feed: nextFeed };
      previewFeeds.set(feed.roleId, nextFeed);
      emit();
      return {
        ok: true,
        message: `已收进${destination === "notebook" ? "小记事本" : "藏宝箱"} · ${category}`,
        item,
        usedAi: true,
      };
    },
    async pickFeedFiles(expectedRoleId?: string): Promise<FeedPickResult> {
      if (!currentPreviewFeed(expectedRoleId)) {
        return { ok: false, added: [], failed: [], message: "当前数字人的收藏不可用" };
      }
      toast("预览模式：不会打开文件选择器");
      return { ok: true, cancelled: true, added: [], failed: [] };
    },
    async getFeedDetail(id: string, expectedRoleId?: string): Promise<FeedItemDetail | undefined> {
      const feed = currentPreviewFeed(expectedRoleId);
      const item = feed ? [...feed.notebook, ...feed.treasure].find((entry) => entry.id === id) : undefined;
      if (!item) return undefined;
      return {
        ...item,
        ...(item.kind === "text"
          ? { content: "周末想去河边走走，把没看完的那本书读完，再整理一下书桌。" }
          : item.source.url
            ? { content: item.source.url }
            : {}),
      };
    },
    async removeFeedItem(id: string, expectedRoleId?: string): Promise<DebugStatus> {
      const feed = currentPreviewFeed(expectedRoleId);
      if (feed?.roleId) {
        const nextFeed = {
          ...feed,
          notebook: feed.notebook.filter((item) => item.id !== id),
          treasure: feed.treasure.filter((item) => item.id !== id),
          memoryRevision: (feed.memoryRevision ?? 0) + 1,
        };
        status = { ...status, feed: nextFeed };
        previewFeeds.set(feed.roleId, nextFeed);
        previewChatMessages = previewChatMessages.filter(message => !message.memorySources?.some(source => source.id === id));
        emit();
      }
      return snapshot();
    },
    async setFeedMemoryPurpose(id, purpose, _stamp, modelTarget) {
      const feed = currentPreviewFeed();
      if (!feed?.roleId || (purpose === "chat" && (!modelTarget || modelTarget !== status.modelTarget))) {
        throw new Error("收藏或模型已切换");
      }
      if (![...feed.notebook, ...feed.treasure].some(item => item.id === id)) throw new Error("找不到这条收藏");
      const update = (items: FeedItemView[]) => items.map(item => item.id === id ? {
        ...item, memoryPurpose: purpose, memoryModelTarget: purpose === "chat" ? modelTarget : undefined,
      } : item);
      const next = {
        ...feed, notebook: update(feed.notebook), treasure: update(feed.treasure),
        memoryRevision: (feed.memoryRevision ?? 0) + 1,
      };
      status = { ...status, feed: next };
      previewFeeds.set(feed.roleId, next);
      if (purpose !== "chat") previewChatMessages = previewChatMessages.filter(message => !message.memorySources?.some(source => source.id === id));
      emit();
      return snapshot();
    },
    async readFeedClipboard(expectedRoleId?: string): Promise<FeedReadClipboardResult> {
      if (!currentPreviewFeed(expectedRoleId)) return { ok: false, message: "当前数字人的收藏不可用" };
      return { ok: true, kind: "text", text: "预览模式剪贴板里的文字" };
    },
    async openFeedLink(id: string, expectedRoleId?: string): Promise<boolean> {
      const feed = currentPreviewFeed(expectedRoleId);
      if (!feed || ![...feed.notebook, ...feed.treasure].some((item) => item.id === id && item.kind === "link")) {
        return false;
      }
      toast("预览模式：不会打开外部链接");
      return true;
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
