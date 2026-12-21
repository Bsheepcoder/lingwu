import {
  BUILTIN_ACTIONS,
  InitiativeSession,
  authorizationProblem,
  buildModelPromptContext,
  factsStillCurrent,
  personaSignature,
  type Decision,
  type FactRef,
  type ModelFact,
  type ModelPromptContext,
  type OneTimeAuthorization,
  type Opportunity,
  type RegisteredAction,
} from "@desktop-pet/core";

import type { InitiativeFakeResult, InitiativeProposalResult } from "../shared/ipc";
import type { ObservationSummaryContext } from "../shared/model";
import { InitiativeRuntime, type InitiativeActor } from "./initiative-runtime";
import { MAX_MODEL_IMAGE_BYTES } from "./model-target";
import type { PresenceCoordinator } from "./presence-coordinator";
import { INITIATIVE_CONSTRAINTS, type ProposalSource } from "./proposal-source";
import type { AuthorizedWindowObserver, WindowObservation } from "./window-observer";
import { isScreenTarget } from "./window-sources";

export interface ObservationSummarizer {
  summarizeImage(
    image: { mimeType: "image/png" | "image/jpeg" | "image/webp"; dataBase64: string },
    signal?: AbortSignal,
    isCurrent?: () => boolean,
    context?: ObservationSummaryContext,
  ): Promise<{ ok: true; text: string } | { ok: false; code: string; message: string }>;
}

export type InitiativeLifecycleEvent =
  | {
      kind: "opportunity";
      key: string;
      factCount: number;
      authorizationId?: string;
    }
  | {
      kind: "decision";
      round: 1 | 2;
      decision: Decision["decision"];
      reason: string;
      actionId?: string;
      score: number;
      threshold: number;
    }
  | {
      kind: "observe";
      status: "running" | "success" | "failed";
      actorId?: string;
      authorizationId?: string;
      target?: string;
      summary?: string;
      reason?: string;
      observedAt?: number;
      expiresAt?: number;
      bytes?: number;
    }
  | {
      kind: "action";
      ok: boolean;
      actionId?: string;
      text?: string;
      reason?: string;
    };

export interface InitiativeServiceDeps {
  presence: Pick<PresenceCoordinator, "presentInitiative">;
  getActor: () => InitiativeActor | undefined;
  getFacts?: () => readonly FactRef[];
  getModelFacts?: () => readonly ModelFact[];
  getBlocker?: () => string | undefined;
  getConstraints?: () => readonly string[];
  proposalSource?: ProposalSource;
  getAuthorization?: (id: string | undefined) => OneTimeAuthorization | undefined;
  getAvailableAuthorization?: () => OneTimeAuthorization | undefined;
  observer?: Pick<AuthorizedWindowObserver, "observe">;
  summarizer?: ObservationSummarizer;
  canObserve?: () => boolean;
  now?: () => number;
  monotonicNow?: () => number;
  timeoutMs?: number;
  onObservation?: (observation: WindowObservation & { actorId: string }, receipt: OneTimeAuthorization) => void;
  onLifecycle?: (event: InitiativeLifecycleEvent) => void;
}

const DEFAULT_TEXT = "回来啦，先歇一会儿";
const MAX_TEXT_CHARS = 60;
const MAX_OBSERVATION_SUMMARY_CHARS = 240;
const FAKE_KEY = "fake:return";
const RETURN_KEY = "return:desk";
const TIMED_KEY = "timer:observe";
const MAX_CALLS_PER_MINUTE = 6;
const BUBBLE_MS = 3_600;
const SPEAK = BUILTIN_ACTIONS.filter((action) => action.id === "bubble.say");
const OBSERVE_OR_SPEAK = BUILTIN_ACTIONS.filter(
  (action) => action.id === "window.observe" || action.id === "bubble.say",
);

interface RunResult {
  ok: boolean;
  reason?: string;
  actionId?: string;
  summary?: string;
}

