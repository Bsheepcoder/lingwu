/**
 * 主动决策主干（阶段三的纯规则层）。
 *
 * 固定顺序：硬条件（角色、事实、能力、授权、会话）→ 方案合法性 → 性格阈值一次
 * → 唯一结果。模型只提交“已登记动作 + 受限参数”，不能改名动作、指定窗口或自带
 * 自信度；没有获准结果时返回明确的不行动，不把失败路由成重试。
 */

import {
  INITIATIVE_POLICY_VERSION,
  INITIATIVE_THRESHOLD,
  evaluateInitiative,
  firstDecisionBlocker,
  type DecisionBlocker,
  type InitiativeKind,
  type InitiativeSituation,
} from "./initiative";
import { personaSignature, type PersonaProfile } from "./persona";

export const DECISION_SCHEMA_VERSION = 1;
export const PROPOSAL_SCHEMA_VERSION = 1;
export const ACTION_CATALOG_VERSION = 1;

export interface FactRef {
  id: string;
  revision: string;
  expiresAt: number;
}

export type AuthorizationStatus = "available" | "consumed" | "revoked" | "expired";

/**
 * 授权怎么被使用。
 *
 * - `once`：一次性机会，观察一次就作废（旧语义，保留给历史文件与调试链路）；
 * - `standing`：持续授权。用户开启后角色可以反复观察，直到撤销/过期。
 */
export type AuthorizationUsage = "once" | "standing";

/** 授权能看什么。窗口只看指定窗口；整屏可截当前屏幕。 */
export type AuthorizationScope = "window" | "screen";

export interface OneTimeAuthorization {
  modelTarget?: string;
  allowProactive?: boolean;
  id: string;
  revision: number;
  characterId: string;
  /** 必须是登记表里的动作，例如 window.observe。 */
  actionId: string;
  /** 用户配置的目标（如窗口 id / `screen:primary`）；模型看不到也不能改。 */
  target: string;
  issuedAt: number;
  expiresAt: number;
  status: AuthorizationStatus;
  consumedAt?: number;
  /** 缺省按 `once` 处理：老文件没有这个字段。 */
  usage?: AuthorizationUsage;
  /** 缺省按 `window` 处理。 */
  scope?: AuthorizationScope;
  /** 持续授权最近一次被使用的时刻，只用于界面展示。 */
  lastUsedAt?: number;
}

/** 持续授权不会因为一次使用就作废。 */
export function isStandingGrant(
  authorization: Pick<OneTimeAuthorization, "usage"> | undefined,
): boolean {
  return authorization?.usage === "standing";
}

export interface Opportunity {
  id: string;
  /** 用于冷却/忽略归并的稳定情境键。 */
  key: string;
  characterId: string;
  personaId: string;
  kind: InitiativeKind;
  facts: readonly FactRef[];
  authorizationId?: string;
  situation: InitiativeSituation;
  createdAt: number;
  expiresAt: number;
}

export interface ActionParamSpec {
  name: string;
  type: "string";
  minLength: number;
  maxLength: number;
}

export interface RegisteredAction {
  id: string;
  label: string;
  kind: InitiativeKind;
  requiresAuthorization: boolean;
  params: readonly ActionParamSpec[];
}

/** 阶段三只登记软件内置的假实现行动；能力层后续按同一结构扩展。 */
export const BUILTIN_ACTIONS: readonly RegisteredAction[] = [
  {
    id: "bubble.say",
    label: "说一句话",
    kind: "connect",
    requiresAuthorization: false,
    params: [{ name: "text", type: "string", minLength: 1, maxLength: 60 }],
  },
  {
    id: "pet.approach",
    label: "靠近一点",
    kind: "connect",
    requiresAuthorization: false,
    params: [],
  },
  {
    id: "pet.retreat",
    label: "退回去",
    kind: "connect",
    requiresAuthorization: false,
    params: [],
  },
  {
    id: "pet.play",
    label: "自己玩一会儿",
    kind: "play",
    requiresAuthorization: false,
    params: [],
  },
  {
    id: "window.observe",
    label: "看看已授权的窗口",
    kind: "observe",
    requiresAuthorization: true,
    // 目标来自授权，不接受 target/windowId 等参数
    params: [],
  },
];

