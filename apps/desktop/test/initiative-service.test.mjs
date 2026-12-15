import assert from "node:assert/strict";
import { test } from "node:test";

import { createPersonaProfile } from "@desktop-pet/core";

import { InitiativeService } from "../dist/main/initiative-service.js";
import { PresenceCoordinator } from "../dist/main/presence-coordinator.js";

function setup(over = {}) {
  let now = over.now ?? 1_000;
  let actor = over.actor === undefined
    ? {
        characterId: "role-1",
        personaId: "persona-1",
        persona: createPersonaProfile("ENFP"),
      }
    : over.actor;
  const emitted = [];
  const presence = new PresenceCoordinator({ now: () => now, onBubble: (bubble) => emitted.push(bubble) });
  const service = new InitiativeService({
    presence,
    now: () => now,
    getActor: () => actor,
  });
  return {
    service,
    presence,
    emitted,
    setNow: (value) => {
      now = value;
    },
    setActor: (value) => {
      actor = value;
    },
  };
}

test("假主动入口走唯一气泡协调器：一条气泡、重复调用进入冷却", () => {
  const env = setup();
  const first = env.service.fakeSay("回来啦，先歇一会儿");
  assert.equal(first.ok, true);
  assert.equal(first.presentation, "shown");
  assert.equal(first.actionId, "bubble.say");
  assert.equal(env.emitted.length, 1);
  assert.equal(env.emitted[0].title, "回来啦，先歇一会儿");
  assert.ok(env.emitted[0].id.startsWith("initiative:"));

  const second = env.service.fakeSay();
  assert.equal(second.ok, false);
  assert.equal(second.reason, "cooldown");
  assert.equal(env.emitted.length, 1, "冷却期内不会产生第二条气泡");
});

test("Agent 必达气泡在场时不抢话，也不产生主动气泡", () => {
  const env = setup();
  env.presence.setAgentBubble({
    id: "agent:waiting",
    state: "waiting",
    title: "需要你确认",
    persistent: true,
  });
  const before = env.emitted.length;

  const result = env.service.fakeSay("我来看看");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "blocked_by_agent");
  assert.equal(env.emitted.length, before, "没有新的气泡事件");
  assert.equal(env.presence.currentBubble().id, "agent:waiting");
});

test("没有角色实例或性格档案时明确返回 stale，不假装成功", () => {
  const env = setup({ actor: null });
  const result = env.service.fakeSay();
  assert.equal(result.ok, false);
  assert.equal(result.reason, "stale");
  assert.equal(env.emitted.length, 0);
});

test("主动文案会清洗控制字符并截断，不把脏文本塞进气泡", () => {
  const env = setup();
  const tooLong = `\u0000${"很长".repeat(100)}`;
  const result = env.service.fakeSay(tooLong);
  assert.equal(result.ok, true);
  const title = env.emitted[0].title;
  assert.equal([...title].length, 60, "最多 60 个字符（含省略号）");
  assert.ok(!title.includes("\u0000"));
});

function opportunity(over = {}) {
  return {
    id: "opp-1",
    key: "return:desk",
    characterId: "role-1",
    personaId: "persona-1",
    kind: "connect",
    facts: [],
    situation: { relevance: 0.8, interruption: 0, resistance: 0 },
    createdAt: 0,
    expiresAt: 100_000,
    ...over,
  };
}

test("模型方案只带已登记动作与事实 id，交给裁决层", async () => {
  const { FixedProposalSource } = await import("../dist/main/proposal-source.js");
  const emitted = [];
  const presence = new PresenceCoordinator({ onBubble: (bubble) => emitted.push(bubble) });
  const service = new InitiativeService({
    presence,
    now: () => 1_000,
    getActor: () => ({
      characterId: "role-1",
      personaId: "persona-1",
      persona: createPersonaProfile("ENFP"),
    }),
    getModelFacts: () => [
      { id: "system.time", revision: "time-1", observedAt: 0, expiresAt: 100_000, summary: "现在是上午" },
    ],
  });
  const source = new FixedProposalSource({
    schema: 1,
    action: "bubble.say",
    params: { text: "回来啦" },
  });
  const result = await service.propose(opportunity(), source);
  assert.equal(result.ok, true);
  assert.equal(result.decision.decision, "act");
  assert.equal(result.decision.actionId, "bubble.say");
  assert.deepEqual(result.context.factIds, ["system.time"]);
  assert.ok(result.context.actionIds.includes("bubble.say"));
  assert.ok(result.context.actionIds.includes("window.observe"));
  assert.ok(result.context.user.includes("只能从 actions"));
  assert.equal(emitted.length, 0, "propose 只裁决，不表现");
});

