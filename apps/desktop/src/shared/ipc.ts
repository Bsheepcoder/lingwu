/**
 * 主进程 ↔ 渲染进程的契约。
 *
 * 只有这一份类型，两端都从这里 import —— 任何一侧改字段，另一侧编译期就报错。
 */

import type {
  AgentConfidence,
  AgentCatalogSnapshot,
  AgentRecommendationRequest,
  AgentRecommendationResult,
  PersonaPreset,
  PersonaProfile,
  PersonaTraitKey,
  PersonaTraits,
  PersonaType,
  UnifiedState,
  WorkRunStatus,
} from "@desktop-pet/core";
import type { AgentIconDataUrl } from "./agent-icons";
import type { PerceptionSnapshot, PlacementCommand } from "./perception";
import type {
  FeedAddInput,
  FeedAddResult,
  FeedItemDetail,
  FeedMemoryPurpose,
  FeedPickResult,
  FeedReadClipboardResult,
  FeedStatus,
} from "./feed";

export type {
  FeedAddInput,
  FeedAddResult,
  FeedItemDetail,
  FeedItemView,
  FeedPickResult,
  FeedReadClipboardResult,
  FeedSourceView,
  FeedStatus,
  FeedDestination,
  FeedImageMime,
  FeedKind,
  FeedMemoryPurpose,
} from "./feed";
import type {
  AppearanceDensity,
  AppearanceMode,
  AppearanceMotion,
  AppearancePreferences,
  CharacterAppearanceHint,
  OfficialThemeId,
} from "./appearance";
import type {
  ModelCapabilityKey,
  ModelConfigInput,
  ModelImageInput,
  ModelListInput,
  ModelListResult,
  ModelStatus,
  ModelUsage,
} from "./model";

export type { UnifiedState };
export type {
  AgentCatalogEntry,
  AgentCatalogItem,
  AgentCatalogSnapshot,
  AgentCost,
  AgentDataPolicy,
  AgentLocalFact,
  AgentPlatform,
  AgentRecommendationCandidate,
  AgentRecommendationResult,
  AgentRecommendationRequest,
} from "@desktop-pet/core";
export type { AgentIconDataUrl } from "./agent-icons";
export type { PerceptionSnapshot, PlacementCommand } from "./perception";
export type {
  ModelAdapterId,
  ModelCapabilityKey,
  ModelCapabilityState,
  ModelCapabilityStatus,
  ModelConfigInput,
  ModelConfigView,
  ModelCredentialState,
  ModelImageInput,
  ModelImageMimeType,
  ModelListInput,
  ModelListResult,
  ModelStatus,
  ModelUsage,
} from "./model";
export type {
  PersonaPreset,
  PersonaProfile,
  PersonaTraitKey,
  PersonaTraits,
  PersonaType,
} from "@desktop-pet/core";

export type Rect = { x: number; y: number; width: number; height: number };
export type Size = { width: number; height: number };
/**
 * 调整内容尺寸时的锚点。
 *
 * 桌宠对话框从角色上方展开时用 `bottom`——窗口长高/缩短都保住角色那一侧，
 * 否则一开一关角色会整体上下跳一次。
 */
export type ContentAnchor = "center" | "topLeft" | "bottom";

/** 桌宠对话框复用面板同一条会话，只带足够渲染的字段。 */
export type PetChatView = ChatView;
export type PetChatSendResult = ChatSendResult;

export interface PetFeedResult {
  ok: boolean;
  message: string;
  saved?: number;
}

export interface RoleStamp {
  readonly roleId: string;
  readonly activationEpoch: number;
  readonly profileRevision: number;
  readonly runtimeNonce: string;
}

/** 主 → 桌宠页：唯一的状态入口。 */
export type PetCommand =
  | { type: "set-character"; character: CharacterView | undefined }
  | { type: "set-feed-role"; stamp?: RoleStamp }
  | { type: "feed-feedback"; stamp: RoleStamp; feedback: PetFeedResult }
  | {
      type: "set-state";
      state: UnifiedState;
      group: string | undefined;
      actionFile: string | undefined;
      /** 动作唯一 id；同名不同组/同组同名时用它区分。 */
      actionId?: string;
      /** 由 AutoDirector 自动流转产生的动作覆盖。 */
      auto?: boolean;
    }
  | { type: "set-bubble"; bubble: PetBubble | undefined }
  | { type: "set-playback"; playing: boolean }
  /** 悬停菜单的开关；窗口隐藏时主进程会强制收起。 */
  | { type: "set-ring"; open: boolean }
  /** 桌面对话框开合；窗口隐藏或切换角色时主进程会强制收起。 */
  | { type: "set-composer"; open: boolean }
  /** 主进程按真实光标位置判定的“鼠标是否在角色/菜单上”。 */
  | { type: "set-hover"; inside: boolean }
  /** 位置感知：贴边/角落/可用空间；渲染层不再自己用 screenX 推算。 */
  | { type: "set-placement"; placement: PlacementCommand }
  /** 缩放：最长边的像素上限。比例 0–100 → 160–480px，50 = 320（本来的大小）。 */
  | { type: "set-scale"; maxEdge: number }
  /** 外观明暗跟随面板设置；`auto` 时渲染层再按系统偏好解析。 */
  | { type: "set-theme"; theme: ThemePref }
  /**
   * 完整外观：主题、强调色、材质与圆角。桌宠的悬停菜单和气泡跟面板同一套
   * token，不再只分深浅。`set-theme` 保留给旧渲染层的兼容路径。
   */
  | { type: "set-appearance"; appearance: AppearancePreferences }
  | { type: "set-debug-frame"; enabled: boolean };

/** 桌宠页 → 主：布局与交互回执。 */
export interface PetBridge {
  /** 上报内容尺寸；对话框展开时用 `bottom` 锚点，角色本身不跳位。 */
  reportContentSize(size: Size, anchor?: ContentAnchor): void;
  reportVideoHitbox(hitbox: Rect | undefined): void;
  beginWindowMove(anchor: { x: number; y: number }): void;
  moveWindow(): void;
  endWindowMove(): void;
  openMenu(): void;
  /** 悬停菜单：打开某个面板视图。 */
  openPanel(view: PanelView): void;
  /** 悬停菜单：隐藏桌面角色（仍可从设置重新打开）。 */
  hidePet(): void;
  /**
   * 桌面对话框开合回执。
   *
   * 打开时需要主进程临时接管焦点与穿透——要能打字，窗口就不能继续
   * `setIgnoreMouseEvents(true)`，也不能是 macOS 的非激活面板。
   */
  setComposerOpen(open: boolean): void;
  /** 桌面对话框复用面板同一条会话，打开时拉一次。 */
  getChat(): Promise<PetChatView>;
  /** 从桌面对话框发一句；回复逐字渲染由渲染层负责。 */
  sendChat(input: string | ChatSendInput): Promise<PetChatSendResult>;
  /** 订阅主进程指令；返回取消订阅函数（重载/销毁前调用，避免监听器累积）。 */
  onCommand(cb: (cmd: PetCommand) => void): () => void;
  /** 当前已导入角色的动作清单（页面初始化时拉一次）。 */
  getCharacter(): Promise<CharacterView | undefined>;
  getFeedRole(): Promise<RoleStamp | undefined>;
  feedDrop(inputs: FeedAddInput[], stamp: RoleStamp): Promise<PetFeedResult>;
  feedPaste(stamp: RoleStamp): Promise<PetFeedResult>;
}

export interface ActionView {
  /** 动作唯一 id（组 + 显示名 + 序号），用于跨组同名与热更新后的身份判断。 */
  id: string;
  /** 动作显示名，来自包清单里的 `name` / `scene`。 */
  name: string;
  /** 动作组，决定它在哪个状态下被选中。 */
  group: string;
  /** 可直接喂给 `<video src>` 的地址（自定义协议）。 */
  url: string;
  loop: boolean;
  /** 动作级状态标签；缺省 = 对所属场景的全部有效状态可用。空数组 = 声明过但全非法，仅手动试播。 */
  states?: UnifiedState[];
  /** 无 Agent 自动流转时的停留区间（毫秒）。 */
  autoDuration?: [number, number];
}

