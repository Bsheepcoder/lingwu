/**
 * 把 AgentHost 的当前会话投影成对话可用的受限只读摘要。
 *
 * 这不是第二份 Agent 状态：每次提问时只读 `AgentHost.status()`，不缓存、不持久化。
 * 输出只保留可解释进度所需的展示字段，不携带完整路径、会话键、原始日志或错误详情。
 */

import type { AgentConfidence, UnifiedState } from "@desktop-pet/core";

import type { AgentStatus } from "../../shared/ipc";

const MAX_AGENTS = 4;
const MAX_SESSIONS_PER_AGENT = 4;
const MAX_NAME_CHARS = 40;
const MAX_PROJECT_CHARS = 32;
const MAX_EVIDENCE_CHARS = 96;
const HIDDEN_EVIDENCE = "详情已隐藏";

const SAFE_EVIDENCE_LABELS = new Set([
  "推理中",
  "生成回复",
  "回合开始",
  "回合完成",
  "回合被中断",
  "待审批",
  "解码中",
  "回合进行中",
  "回合结束/待机",
  "goal failure",
  "工具调用",
  "offline",
  "idle",
  "thinking",
  "working",
  "waiting",
  "done",
  "paused",
  "error",
  "approval",
  "tool",
  "edit",
  "message",
  "plan",
  "terminal",
]);

const SAFE_EVIDENCE_PATTERNS = [
  /^工具 x\d{1,4}$/,
  /^问题 x\d{1,4}$/,
  /^step \d{1,4}$/,
];

const SAFE_TOOL_NAMES = new Set([
  "exec_command",
  "apply_patch",
  "web_search",
  "view_image",
  "update_plan",
  "write_stdin",
  "wait",
  "wait_agent",
  "spawn_agent",
  "send_message",
  "close_agent",
  "list_agents",
  "bash",
  "shell",
  "terminal",
  "command",
  "run_command",
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "find_files",
  "grep",
  "search",
  "fetch",
  "browser",
  "open_url",
]);

