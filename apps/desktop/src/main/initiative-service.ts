/**
 * 主动链路的进程内接线。
 *
 * 这一层只做三件事：把当前角色实例翻译成裁决需要的身份、用固定假方案走完
 * “机会 → 裁决 → 一次性授权（如有）→ 唯一气泡协调器”的路径、把结果原样返回。
 * 它没有定时器，也不会在启动时自动触发；默认关闭，只由调试入口显式调用。
 *
 * 真模型、系统事实和窗口能力在后续阶段替换 deps，不改这里的顺序与边界。
 */

import {
  BUILTIN_ACTIONS,
  InitiativeSession,
  buildModelPromptContext,
  personaSignature,
  type Decision,
  type FactRef,
  type ModelFact,
  type ModelPromptContext,
  type OneTimeAuthorization,
  type Opportunity,
  type RegisteredAction,
} from "@desktop-pet/core";

import { InitiativeRuntime, type InitiativeActor } from "./initiative-runtime";
import type { PresenceCoordinator } from "./presence-coordinator";
import type { AuthorizedWindowObserver, WindowObservation } from "./window-observer";
import type { InitiativeFakeResult, InitiativeProposalResult } from "../shared/ipc";
import { INITIATIVE_CONSTRAINTS, type ProposalSource } from "./proposal-source";

export interface ObservationSummarizer {
  summarizeImage(
    image: { mimeType: "image/png" | "image/jpeg" | "image/webp"; dataBase64: string },
    signal?: AbortSignal,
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
  /** 只给模型看的带摘要事实；与裁决用的 FactRef 分开，避免把摘要塞进身份。 */
  getModelFacts?: () => readonly ModelFact[];
  getConstraints?: () => readonly string[];
  /** 默认方案来源；调试/测试也可以逐次传入覆盖。 */
  proposalSource?: ProposalSource;
  getAuthorization?: (id: string | undefined) => OneTimeAuthorization | undefined;
  saveAuthorization?: (authorization: OneTimeAuthorization) => void;
  now?: () => number;
  /** 非气泡动作在接入能力层之前只记一笔，不产生外部副作用。 */
  onFakeAction?: (actionId: string, params: Readonly<Record<string, string>>, decision: Decision) => void;
  /** 当前角色可用的观察授权。持续授权会在每次使用后保持可用；一次性授权用掉即失效。 */
  getAvailableAuthorization?: () => OneTimeAuthorization | undefined;
  /** 是否有持续授权：有它时窗口观察不需要一次性授权也能反复执行。 */
  hasStandingAuthorization?: () => boolean;
  observer?: Pick<AuthorizedWindowObserver, "observe">;
  summarizer?: ObservationSummarizer;
  /** 视觉能力门控：未通过时不消耗授权、不自动观察。 */
  canObserve?: () => boolean;
  onObservation?: (observation: WindowObservation & { actorId: string }) => void;
  /** 给概览页的短期生命周期记录；不参与裁决。 */
  onLifecycle?: (event: InitiativeLifecycleEvent) => void;
}

const DEFAULT_TEXT = "回来啦，先歇一会儿";
const MAX_TEXT_CHARS = 60; // 与 BUILTIN_ACTIONS 的 bubble.say maxLength 一致
const FAKE_KEY = "fake:return";
const RETURN_KEY = "return:desk";
/** 定时观察的机会 key：与“刚回来”分开，冷却/忽略互不影响。 */
const TIMED_KEY = "timer:observe";
const RETURN_ACTIONS: readonly RegisteredAction[] = BUILTIN_ACTIONS.filter(
  (action) => action.id === "window.observe" || action.id === "bubble.say",
);
const SECOND_ROUND_ACTIONS: readonly RegisteredAction[] = BUILTIN_ACTIONS.filter(
  (action) => action.id === "bubble.say",
);

/**
 * 只用于开发/自动化验证的固定假入口。
 * 正式链路会由确定性触发器创建机会，而不是调用这个方法。
 */
export class InitiativeService {
  private readonly session: InitiativeSession;
  private readonly runtime: InitiativeRuntime;
  private readonly now: () => number;