/**
 * 一个场景：包里的一个状态目录，下面挂 0..N 段动作。
 * 与 `groups` 的分别：`groups` 只有有动作的场景；`scenes` 保留包里声明过的空场景。
 */
export interface SceneView {
  /** 包里的场景 key：idle / working / resting / feedback（或自定义）。 */
  key: string;
  /** 中文名，来自 label_zh；没有就用 key。 */
  label: string;
  /**
   * 场景动作的归类键：基础场景是翻译后的 core 组名（idle/work/rest/alert），
   * 自定义场景就是它的 key。状态机只认前者，自定义场景不会被选中。
   */
  group: string;
  /** 该场景下的动作；允许为空。 */
  actions: ActionView[];
  /** 是否四个基础场景之一。 */
  required: boolean;
  /**
   * 空场景的回落链展示文案（如 "work → idle"），由数据层用 core 映射推导。
   * 非空场景为 undefined——UI 不手写回落链。
   */
  fallback?: string;
  /** 扩展场景显式绑定的统一状态；基础场景不下发此字段（由默认表推导）。 */
  binds?: UnifiedState[];
}

export interface CharacterView {
  id: string;
  name: string;
  description: string;
  actions: ActionView[];
  /** 有动作的场景集合，状态回落链读它。 */
  groups: string[];
  /** 包里声明过的完整场景列表（含空场景），场景页读它。 */
  scenes: SceneView[];
  /** 包声明的默认性格预设；只用于新建角色实例。 */
  defaultPersona?: PersonaType;
}

/** 角色包的来源。 */
export type PackSource = "builtin" | "imported" | "remote" | "sync";

/**
 * 一个已安装角色包的元数据。
 *
 * `id` 是安装身份（目录名），`packId` 是清单里声明的稳定身份；
 * 两者在导入包里通常相同，内置/热更角色会加 `builtin_` / `hot_` 前缀。
 */
export interface PackMeta {
  id: string;
  packId?: string;
  version?: string;
  channel?: string;
  source: PackSource;
  updateUrl?: string;
  license?: string;
  /** 包自带的默认性格预设；仅在创建新实例时作为初值。 */
  defaultPersona?: PersonaType;
  /** 包自带的世界气质建议；只引用官方主题，不覆盖用户偏好。 */
  appearance?: CharacterAppearanceHint;
  legacy: boolean;
}

/** 导入/更新的统一回执。`code` 给程序判断，`message` 给人看。 */
export interface ImportResult {
  ok: boolean;
  code: string;
  message: string;
  meta?: PackMeta;
  warnings: string[];
  /** 是否原地更新了已安装的同 id 角色。 */
  updated?: boolean;
  previousVersion?: string;
}

/** 角色更新状态：一个角色一条。 */
export type CharacterUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "applying"
  | "error";

export interface CharacterUpdateEntry {
  /** 已安装身份（PackMeta.id）。 */
  id: string;
  name: string;
  currentVersion: string | undefined;
  version: string;
  phase: CharacterUpdatePhase;
  notes: string[];
  sourceUrl?: string;
  error?: string;
}

export type CharacterUpdateBehavior = "notify" | "download" | "auto";

export interface CharacterUpdateStatus {
  enabled: boolean;
  behavior: CharacterUpdateBehavior;
  lastCheckAt: number | undefined;
  entries: CharacterUpdateEntry[];
}

/** GitHub 同步配置。令牌不在这里，只存在本机加密文件里。 */
export interface GitHubSyncConfig {
  /** 总开关。关闭时不发起任何同步请求。 */
  enabled: boolean;
  /** 同步设置：主题、比例、显示、自启与当前角色。 */
  syncSettings: boolean;
  /** 同步角色库：角色包与版本。 */
  syncCharacters: boolean;
  owner: string;
  repo: string;
  branch: string;
}

/** 「测试连接」的输入：只需要仓库地址、分支与 Token。 */
export interface GitHubSyncTestInput {
  /** `https://github.com/owner/repo` 或 `owner/repo`。 */
  repoUrl: string;
  branch: string;
  /** 留空表示沿用本机已保存的令牌。 */
  token?: string;
}

export interface GitHubSyncStatus {
  configured: boolean;
  connected: boolean;
  user?: string;
  /** 未授权时的设备码；面板据此引导用户。 */
  pending?: { userCode: string; verificationUri: string; expiresIn: number };
  lastSyncAt?: number;
  syncing: boolean;
  error?: string;
  /** 最近一次同步做了什么（给人看的短句）。 */
  summary?: string;
}

/** 面板的视图。左栏的角色不随它变。 */
export type PanelView =
  | "panel"
  | "chat"
  | "library"
  | "tree"
  | "plugins"
  | "scenes"
  | "identity"
  | "capabilities"
  | "feed"
  | "settings";

/** 外观偏好。`auto` 跟随系统深浅。 */
export type ThemePref = "auto" | "light" | "dark";

/** 配色皮肤。明暗模式与皮肤正交，可以自由组合。 */
export type SkinPref = "jade" | "dusk" | "blossom" | "tide" | "violet" | "silver";

/** 面板背景纹理。只改变氛围，不影响文字与卡片层级。 */
export type PatternPref = "none" | "dots" | "grid" | "waves" | "diagonal" | "aurora";

export interface AppearancePatch {
  skin?: SkinPref;
  pattern?: PatternPref;
  themeId?: OfficialThemeId;
  mode?: AppearanceMode;
  accentId?: string;
  density?: AppearanceDensity;
  motion?: AppearanceMotion;
}

/**
 * 本机数据访问权限。每项默认开启，只控制 Lumi 能否读取对应来源；
 * 系统级权限（例如屏幕录制）仍由操作系统控制，不能在这里绕过。
 */
export interface PermissionSettings {
  /** 是否允许 Lumi 在对话中按轮查看屏幕，以及在主动陪伴时观察当前屏幕。 */
  screenObservation: boolean;
}

/**
 * 存在 userData/settings.json 里的东西。
 *
 * `scale` 是滑条位置 0–100，**不是**给用户看的数字：50 = 它本来的大小。
 * 内部存位置而不是百分比，是因为"能不给用户看数就不看"——
 * 这个值只在换算成像素时才有意义。
 */
export interface PanelSettings {
  appearance: AppearancePreferences;
  theme: ThemePref;
  skin: SkinPref;
  pattern: PatternPref;
  scale: number;
  autostart: boolean;
  /** 是否在桌面上显示角色。关闭后只保留面板里的预览。 */
  showPet: boolean;
  /** 是否在系统托盘（隐藏图标区）显示图标。 */
  tray: boolean;
  /** 面板左侧的角色预览是否收起；只影响面板布局，不参与多端同步。 */
  previewCollapsed?: boolean;
  position?: { x: number; y: number };
  /** 上次在用哪个角色；没有就按"导入的优先、内置兜底"的顺序找。 */
  characterId?: string;
  /** 当前角色实例 id；缺省时使用角色包的默认实例。 */
  activeRoleId?: string;
  roleSelectionVersion?: 1;
  /**
   * 切换数字人时是否跟随角色包的主题。
   *
   * 这是本机行为偏好，不参与多端同步：同一只角色在不同设备上可以一个跟随、
   * 一个固定。默认关闭，只有用户主动开启或点击「使用这个角色的主题」才改变。
   */
  followRoleAppearance?: boolean;
  /** 启动/定时检查角色更新。 */
  updateCheck: boolean;
  /** 发现更新后的默认行为。 */
  updateBehavior: CharacterUpdateBehavior;
  /**
   * 每个角色自己的更新通道覆盖，键是 `packId`（没有时退回安装 id）。
   * 值可以是单角色清单地址，也可以是包含该角色的 registry。
   */
  characterUpdateSources?: Record<string, string>;
  /** 多端同步配置（不含令牌）。 */
  sync?: GitHubSyncConfig;
  /** 本机设备标识，首次生成后固定。 */
  deviceId?: string;
  /** Agent 接入配置。 */
  agents?: AgentSettings;
  /** 无 Agent 时自动轮换基础场景动作。默认开。 */
  autoPlay?: boolean;
  /** 是否允许角色在“刚回来”等确定性机会里主动行动。默认开。 */
  proactive?: boolean;
  /** 数据访问权限；缺省按默认开启处理。 */
  permissions?: PermissionSettings;
  /**
   * 定时主动观察的间隔（分钟）。0 = 关闭；默认关，用户开启主动性后按它轮询。
   * 角色有持续观察授权时才会真的去看，否则只停留在气泡说话。
   */
  proactiveIntervalMin?: number;
  /** 生命周期四个节点的观察器偏好；只影响事件记录与展示，不改变执行结果。 */
  lifecycleObservers?: LifecycleObserverPreferences;
  /** 启动后自动检查应用本体更新（electron-updater）。 */
  appAutoUpdate?: boolean;
}

