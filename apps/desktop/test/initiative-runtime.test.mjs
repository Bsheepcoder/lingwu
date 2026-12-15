import assert from "node:assert/strict";
import { test } from "node:test";

import {
  InitiativeSession,
  createPersonaProfile,
  personaSignature,
  revokeAuthorization,
  updatePersonaTraits,
} from "@desktop-pet/core";

import { InitiativeRuntime } from "../dist/main/initiative-runtime.js";
import { PresenceCoordinator } from "../dist/main/presence-coordinator.js";

function fact(over = {}) {
  return { id: "fact-1", revision: "r1", expiresAt: 90_000, ...over };
}

function opportunity(over = {}) {
  return {
    id: "opp-1",
    key: "return:desk",
    characterId: "c1",
    personaId: "p1",
    kind: "connect",
    facts: [fact()],
    situation: { relevance: 0.8, interruption: 0, resistance: 0 },
    createdAt: 0,
    expiresAt: 80_000,
    ...over,
  };
}

function authorization(over = {}) {
  return {
    id: "auth-1",
    revision: 1,
    characterId: "c1",
    actionId: "window.observe",
    target: "win-42",
    issuedAt: 0,
    expiresAt: 70_000,
    status: "available",
    ...over,
  };
}

function setup(over = {}) {
  let now = over.now ?? 1_000;
  let actor = over.actor ?? {
    characterId: "c1",
    personaId: "p1",
    persona: createPersonaProfile("ENFP"),
  };
  let facts = over.facts ?? [fact()];
  const auths = new Map();
  for (const item of over.authorizations ?? []) auths.set(item.id, item);
  const emitted = [];
  const fakeActions = [];
  const presence = new PresenceCoordinator({ now: () => now, onBubble: (b) => emitted.push(b) });
  const session = new InitiativeSession({ now: () => now });
  const runtime = new InitiativeRuntime({
    session,
    presence,
    now: () => now,
    getActor: () => actor,
    getFacts: () => facts,
    getAuthorization: (id) => (id ? auths.get(id) : undefined),
    saveAuthorization: (item) => auths.set(item.id, item),
    onFakeAction: (actionId, params, decision) =>
      fakeActions.push({ actionId, params, decision }),
    cooldownMs: over.cooldownMs ?? 5_000,
    bubbleDurationMs: over.bubbleDurationMs ?? 3_000,
  });
  return {
    runtime,
    presence,
    session,
    emitted,
    fakeActions,
    auths,
    setNow: (value) => {
      now = value;
    },
    setActor: (value) => {
      actor = value;
    },
    setFacts: (value) => {
      facts = value;
    },
  };
}

test("假实现闭环：固定假方案经裁决后生成一条主动气泡，不重复、不覆盖必达气泡", () => {
  const env = setup();
  const proposal = { schema: 1, action: "bubble.say", params: { text: "回来啦，先歇一会儿" } };
  const decision = env.runtime.offer(opportunity(), proposal);
  assert.equal(decision.decision, "act");
  assert.equal(decision.actionId, "bubble.say");

  const applied = env.runtime.apply(decision);
  assert.deepEqual(applied, { ok: true, presentation: "shown" });
  assert.equal(env.emitted.length, 1);
  assert.equal(env.emitted[0].title, "回来啦，先歇一会儿");
  assert.equal(env.emitted[0].id, `initiative:${decision.id}`);

  const again = env.runtime.apply(decision);
  assert.equal(again.ok, false);
  assert.equal(again.reason, "cooldown");
  assert.equal(env.emitted.length, 1, "重复执行不会产生第二条气泡");

  const cooled = env.runtime.offer(opportunity(), proposal);
  assert.equal(cooled.decision, "no_action");
  assert.equal(cooled.reason, "cooldown");

  env.setNow(7_000);
  env.presence.setAgentBubble({
    id: "agent:waiting",
    state: "waiting",
    title: "需要你确认",
    tone: "warning",
    persistent: true,
  });
  const blocked = env.runtime.offer(opportunity(), proposal);
  assert.equal(blocked.decision, "act");
  const blockedApply = env.runtime.apply(blocked);
  assert.equal(blockedApply.ok, false);
  assert.equal(blockedApply.reason, "blocked_by_agent");
  env.presence.setAgentBubble(undefined);
  assert.equal(env.emitted.at(-1), undefined);
});

