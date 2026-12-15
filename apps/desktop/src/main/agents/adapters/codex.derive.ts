/**
 * Codex 会话日志（`~/.codex/sessions` 下按日期分目录的 rollout-*.jsonl）→ 统一 8 态的纯推导。
 *
 * 真实结构（2026-12 实测，每行一个 JSON）：
 *  - `session_meta`：会话头，`payload.id` 是会话 id，`payload.cwd` 是工作目录；
 *  - `turn_context`：每个回合开始时的上下文；
 *  - `event_msg` + `payload.type`：
 *      `task_started` / `task_complete` / `turn_aborted` / `token_count` / `item_completed`
 *  - `response_item` + `payload.type`：
 *      `reasoning`（模型思考）、`message`、`function_call` / `custom_tool_call`（工具执行）
 *
 * 映射规则刻意保守：
 *  - 只有"明确在跑"的证据才给 `thinking` / `working`；
 *  - `task_complete` 给 `done`（由状态机 3 秒回落），`turn_aborted` 给 `paused`；
 *  - 其余一律不产事件，避免 token 统计这类高频记录把画面刷成幻灯片。
 *
 * 纯函数、无 IO；只认结构，不认具体文案。
 */

import type { AgentConfidence, UnifiedState } from "@desktop-pet/core";

export interface CodexLine {
  timestamp?: unknown;
  type?: unknown;
  payload?: unknown;
}

export interface CodexDerivation {
  /** 会话 id；没有就返回 undefined（这行不参与状态）。 */
  session?: string;
  cwd?: string;
  state?: UnifiedState;
  confidence: AgentConfidence;
  evidence?: string;
  /** 这条记录的时间（epoch ms）；用于心跳与"最近活动"。 */
  at?: number;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.replace(/\s+/g, " ").trim();
  return t ? (t.length > max ? `${t.slice(0, max - 1)}…` : t) : undefined;
}

function timeOf(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * 一条日志 → 会话身份 + 可能的状态。
 *
 * `session_meta` 只用来记身份；后续事件靠文件名里的会话 id 关联，
 * 因此这里对没有 `session` 的行也返回 `cwd`，由适配器补身份。
 */
export function deriveCodexLine(line: CodexLine): CodexDerivation {
  const type = typeof line.type === "string" ? line.type : "";
  const payload = obj(line.payload);
  const at = timeOf(line.timestamp);
  const meta = type === "session_meta" ? payload : undefined;
  const session =
    meta && typeof meta.id === "string" && meta.id.trim() ? meta.id.trim() : undefined;
  const cwd =
    (meta && typeof meta.cwd === "string" && meta.cwd.trim() ? meta.cwd.trim() : undefined) ??
    (typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : undefined);

  const base = {
    confidence: "observed" as AgentConfidence,
    ...(session ? { session } : {}),
    ...(cwd ? { cwd } : {}),
    ...(at !== undefined ? { at } : {}),
  };

  if (type === "response_item") {
    const kind = typeof payload.type === "string" ? payload.type : "";
    if (kind === "reasoning") return { ...base, state: "thinking", evidence: "推理中" };
    if (kind === "function_call" || kind === "custom_tool_call") {
      return { ...base, state: "working", evidence: toolEvidence(payload) };
    }
    if (kind === "message") {
      const role = typeof payload.role === "string" ? payload.role : "";
      if (role === "assistant") return { ...base, state: "thinking", evidence: "生成回复" };
    }
    return base;
  }

  if (type === "event_msg") {
    const kind = typeof payload.type === "string" ? payload.type : "";
    if (kind === "task_started") return { ...base, state: "thinking", evidence: "回合开始" };
    if (kind === "task_complete") return { ...base, state: "done", evidence: "回合完成" };
    if (kind === "turn_aborted") return { ...base, state: "paused", evidence: "回合被中断" };
    if (kind === "error") return { ...base, state: "error", evidence: errorEvidence(payload) };
    return base;
  }

  if (type === "turn_context") {
    // 回合上下文只用于刷新"还活着"，本身不改变状态。
    return base;
  }

  return base;
}

function toolEvidence(payload: Record<string, unknown>): string {
  const name = text(payload.name, 40);
  if (name) return `工具 ${name}`;
  const call = text(payload.call_id, 24);
  return call ? `工具调用 ${call}` : "工具调用";
}

function errorEvidence(payload: Record<string, unknown>): string {
  const message = text(payload.message, 120) ?? text(payload.error, 120);
  return message ? `出错：${message}` : "出错";
}

/** 从 `rollout-<时间>-<uuid>.jsonl` 里取会话 id；取不到返回 undefined。 */
export function sessionIdFromFile(file: string): string | undefined {
  const base = file.replace(/\\/g, "/").split("/").pop() ?? file;
  const match = base.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i,
  );
  return match ? match[1] : undefined;
}