export interface ModelProposal {
  schema: 1;
  action: string;
  params?: Record<string, string>;
  factIds?: string[];
  reason?: string;
  expiresAt?: number;
}

export interface DecisionAuthorizationIdentity {
  id: string;
  revision: number;
}

export interface DecisionIdentity {
  characterId: string;
  personaId: string;
  personaSignature: string;
  facts: readonly FactRef[];
  authorization?: DecisionAuthorizationIdentity;
  sessionEpoch: number;
  actionCatalogVersion: number;
}

export type DecisionReason =
  | "accepted"
  | "below_threshold"
  | "proposal_declined"
  | DecisionBlocker
  | "invalid_proposal"
  | "unknown_action"
  | "invalid_params"
  | "unknown_fact";

export interface Decision {
  schema: 1;
  id: string;
  opportunityId: string;
  opportunityKey: string;
  decision: "act" | "no_action";
  reason: DecisionReason;
  policyVersion: number;
  score: number;
  threshold: number;
  actionId?: string;
  params?: Readonly<Record<string, string>>;
  identity: DecisionIdentity;
  createdAt: number;
  expiresAt: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function controlFree(text: string): boolean {
  return !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text);
}

const PROPOSAL_KEYS = new Set(["schema", "action", "params", "factIds", "reason", "expiresAt"]);

/**
 * 只解析模型返回的严格 JSON 方案。自带 confidence/score、未知字段、多余类型
 * 都整份拒绝，不截断成“看起来能跑”的方案。
 */
export function parseModelProposal(raw: unknown): ModelProposal | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (Object.keys(raw).some((key) => !PROPOSAL_KEYS.has(key))) return undefined;
  if (raw.schema !== PROPOSAL_SCHEMA_VERSION) return undefined;
  if (typeof raw.action !== "string") return undefined;
  const action = raw.action.trim();
  if (!action || action.length > 64 || !/^[a-z][a-z0-9._-]*$/.test(action)) return undefined;

  const proposal: ModelProposal = { schema: PROPOSAL_SCHEMA_VERSION, action };

  if (raw.params !== undefined) {
    if (!isPlainRecord(raw.params)) return undefined;
    const entries = Object.entries(raw.params);
    if (entries.length > 8) return undefined;
    const params: Record<string, string> = {};
    for (const [key, value] of entries) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(key)) return undefined;
      if (typeof value !== "string") return undefined;
      const text = value.trim();
      if (!text || text.length > 200 || !controlFree(text)) return undefined;
      params[key] = text;
    }
    if (Object.keys(params).length > 0) proposal.params = params;
  }

  if (raw.factIds !== undefined) {
    if (!Array.isArray(raw.factIds) || raw.factIds.length > 16) return undefined;
    const ids: string[] = [];
    for (const value of raw.factIds) {
      if (typeof value !== "string") return undefined;
      const id = value.trim();
      if (!id || id.length > 120 || !controlFree(id)) return undefined;
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length > 0) proposal.factIds = ids;
  }

  if (raw.reason !== undefined) {
    if (typeof raw.reason !== "string") return undefined;
    const reason = raw.reason.trim();
    if (!reason || [...reason].length > 200 || !controlFree(reason)) return undefined;
    proposal.reason = reason;
  }

  if (raw.expiresAt !== undefined) {
    if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return undefined;
    proposal.expiresAt = raw.expiresAt;
  }

  if (
    action === "no_action" &&
    (proposal.params !== undefined ||
      proposal.factIds !== undefined ||
      proposal.expiresAt !== undefined)
  ) {
    return undefined;
  }
  return proposal;
}

