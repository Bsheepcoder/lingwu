import type { PersonaProfile } from "./persona";

/**
 * 主动裁决的纯规则。
 *
 * 外部输入只描述此刻发生什么；动机由性格数值计算，模型不能提交“自信度”
 * 来替代这里的判断。权限、静默和有效性是硬条件，未通过时不计算分数。
 */

export const INITIATIVE_POLICY_VERSION = 1;
export const INITIATIVE_THRESHOLD = 0.35;

export type InitiativeKind = "observe" | "connect" | "play";

export type DecisionBlocker =
  | "paused"
  | "silent"
  | "interacting"
  | "ignored"
  | "cooldown"
  | "unauthorized"
  | "unavailable"
  | "stale";

const BLOCKER_PRIORITY: readonly DecisionBlocker[] = [
  "paused",
  "silent",
  "interacting",
  "ignored",
  "cooldown",
  "unauthorized",
  "unavailable",
  "stale",
];

/** 由确定性机会构造，不从模型返回的 confidence 字段读取。 */
export interface InitiativeSituation {
  relevance: number;
  interruption: number;
  /** 本次会话内拒绝或忽略留下的阻力，不进入长期记忆。 */
  resistance: number;
}

export interface InitiativeDecision {
  decision: "act" | "no_action";
  policyVersion: number;
  reason: "accepted" | "below_threshold" | DecisionBlocker;
  score: number;
  threshold: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function motivation(kind: InitiativeKind, persona: PersonaProfile): number {
  const { approach, curiosity, spontaneity } = persona.traits;
  switch (kind) {
    case "observe":
      return curiosity * 0.65 + approach * 0.35;
    case "connect":
      return approach * 0.7 + spontaneity * 0.3;
    case "play":
      return spontaneity * 0.65 + curiosity * 0.35;
  }
}

export function firstDecisionBlocker(
  blockers: readonly DecisionBlocker[],
): DecisionBlocker | undefined {
  return BLOCKER_PRIORITY.find((blocker) => blockers.includes(blocker));
}

export function evaluateInitiative(
  kind: InitiativeKind,
  persona: PersonaProfile,
  situation: InitiativeSituation,
  blockers: readonly DecisionBlocker[] = [],
): InitiativeDecision {
  const threshold = INITIATIVE_THRESHOLD;
  const blocker = firstDecisionBlocker(blockers);
  if (blocker) {
    return {
      decision: "no_action",
      policyVersion: INITIATIVE_POLICY_VERSION,
      reason: blocker,
      score: 0,
      threshold,
    };
  }

  const relevance = clamp01(situation.relevance);
  const interruption = clamp01(situation.interruption);
  const resistance = clamp01(situation.resistance);
  const restraint = interruption * persona.traits.consideration * 0.45;
  const score = Math.max(
    0,
    Math.min(
      1,
      relevance * motivation(kind, persona) * (1 - resistance * 0.5) - restraint,
    ),
  );
  const accepted = score >= threshold;
  return {
    decision: accepted ? "act" : "no_action",
    policyVersion: INITIATIVE_POLICY_VERSION,
    reason: accepted ? "accepted" : "below_threshold",
    score,
    threshold,
  };
}