type ProposalResult =
  | { ok: true; decision: Decision; context: ModelPromptContext }
  | { ok: false; code: string; message: string; context?: ModelPromptContext };

interface RunScope {
  actor: InitiativeActor;
  policyEpoch: number;
  sessionEpoch: number;
  opportunity: Opportunity;
  facts: readonly ModelFact[];
  controller: AbortController;
  deadline: number;
  grant?: OneTimeAuthorization;
  observation?: { receipt: OneTimeAuthorization; expiresAt: number };
}

function matchesActor(expected: InitiativeActor, current: InitiativeActor | undefined): boolean {
  return !!current && current.characterId === expected.characterId &&
    current.personaId === expected.personaId &&
    personaSignature(current.persona) === personaSignature(expected.persona) &&
    current.identity?.name === expected.identity?.name && current.identity?.title === expected.identity?.title &&
    current.identity?.description === expected.identity?.description && current.identity?.style === expected.identity?.style;
}

function references(facts: readonly ModelFact[]): FactRef[] {
  return facts.map(({ id, revision, expiresAt }) => ({ id, revision, expiresAt }));
}

export class InitiativeService {
  private readonly session: InitiativeSession;
  private readonly runtime: InitiativeRuntime;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly timeoutMs: number;
  private policyEpoch = 0;
  private sequence = 0;
  private pending?: RunScope;
  private lastExpression?: { id: string; key: string; expiresAt: number };
  private calls: number[] = [];

  constructor(private readonly deps: InitiativeServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.monotonicNow = deps.monotonicNow ?? deps.now ?? (() => performance.now());
    this.timeoutMs = deps.timeoutMs ?? 90_000;
    this.session = new InitiativeSession({ now: this.monotonicNow });
    this.runtime = new InitiativeRuntime({
      session: this.session,
      presence: deps.presence,
      now: this.now,
      monotonicNow: this.monotonicNow,
      getActor: deps.getActor,
      getFacts: () => this.currentFacts(),
      getAuthorization: deps.getAuthorization,
      cooldownMs: 30_000,
      bubbleDurationMs: BUBBLE_MS,
    });
  }

  private currentFacts(): readonly FactRef[] {
    return this.deps.getFacts?.() ?? this.deps.getModelFacts?.() ?? [];
  }

  private emitLifecycle(event: InitiativeLifecycleEvent): void {
    try {
      this.deps.onLifecycle?.(event);
    } catch {}
  }

  private recordDecision(decision: Decision, round: 1 | 2): void {
    this.emitLifecycle({
      kind: "decision",
      round,
      decision: decision.decision,
      reason: decision.reason,
      actionId: decision.actionId,
      score: decision.score,
      threshold: decision.threshold,
    });
  }

  private bindActor(): InitiativeActor | undefined {
    const actor = this.deps.getActor();
    if (!actor) return undefined;
    if (this.session.bind({
      characterId: actor.characterId,
      personaId: actor.personaId,
      personaSignature: personaSignature(actor.persona),
    })) this.lastExpression = undefined;
    return structuredClone(actor);
  }

  cancelPending(): void {
    this.policyEpoch += 1;
    const previous = this.pending;
    this.pending = undefined;
    previous?.controller.abort("cancelled");
  }

  invalidate(_actorKey?: string): void {
    this.cancelPending();
    this.session.reset();
    this.lastExpression = undefined;
  }

  setPaused(paused: boolean): void {
    this.bindActor();
    this.session.setPaused(paused);
    if (paused) this.cancelPending();
  }

  isPaused(): boolean {
    return this.session.snapshot().paused;
  }

