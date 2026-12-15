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
  type Decision,
  type FactRef,
  type ModelFact,
  type ModelPromptContext,
  type OneTimeAuthorization,
  type Opportunity,
} from "@desktop-pet/core";

import { InitiativeRuntime, type InitiativeActor } from "./initiative-runtime";
import type { PresenceCoordinator } from "./presence-coordinator";
import type { InitiativeFakeResult, InitiativeProposalResult } from "../shared/ipc";
import { INITIATIVE_CONSTRAINTS, type ProposalSource } from "./proposal-source";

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
}

const DEFAULT_TEXT = "回来啦，先歇一会儿";
const MAX_TEXT_CHARS = 60; // 与 BUILTIN_ACTIONS 的 bubble.say maxLength 一致
const FAKE_KEY = "fake:return";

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

  /**
   * 用真实上下文向方案来源要一份方案，再交给裁决层。
   * 只做“取方案 + 裁决”，不执行、不消耗授权；执行由 `apply`/能力层负责。
   */
  async propose(
    opportunity: Opportunity,
    source: ProposalSource | undefined = this.deps.proposalSource,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; decision: Decision; context: ModelPromptContext }
    | { ok: false; code: string; message: string; context?: ModelPromptContext }
  > {
    const actor = this.deps.getActor();
    if (!actor) return { ok: false, code: "stale", message: "没有当前角色实例" };
    if (!source) return { ok: false, code: "unavailable", message: "没有可用的方案来源" };

    const context = buildModelPromptContext({
      persona: actor.persona,
      now: this.now(),
      situation: opportunity.key,
      facts: this.deps.getModelFacts?.() ?? [],
      actions: BUILTIN_ACTIONS,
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

    const summary: InitiativeFakeResult = {
      ok: false,
      reason: decided.reason,
      score: decided.score,
      threshold: decided.threshold,
    };
    if (decided.decision !== "act" || !decided.actionId) return summary;

    const applied = this.runtime.apply(decided);
    return {
      ...summary,
      ok: applied.ok,
      ...(applied.reason ? { reason: applied.reason } : {}),
      actionId: decided.actionId,
      ...(applied.presentation ? { presentation: applied.presentation } : {}),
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
    const outcome = await this.propose(
      this.fixedOpportunity(actor, `${FAKE_KEY}:propose`, now),
    );
    if (!outcome.ok) {
      return { ok: false, code: outcome.code, message: outcome.message };
    }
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

  private fixedOpportunity(actor: InitiativeActor, key: string, now: number): Opportunity {
    return {
      id: `fake-opportunity:${now}`,
      key,
      characterId: actor.characterId,
      personaId: actor.personaId,
      kind: "connect",
      facts: this.deps.getFacts?.() ?? [],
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
