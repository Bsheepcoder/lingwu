import type {
  AgentStatus,
  ChatContextActionView,
  ChatContextExclusionView,
  ChatContextOverview,
  ChatContextSourceId,
  ChatContextSourceView,
  ChatVisionBlockCode,
  ModelCapabilityKey,
  ModelStatus,
  ScreenPermissionView,
} from "../shared/ipc";
import { modelRequiresCredential } from "../shared/model";
import {
  agentChatContextSummary,
  agentChannelConnected,
  buildAgentChatContext,
  type AgentChatContext,
} from "./agents/chat-context";
import type { ObservationAvailability } from "./window-observer";

export interface ChatContextRoleInput {
  characterName?: string;
  packageName?: string;
  personaName?: string;
  personaType?: string;
  identityName?: string;
  identityTitle?: string;
  identityDescription?: string;
  identityStyle?: string;
  changing?: boolean;
  /** 主进程能否用当前角色实例构造出真实可发送的 ChatActor（宿主与性格绑定已就绪）。 */
  actorReady?: boolean;
}

export interface ChatContextFactInput {
  kind: "time" | "idle" | "returned";
  expiresAt: number;
}

export interface ChatContextVisionInput {
  /** ObservationGateway.inspect("chat") 的结果。 */
  inspection?: ObservationAvailability;
  targetNames?: readonly string[];
  targetScope?: "window" | "screen";
  captureReady?: boolean;
  screenPermission?: ScreenPermissionView;
}

export interface ChatContextProactiveInput {
  enabled: boolean;
  paused?: boolean;
  intervalMin?: number;
  showPet?: boolean;
  locked?: boolean;
  suspended?: boolean;
  /** ObservationGateway.inspect("proactive") 的结果。 */
  inspection?: ObservationAvailability;
  targetNames?: readonly string[];
  targetScope?: "window" | "screen";
  captureReady?: boolean;
  screenPermission?: ScreenPermissionView;
}

export type ChatContextAgentInput =
  | AgentStatus
  | { status: AgentStatus; configuredAdapterId?: string | null };

export interface ChatContextOverviewInput {
  capturedAt?: number;
  role?: ChatContextRoleInput;
  model?: ModelStatus;
  facts?: readonly ChatContextFactInput[];
  agents?: ChatContextAgentInput;
  historyCount?: number;
  memoryAvailableCount?: number;
  vision?: ChatContextVisionInput;
  proactive?: ChatContextProactiveInput;
  screenPermission?: ScreenPermissionView;
}

export interface ChatVisionInspection {
  ready: boolean;
  blockedCode?: ChatVisionBlockCode;
  blockedMessage?: string;
  visionReady: boolean;
  authorizationReady: boolean;
  authorizationId?: string;
  targetNames: string[];
  captureReady: boolean;
  screenPermission: ScreenPermissionView;
  authorizationCount?: number;
  targetScope?: "window" | "screen";
}

type ConfigurationBlockCode =
  | ChatVisionBlockCode
  | "structured_unverified"
  | "proactive_disabled"
  | "proactive_paused"
  | "proactive_hidden"
  | "system_locked";
type ConfigurationAction = "role" | "model";

interface ConfigurationGate {
  ready: boolean;
  code?: ChatVisionBlockCode | "structured_unverified";
  reason?: string;
  action?: ConfigurationAction;
}

interface AgentStateInspection {
  name?: string;
  state: "disabled" | "unlinked" | "stopped" | "empty" | "active";
  activeSessionCount?: number;
  context?: AgentChatContext;
  summary?: string;
  reason?: string;
}

interface ObservationResult {
  state: ChatContextSourceView["state"];
  detail: string;
  reason?: string;
  blockCode?: ConfigurationBlockCode;
}

const SOURCE_ORDER: readonly ChatContextSourceId[] = [
  "profile",
  "history",
  "facts",
  "agent",
  "memory",
  "screen",
  "proactive-screen",
];

const FACT_LABELS: Readonly<Record<ChatContextFactInput["kind"], string>> = {
  time: "系统时间",
  idle: "空闲状态",
  returned: "回到桌面",
};