  constructor(private readonly deps: InitiativeServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.session = new InitiativeSession({ now: this.now });
    this.runtime = new InitiativeRuntime({
      session: this.session,
      presence: deps.presence,
      now: this.now,
      getActor: deps.getActor,
      getFacts: deps.getFacts ?? (() => []),
      ...(deps.getAuthorization ? { getAuthorization: deps.getAuthorization } : {}),
      ...(deps.saveAuthorization ? { saveAuthorization: deps.saveAuthorization } : {}),
      ...(deps.onFakeAction ? { onFakeAction: deps.onFakeAction } : {}),
      cooldownMs: 30_000,
      bubbleDurationMs: 3_600,
    });
  }

  private emitLifecycle(event: InitiativeLifecycleEvent): void {
    try {
      this.deps.onLifecycle?.(event);
    } catch {
      /* 观察回调不能影响主动链路 */
    }
  }

  /**
   * 用真实上下文向方案来源要一份方案，再交给裁决层。
   * 只做“取方案 + 裁决”，不执行、不消耗授权；执行由 `apply`/能力层负责。
   */
  async propose(
    opportunity: Opportunity,
    source: ProposalSource | undefined = this.deps.proposalSource,
    signal?: AbortSignal,
    options: { actions?: readonly RegisteredAction[]; situation?: string } = {},
  ): Promise<
    | { ok: true; decision: Decision; context: ModelPromptContext }
    | { ok: false; code: string; message: string; context?: ModelPromptContext }
  > {
    const actor = this.deps.getActor();
    if (!actor) return { ok: false, code: "stale", message: "没有当前角色实例" };
    if (!source) return { ok: false, code: "unavailable", message: "没有可用的方案来源" };

    const context = buildModelPromptContext({
      persona: actor.persona,
      ...(actor.identity ? { identity: actor.identity } : {}),
      now: this.now(),
      situation: options.situation ?? opportunity.key,
      facts: this.deps.getModelFacts?.() ?? [],
      actions: options.actions ?? BUILTIN_ACTIONS,
      constraints: this.deps.getConstraints?.() ?? INITIATIVE_CONSTRAINTS,
    });
    const proposed = await source.propose(context, signal);
    if (!proposed.ok) {
      return {
        ok: false,
        code: proposed.code,
        message: proposed.message,
        context,
      };
    }
    return { ok: true, decision: this.runtime.offer(opportunity, proposed.proposal), context };
  }

  /**
   * 固定情境：角色刚回到桌面，相关性高、没有打断成本。
   * 返回裁决与表现结果，方便调试入口与自动化断言；不保存任何长期状态。
   */
  fakeSay(text?: string): InitiativeFakeResult {
    const actor = this.deps.getActor();
    if (!actor) return { ok: false, reason: "stale" };

    const now = this.now();
    const decided = this.runtime.offer(this.fixedOpportunity(actor, FAKE_KEY, now), {
      schema: 1,
      action: "bubble.say",
      params: { text: normalizeText(text) },
    });
    this.emitLifecycle({
      kind: "decision",
      round: 1,
      decision: decided.decision,
      reason: decided.reason,
      ...(decided.actionId ? { actionId: decided.actionId } : {}),
      score: decided.score,
      threshold: decided.threshold,
    });

    const summary: InitiativeFakeResult = {
      ok: false,
      reason: decided.reason,
      score: decided.score,
      threshold: decided.threshold,
    };
    if (decided.decision !== "act" || !decided.actionId) return summary;

    const applied = this.runtime.apply(decided);
    this.emitLifecycle({
      kind: "action",
      ok: applied.ok,
      ...(decided.actionId ? { actionId: decided.actionId } : {}),
      ...(applied.reason ? { reason: applied.reason } : {}),
    });
    return {
      ...summary,
      ok: applied.ok,
      ...(applied.reason ? { reason: applied.reason } : {}),
      actionId: decided.actionId,
      ...(applied.presentation ? { presentation: applied.presentation } : {}),
    };
  }

