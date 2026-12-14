/**
 * DeepSeek Harness 的「projcache 快照 → 统一状态」纯推导。
 *
 * dsh 会把每个会话的实时投影写到 `~/.dsh/storages/session_projcache/sessions/<id>.json`，
 * 里面是明文、带 `seq` 的结构化字段。这份映射来自真实会话实测：
 *   - `pendingCalls` 非空 → 有工具在执行 → working
 *   - `openStep`   非空 → 模型解码中 → thinking
 *   - `userQuestions.active` 非空 → 等你回答 → waiting
 *   - 回合结束 / 无任务 → idle
 * 审批等待暂时无法与"慢工具"区分，按 working 处理（后续可用事件流/钩子补充）。
 *
 * 纯函数、无 IO，便于用真实快照做单测。
 */

import type { AgentConfidence, UnifiedState } from "@desktop-pet/core";

interface Row {
  ver?: number;
  seq?: number;
  val?: Record<string, unknown>;
}

export interface HarnessRows {
  turnBoundary?: Row;
  sessionStats?: Row;
  userQuestions?: Row;
  permissions?: Row;
  goal?: Row;
  [key: string]: Row | undefined;
}

export interface HarnessDerivation {
  state: UnifiedState;
  confidence: AgentConfidence;
  evidence: string;
  pending: number;
  openStep: boolean;
  turnOpen: boolean;
  turns: number;
  seq?: number;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

export function deriveHarnessState(rows: HarnessRows | undefined): HarnessDerivation {
  const r = rows ?? {};
  const turnVal = obj(r.turnBoundary?.val);
  const stats = obj(r.sessionStats?.val);

  const openTurnStartSeq = turnVal.openTurnStartSeq ?? null;
  const turns = Number(stats.turns) || 0;
  const pendingCalls = obj(stats.pendingCalls);
  const pending = Object.keys(pendingCalls).length;
  const openStepVal = stats.openStep;
  const openStep = Boolean(openStepVal);

  const activeQuestions = Array.isArray(obj(obj(r.userQuestions?.val).questions).active)
    ? (obj(obj(r.userQuestions?.val).questions).active as unknown[]).length
    : 0;
  const failure = obj(r.goal?.val).failure;
  const seq = typeof r.turnBoundary?.seq === "number" ? r.turnBoundary.seq : undefined;

  let state: UnifiedState;
  let evidence: string;
  if (failure) {
    state = "error";
    evidence = "goal failure";
  } else if (activeQuestions > 0) {
    state = "waiting";
    evidence = `问题 x${activeQuestions}`;
  } else if (pending > 0) {
    state = "working";
    evidence = `工具 x${pending}`;
  } else if (openStep) {
    state = "thinking";
    const step = Number(obj(openStepVal).step);
    evidence = Number.isFinite(step) ? `step ${step}` : "解码中";
  } else if (openTurnStartSeq != null) {
    state = "thinking";
    evidence = "回合进行中";
  } else {
    state = "idle";
    evidence = "回合结束/待机";
  }

  return {
    state,
    confidence: "observed",
    evidence,
    pending,
    openStep,
    turnOpen: openTurnStartSeq != null,
    turns,
    ...(seq !== undefined ? { seq } : {}),
  };
}