/** 应用自动更新阶段。 */
export type AppUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "not-available"
  | "error";

/** 应用本体自动更新状态。 */
export interface AppUpdateStatus {
  enabled: boolean;
  currentVersion: string;
  phase: AppUpdatePhase;
  latestVersion?: string;
  /** 0–100；下载/就绪时有效。 */
  progress?: number;
  error?: string;
  /** 当前平台是否允许自动安装（macOS 未签名时为 false，改为直接下载安装包）。 */
  canInstall: boolean;
  /** 发布页地址。 */
  releaseUrl: string;
  /** 本次更新说明（来自更新清单里的 releaseNotes，可能是多版本合辑）。 */
  releaseNotes?: string;
  /** 发布标题与发布日期（若更新清单提供）。 */
  releaseName?: string;
  releaseDate?: string;
  /** 直接下载完成后的本地安装包路径（macOS 用）。 */
  downloadedPath?: string;
}

/** Agent 接入的总配置。同一时间只链接一个适配器（linkedAdapterId）。 */
export interface AgentSettings {
  /** 总开关；关闭时不启动任何适配器。 */
  enabled: boolean;
  /** 当前唯一链接的适配器 id；null/undefined 表示未链接。 */
  linkedAdapterId?: string | null;
  /** 旧版多选开关：仅用于迁移读取与降级兼容镜像，不再作为真值。 */
  adapters?: Record<string, { enabled: boolean }>;
}

/** 一个适配器的运行摘要（诊断面板）。 */
export interface AgentAdapterSummary {
  id: string;
  displayName: string;
  /** 配置上是否启用。 */
  enabled: boolean;
  /** 探测是否可用（路径/进程存在）。 */
  available: boolean;
  running: boolean;
  /** 适配器是否已完成自己的只读通道连接；prompt 插件需握手后才为 true。 */
  connected?: boolean;
  lastError?: string;
  /** 给人看的一行状态（如 "插件 v0.1.0 · 已连接 · 18731"）。 */
  detail?: string;
}

/** 一个会话的实时摘要（诊断面板）。 */
export interface AgentSessionSummary {
  key: string;
  adapterId: string;
  label?: string;
  cwd?: string;
  state: UnifiedState;
  confidence: AgentConfidence;
  updatedAt: number;
  evidence?: string;
  /** 解析出这条状态的证据类型（如会话日志、快照、插件事件）。 */
  evidenceKind?: string;
  /** 证据由该 Agent 的哪条采集通道提供。 */
  evidenceSource?: string;
  /** 是否在活跃窗口内、参与焦点仲裁。 */
  active: boolean;
}

/** Agent 接入总览。 */
export interface AgentStatus {
  enabled: boolean;
  /** 当前唯一链接的适配器 id；null 表示未链接。 */
  linkedAdapterId?: string | null;
  /** 当前上屏焦点会话的 key（没有则 undefined）。 */
  focusKey?: string;
  adapters: AgentAdapterSummary[];
  sessions: AgentSessionSummary[];
  /** 接入插件目录：观察者插件与主动上报插件统一成一张列表。 */
  plugins: AgentPluginView[];
}

export interface AgentRecommendationInput extends AgentRecommendationRequest {
  expectedRoleStamp: RoleStamp;
}

export interface WorkHistoryRunView {
  title: string;
  status: WorkRunStatus;
  updatedAt: number;
  reconcileRequired: boolean;
  chargeStatus?: "pending" | "disputed" | "settled" | "released";
}

export type WorkHistoryResult =
  | { kind: "ready"; roleStamp: RoleStamp; runs: WorkHistoryRunView[]; totalRuns: number; globalActiveRuns: number }
  | { kind: "role-changed" }
  | { kind: "error" };

/**
 * 接入插件的两类形态。
 *
 * - `observer`：连接时按需安装到灵坞本机，只读观察 Agent 的落盘产物（日志/快照）；
 * - `reporter`：由该 Agent 自己的插件主动上报（如 open-vetta）。
 */
export type AgentPluginKind = "observer" | "reporter";

/** 每个 Agent 自己维护连接方式：装入灵坞本机，或复制提示词交给 Agent 自行安装。 */
export type AgentPluginInstall =
  | { type: "local" }
  | { type: "prompt"; steps: string[]; prompt: string };

/** 详情页上可做的操作，由主进程声明、渲染层只负责画按钮。 */
export type AgentPluginActionId =
  | "link"
  | "unlink"
  | "uninstall"
  | "check"
  | "install"
  | "open"
  | "cancel-session"
  | "open-folder"
  | "copy-prompt";

export interface AgentPluginView {
  id: string;
  name: string;
  /** 该 Agent 自己的标识；缺失或非法时由面板显示通用兜底图标。 */
  icon?: AgentIconDataUrl;
  kind: AgentPluginKind;
  /** 一句话说明它怎么工作。 */
  summary: string;
  /** 只读观察的位置（相对用户目录），主动上报插件为空。 */
  location?: string;
  install: AgentPluginInstall;
  /** 本机观察插件是否已安装；主动上报插件仅在 Agent 侧插件握手成功后视为已安装。 */
  installed: boolean;
  /** 是否已与 Agent 建立实际数据通道（观察器运行，或上报插件握手成功）。 */
  connected: boolean;
  linked: boolean;
  available: boolean;
  running: boolean;
  /** 给人看的一行状态。 */
  status: string;
  version?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  /** 安装或更新后需要重启对应 Agent 才生效。 */
  restartRequired?: boolean;
  error?: string;
  /** 该插件对接到的会话（已按活跃度排序）。 */
  sessions: AgentSessionSummary[];
  /** 桥接插件上报的待审批请求；没有该能力时为空。 */
  approvals?: AgentBridgeApproval[];
  /** 当前桥接是否允许从会话行终止回合。 */
  canCancelSessions?: boolean;
  /** 各通用动作的展示文案由 Agent 插件自己声明。 */
  actionLabels?: Partial<Record<AgentPluginActionId, string>>;
  actions: AgentPluginActionId[];
}

/** Agent 焦点会话的展示上下文（给桌宠气泡与诊断用）。 */
export interface AgentFocusView {
  adapterId: string;
  adapterName?: string;
  /** Agent 自己声明的安全图标；只随气泡展示，不进入模型上下文。 */
  icon?: AgentIconDataUrl;
  session: string;
  label?: string;
  cwd?: string;
  evidence?: string;
  confidence: AgentConfidence;
  state: UnifiedState;
}

/** 桌宠会话气泡。persistent=true 时不自动隐藏，等待状态变化/清空。 */
export interface PetBubble {
  id: string;
  state: UnifiedState;
  title: string;
  detail?: string;
  /** Agent 专属图标；普通气泡为空。 */
  icon?: AgentIconDataUrl;
  /** Agent 名称；和 icon 一起明确这是哪条接入来源的进度。 */
  source?: string;
  tone: "default" | "accent" | "warning" | "danger";
  persistent?: boolean;
  autoHideMs?: number;
}

/** open-vetta 桥接插件（lingwu-plugin-vetta）的状态。 */
export interface OpenVettaPluginStatus {
  repo: string;
  connected: boolean;
  hostVersion?: string;
  boundPort?: number;
  /** 仅由 /v1/hello 握手得到的插件版本；未连接不臆测。 */
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable: boolean;
  error?: string;
  checkedAt?: number;
  notes?: string[];
}