  private bindActor(now: number): InitiativeActor | undefined {
    const actor = this.deps.getActor();
    if (!actor) return undefined;
    this.session.bind(
      {
        characterId: actor.characterId,
        personaId: actor.personaId,
        personaSignature: personaSignature(actor.persona),
      },
      now,
    );
    return actor;
  }

  /** 角色或绑定变化时清空主动会话，旧机会与冷却不会跨角色沿用。 */
  invalidate(_actorKey?: string): void {
    this.session.reset();
  }

  /** 暂停/恢复本次会话的主动性；不改写设置开关。 */
  setPaused(paused: boolean): void {
    const now = this.now();
    this.bindActor(now);
    this.session.setPaused(paused);
  }

  /** 忽略本次机会：只影响本次会话的忽略窗口，不形成记忆。 */
  ignoreReturn(): void {
    const now = this.now();
    this.bindActor(now);
    this.session.markIgnored(RETURN_KEY, now);
  }

  isPaused(): boolean {
    return this.session.snapshot(this.now()).paused;
  }

  /**
   * 确定性触发器入口：用“刚回来”机会向默认方案来源要方案并执行。
   * 观察分支走“校验 → 消耗 → 捕获 → 视觉摘要 → 第二轮方案”，失败不重试。
   */
  async runReturn(): Promise<{
    ok: boolean;
    reason?: string;
    actionId?: string;
    summary?: string;
  }> {
    const now = this.now();
    // 先绑定当前角色与性格：切换角色会开启新会话，旧角色的冷却与暂停不串过来。
    const actor = this.bindActor(now);
    if (!actor) return { ok: false, reason: "stale" };
    const blocked = this.session.blockersFor(RETURN_KEY, now);
    if (blocked.length > 0) {
      return { ok: false, reason: blocked[0] };
    }

    const authorization = this.deps.getAvailableAuthorization?.();
    const opportunity = this.fixedOpportunity(actor, RETURN_KEY, now, authorization?.id);
    this.emitLifecycle({
      kind: "opportunity",
      key: RETURN_KEY,
      factCount: this.deps.getFacts?.().length ?? 0,
      ...(authorization?.id ? { authorizationId: authorization.id } : {}),
    });
    const outcome = await this.propose(opportunity, undefined, undefined, {
      actions: RETURN_ACTIONS,
    });
    if (!outcome.ok) return { ok: false, reason: outcome.code };
    this.emitLifecycle({
      kind: "decision",
      round: 1,
      decision: outcome.decision.decision,
      reason: outcome.decision.reason,
      ...(outcome.decision.actionId ? { actionId: outcome.decision.actionId } : {}),
      score: outcome.decision.score,
      threshold: outcome.decision.threshold,
    });
    if (outcome.decision.decision !== "act" || !outcome.decision.actionId) {
      this.runtime.noteNoAction(RETURN_KEY);
      return { ok: false, reason: outcome.decision.reason };
    }

    if (outcome.decision.actionId !== "window.observe") {
      const applied = this.runtime.apply(outcome.decision);
      this.emitLifecycle({
        kind: "action",
        ok: applied.ok,
        ...(outcome.decision.actionId ? { actionId: outcome.decision.actionId } : {}),
        ...(applied.reason ? { reason: applied.reason } : {}),
      });
      return {
        ok: applied.ok,
        ...(applied.reason ? { reason: applied.reason } : {}),
        actionId: outcome.decision.actionId,
      };
    }

    if (!this.deps.observer || !this.deps.summarizer) {
      this.runtime.noteNoAction(RETURN_KEY);
      return { ok: false, reason: "observe_not_connected" };
    }
    if (this.deps.canObserve && !this.deps.canObserve()) {
      this.emitLifecycle({
        kind: "observe",
        status: "failed",
        reason: "vision_unavailable",
        ...(authorization?.id ? { authorizationId: authorization.id } : {}),
      });
      this.runtime.noteNoAction(RETURN_KEY);
      return { ok: false, reason: "vision_unavailable" };
    }

    this.emitLifecycle({
      kind: "observe",
      status: "running",
      ...(authorization?.id ? { authorizationId: authorization.id } : {}),
    });
    const observed = await this.deps.observer.observe(outcome.decision);
    if (!observed.ok) {
      this.emitLifecycle({
        kind: "observe",
        status: "failed",
        reason: observed.reason,
        ...(authorization?.id ? { authorizationId: authorization.id } : {}),
      });
      this.runtime.noteNoAction(RETURN_KEY);
      return { ok: false, reason: observed.reason };
    }
    const observationEvent: InitiativeLifecycleEvent = {
      kind: "observe",
      status: "success",
      actorId: actor.characterId,
      target: observed.observation.target,
      summary: observed.observation.summary,
      observedAt: observed.observation.observedAt,
      expiresAt: observed.observation.expiresAt,
      bytes: observed.observation.image?.byteLength ?? 0,
      ...(authorization?.id ? { authorizationId: authorization.id } : {}),
    };
    this.emitLifecycle(observationEvent);
    this.deps.onObservation?.({ ...observed.observation, actorId: actor.characterId });
    const image = observed.observation.image;
    if (!image || image.byteLength === 0) {
      this.emitLifecycle({
        kind: "observe",
        status: "failed",
        reason: "observe_empty",
        target: observed.observation.target,
        ...(authorization?.id ? { authorizationId: authorization.id } : {}),
      });
      this.runtime.noteNoAction(RETURN_KEY);
      return { ok: false, reason: "observe_empty" };
    }

    const described = await this.deps.summarizer.summarizeImage({
      mimeType: "image/png",
      dataBase64: Buffer.from(image).toString("base64"),
    });
    if (!described.ok) {
      this.runtime.noteNoAction(RETURN_KEY);
      return { ok: false, reason: described.code };
    }

    const secondOpportunity = this.fixedOpportunity(actor, RETURN_KEY, now);
    const second = await this.propose(secondOpportunity, undefined, undefined, {
      actions: SECOND_ROUND_ACTIONS,
      situation: `刚回到桌面，并观察了已授权的窗口。画面摘要：${described.text}`,
    });
    if (!second.ok) {
      this.runtime.noteNoAction(RETURN_KEY);
      return { ok: false, reason: second.code, summary: described.text };
    }
    this.emitLifecycle({
      kind: "decision",
      round: 2,
      decision: second.decision.decision,
      reason: second.decision.reason,
      ...(second.decision.actionId ? { actionId: second.decision.actionId } : {}),
      score: second.decision.score,
      threshold: second.decision.threshold,
    });
    if (second.decision.decision !== "act" || !second.decision.actionId) {
      this.runtime.noteNoAction(RETURN_KEY);
      return { ok: false, reason: second.decision.reason, summary: described.text };
    }
    const applied = this.runtime.apply(second.decision);
    this.emitLifecycle({
      kind: "action",
      ok: applied.ok,
      ...(second.decision.actionId ? { actionId: second.decision.actionId } : {}),
      ...(applied.reason ? { reason: applied.reason } : {}),
    });
    return {
      ok: applied.ok,
      ...(applied.reason ? { reason: applied.reason } : {}),
      actionId: second.decision.actionId,
      summary: described.text,
    };
  }

