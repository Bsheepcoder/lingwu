import {
  ACTION_CATALOG_VERSION,
  BUILTIN_ACTIONS,
  INITIATIVE_POLICY_VERSION,
  INITIATIVE_THRESHOLD,
  InitiativeSession,
  adjudicateProposal,
  buildDecisionIdentity,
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
  monotonicNow?: () => number;
  getActor: () => InitiativeActor | undefined;
  getFacts: () => readonly FactRef[];
  getAuthorization?: (id: string | undefined) => OneTimeAuthorization | undefined;
  registry?: readonly RegisteredAction[];
  getAvailableActions?: () => readonly string[];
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
  private readonly monotonicNow: () => number;
  private readonly registry: readonly RegisteredAction[];
  private readonly cooldownMs: number;
  private readonly bubbleDurationMs: number;

  constructor(private readonly deps: InitiativeRuntimeDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.monotonicNow = deps.monotonicNow ?? this.now;
    this.registry = deps.registry ?? BUILTIN_ACTIONS;
    this.cooldownMs = deps.cooldownMs ?? 30_000;
    this.bubbleDurationMs = deps.bubbleDurationMs ?? 3600;
  }

  offer(
    opportunity: Opportunity,
    proposal: unknown,
    extraBlockers: readonly DecisionBlocker[] = [],
    candidates?: readonly string[],
  ): Decision {
    const now = this.now();
    const sessionNow = this.monotonicNow();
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
          sessionEpoch: this.deps.session.snapshot(sessionNow).epoch,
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
      sessionNow,
    );
    const authorization = opportunity.authorizationId
      ? this.deps.getAuthorization?.(opportunity.authorizationId)
      : undefined;
    const available = this.deps.getAvailableActions?.();
    return adjudicateProposal({
      now,
      sessionNow,
      characterId: actor.characterId,
      personaId: actor.personaId,
      persona: actor.persona,
      opportunity,
      proposal,
      registry: this.registry,
      facts: this.deps.getFacts(),
      session: this.deps.session,
      ...(authorization ? { authorization } : {}),
      availableActions: available && candidates
        ? available.filter((id) => candidates.includes(id))
        : candidates ?? available,
      ...(extraBlockers.length ? { extraBlockers } : {}),
    });
  }

  /** 不行动/失败后也进入本次会话冷却，避免同一机会被反复请求。 */
  markCooldown(key: string): void {
    this.deps.session.markCooldown(key, this.cooldownMs, this.monotonicNow());
  }

  check(decision: Decision, candidates?: readonly string[]): ApplyResult {
    if (decision.decision !== "act" || !decision.actionId) {
      return { ok: false, reason: decision.reason };
    }
    const now = this.now();
    const sessionNow = this.monotonicNow();
    const actor = this.deps.getActor();
    if (!actor) return { ok: false, reason: "stale" };
    const action = this.registry.find((item) => item.id === decision.actionId);
    if (!action) return { ok: false, reason: "unknown_action" };
    const available = this.deps.getAvailableActions?.();
    if ((available && !available.includes(action.id)) || (candidates && !candidates.includes(action.id))) {
      return { ok: false, reason: "unavailable" };
    }

    const sessionBlockers = this.deps.session.blockersFor(decision.opportunityKey, sessionNow);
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
      sessionEpoch: this.deps.session.snapshot(sessionNow).epoch,
      actionCatalogVersion: ACTION_CATALOG_VERSION,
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

    return { ok: true };
  }

  apply(decision: Decision, candidates?: readonly string[]): ApplyResult {
    const allowed = this.check(decision, candidates);
    if (!allowed.ok) return allowed;
    if (decision.actionId !== "bubble.say") return { ok: false, reason: "unavailable" };
    this.markCooldown(decision.opportunityKey);
    const presentation = this.deps.presence.presentInitiative({
      id: decision.id,
      title: decision.params?.text ?? "",
      tone: "accent",
      durationMs: this.bubbleDurationMs,
    });
    return presentation === "shown"
      ? { ok: true, presentation }
      : { ok: false, reason: presentation, presentation };
  }
}

export type { InitiativePresence };