/** 角色创作 Skill 信息。 */
export interface CharacterSkillInfo {
  name: string;
  version: string;
  packFormat: string;
  content: string;
  sha256: string;
}

/** 面板复制 Skill 的回执。 */
export interface CharacterSkillCopyResult {
  ok: boolean;
  chars: number;
  message: string;
}

/** 生成标准角色包 / 角色 Git 仓库的输入。 */
export interface CharacterScaffoldInput {
  id: string;
  name?: string;
  description?: string;
  author?: string;
  license?: string;
  version?: string;
  kind: "pack" | "repo";
  repo?: string;
}

/** 生成结果。 */
export interface CharacterScaffoldResult {
  ok: boolean;
  message: string;
  dir?: string;
  packPath?: string;
  warnings: string[];
}

/** DeepSeek Harness 桥接插件（lingwu-plugin-dsh）的安装/更新状态。 */
export interface AgentPluginStatus {
  repo: string;
  name: string;
  /** 目标 profile（desktop）。 */
  profile: string;
  /** 是否已生成 dsh 的 desktop profile（启动过 DeepSeek Harness）。 */
  profileReady: boolean;
  installed: boolean;
  installedVersion?: string;
  latestVersion?: string;
  /** 已检查到比本机更新的版本，需要用户确认更新。 */
  updateAvailable: boolean;
  /** 已写入 profile 的依赖与 dsh.profile.bundles。 */
  enabled: boolean;
  error?: string;
  checkedAt?: number;
  /** 安装/更新后需要重启 DeepSeek Harness 才能加载。 */
  restartRequired?: boolean;
}

/** 检查插件更新 / 安装更新的回执。 */
export interface AgentPluginActionResult {
  ok: boolean;
  message: string;
  status: AgentPluginStatus;
}

/** 插件桥上报的单条会话过程摘要。 */
export interface AgentBridgeActivity {
  kind?: string;
  label?: string;
  detail?: string;
  reason?: string;
  toolName?: string;
  outcome?: string;
  preview?: string;
  at?: number;
}

/** 插件桥上报的活跃会话。 */
export interface AgentBridgeSession {
  id: string;
  title?: string;
  cwd?: string;
  label?: string;
  live: boolean;
  status: string;
  state: UnifiedState;
  confidence: AgentConfidence;
  turn: number;
  step: number;
  pendingTools: number;
  activity?: AgentBridgeActivity;
  lastReply?: string;
  updatedAt: number;
  lastSeq: number;
  approvalIds?: string[];
}

/** 插件桥上报的待审批请求（含工具参数摘要与 reason）。 */
export interface AgentBridgeApproval {
  id: string;
  sessionId: string;
  toolName: string;
  detail?: string;
  reason?: string;
  title?: string;
  cwd?: string;
  askedAt: number;
}

/** lingwu-plugin-dsh 本机桥接连接状态（未安装/未连接时为 connected:false）。 */
export interface AgentBridgeStatus {
  connected: boolean;
  pluginVersion?: string;
  updatedAt?: number;
  error?: string;
  approvals: AgentBridgeApproval[];
  sessions: AgentBridgeSession[];
}

/** Agent 插件动作与命令的统一回执。 */
export interface AgentCommandResult {
  ok: boolean;
  message: string;
}

/** 角色库里的一行。 */
export interface CharacterSummary {
  id: string;
  name: string;
  /** 已有组，例如 alert / idle / rest。 */
  groups: string[];
  /** 场景数（含空场景），角色库列表用。 */
  sceneCount: number;
  actions: number;
  builtin: boolean;
  active: boolean;
  /** 面板母图（`pet-media://`），没有就是 undefined。 */
  portrait: string | undefined;
  /** 包元数据（版本/来源/更新地址）。 */
  meta: PackMeta;
  /** 当前生效的更新通道：本机覆盖优先，其次包内 `update.url`。 */
  updateSource?: string;
  /** 更新通道是否来自本机设置（而不是角色包自身）。 */
  updateSourceOverride?: boolean;
  /** 是否有一版可回退。 */
  canRollback: boolean;
}

export interface PersonaRecordView {
  id: string;
  name: string;
  type: PersonaType;
  profile: PersonaProfile;
}

/** 角色包与性格档案的关联；同一份性格可以复用到多个角色包。 */
export interface PersonaBindingView {
  packageId: string;
  roleId: string;
  personaId?: string;
}

/** 角色页的「性格」与「关联」共用这一份视图。 */
export interface PersonaStudioStatus {
  personas: PersonaRecordView[];
  bindings: PersonaBindingView[];
  presets: PersonaPreset[];
  axes: { id: PersonaTraitKey; lowLabel: string; highLabel: string }[];
}

export interface PersonaCreateInput {
  preset?: PersonaType;
  name?: string;
}

export type PersonaUpdate =
  | { personaId: string; preset: PersonaType }
  | { personaId: string; traits: Partial<PersonaTraits> };

export interface CharacterRef {
  id: string;
  name: string;
  description: string;
  groups: string[];
  /** 面板场景页用；桌宠页不用。 */
  scenes: SceneView[];
  portrait: string | undefined;
  /** 角色包建议的世界气质；只用于外观页展示与「跟随角色」应用。 */
  appearance?: CharacterAppearanceHint;
  /** 面板左栏要播和桌面上同一段动画，所以动作表也得带过来。 */
  actions: ActionView[];
  /** 当前在播的动作名；面板据此切视频。 */
  actionFile: string | undefined;
  /** 当前在播的动作 id；同名动作靠它区分。 */
  actionId: string | undefined;
}

/**
 * 本地热更新。
 *
 * 设计成"能热的部分就热"：
 *  - 只换渲染层（面板 + 桌宠页）与角色资源 → 窗口 reload 就行，进程不退出；
 *  - 改了主进程 → 打包态只能换安装包（`needs-install`），开发态重启一次。
 * 不假装主进程能热替换，那是 Electron 做不到的事。
 *
 * 一个显式的阶段，代替原来的 available/applied 两个布尔：
 * 面板要能区分"正在写""已生效""需换安装包""失败已回滚"，布尔组合表达不了。
 */
export type UpdatePhase =
  /** 没有可用的包。 */
  | "idle"
  /** 有更新，等用户点。 */
  | "available"
  /** 正在解压/替换。 */
  | "applying"
  /** 已热更生效。 */
  | "applied"
  /** 开发态：改了主进程，重启一次。 */
  | "needs-restart"
  /** 打包态：改了主进程，必须换新的安装包。 */
  | "needs-install"
  /** 失败；若发生过回滚，current 已是回滚后的版本。 */
  | "error";

/** 更新包里换了什么。面板用它解释"为什么不用重启"。 */
export interface UpdateChanges {
  renderer: number;
  characters: number;
  main: number;
  preload: number;
}

/** 一次应用要跨过的四步。卡住时阶段名就是唯一的排障信息。 */
export type ApplyStage = "extract" | "characters" | "swap" | "state";

export interface UpdateState {
  phase: UpdatePhase;
  /** 恢复失败或状态不可读时停止所有更新操作，避免破坏现场。 */
  blocked?: boolean;
  /** 包里的版本；没有可用包时等于 current。 */
  version: string;
  /** 当前实际生效的版本（可能是上次热更新上去的）。 */
  current: string;
  releasedAt: string | undefined;
  notes: string[];
  /** 按包内容判定的结果，不是 update.json 的自述。 */
  requiresRestart: boolean;
  changes: UpdateChanges;
  /** 回滚目标（上一版），没有就 undefined。 */
  previous: { version: string; appliedAt: number } | undefined;
  appliedAt: number | undefined;
  error: string | undefined;
  /** 投递目录。面板要显示它、要能一键打开——这是本地通道的说明书。 */
  inboxDir: string;
  /** 仅在 applying 时有值：当前在做什么。 */
  stage: ApplyStage | undefined;
  /** 本阶段的开始时间（epoch ms）；界面用它算“已用时”。 */
  stageStartedAt: number | undefined;
  /** 当前阶段超过 90 秒。不中断，只如实告知。 */
  stuck: boolean;
}

/** 回执的两种语气：成功用陈述，失败用告警色并停久一点。 */
export type ToastKind = "ok" | "error";