  /**
   * 定时主动观察入口：角色按设定间隔自己获取信息并用气泡说话。
   *
   * 与 `runReturn` 共用同一条链路（机会 → 裁决 → 持续授权 → 观察 → 视觉摘要
   * → 第二轮只允许 bubble.say），区别只在机会 key 与情境文案。
   */
  async runTimed(): Promise<{
    ok: boolean;
    reason?: string;
    actionId?: string;
    summary?: string;
  }> {
    const now = this.now();
    const actor = this.bindActor(now);
    if (!actor) return { ok: false, reason: "stale" };
    const blocked = this.session.blockersFor(TIMED_KEY, now);
    if (blocked.length > 0) return { ok: false, reason: blocked[0] };

    const authorization = this.deps.getAvailableAuthorization?.();
    const opportunity = this.fixedOpportunity(actor, TIMED_KEY, now, authorization?.id);
    this.emitLifecycle({
      kind: "opportunity",
      key: TIMED_KEY,
      factCount: this.deps.getFacts?.().length ?? 0,
      ...(authorization?.id ? { authorizationId: authorization.id } : {}),
    });
    const outcome = await this.propose(opportunity, undefined, undefined, {
      actions: RETURN_ACTIONS,
      situation: "到了定时观察的时间，可以看看眼前在忙什么",
    });
    if (!outcome.ok) return { ok: false, reason: outcome.code };
    this.emitLifecycle({
      kind: "decision",
      round: 1,
      decision: outcome.decision.decision,
      reason: outcome.decision.reason,
      ...(outcome.decision.actionId ? { actionId: outcome.decision.actionId } : {}),
      score: outcome.decision.score,
      threshold: outcome.decision.threshold,
    });
    if (outcome.decision.decision !== "act" || !outcome.decision.actionId) {
      this.runtime.noteNoAction(TIMED_KEY);
      return { ok: false, reason: outcome.decision.reason };
    }

    if (outcome.decision.actionId !== "window.observe") {
      const applied = this.runtime.apply(outcome.decision);
      this.emitLifecycle({
        kind: "action",
        ok: applied.ok,
        ...(outcome.decision.actionId ? { actionId: outcome.decision.actionId } : {}),
        ...(applied.reason ? { reason: applied.reason } : {}),
      });
      return {
        ok: applied.ok,
        ...(applied.reason ? { reason: applied.reason } : {}),
        actionId: outcome.decision.actionId,
      };
    }

    if (!this.deps.observer || !this.deps.summarizer) {
      this.runtime.noteNoAction(TIMED_KEY);
      return { ok: false, reason: "observe_not_connected" };
    }
    if (this.deps.canObserve && !this.deps.canObserve()) {
      this.emitLifecycle({
        kind: "observe",
        status: "failed",
        reason: "vision_unavailable",
        ...(authorization?.id ? { authorizationId: authorization.id } : {}),
      });
      this.runtime.noteNoAction(TIMED_KEY);
      return { ok: false, reason: "vision_unavailable" };
    }

    this.emitLifecycle({
      kind: "observe",
      status: "running",
      ...(authorization?.id ? { authorizationId: authorization.id } : {}),
    });
    const observed = await this.deps.observer.observe(outcome.decision);
    if (!observed.ok) {
      this.emitLifecycle({
        kind: "observe",
        status: "failed",
        reason: observed.reason,
        ...(authorization?.id ? { authorizationId: authorization.id } : {}),
      });
      this.runtime.noteNoAction(TIMED_KEY);
      return { ok: false, reason: observed.reason };
    }
    const observationEvent: InitiativeLifecycleEvent = {
      kind: "observe",
      status: "success",
      actorId: actor.characterId,
      target: observed.observation.target,
      summary: observed.observation.summary,
      observedAt: observed.observation.observedAt,
      expiresAt: observed.observation.expiresAt,
      bytes: observed.observation.image?.byteLength ?? 0,
      ...(authorization?.id ? { authorizationId: authorization.id } : {}),
    };
    this.emitLifecycle(observationEvent);
    this.deps.onObservation?.({ ...observed.observation, actorId: actor.characterId });
    const image = observed.observation.image;
    if (!image || image.byteLength === 0) {
      this.emitLifecycle({
        kind: "observe",
        status: "failed",
        reason: "observe_empty",
        target: observed.observation.target,
        ...(authorization?.id ? { authorizationId: authorization.id } : {}),
      });
      this.runtime.noteNoAction(TIMED_KEY);
      return { ok: false, reason: "observe_empty" };
    }

    const described = await this.deps.summarizer.summarizeImage({
      mimeType: "image/png",
      dataBase64: Buffer.from(image).toString("base64"),
    });
    if (!described.ok) {
      this.runtime.noteNoAction(TIMED_KEY);
      return { ok: false, reason: described.code };
    }

    const secondOpportunity = this.fixedOpportunity(actor, TIMED_KEY, now);
    const second = await this.propose(secondOpportunity, undefined, undefined, {
      actions: SECOND_ROUND_ACTIONS,
      situation: `定时观察了一下当前画面。画面摘要：${described.text}`,
    });
    if (!second.ok) {
      this.runtime.noteNoAction(TIMED_KEY);
      return { ok: false, reason: second.code, summary: described.text };
    }
    this.emitLifecycle({
      kind: "decision",
      round: 2,
      decision: second.decision.decision,
      reason: second.decision.reason,
      ...(second.decision.actionId ? { actionId: second.decision.actionId } : {}),
      score: second.decision.score,
      threshold: second.decision.threshold,
    });
    if (second.decision.decision !== "act" || !second.decision.actionId) {
      this.runtime.noteNoAction(TIMED_KEY);
      return { ok: false, reason: second.decision.reason, summary: described.text };
    }
    const applied = this.runtime.apply(second.decision);
    this.emitLifecycle({
      kind: "action",
      ok: applied.ok,
      ...(second.decision.actionId ? { actionId: second.decision.actionId } : {}),
      ...(applied.reason ? { reason: applied.reason } : {}),
    });
    return {
      ok: applied.ok,
      ...(applied.reason ? { reason: applied.reason } : {}),
      actionId: second.decision.actionId,
      summary: described.text,
    };
  }

