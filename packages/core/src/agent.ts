/**
 * Agent 接入的领域契约（纯函数、零运行时依赖）。
 *
 * 适配器（每个 Agent 一个）唯一要产出的东西就是 `AgentEvent`；
 * 本文件负责校验它、并在多会话/多 Agent 时按优先级归并出唯一一个状态。
 * 这里不碰 IO、不碰 Electron，因此可以脱离环境单测。
 */

import { STATE_PRIORITY, UNIFIED_STATES, type UnifiedState } from "./state";

/** 事件协议版本；不匹配视为非法，不做"尽量猜"。 */
export const AGENT_SCHEMA = "lingwu-agent/1";

/** 置信度：只用于诊断展示，不影响动作选择——三档都跑同一套动作。 */
export type AgentConfidence = "observed" | "inferred" | "presence";

const CONFIDENCES: readonly AgentConfidence[] = ["observed", "inferred", "presence"];

export function isAgentConfidence(value: unknown): value is AgentConfidence {
  return typeof value === "string" && (CONFIDENCES as readonly string[]).includes(value);
}

/** 一个 Agent 会话的身份。`key` 必须在全局唯一（建议 `adapterId:session`）。 */
export interface AgentIdentity {
  key: string;
  /** 该 Agent 自己认的会话 id（如 dsh 的 session uuid）。 */
  session?: string;
  cwd?: string;
  pid?: number;
  /** 给人看的短名（如工作区目录名）。 */
  label?: string;
}

export interface AgentEvidence {
  kind: string;
  raw?: string;
  src?: string;
}

export interface AgentEvent {
  schema: typeof AGENT_SCHEMA;
  adapterId: string;
  agent: AgentIdentity;
  state: UnifiedState;
  confidence: AgentConfidence;
  eventId?: string;
  evidence?: AgentEvidence;
  /** 事件时间（epoch ms）；适配器应尽量填真实时间，缺失时由上层补。 */
  ts: number;
  seq?: number;
}

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

/** 由适配器 id 与会话 id 拼出稳定的会话键。 */
export function sessionKeyOf(adapterId: string, sessionId: string | undefined): string {
  return `${adapterId}:${sessionId && sessionId.trim() ? sessionId.trim() : "default"}`;
}

/**
 * 校验并归一化一个「可能来自外部」的事件。
 * 只认识统一 8 态；任何一处不合法就整条丢弃（返回 undefined），
 * 静默丢弃比把垃圾状态灌进状态机安全。
 */
export function parseAgentEvent(raw: unknown): AgentEvent | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;

  if (o.schema !== AGENT_SCHEMA) return undefined;

  const adapterId = typeof o.adapterId === "string" ? o.adapterId.trim() : "";
  if (!ID_RE.test(adapterId)) return undefined;

  const state = o.state;
  if (typeof state !== "string" || !(UNIFIED_STATES as readonly string[]).includes(state)) {
    return undefined;
  }

  const confidence = isAgentConfidence(o.confidence) ? o.confidence : "inferred";

  const agentRaw = (o.agent ?? {}) as Record<string, unknown>;
  const session =
    typeof agentRaw.session === "string" && agentRaw.session.trim()
      ? agentRaw.session.trim()
      : undefined;
  const key =
    typeof agentRaw.key === "string" && agentRaw.key.trim()
      ? agentRaw.key.trim()
      : sessionKeyOf(adapterId, session);

  const agent: AgentIdentity = { key, session };
  if (typeof agentRaw.cwd === "string") agent.cwd = agentRaw.cwd;
  if (typeof agentRaw.pid === "number" && Number.isFinite(agentRaw.pid)) agent.pid = agentRaw.pid;
  if (typeof agentRaw.label === "string") agent.label = agentRaw.label;

  let evidence: AgentEvidence | undefined;
  if (o.evidence && typeof o.evidence === "object") {
    const e = o.evidence as Record<string, unknown>;
    if (typeof e.kind === "string") {
      evidence = { kind: e.kind };
      if (typeof e.raw === "string") evidence.raw = e.raw.slice(0, 200);
      if (typeof e.src === "string") evidence.src = e.src.slice(0, 80);
    }
  }

  const ts = typeof o.ts === "number" && Number.isFinite(o.ts) ? o.ts : 0;
  const eventId = typeof o.eventId === "string" ? o.eventId.trim() : "";

  return {
    schema: AGENT_SCHEMA,
    adapterId,
    agent,
    state: state as UnifiedState,
    confidence,
    ...(eventId && eventId.length <= 200 ? { eventId } : {}),
    ...(evidence ? { evidence } : {}),
    ts,
    ...(typeof o.seq === "number" && Number.isFinite(o.seq) ? { seq: o.seq } : {}),
  };
}

/**
 * 多个状态候选时取优先级最高者（与状态机同一套 `STATE_PRIORITY`）。
 * 空集合按 `offline` 处理——没有任何 Agent 在跑时，这本来就是唯一合理的态。
 */
export function mergeStates(states: Iterable<UnifiedState>): UnifiedState {
  let best: UnifiedState | undefined;
  for (const s of states) {
    if (!best || STATE_PRIORITY[s] > STATE_PRIORITY[best]) best = s;
  }
  return best ?? "offline";
}