/** 应用一次更新的结果。`restarted` 为真时进程正在退出，调用方不要再碰 DOM。 */
export interface ApplyResult {
  ok: boolean;
  phase: UpdatePhase;
  message: string;
  restarted: boolean;
}

/** 导出角色包的结果。取消时 `ok` 为 false、message 为「已取消」。 */
export interface ExportResult {
  ok: boolean;
  message: string;
  path?: string;
  warnings: string[];
}

/** 状态宿主吐出来的那部分（面板负责再补 view 与 characters）。 */
export interface HostStatus {
  state: UnifiedState;
  pending: UnifiedState | undefined;
  group: string | undefined;
  actionFile: string | undefined;
  actionId: string | undefined;
  /** 本态实际按顺序试过的组；命中的那个是最后一个（全没命中则空）。 */
  tried: string[];
  character: CharacterRef | undefined;
  settings: PanelSettings;
  /** 开机自启在开发态（未打包）写不进开机项，面板要如实标注。 */
  autostartEffective: boolean;
  update: UpdateState;
  /** 最近 30 条"收到什么 → 判成什么"。 */
  log: { at: number; from: string; to: UnifiedState; reason: string }[];
  /** 无 Agent 自动流转状态（诊断用）。 */
  auto?: AutoStatus;
  /** 当前桌宠会话气泡（诊断用）。 */
  bubble?: PetBubble;
}

/** 无 Agent 自动流转的诊断块。 */
export interface AutoStatus {
  active: boolean;
  sceneKey?: string;
  actionId?: string;
  since?: number;
}

export interface RoleInstanceView {
  roleId: string;
  packageId: string;
  packageName: string;
  personaId?: string;
  personaName?: string;
  personaType?: string;
  identityId?: string;
  identityName?: string;
  active: boolean;
  createdAt: number;
}

export interface CapabilityFactView {
  id: string;
  kind: "time" | "idle" | "returned";
  summary: string;
  observedAt: number;
  expiresAt: number;
  sourceId: string;
  sourceName: string;
}

export interface CapabilityActionView {
  id: string;
  label: string;
  kind: "observe" | "connect" | "play";
  description: string;
  origin: "lumi" | "mcp";
  component: string;
  requiresAuthorization: boolean;
  available: boolean;
}

export interface InformationSourceView {
  id: string;
  name: string;
  kind: "system" | "window" | "application" | "web" | "agent";
  category: "default" | "extension";
  layer: "lumi" | "mcp" | "extension";
  provider: string;
  description: string;
  status: "active" | "ready" | "extensible";
  detail: string;
  requiresAuthorization: boolean;
  interfaceName?: string;
}

export interface LumiComponentView {
  id: string;
  name: string;
  role: string;
  description: string;
  source: string;
  state: "ready" | "partial" | "off";
}

export type McpServerTransport = "http" | "stdio";

export interface McpServerInput {
  name: string;
  transport: McpServerTransport;
  endpoint: string;
  enabled?: boolean;
}

export interface McpServerPatch {
  name?: string;
  transport?: McpServerTransport;
  endpoint?: string;
  enabled?: boolean;
}

export interface McpServerConfigView {
  id: string;
  name: string;
  transport: McpServerTransport;
  endpoint: string;
  enabled: boolean;
  state: "configured" | "disabled";
  createdAt: number;
  updatedAt: number;
}

export interface McpVerificationResult {
  ok: boolean;
  code?:
    | "stdio_not_runnable"
    | "insecure_endpoint"
    | "invalid_endpoint"
    | "timeout"
    | "network"
    | "http"
    | "invalid_response"
    | "protocol";
  message: string;
  checkedAt: number;
  protocolVersion?: string;
  serverName?: string;
  serverVersion?: string;
  tools?: number;
  resources?: number;
  prompts?: number;
}

export interface ObservationView {
  target: string;
  targetName?: string;
  summary: string;
  observedAt: number;
  expiresAt: number;
  bytes: number;
  /** 内存里的 PNG data URL；只在面板进程内传递，不落盘。 */
  imageDataUrl?: string;
}

export interface CaptureObservationResult {
  ok: boolean;
  code?: string;
  message?: string;
  observation?: ObservationView;
}

export type ScreenPermissionView =
  | "granted"
  | "denied"
  | "not-determined"
  | "restricted"
  | "not-required"
  | "unknown";

export interface CapabilityOverview {
  sources: InformationSourceView[];
  components: LumiComponentView[];
  facts: CapabilityFactView[];
  actions: CapabilityActionView[];
  /** 当前数字人对话实际可取得的上下文、按需入口与阻断原因。 */
  chatContext?: ChatContextOverview;
  window: {
    proactiveReady?: boolean;
    available: number;
    /** 可用持续授权份数。 */
    standing: number;
    /** 可用一次性授权份数。 */
    once: number;
    consumed: number;
    captureReady: boolean;
    /** macOS 屏幕录制权限状态；其他平台为 not-required。 */
    screenPermission: ScreenPermissionView;
  };
  mcp: {
    official: { name: string; status: "ready" | "unavailable" };
    thirdParty: boolean;
    customConfig: boolean;
    servers: McpServerConfigView[];
  };
}

export interface IdentityView {
  roleId: string;
  identityId?: string;
  packageId: string;
  characterName: string;
  personaName?: string;
  personaType?: string;
  name?: string;
  title?: string;
  description?: string;
  style?: string;
  updatedAt?: number;
}

export interface IdentityProfileView {
  id: string;
  name: string;
  title?: string;
  description?: string;
  style?: string;
  createdAt: number;
  updatedAt: number;
}

export interface IdentityCreateInput {
  name?: string;
  title?: string;
  description?: string;
  style?: string;
}

export interface IdentityPatch {
  name?: string;
  title?: string;
  description?: string;
  style?: string;
}

export interface ChatContextView {
  characterName: string;
  packageName: string;
  personaName: string;
  personaType: string;
  identityName?: string;
  identityTitle?: string;
  info: string[];
  /** 与能力页使用同一份上下文投影，供对话「信息」入口说明来源。 */
  overview?: ChatContextOverview;
}

export type ChatContextSourceId =
  | "profile"
  | "history"
  | "facts"
  | "agent"
  | "memory"
  | "screen"
  | "proactive-screen";

export type ChatContextSourceMode = "automatic" | "on-demand" | "triggered";
export type ChatContextSourceState = "included" | "ready" | "empty" | "blocked";

export interface ChatContextSourceView {
  id: ChatContextSourceId;
  label: string;
  mode: ChatContextSourceMode;
  state: ChatContextSourceState;
  /** 数据真正来自哪一层。 */
  source: string;
  /** 此刻会带入的内容或可取得的范围。 */
  detail: string;
  /** 不可取得、当前为空或需要用户操作的具体原因。 */
  reason?: string;
}

export interface ChatContextExclusionView {
  id: "files" | "unauthorized-screen" | "agent-raw" | "other-role" | "extensions";
  label: string;
  reason: string;
}

export interface ChatContextActionView {
  label: string;
  view: PanelView;
  section?: string;
}

export interface ChatContextOverview {
  capturedAt: number;
  roleName?: string;
  modelName?: string;
  modelBaseUrl?: string;
  agentName?: string;
  agentState?: "disabled" | "unlinked" | "stopped" | "empty" | "active";
  activeSessionCount?: number;
  sources: ChatContextSourceView[];
  excluded: ChatContextExclusionView[];
  nextAction?: ChatContextActionView;
}

export type ChatVisionBlockCode =
  | "no_role"
  | "model_missing"
  | "credential_missing"
  | "text_unverified"
  | "vision_unverified"
  | "permission_disabled"
  | "screen_permission"
  | "no_authorization"
  | "model_mismatch"
  | "multiple_authorizations"
  | "observation_unavailable";

export interface ChatVisionView {
  authorizationId?: string;
  /** 视觉模型是否已通过图片理解检查。 */
  visionReady: boolean;
  /** 当前数字人是否有可用的观察授权。 */
  authorizationReady: boolean;
  /** 当前数字人可用的观察目标名称（仅展示，不传给模型）。 */
  targetNames: string[];
  /** 当前模型与授权是否允许这一轮真正查看页面。 */
  ready?: boolean;
  captureReady?: boolean;
  screenPermission?: ScreenPermissionView;
  authorizationCount?: number;
  targetScope?: "window" | "screen";
  blockedCode?: ChatVisionBlockCode;
  blockedMessage?: string;
}