  /**
   * 固定情境向模型要方案；只返回摘要，不执行、不消耗授权。
   * 模型未配置时返回 unavailable，不偷偷换来源。
   */
  async fakePropose(): Promise<InitiativeProposalResult> {
    const actor = this.deps.getActor();
    if (!actor) return { ok: false, code: "stale", message: "没有当前角色实例" };
    const now = this.now();
    this.emitLifecycle({
      kind: "opportunity",
      key: `${FAKE_KEY}:propose`,
      factCount: this.deps.getFacts?.().length ?? 0,
    });
    const outcome = await this.propose(
      this.fixedOpportunity(actor, `${FAKE_KEY}:propose`, now),
    );
    if (!outcome.ok) {
      return { ok: false, code: outcome.code, message: outcome.message };
    }
    this.emitLifecycle({
      kind: "decision",
      round: 1,
      decision: outcome.decision.decision,
      reason: outcome.decision.reason,
      ...(outcome.decision.actionId ? { actionId: outcome.decision.actionId } : {}),
      score: outcome.decision.score,
      threshold: outcome.decision.threshold,
    });
    return {
      ok: true,
      decision: {
        decision: outcome.decision.decision,
        reason: outcome.decision.reason,
        ...(outcome.decision.actionId ? { actionId: outcome.decision.actionId } : {}),
        score: outcome.decision.score,
        threshold: outcome.decision.threshold,
      },
      factIds: outcome.context.factIds,
      actionIds: outcome.context.actionIds,
    };
  }

  private fixedOpportunity(
    actor: InitiativeActor,
    key: string,
    now: number,
    authorizationId?: string,
  ): Opportunity {
    return {
      id: `fake-opportunity:${now}`,
      key,
      characterId: actor.characterId,
      personaId: actor.personaId,
      kind: "connect",
      facts: this.deps.getFacts?.() ?? [],
      ...(authorizationId ? { authorizationId } : {}),
      situation: { relevance: 0.85, interruption: 0, resistance: 0 },
      createdAt: now,
      expiresAt: now + 30_000,
    };
  }
}

function normalizeText(text: string | undefined): string {
  const clean = (text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return DEFAULT_TEXT;
  const chars = [...clean];
  return chars.length > MAX_TEXT_CHARS ? `${chars.slice(0, MAX_TEXT_CHARS - 1).join("")}…` : clean;
}