const UNSAFE_TARGET_NAME_PATTERNS = [
  /[\\/]/,
  /(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[A-Za-z0-9_-]{8,}/i,
  /(?:^|[^A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{8,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];

export function buildChatContextOverview(
  input: ChatContextOverviewInput,
): ChatContextOverview {
  const capturedAt = Number.isFinite(input.capturedAt) ? input.capturedAt! : Date.now();
  const roleName = roleDisplayName(input.role);
  const modelName = cleanText(input.model?.config?.model, 80);
  const modelBaseUrl = safeModelBaseUrl(input.model?.config?.baseUrl);
  const textGate = inspectConfiguration(input, "text");
  const proactiveGate = inspectConfiguration(input, "proactive");
  const agent = inspectAgent(input.agents, capturedAt);
  const facts = effectiveFacts(input.facts, capturedAt);
  const historyCount = normalizedCount(input.historyCount);
  const memoryCount = normalizedCount(input.memoryAvailableCount) ?? 0;
  const visionInspection = inspectChatVision(input);
  const vision = inspectChatObservation(visionInspection, modelName);
  const proactive = inspectProactiveObservation({
    gate: proactiveGate,
    inspection: input.proactive?.inspection,
    targetNames: input.proactive?.targetNames,
    targetScope: input.proactive?.targetScope,
    captureReady: input.proactive?.captureReady,
    screenPermission: input.proactive?.screenPermission ?? input.screenPermission,
    roleName,
    actorReady: input.role?.actorReady === true,
    proactive: input.proactive,
  });

  const sources: ChatContextSourceView[] = [
    profileSource(input.role, roleName, textGate),
    historySource(textGate, historyCount),
    factsSource(textGate, facts),
    agentSource(agent, textGate),
    memorySource(textGate, memoryCount),
    chipSource("screen", "对话查看屏幕", "on-demand", vision, "设置 → 权限 · 当前角色与模型"),
    chipSource(
      "proactive-screen",
      "主动观察屏幕",
      "triggered",
      proactive,
      "主动观察链路 · 仅内存摘要",
    ),
  ];

  const ordered = SOURCE_ORDER.map((id) => sources.find((source) => source.id === id)!);
  const nextAction = chooseNextAction({
    input,
    roleName,
    textGate,
    proactiveGate,
    agentState: agent.state,
    vision,
    proactive,
    hasFacts: facts.length > 0,
  });

  return {
    capturedAt,
    ...(roleName ? { roleName } : {}),
    ...(modelName ? { modelName } : {}),
    ...(modelBaseUrl ? { modelBaseUrl } : {}),
    ...(agent.name ? { agentName: agent.name } : {}),
    agentState: agent.state,
    ...(agent.activeSessionCount !== undefined
      ? { activeSessionCount: agent.activeSessionCount }
      : {}),
    sources: ordered,
    excluded: exclusions(),
    ...(nextAction ? { nextAction } : {}),
  };
}

export function inspectChatVision(
  input: ChatContextOverviewInput,
): ChatVisionInspection {
  const gate = inspectConfiguration(input, "text");
  const permission = input.vision?.screenPermission ?? input.screenPermission ?? "unknown";
  const captureReady =
    input.vision?.captureReady ?? permissionAllowsCapture(permission);
  const visionReady =
    Boolean(input.model) && capabilityStatus(input.model!, "vision") === "verified";
  const inspection = input.vision?.inspection;
  const selected =
    inspection?.ready && inspection.reason === "ready" ? inspection.authorization : undefined;
  const targetNames = sanitizeTargetNames(
    input.vision?.targetNames,
    selected,
  );
  const targetScope =
    selected?.scope ??
    (selected?.target.startsWith("screen:") ? "screen" : undefined) ??
    input.vision?.targetScope;
  const authorizationReady = Boolean(selected);
  const authorizationCount = inspection
    ? inspection.eligible.length
    : undefined;
  const base = {
    visionReady,
    authorizationReady,
    ...(selected?.id ? { authorizationId: selected.id } : {}),
    targetNames,
    captureReady,
    screenPermission: permission,
    ...(authorizationCount !== undefined ? { authorizationCount } : {}),
    ...(targetScope ? { targetScope } : {}),
  };

  if (!gate.ready) {
    const blockedCode =
      gate.code === "structured_unverified" ? "text_unverified" : gate.code;
    return {
      ...base,
      ready: false,
      ...(blockedCode ? { blockedCode } : {}),
      ...(gate.reason ? { blockedMessage: gate.reason } : {}),
    };
  }
  if (!visionReady) {
    return {
      ...base,
      ready: false,
      blockedCode: "vision_unverified",
      blockedMessage: capabilityReason(input.model!, "vision", "对话看图"),
    };
  }
  if (inspection?.reason === "permission_disabled") {
    return {
      ...base,
      ready: false,
      blockedCode: "permission_disabled",
      blockedMessage: "屏幕观察权限已在设置 → 权限中关闭；开启后才能查看屏幕。",
    };
  }
  if (!permissionAllowsCapture(permission)) {
    return {
      ...base,
      ready: false,
      blockedCode: "screen_permission",
      blockedMessage: permissionReason(permission),
    };
  }
  if (!captureReady) {
    return {
      ...base,
      ready: false,
      blockedCode: "observation_unavailable",
      blockedMessage: "屏幕观察已开启但系统捕获层不可用；请检查屏幕录制权限并重启 Lumi。",
    };
  }
  if (!inspection) {
    return {
      ...base,
      ready: false,
      blockedCode: "observation_unavailable",
      blockedMessage: "主进程尚未返回屏幕权限检查结果，请刷新或重启后再试。",
    };
  }
  if (!inspection.ready || inspection.reason !== "ready") {
    const blocked = observationBlock(
      inspection,
      "chat",
      input.role?.actorReady === true,
      targetNames[0],
    );
    return {
      ...base,
      ready: false,
      blockedCode: blocked.code,
      blockedMessage: blocked.reason,
    };
  }
  return { ...base, ready: true };
}

function profileSource(
  role: ChatContextRoleInput | undefined,
  roleName: string | undefined,
  gate: ConfigurationGate,
): ChatContextSourceView {
  const base = {
    id: "profile" as const,
    label: "角色设定与身份",
    mode: "automatic" as const,
    source: "当前角色实例 · 系统提示词",
  };
  if (!gate.ready) {
    return {
      ...base,
      state: "blocked",
      detail: roleName ? `当前角色：${roleName}。` : "尚未激活数字人。",
      reason: gate.reason,
    };
  }
  const parts: string[] = [];
  const type = cleanText(role?.personaType, 16);
  if (type) parts.push(`性格类型 ${type}（含四轴倾向与行为说明）`);
  else parts.push("性格档案（四轴倾向与行为说明）");
  const identity = cleanText(role?.identityName, 48);
  if (identity) parts.push(`身份名称 ${identity}`);
  const title = cleanText(role?.identityTitle, 48);
  if (title) parts.push(`身份定位 ${title}`);
  const description = cleanText(role?.identityDescription, 160);
  if (description) parts.push(`背景设定「${description}」`);
  const style = cleanText(role?.identityStyle, 96);
  if (style) parts.push(`说话方式「${style}」`);
  return {
    ...base,
    state: "included",
    detail: `${parts.join(" · ")}；每轮作为系统提示词发送，并随角色、性格与身份切换更新。`,
    reason:
      "角色显示名、角色包名与性格档案显示名只用于界面；这里列出的性格字段与已填写的身份字段才会实际进入系统提示词。",
  };
}

function historySource(
  gate: ConfigurationGate,
  historyCount: number | undefined,
): ChatContextSourceView {
  const base = {
    id: "history" as const,
    label: "当前会话历史",
    mode: "automatic" as const,
    source: "ChatService 当前内存会话",
  };
  if (!gate.ready) {
    return {
      ...base,
      state: "blocked",
      detail: "对话未就绪，不会组装历史消息。",
      reason: gate.reason,
    };
  }
  if (historyCount === 0) {
    return {
      ...base,
      state: "empty",
      detail: "当前还没有会带入下一轮的普通对话消息。",
      reason: "还没有可带入的历史；发出第一条普通对话后开始累积，重启或切换角色、性格会清空。",
    };
  }
  return {
    ...base,
    state: "included",
    detail:
      historyCount === undefined
        ? "下一轮自动带入最近窗口内的普通对话消息。"
        : `下一轮会带入 ${historyCount} 条普通对话消息（已按当前窗口上限裁剪；单轮看图、Agent 实时进度与收藏参考不进入后续历史）。`,
    reason: "只存在本次运行内存；切换角色、修改性格或重启 Lumi 后清空。",
  };
}

function factsSource(
  gate: ConfigurationGate,
  facts: readonly ChatContextFactInput[],
): ChatContextSourceView {
  const base = {
    id: "facts" as const,
    label: "系统事实",
    mode: "automatic" as const,
    source: "SystemFacts.snapshot() · 每轮实时读取",
  };
  if (!gate.ready) {
    return {
      ...base,
      state: "blocked",
      detail: "对话未就绪，有效事实不会发送给模型。",
      reason: gate.reason,
    };
  }
  if (facts.length === 0) {
    return {
      ...base,
      state: "empty",
      detail: "此刻没有未过期的系统事实。",
      reason: "系统事实只在有效期内带入；空闲与刚回来由对应系统事件产生。",
    };
  }
  const kinds = [...new Set(facts.map((fact) => FACT_LABELS[fact.kind]))];
  return {
    ...base,
    state: "included",
    detail: `本轮带入 ${facts.length} 条有效事实：${kinds.join("、")}。`,
    reason: "只读且带有效期；过期后自动移除，不读取窗口内容或键鼠输入。",
  };
}

function agentSource(
  agent: AgentStateInspection,
  gate: ConfigurationGate,
): ChatContextSourceView {
  const name = agent.name ?? "已接入 Agent";
  const base = {
    id: "agent" as const,
    label: "已接入 Agent 进度",
    mode: "automatic" as const,
    source: "AgentHost.status() → buildAgentChatContext · 只读投影",
  };
  if (!gate.ready) {
    return {
      ...base,
      state: "blocked",
      detail:
        agent.state === "active"
          ? `${name} 当前有 ${agent.activeSessionCount ?? 0} 个活跃会话，但对话尚未就绪。`
          : agentNameStateDetail(name, agent.state),
      reason: gate.reason,
    };
  }
  if (agent.state === "active") {
    return {
      ...base,
      state: "included",
      detail: agent.summary ?? `${name} 的只读进度已带入本轮上下文。`,
      reason: "每轮提问时实时读取；仅保留固定进度词、内置工具名与校验过的项目名，不进入长期历史。",
    };
  }
  if (agent.state === "empty") {
    return {
      ...base,
      state: "empty",
      detail: `${name} 已连接，但当前没有活跃会话。`,
      reason: agent.reason,
    };
  }
  return {
    ...base,
    state: "blocked",
    detail: agentNameStateDetail(name, agent.state),
    reason: agent.reason,
  };
}

function memorySource(
  gate: ConfigurationGate,
  memoryCount: number,
): ChatContextSourceView {
  const base = {
    id: "memory" as const,
    label: "收藏引用",
    mode: "on-demand" as const,
    source: "已允许对话引用的收藏 · 按角色与当前模型隔离",
  };
  if (!gate.ready) {
    return {
      ...base,
      state: "blocked",
      detail: "对话未就绪，不会检索收藏引用。",
      reason: gate.reason,
    };
  }
  if (memoryCount === 0) {
    return {
      ...base,
      state: "empty",
      detail: "当前没有绑定到该角色与当前模型的对话收藏。",
      reason: "收藏需逐条设为“可用于对话”并绑定当前模型；请到收藏管理允许引用。",
    };
  }
  return {
    ...base,
    state: "ready",
    detail: `当前有 ${memoryCount} 条收藏允许用于对话；单轮最多参考 3 条、合计 600 字。`,
    reason: "按轮开启：只有本轮打开“参考收藏”并命中相关问题才会带入，不会进入后续历史。",
  };
}

function chipSource(
  id: "screen" | "proactive-screen",
  label: string,
  mode: "on-demand" | "triggered",
  result: ObservationResult,
  source: string,
): ChatContextSourceView {
  const base = { id, label, mode, source };
  if (result.state === "ready") {
    return {
      ...base,
      state: "ready",
      detail: result.detail,
      reason: result.reason,
    };
  }
  return {
    ...base,
    state: "blocked",
    detail: result.detail,
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

function inspectConfiguration(
  input: ChatContextOverviewInput,
  purpose: "text" | "proactive",
): ConfigurationGate {
  if (!input.role) {
    return {
      ready: false,
      code: "no_role",
      reason: "尚未激活数字人；请先在「角色 → 数字人」选择当前角色。",
      action: "role",
    };
  }
  if (input.role.changing) {
    return {
      ready: false,
      code: "no_role",
      reason: "正在切换数字人，完成前不会组装或发送任何上下文。",
      action: "role",
    };
  }
  if (input.role.actorReady !== true) {
    return {
      ready: false,
      code: "no_role",
      reason: "当前数字人尚未完成性格绑定或角色宿主尚未就绪；请先完成角色准备或重新选择数字人。",
      action: "role",
    };
  }
  if (input.model?.configError) {
    return {
      ready: false,
      code: "model_missing",
      reason: "模型配置文件已损坏或无法读取；请在设置 → 模型重新保存配置，原文件不会被自动覆盖。",
      action: "model",
    };
  }
  if (!input.model?.configured) {
    return {
      ready: false,
      code: "model_missing",
      reason: "尚未配置可用模型；请先在设置 → 模型保存服务地址与模型名。",
      action: "model",
    };
  }
  if (!input.model.config) {
    return {
      ready: false,
      code: "model_missing",
      reason: "模型配置缺少服务地址或模型名；请在设置 → 模型重新保存配置。",
      action: "model",
    };
  }
  const credentialReason = modelCredentialProblem(input.model);
  if (credentialReason) {
    return {
      ready: false,
      code: "credential_missing",
      reason: credentialReason,
      action: "model",
    };
  }
  if (purpose === "proactive") {
    if (capabilityStatus(input.model, "structured") !== "verified") {
      return {
        ready: false,
        code: "structured_unverified",
        reason: capabilityReason(input.model, "structured", "主动判断"),
        action: "model",
      };
    }
    if (capabilityStatus(input.model, "vision") !== "verified") {
      return {
        ready: false,
        code: "vision_unverified",
        reason: capabilityReason(input.model, "vision", "主动看图"),
        action: "model",
      };
    }
    return { ready: true };
  }
  if (capabilityStatus(input.model, "text") !== "verified") {
    return {
      ready: false,
      code: "text_unverified",
      reason: capabilityReason(input.model, "text", "文字对话"),
      action: "model",
    };
  }
  return { ready: true };
}

function inspectChatObservation(
  inspection: ChatVisionInspection,
  modelName: string | undefined,
): ObservationResult {
  if (!inspection.ready) {
    return {
      state: "blocked",
      detail: "本轮无法附带屏幕画面。",
      reason: inspection.blockedMessage,
      blockCode: inspection.blockedCode,
    };
  }
  const target = inspection.targetNames[0] ?? "当前屏幕";
  return {
    state: "ready",
    detail: `${target} · 使用 ${modelName ?? "当前模型"} 看图；只有本轮勾选“看当前页面”才会截图，画面只留在内存，不落盘、不进入后续历史。`,
    reason: "按轮读取：不会自动截图，也不会把画面预存成下一轮上下文。",
  };
}

function inspectProactiveObservation(options: {
  gate: ConfigurationGate;
  inspection?: ObservationAvailability;
  targetNames?: readonly string[];
  targetScope?: "window" | "screen";
  captureReady?: boolean;
  screenPermission?: ScreenPermissionView;
  roleName?: string;
  actorReady?: boolean;
  proactive?: ChatContextProactiveInput;
}): ObservationResult {
  const proactive = options.proactive;
  if (!proactive?.enabled) {
    const combined = options.gate.ready ? undefined : options.gate.reason;
    return {
      state: "blocked",
      detail: "主动观察当前关闭，画面不会自动进入主动链路。",
      reason: combined
        ? `主动行动当前关闭，且开启后仍不可用：${combined}`
        : "在「设置 → 权限」开启「主动陪伴」后，主动观察才会参与。",
      blockCode: "proactive_disabled",
    };
  }
  if (proactive.paused) {
    const combined = options.gate.ready ? undefined : options.gate.reason;
    return {
      state: "blocked",
      detail: "本次会话已暂停主动观察。",
      reason: combined
        ? `本次会话已暂停主动观察，且恢复后仍不可用：${combined}`
        : "恢复主动后，角色才会在下一个确定性机会里再次尝试观察。",
      blockCode: "proactive_paused",
    };
  }
  if (!options.gate.ready) {
    return {
      state: "blocked",
      detail: "当前配置不允许主动观察；主动链路也不可用。",
      reason: options.gate.reason,
      blockCode: options.gate.code,
    };
  }
  if (proactive.showPet === false) {
    return {
      state: "blocked",
      detail: "桌面角色当前处于隐藏状态。",
      reason: "隐藏桌宠时主动观察不会运行；重新显示角色后在下次机会恢复。",
      blockCode: "proactive_hidden",
    };
  }
  if (proactive.locked || proactive.suspended) {
    return {
      state: "blocked",
      detail: "系统当前已锁定或休眠。",
      reason: "锁屏或休眠期间主动链路被暂停；恢复桌面后会重新产生“刚回来”的机会。",
      blockCode: "system_locked",
    };
  }
  if (options.inspection?.reason === "permission_disabled") {
    return {
      state: "blocked",
      detail: "屏幕观察权限已关闭，主动链路不会截图。",
      reason: "请先到「设置 → 权限」开启屏幕观察；关闭后不会调用系统捕获。",
      blockCode: "permission_disabled",
    };
  }
  const permission = options.screenPermission ?? "unknown";
  if (!permissionAllowsCapture(permission)) {
    return {
      state: "blocked",
      detail: "系统尚未允许 Lumi 捕获屏幕，主动看图也不可用。",
      reason: permissionReason(permission),
      blockCode: "screen_permission",
    };
  }
  if (options.captureReady === false) {
    return {
      state: "blocked",
      detail: "系统屏幕捕获尚未就绪。",
      reason: "屏幕权限已开启但捕获层不可用；请检查屏幕录制权限并重启 Lumi。",
      blockCode: "observation_unavailable",
    };
  }
  const inspection = options.inspection;
  const targetName = observationTargetName(
    inspection,
    options.targetNames,
    options.targetScope,
  );
  if (!inspection) {
    return {
      state: "blocked",
      detail: "尚未取得可用的观察状态。",
      reason: "主进程未返回屏幕权限检查结果，请刷新或重启后再试。",
      blockCode: "observation_unavailable",
    };
  }
  if (inspection.ready && inspection.reason === "ready") {
    const target = targetName ?? "当前屏幕";
    const interval = normalizedCount(proactive?.intervalMin) ?? 0;
    return {
      state: "ready",
      detail: `${target} · ${interval > 0 ? `在回到桌面或每 ${interval} 分钟` : "只在回到桌面时"}触发；模型先决定是否观察，画面只留在内存，不落盘、不进入长期记忆或对话历史。`,
      reason: "触发式：只有确定性机会到来且模型选择 window.observe 时才会查看。",
    };
  }

  const mapped = observationBlock(
    inspection,
    "proactive",
    options.actorReady === true,
    targetName,
  );
  return {
    state: "blocked",
    detail: "主动链路当前无法取得屏幕画面。",
    reason: mapped.reason,
    blockCode: mapped.code,
  };
}

function observationBlock(
  inspection: ObservationAvailability,
  mode: "chat" | "proactive",
  hasRole: boolean,
  targetName?: string,
): { reason: string; code: ChatVisionBlockCode } {
  switch (inspection.reason) {
    case "no_role":
      return {
        reason: hasRole
          ? "观察网关当前不可用（可能正在锁屏、休眠或加载授权策略）；恢复后再试。"
          : "尚未激活数字人或正在切换，无法取得观察授权。",
        code: hasRole ? "observation_unavailable" : "no_role",
      };
    case "permission_disabled":
      return {
        reason: "屏幕观察权限已在「设置 → 权限」中关闭；开启后才能读取当前屏幕。",
        code: "permission_disabled",
      };
    case "no_authorization":
      return {
        reason:
          mode === "chat"
            ? "当前角色与模型还没有有效的屏幕观察权限；请到「设置 → 权限」重新开启屏幕观察。"
            : "当前没有可用于主动观察的屏幕权限；请到「设置 → 权限」重新开启。",
        code: "no_authorization",
      };
    case "model_mismatch":
      return {
        reason: "屏幕观察仍绑定旧模型；请到「设置 → 权限」重新开关一次屏幕观察。",
        code: "model_mismatch",
      };
    case "multiple_authorizations": {
      return {
        reason: `屏幕观察状态异常；请到「设置 → 权限」重新开关一次屏幕观察，${mode === "proactive" ? "主动观察" : "对话看图"}会恢复为一个主屏目标。`,
        code: "multiple_authorizations",
      };
    }
    case "proactive_not_allowed":
      return {
        reason: "当前屏幕权限未允许主动观察；请到「设置 → 权限」重新开启屏幕观察。",
        code: "observation_unavailable",
      };
    case "ready":
      return {
        reason: targetName ? `目标 ${targetName} 当前不可用。` : "观察网关当前不可用。",
        code: "observation_unavailable",
      };
  }
}

function inspectAgent(
  input: ChatContextAgentInput | undefined,
  capturedAt: number,
): AgentStateInspection {
  if (!input) {
    return {
      state: "unlinked",
      reason: "还没有接入 Agent；在「接入」页连接后，Lumi 才能读取它的只读进度。",
    };
  }
  const wrapped = "status" in input;
  const status = wrapped ? input.status : input;
  const configuredProvided = wrapped && Object.prototype.hasOwnProperty.call(input, "configuredAdapterId");
  const configuredId = cleanId(
    configuredProvided ? input.configuredAdapterId : status.linkedAdapterId,
  );
  const linkedId = cleanId(status.linkedAdapterId);
  const adapter =
    status.adapters.find((item) => item.id === (linkedId ?? configuredId)) ??
    status.adapters.find((item) => item.id === configuredId);
  const plugin = status.plugins?.find((item) => item.id === configuredId);
  const name =
    cleanText(adapter?.displayName ?? plugin?.name, 60) ??
    (configuredId ? cleanText(configuredId, 40) : undefined);

  if (!status.enabled) {
    return {
      ...(name ? { name } : {}),
      state: "disabled",
      reason: "Agent 接入总闸已关闭；开启并连接后，只读进度才会进入 Lumi 对话。",
    };
  }
  if (!configuredId) {
    return {
      state: "unlinked",
      reason: "还没有接入 Agent；在「接入」页连接后，Lumi 才能读取它的只读进度。",
    };
  }
  if (!linkedId || linkedId !== configuredId) {
    return {
      ...(name ? { name } : {}),
      state: "stopped",
      reason:
        adapter && !adapter.enabled
          ? "已选择接入这个 Agent，但连接插件尚未安装或未启用，当前拿不到会话摘要。"
          : "已选择接入这个 Agent，但连接尚未建立；请到「接入」页完成插件准备并重新连接。",
    };
  }
  if (!adapter || !adapter.enabled) {
    return {
      ...(name ? { name } : {}),
      state: "stopped",
      reason: "Agent 接入组件未启用或未注册，当前不会读取会话摘要。",
    };
  }
  if (!adapter.available || !adapter.running) {
    return {
      ...(name ? { name } : {}),
      state: "stopped",
      reason: !adapter.available
        ? "Agent 连接组件当前不可用，请到「接入」页检查本机连接。"
        : "Agent 接入组件尚未运行，重新连接后会恢复只读进度。",
    };
  }
  const connectionPlugin = status.plugins.find((item) => item.id === adapter.id);
  if (!agentChannelConnected(status, adapter.id)) {
    return {
      ...(name ? { name } : {}),
      state: "stopped",
      reason:
        connectionPlugin?.install.type === "prompt"
          ? "已选择接入这个 Agent，但 Agent 侧连接插件尚未完成握手；请到「接入」页复制安装提示词并完成安装、启用。"
          : "连接插件尚未完成握手；请到「接入」页检查连接后重试。",
    };
  }
  const context = buildAgentChatContext(status, capturedAt);
  const summary = agentChatContextSummary(context);
  if (!context || !summary) {
    return {
      ...(name ? { name } : {}),
      state: "stopped",
      reason: "Agent 接入组件尚未产出可用的只读会话摘要，本轮不会发送 Agent 进度。",
    };
  }
  const activeSessionCount = context.agents.reduce(
    (total, item) => total + item.activeSessionCount,
    0,
  );
  if (activeSessionCount === 0) {
    return {
      ...(name ? { name } : {}),
      state: "empty",
      activeSessionCount: 0,
      context,
      summary,
      reason: "已连接 Agent，但当前没有活跃会话；无法提供实时进度。",
    };
  }
  return {
    ...(name ? { name } : {}),
    state: "active",
    activeSessionCount,
    context,
    summary,
  };
}

function chooseNextAction(options: {
  input: ChatContextOverviewInput;
  roleName?: string;
  textGate: ConfigurationGate;
  proactiveGate: ConfigurationGate;
  agentState: AgentStateInspection["state"];
  vision: ObservationResult;
  proactive: ObservationResult;
  hasFacts: boolean;
}): ChatContextActionView | undefined {
  const {
    textGate,
    proactiveGate,
    agentState,
    vision,
    proactive,
    input,
  } = options;
  if (!textGate.ready) {
    if (textGate.action === "role") {
      return { label: "选择数字人", view: "library", section: "digital-humans" };
    }
    return {
      label:
        textGate.code === "vision_unverified"
          ? "完成看图测试"
          : "配置并验证模型",
      view: "settings",
      section: "model",
    };
  }
  if (vision.blockCode === "vision_unverified") {
    return { label: "完成看图测试", view: "settings", section: "model" };
  }
  if (
    input.proactive?.enabled &&
    !input.proactive.paused &&
    !proactiveGate.ready &&
    proactiveGate.action === "model"
  ) {
    return {
      label:
        proactiveGate.code === "structured_unverified"
          ? "完成结构化测试"
          : proactiveGate.code === "vision_unverified"
            ? "完成看图测试"
            : "配置并验证模型",
      view: "settings",
      section: "model",
    };
  }
  if (agentState === "disabled" || agentState === "unlinked" || agentState === "stopped") {
    return { label: "接入当前 Agent", view: "plugins" };
  }
  if (
    vision.state === "blocked" &&
    (vision.blockCode === "permission_disabled" ||
      vision.blockCode === "screen_permission" ||
      vision.blockCode === "no_authorization" ||
      vision.blockCode === "model_mismatch" ||
      vision.blockCode === "multiple_authorizations" ||
      vision.blockCode === "observation_unavailable")
  ) {
    return {
      label: vision.blockCode === "permission_disabled" ? "打开权限设置" : "检查屏幕权限",
      view: "settings",
      section: "permissions",
    };
  }
  if (
    proactive.state === "blocked" &&
    (proactive.blockCode === "permission_disabled" ||
      proactive.blockCode === "screen_permission" ||
      proactive.blockCode === "no_authorization" ||
      proactive.blockCode === "model_mismatch" ||
      proactive.blockCode === "multiple_authorizations" ||
      proactive.blockCode === "observation_unavailable")
  ) {
    return {
      label: proactive.blockCode === "permission_disabled" ? "打开权限设置" : "检查屏幕权限",
      view: "settings",
      section: "permissions",
    };
  }
  if (proactive.state === "blocked" && proactive.blockCode === "proactive_hidden") {
    return { label: "恢复桌面角色", view: "settings", section: "appearance" };
  }
  return undefined;
}

function exclusions(): ChatContextExclusionView[] {
  return [
    {
      id: "files",
      label: "本机文件、命令与任意工具",
      reason: "Lumi 对话不接工具、不读取文件、不执行命令或 MCP；上下文只来自上方列出的来源。",
    },
    {
      id: "unauthorized-screen",
      label: "未经本轮选择或主动触发的屏幕画面",
      reason: "关闭屏幕观察权限、未在本轮勾选查看、窗口失效或系统拒绝捕获时不会截图，也不会换目标或静默重试。",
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
      reason: "应用与网页只读适配器尚未接入对话；不会静默抓取窗口文字或网页，只能查看本轮明确选择或主动触发的那一张屏幕画面。",
    },
  ];
}

function effectiveFacts(
  facts: readonly ChatContextFactInput[] | undefined,
  capturedAt: number,
): ChatContextFactInput[] {
  return (facts ?? [])
    .filter(
      (fact) =>
        (fact.kind === "time" || fact.kind === "idle" || fact.kind === "returned") &&
        Number.isFinite(fact.expiresAt) &&
        fact.expiresAt > capturedAt,
    )
    .map((fact) => ({ kind: fact.kind, expiresAt: fact.expiresAt }));
}

function capabilityStatus(
  model: ModelStatus,
  key: ModelCapabilityKey,
): "verified" | "failed" | "unverified" {
  return model.capabilities?.[key]?.status ?? "unverified";
}

function capabilityReason(
  model: ModelStatus,
  key: ModelCapabilityKey,
  label: string,
): string {
  const status = capabilityStatus(model, key);
  return status === "failed"
    ? `${label}能力检查未通过；请检查当前模型是否支持该能力后重新测试。`
    : `${label}能力尚未完成测试；请先在设置 → 模型完成对应检查。`;
}

function modelCredentialProblem(model: ModelStatus): string | undefined {
  if (model.credentialState === "error" || model.credentialState === "unavailable") {
    return "模型凭据状态不可用或读取失败；请检查系统凭据存储并重新保存。";
  }
  if (model.hasCredential) return undefined;
  const required = model.credentialRequired ?? modelRequiresCredential(model.config?.baseUrl);
  return required
    ? "当前模型服务要求凭据，但尚未保存；请先在设置 → 模型配置凭据。"
    : undefined;
}

function permissionAllowsCapture(permission: ScreenPermissionView): boolean {
  return permission === "granted" || permission === "not-required";
}

function permissionReason(permission: ScreenPermissionView): string {
  switch (permission) {
    case "denied":
      return "系统屏幕录制权限未允许；请到系统设置允许 Lumi 后重启应用。";
    case "restricted":
      return "系统策略限制了屏幕录制；当前无法取得画面。";
    case "not-determined":
      return "尚未确认系统屏幕录制权限；请到系统设置允许 Lumi 后重启应用。";
    default:
      return "无法确认系统屏幕录制权限；请检查系统设置并重启 Lumi。";
  }
}

function observationTargetName(
  inspection: ObservationAvailability | undefined,
  names: readonly string[] | undefined,
  scope: "window" | "screen" | undefined,
): string | undefined {
  const direct = names?.map((item) => safeTargetName(item)).find(Boolean);
  if (direct) return direct;
  const authorization = inspection?.authorization;
  if (!authorization) return undefined;
  return targetNameFromAuthorization(authorization, scope);
}

function sanitizeTargetNames(
  names: readonly string[] | undefined,
  authorization: ObservationAvailability["authorization"] | undefined,
): string[] {
  const cleaned = [
    ...new Set(
      (names ?? [])
        .map((item) => safeTargetName(item))
        .filter((item): item is string => Boolean(item)),
    ),
  ].slice(0, 4);
  if (cleaned.length > 0) return cleaned;
  if (!authorization) return [];
  return [targetNameFromAuthorization(authorization)];
}

function targetNameFromAuthorization(
  authorization: NonNullable<ObservationAvailability["authorization"]>,
  scope?: "window" | "screen",
): string {
  const effectiveScope =
    authorization.scope ??
    (authorization.target.startsWith("screen:") ? "screen" : (scope ?? "window"));
  if (effectiveScope === "screen") {
    return authorization.target === "screen:all"
      ? "整屏（自动取首块可捕获屏幕）"
      : "整屏（主显示器）";
  }
  return "已授权窗口";
}

function safeModelBaseUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${path === "/" ? "" : path}`;
  } catch {
    return undefined;
  }
}

function safeTargetName(raw: string | undefined): string | undefined {
  const clean = cleanText(raw, 80);
  if (!clean || UNSAFE_TARGET_NAME_PATTERNS.some((pattern) => pattern.test(clean))) {
    return undefined;
  }
  return clean;
}

function roleDisplayName(role: ChatContextRoleInput | undefined): string | undefined {
  return (
    cleanText(role?.identityName, 60) ??
    cleanText(role?.packageName, 60) ??
    cleanText(role?.characterName, 60)
  );
}

function agentNameStateDetail(
  name: string,
  state: AgentStateInspection["state"],
): string {
  switch (state) {
    case "disabled":
      return `Agent 接入总闸已关闭（${name} 不会提供进度）。`;
    case "unlinked":
      return "当前没有链接到任何 Agent。";
    case "stopped":
      return `${name} 已配置接入，但当前组件未就绪。`;
    case "empty":
      return `${name} 已连接，但当前没有活跃会话。`;
    case "active":
      return `${name} 当前有活跃会话。`;
  }
}

function normalizedCount(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function cleanId(value: string | null | undefined): string | undefined {
  return cleanText(value ?? undefined, 80);
}

function cleanText(value: string | undefined, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return undefined;
  const chars = [...clean];
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : clean;
}