const UNSAFE_PROJECT_PATTERNS = [
  /(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[A-Za-z0-9_-]{8,}/i,
  /(?:^|[^A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{8,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];

const STATE_LABELS: Readonly<Record<UnifiedState, string>> = {
  waiting: "等待确认",
  error: "出错",
  working: "正在执行",
  thinking: "思考中",
  done: "刚完成",
  paused: "已暂停",
  idle: "待机",
  offline: "离线",
};

export interface AgentChatSession {
  project?: string;
  state: UnifiedState;
  stateLabel: string;
  confidence: AgentConfidence;
  evidence?: string;
  freshness: string;
  focused: boolean;
}

export interface AgentChatAgent {
  id: string;
  name: string;
  running: boolean;
  /** 截断前该 Agent 的活跃会话总数，用于避免把展示上限说成真实总数。 */
  activeSessionCount: number;
  sessions: AgentChatSession[];
}

export interface AgentChatContext {
  capturedAt: number;
  agents: AgentChatAgent[];
}

/**
 * 适配器是否真的建立了只读数据通道。
 *
 * 主动上报类 Agent 会先启动本机接收器，再等待 Agent 侧插件握手；`running`
 * 只表示接收器已启动，不能单独当作“已接入”。插件投影存在时以它为准；
 * 单测或旧宿主没有插件投影时回退到运行态。
 */
export function agentChannelConnected(
  status: AgentStatus,
  adapterId: string,
): boolean {
  const adapter = status.adapters.find((item) => item.id === adapterId && item.enabled);
  if (!status.enabled || !adapter?.running) return false;
  const plugin = status.plugins?.find((item) => item.id === adapterId);
  if (typeof adapter.connected === "boolean") return adapter.connected;
  return plugin ? plugin.connected === true : true;
}

export function buildAgentChatContext(
  status: AgentStatus,
  now = Date.now(),
): AgentChatContext | undefined {
  if (!status.enabled) return undefined;
  const linkedId = typeof status.linkedAdapterId === "string"
    ? status.linkedAdapterId.trim()
    : "";
  if (!linkedId) return undefined;
  const adapter = status.adapters.find((item) => item.id === linkedId && item.enabled);
  if (!adapter) return undefined;

  const connected = agentChannelConnected(status, adapter.id);
  const activeSessions = connected
    ? status.sessions
        .filter((session) => session.adapterId === adapter.id && session.active)
        .sort((left, right) =>
          Number(right.key === status.focusKey) - Number(left.key === status.focusKey) ||
          right.updatedAt - left.updatedAt)
    : [];
  const sessions = activeSessions
    .slice(0, MAX_SESSIONS_PER_AGENT)
    .map((session): AgentChatSession => {
      const project = projectLabel(session.label, session.cwd);
      const evidence = session.evidence ? safeEvidence(session.evidence) : undefined;
      return {
        ...(project ? { project } : {}),
        state: session.state,
        stateLabel: STATE_LABELS[session.state],
        confidence: session.confidence,
        ...(evidence ? { evidence } : {}),
        freshness: freshnessLabel(session.updatedAt, now),
        focused: session.key === status.focusKey,
      };
    });

  return {
    capturedAt: now,
    agents: [{
      id: adapter.id,
      name: cleanText(adapter.displayName, MAX_NAME_CHARS) ?? "已接入 Agent",
      running: connected,
      activeSessionCount: activeSessions.length,
      sessions,
    }],
  };
}

/** 面板「本轮信息」的紧凑展示；与模型使用同一份投影。 */
export function agentChatContextSummary(context: AgentChatContext | undefined): string | undefined {
  if (!context || context.agents.length === 0) return undefined;
  return context.agents.slice(0, MAX_AGENTS).map((agent) => {
    if (!agent.running) return `${agent.name}：接入已配置，组件未运行`;
    if (agent.sessions.length === 0) return `${agent.name}：已接入，暂无活跃会话`;
    const focus = agent.sessions.find((session) => session.focused) ?? agent.sessions[0];
    if (!focus) return `${agent.name}：已接入，暂无活跃会话`;
    const detail = [focus.stateLabel, focus.project, focus.evidence]
      .filter((value): value is string => Boolean(value))
      .join(" · ");
    const count = agent.activeSessionCount > 1
      ? `（共 ${agent.activeSessionCount} 个活跃会话）`
      : "";
    return `${agent.name}：${detail}${count}`;
  }).join("；");
}

export function agentConfidenceLabel(confidence: AgentConfidence): string {
  switch (confidence) {
    case "observed":
      return "已观测";
    case "inferred":
      return "推断";
    case "presence":
      return "仅在场";
  }
}

function projectLabel(label: string | undefined, cwd: string | undefined): string | undefined {
  for (const raw of [label?.trim(), cwd?.trim()]) {
    if (!raw) continue;
    const pathLike = /[\\/]/.test(raw);
    const base = pathLike
      ? raw.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean).at(-1)
      : raw;
    const clean = cleanText(base ?? raw, MAX_PROJECT_CHARS + 1);
    if (!clean || [...clean].length > MAX_PROJECT_CHARS) continue;
    if (isSafeProjectName(clean)) return clean;
  }
  return undefined;
}

function isSafeProjectName(value: string): boolean {
  if (value === "." || value === "..") return false;
  if (!/^[\p{L}\p{M}\p{N} ._()（）'\-]+$/u.test(value)) return false;
  if (UNSAFE_PROJECT_PATTERNS.some((pattern) => pattern.test(value))) return false;
  if (/[A-Za-z0-9]{20,}/.test(value)) return false;
  if (/^[\x20-\x7e]+$/.test(value)) {
    const words = value.split(/[\s._()'-]+/).filter(Boolean);
    const longest = Math.max(0, ...words.map((word) => word.length));
    if ((words.length === 1 && value.length >= 16) || longest >= 24) return false;
  }
  return true;
}

function freshnessLabel(updatedAt: number, now: number): string {
  if (!Number.isFinite(updatedAt)) return "时间未知";
  const ageMs = Math.max(0, now - updatedAt);
  if (ageMs < 5_000) return "刚刚";
  if (ageMs < 60_000) return `${Math.floor(ageMs / 1_000)} 秒前`;
  if (ageMs < 3_600_000) return `${Math.floor(ageMs / 60_000)} 分钟前`;
  return "较早";
}

function cleanText(value: string, maxChars: number): string | undefined {
  const clean = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return undefined;
  const chars = [...clean];
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : clean;
}

function safeEvidence(value: string): string | undefined {
  const bounded = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
  if (!bounded) return undefined;
  const clean = cleanText(bounded, MAX_EVIDENCE_CHARS);
  if (!clean) return undefined;
  if (SAFE_EVIDENCE_LABELS.has(clean) || SAFE_EVIDENCE_PATTERNS.some((pattern) => pattern.test(clean))) {
    return clean;
  }
  if (bounded.startsWith("工具 ")) {
    const toolName = bounded.slice(3).toLowerCase();
    return SAFE_TOOL_NAMES.has(toolName) ? `工具 ${toolName}` : "工具调用";
  }
  return HIDDEN_EVIDENCE;
}
