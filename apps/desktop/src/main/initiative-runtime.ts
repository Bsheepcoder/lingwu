/**
 * 主动决策的假实现运行时。
 *
 * 阶段三先用它把“机会 + 固定假方案 → 裁决 → 一次性授权 → 协调器”接通，
 * 不接真实模型或截图。阶段四只需把 offer 的 proposal 来源换成模型适配器。
 */

import {
  ACTION_CATALOG_VERSION,
  BUILTIN_ACTIONS,
  INITIATIVE_POLICY_VERSION,
  INITIATIVE_THRESHOLD,
  InitiativeSession,
  adjudicateProposal,
  buildDecisionIdentity,
  consumeAuthorization,
  decisionStillCurrent,
  firstDecisionBlocker,
  personaSignature,
  type Decision,
  type DecisionBlocker,
  type FactRef,
  type OneTimeAuthorization,
  type Opportunity,
  type PersonaProfile,
  type RegisteredAction,
} from "@desktop-pet/core";

import type { InitiativePresence, PresenceCoordinator, PresenceResult } from "./presence-coordinator";

export interface InitiativeActor {
  characterId: string;
  personaId: string;
  persona: PersonaProfile;
  identity?: {
    name?: string;
    title?: string;
    description?: string;
    style?: string;
  };
}

export interface InitiativeRuntimeDeps {
  session: InitiativeSession;
  presence: Pick<PresenceCoordinator, "presentInitiative">;
  now?: () => number;
  getActor: () => InitiativeActor | undefined;
  getFacts: () => readonly FactRef[];
  getAuthorization?: (id: string | undefined) => OneTimeAuthorization | undefined;
  saveAuthorization?: (authorization: OneTimeAuthorization) => void;
  registry?: readonly RegisteredAction[];
  getAvailableActions?: () => readonly string[];
  /** 非气泡动作在阶段三只记一笔假执行，不产生真实外部副作用。 */
  onFakeAction?: (
    actionId: string,
    params: Readonly<Record<string, string>>,
    decision: Decision,
  ) => void;
  cooldownMs?: number;
  bubbleDurationMs?: number;
}

export interface ApplyResult {
  ok: boolean;
  reason?: string;
  presentation?: PresenceResult;
}

export class InitiativeRuntime {
  private readonly now: () => number;
  private readonly registry: readonly RegisteredAction[];
  private readonly cooldownMs: number;
  private readonly bubbleDurationMs: number;

  constructor(private readonly deps: InitiativeRuntimeDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.registry = deps.registry ?? BUILTIN_ACTIONS;
    this.cooldownMs = deps.cooldownMs ?? 30_000;
    this.bubbleDurationMs = deps.bubbleDurationMs ?? 3600;
  }

  /** 假模型入口：只生成裁决，不执行、不消耗授权、不显示气泡。 */
  offer(
    opportunity: Opportunity,
    proposal: unknown,
    extraBlockers: readonly DecisionBlocker[] = [],
  ): Decision {
    const now = this.now();
    const actor = this.deps.getActor();
    if (!actor) {
      return {
        schema: 1,
        id: `${opportunity.id}:${now}`,
        opportunityId: opportunity.id,
        opportunityKey: opportunity.key,
        decision: "no_action",
        reason: "stale",
        policyVersion: INITIATIVE_POLICY_VERSION,
        score: 0,
        threshold: INITIATIVE_THRESHOLD,
        identity: {
          characterId: "",
          personaId: "",
          personaSignature: "",
          facts: [...opportunity.facts]
            .map((fact) => ({ ...fact }))
            .sort((a, b) => a.id.localeCompare(b.id)),
          sessionEpoch: this.deps.session.snapshot(now).epoch,
          actionCatalogVersion: ACTION_CATALOG_VERSION,
        },
        createdAt: now,
        expiresAt: opportunity.expiresAt,
      };
    }
    this.deps.session.bind(
      {
        characterId: actor.characterId,
        personaId: actor.personaId,
        personaSignature: personaSignature(actor.persona),
      },
      now,
    );
    const authorization = opportunity.authorizationId
      ? this.deps.getAuthorization?.(opportunity.authorizationId)
      : undefined;
    return adjudicateProposal({
      now,
      characterId: actor.characterId,
      personaId: actor.personaId,
      persona: actor.persona,
      opportunity,
      proposal,
      registry: this.registry,
      facts: this.deps.getFacts(),
      session: this.deps.session,
      ...(authorization ? { authorization } : {}),
      ...(this.deps.getAvailableActions
        ? { availableActions: this.deps.getAvailableActions() }
        : {}),
      ...(extraBlockers.length ? { extraBlockers } : {}),
    });
  }

  /** 不行动/失败后也进入本次会话冷却，避免同一机会被反复请求。 */
  noteNoAction(key: string): void {
    this.deps.session.markCooldown(key, this.cooldownMs, this.now());
  }

  /**
   * 执行前再次核对身份、会话与能力；通过后原子消耗一次性授权并把内置假动作
   * 送到唯一表现协调器。任何不匹配都直接丢弃，不重试、不迟到补播。
   */
  apply(decision: Decision): ApplyResult {
    if (decision.decision !== "act" || !decision.actionId) {
      return { ok: false, reason: decision.reason };
    }
    const now = this.now();
    const actor = this.deps.getActor();
    if (!actor) return { ok: false, reason: "stale" };
    const action = this.registry.find((item) => item.id === decision.actionId);
    if (!action) return { ok: false, reason: "unknown_action" };
    const available = this.deps.getAvailableActions?.();
    if (available && !available.includes(action.id)) {
      return { ok: false, reason: "unavailable" };
    }

    const sessionBlockers = this.deps.session.blockersFor(decision.opportunityKey, now);
    if (sessionBlockers.length > 0) {
      return { ok: false, reason: firstDecisionBlocker(sessionBlockers) ?? sessionBlockers[0] };
    }

    const authorization = decision.identity.authorization
      ? this.deps.getAuthorization?.(decision.identity.authorization.id)
      : undefined;
    const identity = buildDecisionIdentity({
      characterId: actor.characterId,
      personaId: actor.personaId,
      persona: actor.persona,
      facts: this.deps.getFacts(),
      ...(authorization ? { authorization } : {}),
      sessionEpoch: this.deps.session.snapshot(now).epoch,
      actionCatalogVersion: decision.identity.actionCatalogVersion,
    });
    if (
      !decisionStillCurrent(decision, {
        identity,
        ...(authorization ? { authorization } : {}),
        now,
      })
    ) {
      return { ok: false, reason: "stale" };
    }

    if (action.requiresAuthorization) {
      const authRef = decision.identity.authorization;
      const consumed = consumeAuthorization(
        authorization,
        {
          id: authRef?.id ?? "",
          characterId: actor.characterId,
          actionId: action.id,
          ...(authRef ? { revision: authRef.revision } : {}),
        },
        now,
      );
      if (!consumed.ok) return { ok: false, reason: "unauthorized" };
      this.deps.saveAuthorization?.(consumed.authorization);
    }

    this.deps.session.markCooldown(decision.opportunityKey, this.cooldownMs, now);

    if (action.id === "bubble.say") {
      const text = decision.params?.text ?? "";
      const presentation = this.deps.presence.presentInitiative({
        id: decision.id,
        title: text,
        tone: "accent",
        durationMs: this.bubbleDurationMs,
      });
      return presentation === "shown"
        ? { ok: true, presentation }
        : { ok: false, reason: presentation, presentation };
    }

    this.deps.onFakeAction?.(action.id, decision.params ?? {}, decision);
    return { ok: true };
  }
}

export type { InitiativePresence };