export type ChatRole = "user" | "assistant";

export interface ChatMessageView {
  id: string;
  role: ChatRole;
  text: string;
  at: number;
  memorySources?: { id: string; title: string }[];
}

export interface ChatView {
  roleStamp?: RoleStamp;
  messages: ChatMessageView[];
  modelReady: boolean;
  memoryAvailableCount?: number;
  memoryTarget?: string;
  memoryRevision?: number;
  personaName?: string;
  context?: ChatContextView;
  vision?: ChatVisionView;
}

export interface ChatSendResult {
  ok: boolean;
  code?: string;
  message?: string;
  chat?: ChatView;
  reply?: ChatMessageView;
  /** 本轮是否实际附带了一张授权画面。 */
  includedScreen?: boolean;
  /** 画面来源的显示名称（不包含图片数据）。 */
  screenTargetName?: string;
}

export interface ChatSendInput {
  allowMemory?: boolean;
  memoryTarget?: string;
  authorizationId?: string;
  expectedRoleStamp?: RoleStamp;
  text: string;
  /** 显式请求本轮附带当前数字人的授权画面。 */
  includeScreen?: boolean;
}

export interface ProactiveStatus {
  enabled: boolean;
  /** 本次会话是否被用户暂停（不落盘）。 */
  paused: boolean;
  /** 定时观察间隔（分钟）；0 表示只靠生命周期事件触发。 */
  intervalMin?: number;
  last?: {
    at: number;
    ok: boolean;
    actionId?: string;
    reason: string;
    summary?: string;
  };
}

export type LifecycleStage = "observe" | "model" | "decide" | "act" | "chat" | "system";
export type LifecycleEventStatus = "success" | "skipped" | "failed" | "running";
export type LifecycleObserverStage = "observe" | "model" | "decide" | "act";
export type LifecycleObserverDetail = "summary" | "full";

export interface LifecycleObserverPreference {
  enabled: boolean;
  detail: LifecycleObserverDetail;
}

export type LifecycleObserverPreferences = Partial<
  Record<LifecycleObserverStage, LifecycleObserverPreference>
>;

export interface LifecycleObserverView {
  stage: LifecycleObserverStage;
  label: string;
  enabled: boolean;
  detail: LifecycleObserverDetail;
  source: string;
  input: string;
  output: string;
  description: string;
  eventCount: number;
  lastAt?: number;
  lastStatus?: LifecycleEventStatus;
  configTarget: "capabilities" | "model" | "personas" | "memory";
}

export interface LifecycleEventView {
  id: string;
  at: number;
  stage: LifecycleStage;
  status: LifecycleEventStatus;
  title: string;
  detail?: string;
  actorId?: string;
  actorName?: string;
  actionId?: string;
  target?: string;
  targetName?: string;
  reason?: string;
  model?: string;
  usage?: ModelUsage;
}

export interface LifecycleObservationView {
  target: string;
  targetName?: string;
  summary: string;
  observedAt: number;
  expiresAt: number;
  bytes?: number;
}