  ignoreCurrent(expressionId?: string): boolean {
    const now = this.monotonicNow();
    if (!this.bindActor()) return false;
    const shown = this.lastExpression;
    if (shown && now < shown.expiresAt && (!expressionId || expressionId === shown.id)) {
      this.session.markIgnored(shown.key, now);
      this.lastExpression = undefined;
      return true;
    }
    if (expressionId || !this.pending || !matchesActor(this.pending.actor, this.deps.getActor())) return false;
    this.session.markIgnored(this.pending.opportunity.key, now);
    this.cancelPending();
    return true;
  }

  ignoreReturn(): void {
    this.bindActor();
    this.session.markIgnored(RETURN_KEY);
    if (this.pending?.opportunity.key === RETURN_KEY) this.cancelPending();
  }

  private grantFor(actor: InitiativeActor): OneTimeAuthorization | undefined {
    if (!this.deps.observer || !this.deps.summarizer || !this.deps.canObserve?.()) return undefined;
    const grant = this.deps.getAvailableAuthorization?.();
    if (!grant || grant.usage !== "standing" || !grant.allowProactive || !grant.modelTarget) return undefined;
    if (authorizationProblem(grant, {
      id: grant.id,
      characterId: actor.characterId,
      actionId: "window.observe",
    }, this.now())) return undefined;
    const stored = this.deps.getAuthorization?.(grant.id);
    if (stored?.revision !== grant.revision || stored.status !== "available" || stored.target !== grant.target) return undefined;
    return { ...grant };
  }

  private matchingGrant(actor: InitiativeActor, expected: OneTimeAuthorization): boolean {
    const current = this.grantFor(actor);
    return current?.id === expected.id && current.revision === expected.revision &&
      current.target === expected.target && current.modelTarget === expected.modelTarget &&
      this.now() < expected.expiresAt;
  }

  private isCurrent(scope: RunScope): boolean {
    const now = this.now();
    return this.pending === scope && !scope.controller.signal.aborted &&
      scope.policyEpoch === this.policyEpoch && this.monotonicNow() < scope.deadline &&
      now >= scope.opportunity.createdAt && now < scope.opportunity.expiresAt &&
      this.session.snapshot().epoch === scope.sessionEpoch && !this.deps.getBlocker?.() &&
      this.session.blockersFor(scope.opportunity.key).length === 0 &&
      matchesActor(scope.actor, this.deps.getActor()) &&
      factsStillCurrent(scope.opportunity.facts, this.currentFacts(), now) &&
      (!scope.observation || (now < scope.observation.expiresAt && this.matchingGrant(scope.actor, scope.observation.receipt)));
  }

  private remainingCalls(): number {
    const now = this.monotonicNow();
    this.calls = this.calls.filter((at) => now - at < 60_000);
    return MAX_CALLS_PER_MINUTE - this.calls.length;
  }

  private async request(
    actor: InitiativeActor,
    opportunity: Opportunity,
    facts: readonly ModelFact[],
    actions: readonly RegisteredAction[],
    situation: string,
    source: ProposalSource | undefined,
    signal: AbortSignal | undefined,
    isCurrent: () => boolean,
  ): Promise<ProposalResult> {
    if (!source) return { ok: false, code: "unavailable", message: "没有可用的方案来源" };
    const context = buildModelPromptContext({
      persona: actor.persona,
      identity: actor.identity,
      now: this.now(),
      situation,
      facts,
      actions,
      constraints: this.deps.getConstraints?.() ?? INITIATIVE_CONSTRAINTS,
    });
    const stale = { ok: false, code: "stale", message: "本次机会已失效" } as const;
    if (!isCurrent()) return stale;
    const proposed = await source.propose(context, signal, isCurrent);
    if (!isCurrent()) return stale;
    if (!proposed.ok) return { ...proposed, context };
    const decision = this.runtime.offer(opportunity, proposed.proposal, [], context.actionIds);
    return { ok: true, decision, context };
  }