function normalizeParams(
  action: RegisteredAction,
  params: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  const given = params ?? {};
  const allowed = new Set(action.params.map((spec) => spec.name));
  if (Object.keys(given).some((key) => !allowed.has(key))) return undefined;
  const result: Record<string, string> = {};
  for (const spec of action.params) {
    const value = given[spec.name];
    if (typeof value !== "string") return undefined;
    const length = [...value].length;
    if (length < spec.minLength || length > spec.maxLength) return undefined;
    result[spec.name] = value;
  }
  return result;
}

export function buildDecisionIdentity(input: {
  characterId: string;
  personaId: string;
  persona: PersonaProfile;
  facts: readonly FactRef[];
  authorization?: OneTimeAuthorization;
  sessionEpoch: number;
  actionCatalogVersion?: number;
}): DecisionIdentity {
  return {
    characterId: input.characterId,
    personaId: input.personaId,
    personaSignature: personaSignature(input.persona),
    facts: [...input.facts]
      .map((fact) => ({ id: fact.id, revision: fact.revision, expiresAt: fact.expiresAt }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    ...(input.authorization
      ? { authorization: { id: input.authorization.id, revision: input.authorization.revision } }
      : {}),
    sessionEpoch: input.sessionEpoch,
    actionCatalogVersion: input.actionCatalogVersion ?? ACTION_CATALOG_VERSION,
  };
}

function sameDecisionScope(left: DecisionIdentity, right: DecisionIdentity): boolean {
  return left.characterId === right.characterId &&
    left.personaId === right.personaId &&
    left.personaSignature === right.personaSignature &&
    left.sessionEpoch === right.sessionEpoch &&
    left.actionCatalogVersion === right.actionCatalogVersion &&
    left.authorization?.id === right.authorization?.id &&
    left.authorization?.revision === right.authorization?.revision;
}

export function sameDecisionIdentity(left: DecisionIdentity, right: DecisionIdentity): boolean {
  return sameDecisionScope(left, right) && left.facts.length === right.facts.length &&
    left.facts.every((fact, index) => {
      const other = right.facts[index]!;
      return fact.id === other.id && fact.revision === other.revision && fact.expiresAt === other.expiresAt;
    });
}

export function factsStillCurrent(
  sampled: readonly FactRef[],
  current: readonly FactRef[],
  now: number,
): boolean {
  return sampled.every((fact) => {
    const latest = current.find((item) => item.id === fact.id);
    return latest?.revision === fact.revision && now < fact.expiresAt && now < latest.expiresAt;
  });
}

export interface DecisionCurrentContext {
  identity: DecisionIdentity;
  authorization?: OneTimeAuthorization;
  now: number;
}

/** 晚到的模型结果/延迟意图在展示或消耗授权前必须重新通过这一关。 */
export function decisionStillCurrent(
  decision: Decision,
  current: DecisionCurrentContext,
): boolean {
  if (!sameDecisionScope(decision.identity, current.identity)) return false;
  if (current.now >= decision.expiresAt) return false;
  if (!factsStillCurrent(decision.identity.facts, current.identity.facts, current.now)) return false;
  const authRef = decision.identity.authorization;
  if (!authRef) return true;
  const auth = current.authorization;
  return Boolean(
    auth &&
      auth.id === authRef.id &&
      auth.revision === authRef.revision &&
      auth.status === "available" &&
      current.now < auth.expiresAt,
  );
}

export type AuthorizationProblem = "missing" | "mismatch" | "unavailable" | "expired";

export interface AuthorizationExpectation {
  id: string;
  characterId: string;
  actionId: string;
  revision?: number;
}

export function authorizationProblem(
  authorization: OneTimeAuthorization | undefined,
  expected: AuthorizationExpectation,
  now: number,
): AuthorizationProblem | undefined {
  if (!authorization) return "missing";
  if (
    authorization.id !== expected.id ||
    authorization.characterId !== expected.characterId ||
    authorization.actionId !== expected.actionId ||
    (expected.revision !== undefined && authorization.revision !== expected.revision)
  ) {
    return "mismatch";
  }
  if (now >= authorization.expiresAt) return "expired";
  if (authorization.status !== "available") return "unavailable";
  return undefined;
}

export function consumeAuthorization(
  authorization: OneTimeAuthorization | undefined,
  expected: AuthorizationExpectation,
  now: number,
):
  | { ok: true; authorization: OneTimeAuthorization }
  | { ok: false; reason: AuthorizationProblem } {
  const problem = authorizationProblem(authorization, expected, now);
  if (problem || !authorization) return { ok: false, reason: problem ?? "missing" };
  // 持续授权只用一次不消耗：只记最近使用时间，状态保持 available。
  // revision 仍递增，让"基于旧 revision 的晚到方案"失效，防重放。
  if (isStandingGrant(authorization)) {
    return {
      ok: true,
      authorization: {
        ...authorization,
        lastUsedAt: now,
        revision: authorization.revision + 1,
      },
    };
  }
  return {
    ok: true,
    authorization: {
      ...authorization,
      status: "consumed",
      consumedAt: now,
      revision: authorization.revision + 1,
    },
  };
}

export function revokeAuthorization(authorization: OneTimeAuthorization): OneTimeAuthorization {
  return {
    ...authorization,
    status: "revoked",
    revision: authorization.revision + 1,
  };
}

export interface SessionCooldown {
  key: string;
  until: number;
}

export interface SessionIgnored {
  key: string;
  until: number;
  count: number;
}

export interface PendingGoal {
  id: string;
  title: string;
  expiresAt: number;
}

export interface InitiativeSessionSnapshot {
  characterId?: string;
  personaId?: string;
  personaSignature: string;
  epoch: number;
  paused: boolean;
  silentUntil: number;
  cooldowns: readonly SessionCooldown[];
  ignored: readonly SessionIgnored[];
  pendingGoal?: PendingGoal;
}

/**
 * 临时会话状态，只在内存里存在。重启即新实例；换角色/性格时绑定新身份并清空，
 * 避免旧角色的安静、冷却或小目标落到新角色身上。
 */
export class InitiativeSession {
  private readonly now: () => number;
  private readonly ignoreWindowMs: number;
  private characterId: string | undefined;
  private personaId: string | undefined;
  private personaSig = "";
  private epoch = 0;
  private paused = false;
  private silentUntil = 0;
  private cooldowns: SessionCooldown[] = [];
  private ignored: SessionIgnored[] = [];
  private goal: PendingGoal | undefined;

  constructor(options: { now?: () => number; ignoreWindowMs?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ignoreWindowMs = options.ignoreWindowMs ?? 10 * 60_000;
  }

  bind(
    identity: { characterId: string; personaId: string; personaSignature?: string },
    now = this.now(),
  ): boolean {
    const signature = identity.personaSignature ?? "";
    if (
      this.characterId === identity.characterId &&
      this.personaId === identity.personaId &&
      this.personaSig === signature
    ) {
      this.prune(now);
      return false;
    }
    this.characterId = identity.characterId;
    this.personaId = identity.personaId;
    this.personaSig = signature;
    this.epoch += 1;
    this.paused = false;
    this.silentUntil = 0;
    this.cooldowns = [];
    this.ignored = [];
    this.goal = undefined;
    return true;
  }

  reset(): void {
    this.characterId = undefined;
    this.personaId = undefined;
    this.personaSig = "";
    this.epoch += 1;
    this.paused = false;
    this.silentUntil = 0;
    this.cooldowns = [];
    this.ignored = [];
    this.goal = undefined;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  markSilent(durationMs: number, now = this.now()): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    this.silentUntil = Math.max(this.silentUntil, now + durationMs);
  }

  markCooldown(key: string, durationMs: number, now = this.now()): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    this.prune(now);
    const until = now + durationMs;
    const existing = this.cooldowns.find((entry) => entry.key === key);
    if (existing) existing.until = Math.max(existing.until, until);
    else this.cooldowns.push({ key, until });
  }

  markIgnored(key: string, now = this.now(), windowMs = this.ignoreWindowMs): void {
    if (!Number.isFinite(windowMs) || windowMs <= 0) return;
    this.prune(now);
    const until = now + windowMs;
    const existing = this.ignored.find((entry) => entry.key === key);
    if (existing) {
      existing.until = Math.max(existing.until, until);
      existing.count = Math.min(5, existing.count + 1);
    } else {
      this.ignored.push({ key, until, count: 1 });
    }
  }

  setPendingGoal(goal: PendingGoal, now = this.now()): void {
    if (!Number.isFinite(goal.expiresAt) || goal.expiresAt <= now) return;
    this.goal = { ...goal };
  }

  pendingGoal(now = this.now()): PendingGoal | undefined {
    this.prune(now);
    return this.goal ? { ...this.goal } : undefined;
  }

  clearPendingGoal(): void {
    this.goal = undefined;
  }

  /** 本次会话内拒绝/忽略累计的阻力，0–1；不是长期记忆。 */
  resistance(now = this.now(), key?: string): number {
    this.prune(now);
    const count = this.ignored.reduce((sum, entry) =>
      key === undefined || entry.key === key || entry.key === "*" ? sum + entry.count : sum, 0);
    return Math.min(1, count * 0.3);
  }

  blockersFor(opportunityKey: string, now = this.now()): DecisionBlocker[] {
    this.prune(now);
    const out: DecisionBlocker[] = [];
    if (this.paused) out.push("paused");
    if (this.silentUntil > now) out.push("silent");
    if (
      this.ignored.some(
        (entry) => (entry.key === opportunityKey || entry.key === "*") && entry.until > now,
      )
    ) {
      out.push("ignored");
    }
    if (
      this.cooldowns.some(
        (entry) => (entry.key === opportunityKey || entry.key === "*") && entry.until > now,
      )
    ) {
      out.push("cooldown");
    }
    return out;
  }

  snapshot(now = this.now()): InitiativeSessionSnapshot {
    this.prune(now);
    return {
      ...(this.characterId ? { characterId: this.characterId } : {}),
      ...(this.personaId ? { personaId: this.personaId } : {}),
      personaSignature: this.personaSig,
      epoch: this.epoch,
      paused: this.paused,
      silentUntil: this.silentUntil,
      cooldowns: this.cooldowns.map((entry) => ({ ...entry })),
      ignored: this.ignored.map((entry) => ({ ...entry })),
      ...(this.goal ? { pendingGoal: { ...this.goal } } : {}),
    };
  }

  private prune(now: number): void {
    if (this.silentUntil <= now) this.silentUntil = 0;
    this.cooldowns = this.cooldowns.filter((entry) => entry.until > now);
    this.ignored = this.ignored.filter((entry) => entry.until > now);
    if (this.goal && this.goal.expiresAt <= now) this.goal = undefined;
  }
}

export interface AdjudicationInput {
  now: number;
  sessionNow?: number;
  characterId: string;
  personaId: string;
  persona: PersonaProfile;
  opportunity: Opportunity;
  proposal: unknown;
  registry: readonly RegisteredAction[];
  facts: readonly FactRef[];
  session: InitiativeSession;
  authorization?: OneTimeAuthorization;
  availableActions?: readonly string[];
  extraBlockers?: readonly DecisionBlocker[];
}

export function adjudicateProposal(input: AdjudicationInput): Decision {
  const {
    now,
    sessionNow = now,
    characterId,
    personaId,
    persona,
    opportunity,
    registry,
    facts,
    session,
    authorization,
    availableActions,
    extraBlockers = [],
  } = input;
  const snapshot = session.snapshot(sessionNow);
  const authorizedRef =
    opportunity.authorizationId &&
    authorization &&
    authorization.id === opportunity.authorizationId
      ? authorization
      : undefined;
  const identity = buildDecisionIdentity({
    characterId,
    personaId,
    persona,
    facts: opportunity.facts,
    ...(authorizedRef ? { authorization: authorizedRef } : {}),
    sessionEpoch: snapshot.epoch,
    actionCatalogVersion: ACTION_CATALOG_VERSION,
  });
  const base = (
    reason: DecisionReason,
    evaluation?: { score: number; threshold: number; policyVersion: number },
  ): Decision => ({
    schema: DECISION_SCHEMA_VERSION,
    id: `${opportunity.id}:${now}`,
    opportunityId: opportunity.id,
    opportunityKey: opportunity.key,
    decision: "no_action",
    reason,
    policyVersion: evaluation?.policyVersion ?? INITIATIVE_POLICY_VERSION,
    score: evaluation?.score ?? 0,
    threshold: evaluation?.threshold ?? INITIATIVE_THRESHOLD,
    identity,
    createdAt: now,
    expiresAt: opportunity.expiresAt,
  });

  const blockers = new Set<DecisionBlocker>([
    ...session.blockersFor(opportunity.key, sessionNow),
    ...extraBlockers,
  ]);
  if (
    now >= opportunity.expiresAt ||
    now < opportunity.createdAt ||
    opportunity.characterId !== characterId ||
    opportunity.personaId !== personaId
  ) {
    blockers.add("stale");
  }
  if (!factsStillCurrent(opportunity.facts, facts, now)) blockers.add("stale");

  const parsed = parseModelProposal(input.proposal);
  if (!parsed) return base("invalid_proposal");
  if (parsed.action === "no_action") {
    return base(firstDecisionBlocker([...blockers]) ?? "proposal_declined");
  }
  const action = registry.find((item) => item.id === parsed.action);
  if (!action) return base("unknown_action");
  const params = normalizeParams(action, parsed.params);
  if (!params) return base("invalid_params");

  if (parsed.expiresAt !== undefined && parsed.expiresAt <= now) blockers.add("stale");
  if (parsed.factIds) {
    for (const factId of parsed.factIds) {
      const fact = opportunity.facts.find((item) => item.id === factId);
      if (!fact) return base("unknown_fact");
      if (now >= fact.expiresAt) blockers.add("stale");
    }
  }
  if (availableActions && !availableActions.includes(action.id)) blockers.add("unavailable");
  if (action.requiresAuthorization) {
    const problem = authorizationProblem(
      opportunity.authorizationId ? authorization : undefined,
      {
        id: opportunity.authorizationId ?? "",
        characterId,
        actionId: action.id,
      },
      now,
    );
    if (!opportunity.authorizationId || problem) blockers.add("unauthorized");
  }

  // 性格只在这里计算一次；模型方案不带自信度，也不会先算一次性格再追加。
  const evaluation = evaluateInitiative(
    action.kind,
    persona,
    {
      ...opportunity.situation,
      resistance: clamp01(opportunity.situation.resistance + session.resistance(sessionNow, opportunity.key)),
    },
    [...blockers],
  );
  if (evaluation.decision !== "act") {
    return base(evaluation.reason, evaluation);
  }
  return {
    schema: DECISION_SCHEMA_VERSION,
    id: `${opportunity.id}:${now}`,
    opportunityId: opportunity.id,
    opportunityKey: opportunity.key,
    decision: "act",
    reason: "accepted",
    policyVersion: evaluation.policyVersion,
    score: evaluation.score,
    threshold: evaluation.threshold,
    actionId: action.id,
    params,
    identity,
    createdAt: now,
    expiresAt: Math.min(opportunity.expiresAt, parsed.expiresAt ?? opportunity.expiresAt),
  };
}
