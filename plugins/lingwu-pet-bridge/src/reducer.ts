/**
 * open-vetta 钩子 / 对话事件 → 统一 8 态的纯 reducer。
 * 不碰网络、不碰宿主 API；只把“该报什么”算出来。
 */

export type UnifiedState = "offline" | "idle" | "thinking" | "working" | "waiting" | "done" | "paused" | "error";
export type Confidence = "observed" | "inferred" | "presence";

export interface Snapshot {
  session: string;
  cwd?: string;
  label?: string;
  state: UnifiedState;
  confidence: Confidence;
  evidence?: { kind: string; raw?: string; src?: string };
  ts: number;
}

export interface SessionRecord {
  state: UnifiedState;
  confidence: Confidence;
  evidence?: { kind: string; raw?: string; src?: string };
  turnId?: string;
  failed: boolean;
  aborted: boolean;
  updatedAt: number;
}

export interface HookLike {
  eventName: string;
  sessionId?: string;
  cwd?: string;
  turnId?: string;
  tool?: { hostName?: string; kind?: string };
  error?: string;
  isInterrupt?: boolean;
  source?: string;
  cause?: string;
}

export interface ConversationLike {
  type: string;
  stopReason?: string;
  toolName?: string;
  isError?: boolean;
  conversation?: { id?: string | null; cwd?: string | null };
}

function truncate(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function basenameOf(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}

function ensure(records: Map<string, SessionRecord>, session: string, now: number): SessionRecord {
  let record = records.get(session);
  if (!record) {
    record = { state: "idle", confidence: "observed", failed: false, aborted: false, updatedAt: now };
    records.set(session, record);
  }
  return record;
}

function set(
  record: SessionRecord,
  state: UnifiedState,
  confidence: Confidence,
  now: number,
  evidence?: SessionRecord["evidence"],
): SessionRecord {
  record.state = state;
  record.confidence = confidence;
  if (evidence) record.evidence = evidence;
  record.updatedAt = now;
  return record;
}

/**
 * 处理一条 Coding Agent 钩子事件；返回该会话的最新快照（无法判定时返回 null）。
 * 注意：PermissionRequest 是否真的触发需要在宿主真机验证；这里只做映射，不伪造事件。
 */
export function reduceHookEvent(
  records: Map<string, SessionRecord>,
  event: HookLike,
  now = Date.now(),
): Snapshot | null {
  const session = event.sessionId;
  if (!session) return null;
  const record = ensure(records, session, now);
  const toolName = event.tool?.hostName;
  let snapshot: SessionRecord | null = null;

  switch (event.eventName) {
    case "SessionStart":
      record.failed = false;
      record.aborted = false;
      snapshot = set(record, "idle", "observed", now, { kind: "hook", raw: event.eventName, src: "open-vetta" });
      break;
    case "UserPromptSubmit":
      record.failed = false;
      record.aborted = false;
      record.turnId = event.turnId;
      snapshot = set(record, "thinking", "observed", now, { kind: "hook", raw: event.eventName, src: "open-vetta" });
      break;
    case "PreToolUse":
      snapshot = set(record, "working", "observed", now, {
        kind: "tool",
        raw: truncate(toolName ?? "tool", 120),
        src: "open-vetta",
      });
      break;
    case "PostToolUse":
      snapshot = set(record, "thinking", "inferred", now, {
        kind: "hook",
        raw: "tool done",
        src: "open-vetta",
      });
      break;
    case "PostToolUseFailure":
      if (event.isInterrupt) {
        record.aborted = true;
        snapshot = set(record, "paused", "observed", now, { kind: "hook", raw: "interrupted", src: "open-vetta" });
      } else {
        snapshot = set(record, "working", "observed", now, {
          kind: "tool-failure",
          raw: truncate(event.error ?? "tool failed", 160),
          src: "open-vetta",
        });
      }
      break;
    case "PermissionRequest":
      snapshot = set(record, "waiting", "observed", now, {
        kind: "permission",
        raw: truncate(toolName ?? "permission", 120),
        src: "open-vetta",
      });
      break;
    case "PreCompact":
      snapshot = set(record, "working", "observed", now, { kind: "hook", raw: "compact", src: "open-vetta" });
      break;
    case "PostCompact":
      snapshot = set(record, "thinking", "observed", now, { kind: "hook", raw: "compacted", src: "open-vetta" });
      break;
    case "SubagentStart":
      snapshot = set(record, "working", "observed", now, { kind: "hook", raw: "subagent start", src: "open-vetta" });
      break;
    case "SubagentStop":
      snapshot = set(record, "thinking", "observed", now, { kind: "hook", raw: "subagent stop", src: "open-vetta" });
      break;
    case "Stop":
      // Stop 载荷没有失败字段：只作 done 的兜底，不猜 error。
      snapshot = set(record, "done", "observed", now, { kind: "hook", raw: "stop", src: "open-vetta" });
      break;
    case "SessionEnd":
      snapshot = set(record, "offline", "observed", now, { kind: "hook", raw: event.cause ?? "end", src: "open-vetta" });
      break;
    default:
      return null;
  }

  return snapshot ? { session, ...(event.cwd ? { cwd: event.cwd, label: basenameOf(event.cwd) } : {}), ...toSnapshot(snapshot, session, event.cwd) } : null;
}

function toSnapshot(record: SessionRecord, session: string, cwd: string | undefined): Snapshot {
  return {
    session,
    ...(cwd ? { cwd, label: basenameOf(cwd) } : {}),
    state: record.state,
    confidence: record.confidence,
    ...(record.evidence ? { evidence: record.evidence } : {}),
    ts: record.updatedAt,
  };
}

/** 处理 ctx.conversation.on 事件；返回当前活动会话的快照（无会话时为 null）。 */
export function reduceConversationEvent(
  records: Map<string, SessionRecord>,
  event: ConversationLike,
  now = Date.now(),
  activeSession: string | undefined = undefined,
): Snapshot | null {
  const session = event.conversation?.id ?? activeSession;
  if (!session) return null;
  const record = ensure(records, session, now);
  let snapshot: SessionRecord | null = null;

  switch (event.type) {
    case "turn-start":
      record.failed = false;
      record.aborted = false;
      snapshot = set(record, "thinking", "inferred", now, { kind: "conversation", raw: "turn-start", src: "open-vetta" });
      break;
    case "turn-end": {
      if (event.stopReason === "aborted") {
        record.aborted = true;
        snapshot = set(record, "paused", "observed", now, { kind: "conversation", raw: "aborted", src: "open-vetta" });
      } else if (event.stopReason === "error") {
        record.failed = true;
        snapshot = set(record, "error", "observed", now, { kind: "conversation", raw: "error", src: "open-vetta" });
      } else {
        snapshot = set(record, "done", "observed", now, { kind: "conversation", raw: event.stopReason ?? "done", src: "open-vetta" });
      }
      break;
    }
    case "tool-call-start":
      snapshot = set(record, "working", "observed", now, {
        kind: "tool",
        raw: truncate(event.toolName ?? "tool", 120),
        src: "open-vetta",
      });
      break;
    case "tool-call-end":
      snapshot = set(record, "thinking", "observed", now, {
        kind: "conversation",
        raw: event.isError ? "tool error" : "tool done",
        src: "open-vetta",
      });
      break;
    case "conversation-changed":
      if (record.state === "offline") {
        snapshot = set(record, "idle", "observed", now, { kind: "conversation", raw: "conversation-changed", src: "open-vetta" });
      }
      break;
    default:
      return null;
  }
  return snapshot ? toSnapshot(snapshot, session, event.conversation?.cwd) : null;
}