  async propose(
    opportunity: Opportunity,
    source: ProposalSource | undefined = this.deps.proposalSource,
    signal?: AbortSignal,
    options: { actions?: readonly RegisteredAction[]; situation?: string } = {},
  ): Promise<ProposalResult> {
    const actor = this.bindActor();
    if (!actor) return { ok: false, code: "stale", message: "没有当前角色实例" };
    const policyEpoch = this.policyEpoch;
    const grant = opportunity.authorizationId ? this.grantFor(actor) : undefined;
    const available = grant && grant.id === opportunity.authorizationId ? OBSERVE_OR_SPEAK : SPEAK;
    const actions = available.filter((action) => !options.actions || options.actions.some((item) => item.id === action.id));
    return this.request(actor, opportunity, this.deps.getModelFacts?.() ?? [], actions,
      options.situation ?? opportunity.key, source, signal,
      () => !signal?.aborted && policyEpoch === this.policyEpoch && matchesActor(actor, this.deps.getActor()) &&
        this.now() < opportunity.expiresAt && (!grant || this.matchingGrant(actor, grant)));
  }

  private opportunity(
    actor: InitiativeActor,
    key: string,
    now: number,
    facts: readonly ModelFact[],
    grant?: OneTimeAuthorization,
  ): Opportunity {
    const returned = facts.find((fact) => fact.id === "system.returned");
    const relevance = key === TIMED_KEY ? (grant ? 0.8 : 0.5) :
      returned ? (returned.expiresAt - now) / Math.max(1, returned.expiresAt - returned.observedAt) : 0.85;
    return {
      id: `opportunity:${++this.sequence}:${now}`,
      key,
      characterId: actor.characterId,
      personaId: actor.personaId,
      kind: key === TIMED_KEY ? "observe" : "connect",
      facts: facts.length ? references(facts) : (this.deps.getFacts?.() ?? []).map((fact) => ({ ...fact })),
      authorizationId: grant?.id,
      situation: { relevance, interruption: 0, resistance: 0 },
      createdAt: now,
      expiresAt: now + this.timeoutMs,
    };
  }

  runReturn(): Promise<RunResult> {
    return this.run(RETURN_KEY);
  }

  runTimed(): Promise<RunResult> {
    return this.run(TIMED_KEY);
  }