test("模型可以明确选择不行动，不会被当成失败重试", async () => {
  const { FixedProposalSource } = await import("../dist/main/proposal-source.js");
  const service = new InitiativeService({
    presence: { presentInitiative: () => "shown" },
    now: () => 1_000,
    getActor: () => ({
      characterId: "role-1",
      personaId: "persona-1",
      persona: createPersonaProfile("ENFP"),
    }),
  });
  const result = await service.propose(
    opportunity(),
    new FixedProposalSource({ schema: 1, action: "no_action" }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.decision.decision, "no_action");
  assert.equal(result.decision.reason, "proposal_declined");
});

test("未授权时窗口观察方案被硬条件拦下", async () => {
  const { FixedProposalSource } = await import("../dist/main/proposal-source.js");
  const service = new InitiativeService({
    presence: { presentInitiative: () => "shown" },
    now: () => 1_000,
    getActor: () => ({
      characterId: "role-1",
      personaId: "persona-1",
      persona: createPersonaProfile("ENFP"),
    }),
  });
  const result = await service.propose(
    opportunity(),
    new FixedProposalSource({ schema: 1, action: "window.observe" }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.decision.decision, "no_action");
  assert.equal(result.decision.reason, "unauthorized");
});

test("模型不可用时返回明确失败，不生成假方案", async () => {
  const service = new InitiativeService({
    presence: { presentInitiative: () => "shown" },
    now: () => 1_000,
    getActor: () => ({
      characterId: "role-1",
      personaId: "persona-1",
      persona: createPersonaProfile("ENFP"),
    }),
  });
  const result = await service.propose(opportunity(), {
    async propose() {
      return { ok: false, code: "unavailable", message: "模型未配置" };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "unavailable");
});

test("默认方案来源走模型时只返回裁决摘要，不产生气泡", async () => {
  const { FixedProposalSource } = await import("../dist/main/proposal-source.js");
  const emitted = [];
  const service = new InitiativeService({
    presence: new PresenceCoordinator({ onBubble: (bubble) => emitted.push(bubble) }),
    now: () => 1_000,
    getActor: () => ({
      characterId: "role-1",
      personaId: "persona-1",
      persona: createPersonaProfile("ENFP"),
    }),
    getModelFacts: () => [
      { id: "system.time", revision: "time-1", observedAt: 0, expiresAt: 100_000, summary: "现在是上午" },
    ],
    proposalSource: new FixedProposalSource({
      schema: 1,
      action: "bubble.say",
      params: { text: "回来啦" },
    }),
  });

  const result = await service.fakePropose();
  assert.equal(result.ok, true);
  assert.equal(result.decision.decision, "act");
  assert.equal(result.decision.actionId, "bubble.say");
  assert.deepEqual(result.factIds, ["system.time"]);
  assert.ok(result.actionIds.includes("bubble.say"));
  assert.equal(emitted.length, 0, "方案入口不负责表现");
});

test("没有配置任何方案来源时明确返回 unavailable", async () => {
  const service = new InitiativeService({
    presence: { presentInitiative: () => "shown" },
    now: () => 1_000,
    getActor: () => ({
      characterId: "role-1",
      personaId: "persona-1",
      persona: createPersonaProfile("ENFP"),
    }),
  });
  const result = await service.fakePropose();
  assert.equal(result.ok, false);
  assert.equal(result.code, "unavailable");
});