test("明确不行动与非法方案：没有气泡、没有授权消耗、没有假动作", () => {
  const env = setup({ authorizations: [authorization()] });
  const declined = env.runtime.offer(opportunity(), { schema: 1, action: "no_action" });
  assert.equal(declined.decision, "no_action");
  assert.equal(declined.reason, "proposal_declined");
  assert.equal(env.runtime.apply(declined).ok, false);
  assert.equal(env.emitted.length, 0);
  assert.equal(env.fakeActions.length, 0);

  const unknown = env.runtime.offer(opportunity(), { schema: 1, action: "made.up" });
  assert.equal(unknown.reason, "unknown_action");
  assert.equal(env.runtime.apply(unknown).ok, false);
  assert.equal(env.emitted.length, 0);
  assert.equal(env.auths.get("auth-1").status, "available");
});

test("一次性授权只消耗一次：通过后交给假动作，第二次与缺席/过期均拒绝", () => {
  const env = setup({ authorizations: [authorization()] });
  const opp = opportunity({
    kind: "observe",
    authorizationId: "auth-1",
    situation: { relevance: 0.8, interruption: 0, resistance: 0 },
  });
  const proposal = { schema: 1, action: "window.observe" };
  const decision = env.runtime.offer(opp, proposal);
  assert.equal(decision.decision, "act");
  assert.equal(decision.identity.authorization.id, "auth-1");

  const applied = env.runtime.apply(decision);
  assert.equal(applied.ok, true);
  assert.equal(env.fakeActions.length, 1);
  assert.equal(env.fakeActions[0].actionId, "window.observe");
  assert.equal(env.auths.get("auth-1").status, "consumed");
  assert.equal(env.auths.get("auth-1").revision, 2);

  const secondSession = setup({
    now: 2_000,
    authorizations: [env.auths.get("auth-1")],
  });
  const secondOffer = secondSession.runtime.offer(opp, proposal);
  assert.equal(secondOffer.decision, "no_action");
  assert.equal(secondOffer.reason, "unauthorized");

  const missing = setup();
  assert.equal(missing.runtime.offer(opp, proposal).reason, "unauthorized");
});

test("身份变化后的晚到结果丢弃：性格、事实、暂停与撤销都不执行、不冒泡", () => {
  const proposal = { schema: 1, action: "bubble.say", params: { text: "晚到的话" } };
  {
    const env = setup();
    const decision = env.runtime.offer(opportunity(), proposal);
    assert.equal(decision.decision, "act");
    const actor = {
      characterId: "c1",
      personaId: "p1",
      persona: updatePersonaTraits(createPersonaProfile("ENFP"), { approach: 0.2 }),
    };
    env.setActor(actor);
    assert.equal(env.runtime.apply(decision).reason, "stale");
    assert.equal(env.emitted.length, 0);
  }
  {
    const env = setup();
    const decision = env.runtime.offer(opportunity(), proposal);
    env.setFacts([fact({ revision: "r2" })]);
    assert.equal(env.runtime.apply(decision).reason, "stale");
    assert.equal(env.emitted.length, 0);
  }
  {
    const env = setup();
    const decision = env.runtime.offer(opportunity(), proposal);
    env.session.setPaused(true);
    assert.equal(env.runtime.apply(decision).reason, "paused");
    assert.equal(env.emitted.length, 0);
  }
  {
    const env = setup({ authorizations: [authorization()] });
    const opp = opportunity({
      kind: "observe",
      authorizationId: "auth-1",
    });
    const decision = env.runtime.offer(opp, { schema: 1, action: "window.observe" });
    env.auths.set("auth-1", revokeAuthorization(authorization()));
    assert.equal(env.runtime.apply(decision).reason, "stale");
    assert.equal(env.fakeActions.length, 0);
  }
});

test("换角色或性格后会话轮次清空，旧冷却/小目标不带到新角色", () => {
  const env = setup();
  env.session.bind(
    {
      characterId: "c1",
      personaId: "p1",
      personaSignature: personaSignature(createPersonaProfile("ENFP")),
    },
    1_000,
  );
  env.session.setPaused(true);
  env.session.markIgnored("return:desk", 1_000);
  env.session.setPendingGoal({ id: "g1", title: "等会儿再玩", expiresAt: 50_000 }, 1_000);
  const decision = env.runtime.offer(opportunity(), {
    schema: 1,
    action: "bubble.say",
    params: { text: "回来啦" },
  });
  assert.equal(decision.reason, "paused");

  env.setActor({
    characterId: "c1",
    personaId: "p1",
    persona: updatePersonaTraits(createPersonaProfile("ENFP"), { spontaneity: 0.4 }),
  });
  const next = env.runtime.offer(opportunity(), {
    schema: 1,
    action: "bubble.say",
    params: { text: "回来啦" },
  });
  assert.equal(next.decision, "act");
  const snapshot = env.session.snapshot(1_000);
  assert.equal(snapshot.paused, false);
  assert.deepEqual(snapshot.cooldowns, []);
  assert.deepEqual(snapshot.ignored, []);
  assert.equal(snapshot.pendingGoal, undefined);
});
