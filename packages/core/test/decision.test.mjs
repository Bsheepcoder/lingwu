import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ACTION_CATALOG_VERSION,
  BUILTIN_ACTIONS,
  DECISION_SCHEMA_VERSION,
  InitiativeSession,
  adjudicateProposal,
  authorizationProblem,
  buildDecisionIdentity,
  consumeAuthorization,
  decisionStillCurrent,
  parseModelProposal,
  revokeAuthorization,
  sameDecisionIdentity,
} from "../dist/decision.js";
import { INITIATIVE_POLICY_VERSION, evaluateInitiative } from "../dist/initiative.js";
import {
  createPersonaProfile,
  personaSignature,
  updatePersonaTraits,
} from "../dist/persona.js";

const persona = createPersonaProfile("ENFP");

function fact(over = {}) {
  return { id: "fact-1", revision: "r1", expiresAt: 10_000, ...over };
}

function opportunity(over = {}) {
  return {
    id: "opp-1",
    key: "desk:return",
    characterId: "c1",
    personaId: "p1",
    kind: "observe",
    facts: [fact()],
    situation: { relevance: 0.8, interruption: 0, resistance: 0 },
    createdAt: 0,
    expiresAt: 9_000,
    ...over,
  };
}

function auth(over = {}) {
  return {
    id: "auth-1",
    revision: 1,
    characterId: "c1",
    actionId: "window.observe",
    target: "win-42",
    issuedAt: 100,
    expiresAt: 8_000,
    status: "available",
    ...over,
  };
}

function adjudicate(over = {}) {
  const context = {
    now: 1_000,
    characterId: "c1",
    personaId: "p1",
    persona,
    opportunity: opportunity(),
    proposal: { schema: 1, action: "bubble.say", params: { text: "回来啦" } },
    registry: BUILTIN_ACTIONS,
    facts: [fact()],
    session: new InitiativeSession(),
    ...over,
  };
  return adjudicateProposal(context);
}

test("方案解析：严格结构，拒绝自带 confidence 或未知字段", () => {
  const valid = parseModelProposal({
    schema: 1,
    action: "bubble.say",
    params: { text: " 你好 " },
    factIds: ["fact-1", "fact-1"],
    reason: "用户刚回来",
  });
  assert.deepEqual(valid, {
    schema: 1,
    action: "bubble.say",
    params: { text: "你好" },
    factIds: ["fact-1"],
    reason: "用户刚回来",
  });
  assert.equal(parseModelProposal({ ...valid, confidence: 0.99 }), undefined);
  assert.equal(parseModelProposal({ ...valid, schema: 2 }), undefined);
  assert.equal(parseModelProposal({ schema: 1, action: "Bad Action" }), undefined);
  assert.equal(parseModelProposal({ schema: 1, action: "no_action", params: { text: "x" } }), undefined);
  assert.equal(parseModelProposal({ schema: 1, action: "pet.play", params: { n: 1 } }), undefined);
});

test("合法方案：使用已登记动作，记录完整身份且只计算一次性格分", () => {
  const decision = adjudicate();
  assert.equal(decision.schema, DECISION_SCHEMA_VERSION);
  assert.equal(decision.decision, "act");
  assert.equal(decision.reason, "accepted");
  assert.equal(decision.actionId, "bubble.say");
  assert.deepEqual(decision.params, { text: "回来啦" });
  assert.equal(decision.identity.characterId, "c1");
  assert.equal(decision.identity.personaId, "p1");
  assert.equal(decision.identity.personaSignature, personaSignature(persona));
  assert.deepEqual(decision.identity.facts, [fact()]);
  assert.equal(decision.identity.actionCatalogVersion, ACTION_CATALOG_VERSION);

  const direct = evaluateInitiative("connect", persona, {
    relevance: 0.8,
    interruption: 0,
    resistance: 0,
  });
  assert.equal(decision.score, direct.score);
  assert.equal(decision.threshold, direct.threshold);
  assert.equal(decision.policyVersion, INITIATIVE_POLICY_VERSION);
});

test("模型只能提出登记动作和允许参数：不能造动作、指定窗口或引用不存在事实", () => {
  assert.equal(
    adjudicate({ proposal: { schema: 1, action: "launch.rocket" } }).reason,
    "unknown_action",
  );
  assert.equal(
    adjudicate({
      proposal: { schema: 1, action: "window.observe", params: { windowId: "任意窗口" } },
      opportunity: opportunity({ authorizationId: "auth-1", kind: "observe" }),
      authorization: auth(),
    }).reason,
    "invalid_params",
  );
  assert.equal(
    adjudicate({
      proposal: { schema: 1, action: "bubble.say", params: { text: "x".repeat(61) } },
    }).reason,
    "invalid_params",
  );
  assert.equal(
    adjudicate({
      proposal: { schema: 1, action: "bubble.say", params: { text: "hi" }, factIds: ["missing"] },
    }).reason,
    "unknown_fact",
  );
  assert.equal(
    adjudicate({
      proposal: { schema: 1, action: "bubble.say", params: { text: "hi" }, confidence: 1 },
    }).decision,
    "no_action",
  );
});