  private async run(key: string): Promise<RunResult> {
    if (this.pending) return { ok: false, reason: "busy" };
    const now = this.now();
    const actor = this.bindActor();
    if (!actor) return { ok: false, reason: "stale" };
    const blocker = this.session.blockersFor(key)[0] ?? this.deps.getBlocker?.();
    if (blocker) return { ok: false, reason: blocker };
    const remaining = this.remainingCalls();
    if (!remaining) return { ok: false, reason: "budget" };
    const facts = (this.deps.getModelFacts?.() ?? []).filter((fact) => fact.expiresAt > now).map((fact) => ({ ...fact }));
    const grant = remaining >= 3 ? this.grantFor(actor) : undefined;
    if (key === TIMED_KEY && !grant && !facts.some((fact) => fact.id === "system.idle")) {
      return { ok: false, reason: "no_opportunity" };
    }
    const controller = new AbortController();
    const scope: RunScope = {
      actor,
      policyEpoch: this.policyEpoch,
      sessionEpoch: this.session.snapshot().epoch,
      opportunity: this.opportunity(actor, key, now, facts, grant),
      facts,
      controller,
      deadline: this.monotonicNow() + this.timeoutMs,
      grant,
    };
    this.pending = scope;
    const timeout = setTimeout(() => controller.abort("timeout"), this.timeoutMs);
    const cancelled = new Promise<RunResult>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve({ ok: false, reason: controller.signal.reason }), { once: true });
    });
    try {
      return await Promise.race([this.execute(scope), cancelled]);
    } catch {
      return { ok: false, reason: "unavailable" };
    } finally {
      clearTimeout(timeout);
      if (this.pending === scope) {
        this.pending = undefined;
        if (this.session.snapshot().epoch === scope.sessionEpoch && !this.session.blockersFor(key).length) {
          this.runtime.markCooldown(key);
        }
      }
    }
  }

  private async execute(scope: RunScope): Promise<RunResult> {
    const { opportunity, facts, actor, grant, controller } = scope;
    this.emitLifecycle({ kind: "opportunity", key: opportunity.key, factCount: facts.length, authorizationId: grant?.id });
    const timed = opportunity.key === TIMED_KEY;
    const situation = timed
      ? grant
        ? "到了定时主动查看屏幕的时间：本轮可查看唯一已授权目标，请优先选择 window.observe 取得当前画面。"
        : "到了定时机会，但当前没有可用的主动观察授权；请根据系统事实决定是否用 bubble.say，或选择 no_action。"
      : "用户刚回到桌面";
    let summary: string | undefined;
    for (const round of [1, 2] as const) {
      const mayObserve = round === 1 && grant;
      const actions = mayObserve ? OBSERVE_OR_SPEAK : SPEAK;
      const valid = () => this.isCurrent(scope) && (!mayObserve || this.matchingGrant(actor, grant));
      if (!valid()) return { ok: false, reason: "stale" };
      this.calls.push(this.monotonicNow());
      const proposed = await this.request(actor, round === 1 ? opportunity : { ...opportunity, authorizationId: undefined },
        facts, actions,
        summary
          ? `${situation}。已授权的画面摘要：${summary}。本轮只能根据摘要决定是否使用 bubble.say，或选择 no_action。`
          : situation,
        this.deps.proposalSource, controller.signal, valid);
      if (!valid()) return { ok: false, reason: "stale" };
      if (!proposed.ok) return { ok: false, reason: proposed.code, summary };
      const { decision, context } = proposed;
      this.recordDecision(decision, round);
      if (!valid()) return { ok: false, reason: "stale" };
      if (decision.decision !== "act") {
        if (round === 1 && decision.reason === "unauthorized" && this.deps.canObserve?.() === false) {
          return { ok: false, reason: "vision_unavailable" };
        }
        return { ok: false, reason: decision.reason, summary };
      }
      if (decision.actionId === "bubble.say") {
        const result = this.runtime.apply(decision, context.actionIds);
        if (result.ok) {
          this.lastExpression = { id: `initiative:${decision.id}`, key: opportunity.key, expiresAt: this.monotonicNow() + BUBBLE_MS };
        }
        this.emitLifecycle({ kind: "action", ok: result.ok, actionId: decision.actionId, reason: result.reason });
        return { ok: result.ok, reason: result.reason, actionId: decision.actionId, summary };
      }
      if (decision.actionId !== "window.observe" || !mayObserve) return { ok: false, reason: "unavailable" };
      const checked = this.runtime.check(decision, context.actionIds);
      if (!checked.ok) return { ok: false, reason: checked.reason };
      const described = await this.observe(scope, decision, grant);
      if (!this.isCurrent(scope)) return { ok: false, reason: "stale" };
      if (!described.ok) return described;
      summary = described.text;
    }
    return { ok: false, reason: "unavailable" };
  }

  private async observe(scope: RunScope, decision: Decision, grant: OneTimeAuthorization): Promise<
    { ok: true; text: string } | { ok: false; reason: string }
  > {
    const { observer, summarizer } = this.deps;
    if (!observer || !summarizer) return { ok: false, reason: "observe_not_connected" };
    const actorId = scope.actor.characterId;
    const event = { kind: "observe", authorizationId: grant.id, actorId } as const;
    const valid = () => this.isCurrent(scope) && this.now() < decision.expiresAt;
    this.emitLifecycle({ ...event, status: "running" });
    if (!valid() || !this.matchingGrant(scope.actor, grant)) return { ok: false, reason: "stale" };
    const result = await observer.observe(decision, scope.controller.signal, valid);
    if (!valid()) return { ok: false, reason: "stale" };
    if (!result.ok) {
      this.emitLifecycle({ ...event, status: "failed", reason: result.reason });
      return result;
    }
    const { observation, receipt } = result;
    if (!receipt || receipt.id !== grant.id || receipt.revision !== grant.revision + 1 ||
        receipt.target !== grant.target || receipt.modelTarget !== grant.modelTarget ||
        observation.target !== grant.target) return { ok: false, reason: "stale" };
    scope.observation = { receipt: { ...receipt }, expiresAt: Math.min(observation.expiresAt, decision.expiresAt) };
    if (!valid()) return { ok: false, reason: "stale" };
    const image = observation.image;
    if (!image?.byteLength) return { ok: false, reason: "observe_empty" };
    if (image.byteLength > MAX_MODEL_IMAGE_BYTES) return { ok: false, reason: "too_large" };
    this.emitLifecycle({
      ...event,
      status: "success",
      target: observation.target,
      summary: observation.summary,
      observedAt: observation.observedAt,
      expiresAt: observation.expiresAt,
      bytes: image.byteLength,
    });
    if (!valid()) return { ok: false, reason: "stale" };
    this.deps.onObservation?.({ ...observation, actorId }, receipt);
    if (!valid()) return { ok: false, reason: "stale" };
    this.calls.push(this.monotonicNow());
    const description = await summarizer.summarizeImage(
      {
        mimeType: "image/png",
        dataBase64: Buffer.from(image).toString("base64"),
      },
      scope.controller.signal,
      valid,
      { scope: isScreenTarget(grant.target) ? "screen" : "window" },
    );
    if (!valid()) return { ok: false, reason: "stale" };
    if (!description.ok) return { ok: false, reason: description.code };
    const summary = normalizeObservationSummary(description.text);
    return summary ? { ok: true, text: summary } : { ok: false, reason: "observe_empty" };
  }

  fakeSay(text?: string): InitiativeFakeResult {
    const now = this.now();
    const actor = this.bindActor();
    if (!actor) return { ok: false, reason: "stale" };
    const decision = this.runtime.offer(this.opportunity(actor, FAKE_KEY, now, []), {
      schema: 1,
      action: "bubble.say",
      params: { text: normalizeText(text) },
    });
    this.recordDecision(decision, 1);
    const result = this.runtime.apply(decision, ["bubble.say"]);
    if (decision.decision === "act") {
      this.emitLifecycle({ kind: "action", ok: result.ok, actionId: decision.actionId, reason: result.reason });
    }
    return {
      ...result,
      reason: result.reason ?? decision.reason,
      score: decision.score,
      threshold: decision.threshold,
      actionId: decision.actionId,
    };
  }

  async fakePropose(): Promise<InitiativeProposalResult> {
    const actor = this.deps.getActor();
    if (!actor) return { ok: false, code: "stale", message: "没有当前角色实例" };
    const outcome = await this.propose(this.opportunity(actor, `${FAKE_KEY}:propose`, this.now(), []));
    if (!outcome.ok) return { ok: false, code: outcome.code, message: outcome.message };
    const { decision, context } = outcome;
    this.recordDecision(decision, 1);
    return {
      ok: true,
      decision: {
        decision: decision.decision,
        reason: decision.reason,
        actionId: decision.actionId,
        score: decision.score,
        threshold: decision.threshold,
      },
      factIds: context.factIds,
      actionIds: context.actionIds,
    };
  }
}

function normalizeText(text: string | undefined): string {
  const clean = (text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return DEFAULT_TEXT;
  const chars = [...clean];
  return chars.length > MAX_TEXT_CHARS ? `${chars.slice(0, MAX_TEXT_CHARS - 1).join("")}…` : clean;
}

function normalizeObservationSummary(text: string): string {
  const clean = text
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  const chars = [...clean];
  return chars.length > MAX_OBSERVATION_SUMMARY_CHARS
    ? `${chars.slice(0, MAX_OBSERVATION_SUMMARY_CHARS - 1).join("")}…`
    : clean;
}