export interface LifecycleStatus {
  events: LifecycleEventView[];
  observers: LifecycleObserverView[];
  totals: {
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  observing?: LifecycleObservationView;
  updatedAt: number;
}

export interface DebugStatus extends HostStatus {
  modelTarget?: string;
  roleStamp?: RoleStamp;
  statusRevision?: number;
  view: PanelView;
  characters: CharacterSummary[];
  /** 设置最近一次写盘失败的可读原因；成功落盘后清空。 */
  settingsSaveError?: string;
  /** 位置感知快照；服务未启动时 undefined。 */
  perception?: PerceptionSnapshot;
  /** 状态树正在观察哪个角色；没有指定时渲染层退回当前角色。 */
  treeCharacterId?: string;
  /** 编译进主进程的版本；设置页兜底用。 */
  appVersion?: string;
  /** 当前实际生效的版本（可能被本地热更新抬高）。 */
  effectiveVersion?: string;
  /** 本地角色对话测试接口的本机端口；未启动时缺省。 */
  chatHttp?: { port: number; protocol: string };
  /** 角色更新状态。 */
  characterUpdates: CharacterUpdateStatus;
  /** 多份性格档案及各角色包的关联；没有可解析角色时仍可存在。 */
  personaStudio?: PersonaStudioStatus;
  /** GitHub 多端同步状态。 */
  sync: GitHubSyncStatus;
  /** Agent 接入总览（dev-panel 组装的中间态可能暂无此字段）。 */
  agents?: AgentStatus;
  /** 应用本体自动更新状态。 */
  appUpdate?: AppUpdateStatus;
  /** 用户模型的非敏感配置与能力检查结果。 */
  model?: ModelStatus;
  /** 信息源 / 能力清单 / MCP 状态。 */
  capabilities?: CapabilityOverview;
  /** 当前角色的身份设定。 */
  identity?: IdentityView;
  /** 可复用和可切换的多份身份配置；绑定关系在 roleInstances 上。 */
  identityProfiles?: IdentityProfileView[];
  /** 主动性的开关与最近一次结果。 */
  proactive?: ProactiveStatus;
  /** 角色实例列表（同包多实例）。 */
  roleInstances?: RoleInstanceView[];
  /** 当前数字人的短期生命周期事件与模型用量；只保留本次运行。 */
  lifecycle?: LifecycleStatus;
  /** 当前数字人的小记事本与藏宝箱（摘要级列表）。 */
  feed?: FeedStatus;
}

export interface DiagnosticsExportResult {
  ok: boolean;
  cancelled?: boolean;
  fileName?: string;
  bytes?: number;
  message?: string;
  error?: string;
}

/** 面板 → 主。白名单，渲染层拿不到 ipcRenderer 本身。 */
export type AuthorizationStatusView = "available" | "consumed" | "revoked" | "expired";

/** 授权怎么被使用：一次性机会，或可反复使用的持续授权。 */
export type AuthorizationUsageView = "once" | "standing";
/** 授权范围：只看指定窗口，或允许整屏截图。 */
export type AuthorizationScopeView = "window" | "screen";

/** 观察授权的展示状态；不包含截图或窗口内容。 */
export interface AuthorizationView {
  modelAllowed?: boolean;
  allowProactive?: boolean;
  id: string;
  status: AuthorizationStatusView;
  actionId: string;
  target: string;
  /** 当前窗口列表里能对上时的标题；对不上就缺省。 */
  targetName?: string;
  issuedAt: number;
  expiresAt: number;
  consumedAt?: number;
  usage: AuthorizationUsageView;
  scope: AuthorizationScopeView;
  lastUsedAt?: number;
}

/** 可观察窗口的展示信息；不包含缩略图或窗口内容。 */
export interface WindowSourceView {
  id: string;
  name: string;
}

/** 模型方案入口的返回摘要；不把完整提示词/响应交给渲染层。 */
export interface InitiativeProposalResult {
  ok: boolean;
  code?: string;
  message?: string;
  decision?: {
    decision: "act" | "no_action";
    reason: string;
    actionId?: string;
    score: number;
    threshold: number;
  };
  factIds?: string[];
  actionIds?: string[];
}

/** 假主动入口的返回；正式链路不会把它暴露给渲染层。 */
export interface InitiativeFakeResult {
  ok: boolean;
  reason?: string;
  score?: number;
  threshold?: number;
  actionId?: string;
  presentation?: "shown" | "duplicate" | "blocked_by_agent" | "expired" | "busy";
}

export interface DebugBridge {
  setState(state: UnifiedState): void;
  /** 手动试播某段动作：面板预览与桌面角色一起换，直到下一次状态变化。 */
  playAction(actionId: string): Promise<DebugStatus>;
  flood(count: number): void;
  /** 调试：用固定情境走一遍假主动链路；默认不自动触发。 */
  fakeInitiative(text?: string): Promise<InitiativeFakeResult>;
  /** 调试：用固定情境向已配置模型要一份方案并裁决；不执行。 */
  proposeInitiative(): Promise<InitiativeProposalResult>;
  /** 调试：列出当前可观察窗口；可能触发系统屏幕录制权限询问。 */
  listWindows(): Promise<WindowSourceView[]>;
  /** 当前角色已配置的观察授权列表。 */
  listAuthorizations(): Promise<AuthorizationView[]>;
  /** 当前角色的对话记录与模型可用状态。 */
  getChat(): Promise<ChatView>;
  /** 保存当前角色的身份设定；空字符串清除对应字段。 */
  saveIdentity(patch: IdentityPatch, expected?: RoleStamp): Promise<DebugStatus>;
  /** 新建一份可复用的身份配置。 */
  createIdentity(input?: IdentityCreateInput): Promise<string>;
  /** 编辑指定身份配置；不会改动其他身份。 */
  updateIdentityProfile(identityId: string, patch: IdentityPatch): Promise<DebugStatus>;
  /** 删除身份配置；绑定它的数字人会变为未绑定。 */
  deleteIdentityProfile(identityId: string): Promise<DebugStatus>;
  /** 为指定数字人切换身份配置；传 null 解除绑定。 */
  bindRoleIdentity(roleId: string, identityId: string | null): Promise<DebugStatus>;
  /** 为指定数字人切换角色包；外观变化，性格和身份保持。 */
  bindRolePackage(roleId: string, packageId: string): Promise<DebugStatus>;
  /** 开关“允许角色主动行动”。 */
  setProactive(on: boolean): Promise<DebugStatus>;
  /** 开关 Lumi 的屏幕观察权限。 */
  setScreenObservation(on: boolean): Promise<DebugStatus>;
  /** 定时主动观察间隔（分钟）；0 = 只靠生命周期事件触发。 */
  setProactiveInterval(minutes: number): Promise<DebugStatus>;
  /** 暂停/恢复本次会话的主动性。 */
  setProactivePaused(paused: boolean, expected?: RoleStamp): Promise<DebugStatus>;
  /** 忽略这次机会。 */
  ignoreProactive(expected?: RoleStamp): Promise<DebugStatus>;
  /** 撤销当前角色所有可用窗口授权。 */
  stopWindowObservation(): Promise<DebugStatus>;
  /** 从角色包新建一个角色实例（复制包默认性格预设）。 */
  createRoleInstance(packageId: string): Promise<DebugStatus>;
  /** 切换到指定角色实例。 */
  useRoleInstance(roleId: string): Promise<DebugStatus>;
  /** 删除一个角色实例（至少保留同包一个实例）。 */
  deleteRoleInstance(roleId: string): Promise<DebugStatus>;
  /** 最近一次授权窗口观察；只在本次运行内存里。 */
  getLatestObservation(): Promise<ObservationView | undefined>;
  /** 用一份可用授权手动观察一次；没有授权不会请求。 */
  captureWindowObservation(expected?: RoleStamp): Promise<CaptureObservationResult>;
  /** 发送一句对话；只返回文本，不执行任何动作。 */
  sendChat(input: string | ChatSendInput): Promise<ChatSendResult>;
  clearChat(expected?: RoleStamp): Promise<ChatView>;
  /** 授予观察授权：默认持续授权（可反复看）；`usage: "once"` 为一次性机会。 */
  grantWindowAuthorization(
    target: string,
    options?: { scope?: AuthorizationScopeView; usage?: AuthorizationUsageView; expectedRoleStamp?: RoleStamp; modelTarget?: string; allowProactive?: boolean },
  ): Promise<AuthorizationView>;
  /** 撤销一份尚未失效的授权。 */
  revokeAuthorization(id: string): Promise<AuthorizationView | undefined>;
  getStatus(): Promise<DebugStatus>;
  /** 订阅状态推送；返回取消订阅函数。 */
  onStatus(cb: (s: DebugStatus) => void): () => void;
  navigate(view: PanelView): Promise<DebugStatus>;
  /** 读取任意已装角色的完整视图（场景/动作），给状态树用。 */
  loadCharacterDetail(id: string): Promise<CharacterView | undefined>;
  /** 打开某个角色的状态树。 */
  openCharacterTree(id: string): Promise<DebugStatus>;
  setTheme(theme: ThemePref): Promise<DebugStatus>;
  /** 切换配色皮肤或背景纹理；只传需要修改的字段。 */
  setAppearance(patch: AppearancePatch): Promise<DebugStatus>;
  /** 切换数字人时是否采用角色包附带的主题定调。 */
  setFollowRoleAppearance(on: boolean): Promise<DebugStatus>;
  /** 立即采用当前角色的主题定调，并打开跟随。 */
  useRoleAppearance(): Promise<DebugStatus>;
  setScale(pos: number): Promise<DebugStatus>;
  setAutostart(on: boolean): Promise<DebugStatus>;
  setShowPet(on: boolean): Promise<DebugStatus>;
  /** 显示/隐藏系统托盘图标。 */
  setTray(on: boolean): Promise<DebugStatus>;
  /** 收起/展开左侧角色预览。 */
  setPreviewCollapsed(on: boolean): Promise<DebugStatus>;
  /** 立即重试写入尚未落盘的设置。 */
  retrySaveSettings(): Promise<DebugStatus>;
  useCharacter(id: string): Promise<DebugStatus>;
  /** 新建一份性格档案，返回新档案 id；状态随后由主进程推送。 */
  createPersona(input?: PersonaCreateInput): Promise<string>;
  /** 重命名性格档案。 */
  renamePersona(personaId: string, name: string): Promise<DebugStatus>;
  /** 删除性格档案；仍关联它的角色包会变为未关联。 */
  deletePersona(personaId: string): Promise<DebugStatus>;
  /** 切换某份性格的 16 型预设或调整它的四轴数值。 */
  setPersona(update: PersonaUpdate): Promise<DebugStatus>;
  /** 给某个角色包关联性格；传 null 解除关联。 */
  bindPersona(packageId: string, personaId: string | null): Promise<DebugStatus>;
  /** 给指定数字人实例切换性格；彼此独立。 */
  bindRolePersona(roleId: string, personaId: string | null): Promise<DebugStatus>;
  /** 保存生命周期某个节点的观察器开关与记录级别。 */
  setLifecycleObserver(
    stage: LifecycleObserverStage,
    patch: Partial<LifecycleObserverPreference>,
  ): Promise<DebugStatus>;
  /** 添加自定义 MCP 服务器配置；只登记配置，不在渲染层执行命令。 */
  addMcpServer(input: McpServerInput): Promise<DebugStatus>;
  /** 修改自定义 MCP 服务器配置。 */
  updateMcpServer(id: string, patch: McpServerPatch): Promise<DebugStatus>;
  /** 移除自定义 MCP 服务器配置。 */
  removeMcpServer(id: string): Promise<DebugStatus>;
  /** 通过主进程对 HTTP(S) MCP 配置做连通测试、握手与只读能力发现；不注册工具、不执行动作。 */
  verifyMcpServer(id: string): Promise<McpVerificationResult>;
  importPack(): Promise<ImportResult>;
  /** 按 URL 导入角色包（HTTPS）。 */
  importPackFromUrl(url: string): Promise<ImportResult>;
  /** 重新扫一次更新目录。 */
  checkUpdate(): Promise<DebugStatus>;
  /** 应用已发现的更新；返回是否需要重启。 */
  applyUpdate(): Promise<ApplyResult>;
  /** 打开投递目录，让用户知道包该放哪儿。 */
  openUpdateFolder(): void;
  /** 打开本地诊断日志目录，保留异常与关键操作证据。 */
  openDiagnosticsFolder(): void;
  /** 导出脱敏诊断 ZIP；用户取消时返回 cancelled。 */
  exportDiagnostics(): Promise<DiagnosticsExportResult>;
  /** 用系统浏览器打开一个 HTTPS 链接（GitHub 授权页）。 */
  openExternal(url: string): void;
  /** 打开 macOS 的“屏幕录制”系统设置页；其他平台无操作。 */
  openScreenSettings(): void;
  /** 检查所有已安装角色的远程更新。 */
  checkCharacterUpdates(): Promise<CharacterUpdateStatus>;
  /** 只检查一个角色自己配置的更新通道。 */
  checkCharacterUpdate(id: string): Promise<CharacterUpdateStatus>;
  /** 应用某个角色的更新（下载好的或现下的）。 */
  applyCharacterUpdate(id: string): Promise<ImportResult>;
  /** 手动选择一个包，原地更新指定角色；不会切换当前角色。 */
  importCharacterUpdate(id: string): Promise<ImportResult>;
  /** 保存/清除某个角色的本机更新通道；空字符串表示恢复跟随包内地址。 */
  setCharacterUpdateSource(id: string, url: string): Promise<DebugStatus>;
  /** 回退角色到上一版。 */
  rollbackCharacter(id: string): Promise<ImportResult>;
  /** 把角色包导出到用户选择的位置（v2 包，可直接再导入）。 */
  exportCharacter(id: string): Promise<ExportResult>;
  /** 修改角色更新偏好。 */
  setUpdatePrefs(patch: {
    updateCheck?: boolean;
    updateBehavior?: CharacterUpdateBehavior;
  }): Promise<DebugStatus>;
  /** 开始 GitHub Device Flow，返回设备码。 */
  syncConnect(): Promise<GitHubSyncStatus>;
  /** 用「仓库地址 + 分支 + Token」测试连接；失败时返回 error。 */
  syncTest(input: GitHubSyncTestInput): Promise<GitHubSyncStatus>;
  /** PAT 兜底：直接粘贴 GitHub Token（只存本机）。 */
  syncSetToken(token: string): Promise<GitHubSyncStatus>;
  /** 轮询授权结果。 */
  syncPoll(): Promise<GitHubSyncStatus>;
  /** 保存/断开仓库配置。 */
  setSyncConfig(config: GitHubSyncConfig): Promise<DebugStatus>;
  /** 立即同步。 */
  syncNow(): Promise<GitHubSyncStatus>;
  /** 断开 GitHub（本机令牌与配置）。 */
  syncDisconnect(): Promise<DebugStatus>;
  /**
   * 回到上一版。
   *
   * 这是整个面板里**唯一必须重启**的操作：渲染层路径变了，已加载的页面不会自己换。
   * 返回 `restarted` 为真时进程正在退出，调用方不要再碰 DOM。
   */
  rollbackUpdate(): Promise<ApplyResult>;
  /** 主进程发来的一句回执（双击坏包、切换失败之类，界面上必须有解释）；返回取消订阅函数。 */
  onToast(cb: (t: { text: string; kind: ToastKind }) => void): () => void;
  /** 无 Agent 时自动轮换基础场景动作。 */
  setAutoPlay(on: boolean): Promise<DebugStatus>;
  /** 开关 Agent 接入总闸。 */
  setAgentsEnabled(on: boolean): Promise<DebugStatus>;
  /** 单 Agent 链接：同一时间只链接一个适配器；传 null 断开。 */
  setAgentLink(adapterId: string | null): Promise<DebugStatus>;
  /** 兼容旧调用：等价于 setAgentLink(id) / 断开当前 id。 */
  setAgentAdapterEnabled(id: string, on: boolean): Promise<DebugStatus>;
  /** 读取有来源的 Agent 产品目录，并叠加当前本机连接事实。 */
  getAgentCatalog(): Promise<AgentCatalogSnapshot>;
  /** 按任务硬约束推荐可了解或可手动交接的 Agent。 */
  recommendAgents(input: AgentRecommendationInput): Promise<AgentRecommendationResult>;
  /** 只把用户编辑后的任务说明写入剪贴板，不创建任务或改变 Agent 连接。 */
  copyAgentTaskDraft(text: string, expectedRoleStamp: RoleStamp): Promise<AgentCommandResult>;
  getWorkHistory?(expectedRoleStamp: RoleStamp): Promise<WorkHistoryResult>;
  /**
   * 执行某个 Agent 插件声明的动作（检查更新、复制提示词、安装、打开、终止会话）。
   * 主进程按 pluginId 路由到各 Agent 自己的实现，面板与 IPC 契约保持统一。
   */
  runAgentPluginAction(
    pluginId: string,
    action: AgentPluginActionId,
    payload?: { sessionId?: string },
  ): Promise<AgentCommandResult>;
  /** 获取角色创作 Skill 全文与哈希。 */
  getCharacterSkill(): Promise<CharacterSkillInfo>;
  /** 复制完整 Skill 规则到剪贴板；可附当前角色参数块。 */
  copyCharacterSkill(targetId?: string): Promise<CharacterSkillCopyResult>;
  /** 从模板生成标准角色包或角色 Git 仓库。 */
  createCharacterScaffold(input: CharacterScaffoldInput): Promise<CharacterScaffoldResult>;
  /** 从已装角色生成角色 Git 仓库。 */
  createCharacterRepoFrom(id: string): Promise<CharacterScaffoldResult>;
  /** 在文件管理器中显示角色目录。 */
  showCharacterFolder(id: string): void;
  /** 检查应用本体更新。 */
  checkAppUpdate(): Promise<AppUpdateStatus>;
  /** 下载已发现的应用更新（macOS 直接下载安装包到“下载”）。 */
  downloadAppUpdate(): Promise<AppUpdateStatus>;
  /** 安装已下载的更新；macOS 未签名时打开已下载的安装包。返回是否已触发。 */
  installAppUpdate(): Promise<boolean>;
  /** 打开最新 Release 下载页。 */
  openAppRelease(): void;
  /** 开关启动自动检查应用更新。 */
  setAppAutoUpdate(on: boolean): Promise<DebugStatus>;
  /** 保存 OpenAI-compatible 服务地址与模型名；不包含凭据。 */
  saveModelConfig(input: ModelConfigInput): Promise<DebugStatus>;
  /** 单独保存凭据；主进程只返回脱敏状态。 */
  setModelCredential(credential: string): Promise<DebugStatus>;
  /** 清除本机保存的模型凭据。 */
  clearModelCredential(): Promise<DebugStatus>;
  /** 单独检查文本、结构化返回或视觉能力；视觉检查必须带用户选择的测试图。 */
  checkModelCapability(
    capability: ModelCapabilityKey,
    image?: ModelImageInput,
  ): Promise<DebugStatus>;
  /** 一次连通测试同时验证文本与结构化方案；可以附带一张用户选择的视觉测试图。 */
  testModelConnection(image?: ModelImageInput): Promise<DebugStatus>;
  /** 读取服务端模型列表；未保存的地址/凭据只用于本次请求。 */
  listModels(input?: ModelListInput): Promise<ModelListResult>;
  /** 投喂一条文字 / 链接 / 文件 / 图片给当前数字人，先经 AI 整理再归类保存。 */
  addFeed(input: FeedAddInput, expectedRoleId?: string, stamp?: RoleStamp): Promise<FeedAddResult>;
  /** 打开系统文件选择器，逐个投喂选中的文件。 */
  pickFeedFiles(expectedRoleId?: string, stamp?: RoleStamp): Promise<FeedPickResult>;
  /** 读取某条投喂记录的完整内容（正文、链接或原图）。 */
  getFeedDetail(id: string, expectedRoleId?: string, stamp?: RoleStamp): Promise<FeedItemDetail | undefined>;
  /** 从当前数字人的小记事本 / 藏宝箱删除一条记录。 */
  removeFeedItem(id: string, expectedRoleId?: string, stamp?: RoleStamp): Promise<DebugStatus>;
  setFeedMemoryPurpose(id: string, purpose: FeedMemoryPurpose, stamp?: RoleStamp, modelTarget?: string): Promise<DebugStatus>;
  /** 读取系统剪贴板里的文字或图片，交给投喂区处理。 */
  readFeedClipboard(expectedRoleId?: string, stamp?: RoleStamp): Promise<FeedReadClipboardResult>;
  /** 用系统浏览器打开投喂记录里的链接（仅 http/https）。 */
  openFeedLink(id: string, expectedRoleId?: string, stamp?: RoleStamp): Promise<boolean>;
  minimizePanel(): void;
  closePanel(): void;
  quit(): void;
}