test("硬条件先于性格：暂停、过期事实、角色不符、能力缺失和未授权都不能被高性格绕过", () => {
  const paused = new InitiativeSession();
  paused.setPaused(true);
  assert.equal(adjudicate({ session: paused }).reason, "paused");

  assert.equal(
    adjudicate({ facts: [fact({ revision: "r2" })] }).reason,
    "stale",
    "事实版本变化后旧机会失效",
  );
  assert.equal(
    adjudicate({ facts: [fact({ expiresAt: 1_000 })] }).reason,
    "stale",
    "事实到期后旧机会失效",
  );
  assert.equal(adjudicate({ now: 9_000 }).reason, "stale", "机会本身过期");
  assert.equal(adjudicate({ characterId: "c2" }).reason, "stale");
  assert.equal(adjudicate({ personaId: "p2" }).reason, "stale");
  assert.equal(
    adjudicate({ availableActions: ["pet.play"] }).reason,
    "unavailable",
  );

  const authOpportunity = opportunity({
    authorizationId: "auth-1",
    kind: "observe",
  });
  const observe = { schema: 1, action: "window.observe" };
  assert.equal(
    adjudicate({ opportunity: authOpportunity, proposal: observe }).reason,
    "unauthorized",
  );
  assert.equal(
    adjudicate({
      opportunity: authOpportunity,
      proposal: observe,
      authorization: auth({ status: "consumed" }),
    }).reason,
    "unauthorized",
  );
  assert.equal(
    adjudicate({
      opportunity: authOpportunity,
      proposal: observe,
      authorization: auth({ actionId: "pet.play" }),
    }).reason,
    "unauthorized",
  );
  assert.equal(
    adjudicate({
      opportunity: authOpportunity,
      proposal: observe,
      authorization: auth({ target: "win-other" }),
    }).decision,
    "act",
    "模型不接触目标，目标由授权决定",
  );
});

test("否定方案是明确的不行动；忽略不改变其他机会的倾向分", () => {
  assert.equal(
    adjudicate({ proposal: { schema: 1, action: "no_action" } }).reason,
    "proposal_declined",
  );
  const session = new InitiativeSession();
  session.markIgnored("other:context", 500, 10_000);
  const unaffected = adjudicate({
    session,
    now: 1_000,
    opportunity: opportunity({
      situation: { relevance: 0.45, interruption: 0, resistance: 0 },
    }),
  });
  assert.equal(unaffected.decision, "act");
  assert.equal(session.resistance(1_000, "desk:return"), 0);
  assert.ok(session.resistance(1_000, "other:context") > 0);
  session.markIgnored("desk:return", 500, 10_000);
  assert.equal(adjudicate({ session, now: 1_000 }).reason, "ignored");
});

test("一次性授权只能消耗一次；撤销、过期和参数不符分别拒绝", () => {
  const expected = { id: "auth-1", characterId: "c1", actionId: "window.observe", revision: 1 };
  assert.equal(authorizationProblem(undefined, expected, 1_000), "missing");
  assert.equal(authorizationProblem(auth(), expected, 1_000), undefined);
  assert.equal(authorizationProblem(auth({ expiresAt: 1_000 }), expected, 1_000), "expired");
  assert.equal(
    authorizationProblem(auth({ status: "revoked" }), expected, 1_000),
    "unavailable",
  );
  assert.equal(
    authorizationProblem(auth({ actionId: "pet.play" }), expected, 1_000),
    "mismatch",
  );

  const consumed = consumeAuthorization(auth(), expected, 1_000);
  assert.equal(consumed.ok, true);
  assert.equal(consumed.authorization.status, "consumed");
  assert.equal(consumed.authorization.consumedAt, 1_000);
  assert.equal(consumed.authorization.revision, 2);
  assert.equal(consumed.authorization.target, "win-42");

  const again = consumeAuthorization(consumed.authorization, expected, 1_000);
  assert.deepEqual(again, { ok: false, reason: "mismatch" });
  assert.equal(consumeAuthorization(auth(), expected, 500).ok, true);
  assert.equal(consumeAuthorization(auth({ revision: 1 }), expected, 8_000).reason, "expired");

  const revoked = revokeAuthorization(auth());
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.revision, 2);
  assert.equal(authorizationProblem(revoked, { ...expected, revision: 2 }, 1_000), "unavailable");
});

test("晚到结果校验：角色、性格、事实、授权或会话轮次变化后旧裁决作废", () => {
  const authOpportunity = opportunity({ authorizationId: "auth-1", kind: "observe" });
  const decision = adjudicate({
    opportunity: authOpportunity,
    proposal: { schema: 1, action: "window.observe" },
    authorization: auth(),
  });
  assert.equal(decision.decision, "act");

  const identityFor = (over = {}) =>
    buildDecisionIdentity({
      characterId: "c1",
      personaId: "p1",
      persona: over.persona ?? persona,
      facts: over.facts ?? [fact()],
      authorization: over.authorization ?? auth(),
      sessionEpoch: over.sessionEpoch ?? decision.identity.sessionEpoch,
      actionCatalogVersion: ACTION_CATALOG_VERSION,
    });
  const current = (over = {}) => ({
    identity: identityFor(over),
    authorization: over.authorization ?? auth(),
    now: over.now ?? 1_000,
  });
  assert.equal(sameDecisionIdentity(decision.identity, identityFor()), true);
  assert.equal(decisionStillCurrent(decision, current()), true);
  assert.equal(
    decisionStillCurrent(decision, current({ persona: updatePersonaTraits(persona, { approach: 0.1 }) })),
    false,
  );
  assert.equal(
    decisionStillCurrent(decision, current({ facts: [fact({ revision: "r2" })] })),
    false,
  );
  assert.equal(decisionStillCurrent(decision, current({ now: 10_000 })), false);
  assert.equal(
    decisionStillCurrent(decision, current({ sessionEpoch: decision.identity.sessionEpoch + 1 })),
    false,
  );
  const revoked = revokeAuthorization(auth());
  assert.equal(decisionStillCurrent(decision, current({ authorization: revoked })), false);
  assert.equal(
    decisionStillCurrent(decision, {
      identity: identityFor(),
      authorization: { ...auth(), status: "revoked" },
      now: 1_000,
    }),
    false,
  );
});

test("事实按原样本期限和语义版本校验，不因重采样或新增无关事实失效", () => {
  const sampled = [fact({ expiresAt: 2_000 })];
  const fresh = [fact({ expiresAt: 4_000 }), fact({ id: "other" })];
  const decision = adjudicate({ opportunity: opportunity({ facts: sampled }), facts: fresh });
  assert.equal(decision.decision, "act");
  const current = (now, facts) => ({ now, identity: { ...decision.identity, facts } });
  assert.equal(decisionStillCurrent(decision, current(1_005, fresh)), true);
  assert.equal(decisionStillCurrent(decision, current(2_000, fresh)), false);
  assert.equal(decisionStillCurrent(decision, current(1_005, [fact({ expiresAt: 1_005 })])), false);
  assert.equal(decisionStillCurrent(decision, current(1_005, [fact({ revision: "r2" })])), false);
  assert.equal(decisionStillCurrent(decision, current(1_005, [])), false);
  assert.equal(adjudicate({ now: 2_000, opportunity: opportunity({ facts: sampled }), facts: fresh }).reason, "stale");
});

test("临时会话：冷却/忽略/暂时安静/小目标都有到期时间，换角色即清空", () => {
  let now = 1_000;
  const session = new InitiativeSession({ now: () => now, ignoreWindowMs: 5_000 });
  const first = session.bind({ characterId: "c1", personaId: "p1", personaSignature: "A" }, now);
  const same = session.bind({ characterId: "c1", personaId: "p1", personaSignature: "A" }, now);
  assert.equal(first, true);
  assert.equal(same, false);
  const epoch = session.snapshot(now).epoch;

  session.setPaused(true);
  session.markSilent(1_000, now);
  session.markCooldown("opp:key", 2_000, now);
  session.markIgnored("opp:ignored", now, 5_000);
  session.setPendingGoal({ id: "goal-1", title: "等一会儿再玩", expiresAt: now + 3_000 }, now);
  assert.deepEqual(session.blockersFor("opp:key", now), ["paused", "silent", "cooldown"]);
  assert.deepEqual(session.blockersFor("opp:ignored", now), ["paused", "silent", "ignored"]);
  assert.ok(session.resistance(now) > 0);
  assert.equal(session.pendingGoal(now)?.id, "goal-1");

  now = 3_500;
  assert.deepEqual(session.blockersFor("opp:key", now), ["paused"]);
  assert.equal(session.pendingGoal(now)?.id, "goal-1");
  now = 4_200;
  assert.equal(session.pendingGoal(now), undefined, "小目标过期自动消失");

  const snapshot = session.snapshot(now);
  snapshot.ignored.splice(0);
  assert.ok(session.snapshot(now).ignored.length > 0, "快照是拷贝，不能改到会话状态");

  session.setPaused(false);
  assert.equal(
    session.bind({ characterId: "c1", personaId: "p1", personaSignature: "B" }, now),
    true,
    "性格数值改动也视为新轮次",
  );
  const next = session.snapshot(now);
  assert.equal(next.epoch, epoch + 1);
  assert.equal(next.paused, false);
  assert.deepEqual(next.cooldowns, []);
  assert.deepEqual(next.ignored, []);
  assert.equal(next.pendingGoal, undefined);
  assert.equal(next.personaSignature, "B");

  session.reset();
  assert.equal(session.snapshot(now).epoch, epoch + 2);
  assert.equal(session.snapshot(now).characterId, undefined);
});
