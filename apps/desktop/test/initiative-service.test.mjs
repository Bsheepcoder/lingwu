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

function sequenceSource(proposals) {
  let index = 0;
  return {
    calls: [],
    async propose(context, signal) {
      this.calls.push({ context, signal });
      const next = proposals[Math.min(index, proposals.length - 1)];
      index += 1;
      return { ok: true, proposal: next };
    },
  };
}

function auth(over = {}) {
  return {
    id: "auth-1",
    revision: 1,
    characterId: "role-1",
    actionId: "window.observe",
    target: "win-42",
    issuedAt: 0,
    expiresAt: 100_000,
    status: "available",
    ...over,
  };
}

function loopSetup(over = {}) {
  const emitted = [];
  const presence = new PresenceCoordinator({ now: () => over.now ?? 1_000, onBubble: (bubble) => emitted.push(bubble) });
  const authorization = over.authorization ?? auth();
  const observations = [];
  const source = over.source ?? sequenceSource([
    { schema: 1, action: "window.observe" },
    { schema: 1, action: "bubble.say", params: { text: "看起来你在写代码" } },
  ]);
  const service = new InitiativeService({
    presence,
    now: () => over.now ?? 1_000,
    getActor: () => ({
      characterId: "role-1",
      personaId: "persona-1",
      persona: createPersonaProfile("ENFP"),
      identity: { name: "小助手" },
    }),
    getFacts: () => [],
    getModelFacts: () => [],
    proposalSource: source,
    getAvailableAuthorization: () => (authorization.status === "available" ? authorization : undefined),
    getAuthorization: (id) => (id === authorization.id ? authorization : undefined),
    observer: {
      async observe(decision) {
        observations.push(decision);
        if (over.observeError) return { ok: false, reason: over.observeError };
        return {
          ok: true,
          observation: {
            target: "win-42",
            summary: "已捕获窗口画面",
            observedAt: 1_000,
            expiresAt: 61_000,
            image: Uint8Array.from([1, 2, 3]),
          },
        };
      },
    },
    summarizer: {
      async summarizeImage() {
        if (over.summaryError) return { ok: false, code: over.summaryError, message: "摘要失败" };
        return { ok: true, text: "屏幕上是代码编辑器" };
      },
    },
    canObserve: over.canObserve ?? (() => true),
  });
  return { service, presence, emitted, source, observations };
}

test("回来触发：观察授权窗口 → 视觉摘要 → 第二轮只能说一句", async () => {
  const env = loopSetup();
  const result = await env.service.runReturn();
  assert.equal(result.ok, true);
  assert.equal(result.actionId, "bubble.say");
  assert.equal(result.summary, "屏幕上是代码编辑器");
  assert.equal(env.observations.length, 1);
  assert.equal(env.source.calls.length, 2);
  assert.equal(env.source.calls[1].context.actionIds.includes("window.observe"), false);
  assert.match(env.source.calls[1].context.user, /屏幕上是代码编辑器/);
  assert.equal(env.emitted.length, 1);
  assert.equal(env.emitted[0].title, "看起来你在写代码");

  const again = await env.service.runReturn();
  assert.equal(again.ok, false);
  assert.equal(again.reason, "cooldown");
  assert.equal(env.observations.length, 1, "冷却期内不会再次观察");
});

test("视觉能力未通过时不消耗授权，也不触发观察", async () => {
  const env = loopSetup({ canObserve: () => false });
  const result = await env.service.runReturn();
  assert.equal(result.ok, false);
  assert.equal(result.reason, "vision_unavailable");
  assert.equal(env.observations.length, 0);
  assert.equal(env.emitted.length, 0);
});

test("观察失败或视觉摘要失败后不重试，直接进入冷却", async () => {
  const failed = loopSetup({ observeError: "target_invalid" });
  const first = await failed.service.runReturn();
  assert.equal(first.reason, "target_invalid");
  const second = await failed.service.runReturn();
  assert.equal(second.reason, "cooldown");
  assert.equal(failed.observations.length, 1);

  const noSummary = loopSetup({ summaryError: "timeout" });
  const result = await noSummary.service.runReturn();
  assert.equal(result.reason, "timeout");
  assert.equal(noSummary.emitted.length, 0);
});

test("暂停与忽略只影响本次会话，可恢复", async () => {
  const env = loopSetup();
  env.service.setPaused(true);
  assert.equal((await env.service.runReturn()).reason, "paused");
  assert.equal(env.source.calls.length, 0);
  env.service.setPaused(false);
  env.service.ignoreReturn();
  assert.equal((await env.service.runReturn()).reason, "ignored");
  assert.equal(env.source.calls.length, 0);
});

test("模型第一次就选择不行动时不观察、不消耗授权", async () => {
  const env = loopSetup({ source: sequenceSource([{ schema: 1, action: "no_action" }]) });
  const result = await env.service.runReturn();
  assert.equal(result.ok, false);
  assert.equal(result.reason, "proposal_declined");
  assert.equal(env.observations.length, 0);
  assert.equal(env.emitted.length, 0);
});

test("定时观察：按同一链路观察并用气泡说话，与回来触发互不干扰", async () => {
  let now = 1_000;
  const emitted = [];
  const presence = new PresenceCoordinator({ now: () => now, onBubble: (b) => emitted.push(b) });
  const observations = [];
  const service = new InitiativeService({
    presence,
    now: () => now,
    getActor: () => ({
      characterId: "role-1",
      personaId: "persona-1",
      persona: createPersonaProfile("ENFP"),
    }),
    getFacts: () => [],
    getModelFacts: () => [],
    proposalSource: sequenceSource([
      { schema: 1, action: "window.observe" },
      { schema: 1, action: "bubble.say", params: { text: "第一次" } },
      { schema: 1, action: "window.observe" },
      { schema: 1, action: "bubble.say", params: { text: "第二次" } },
      { schema: 1, action: "window.observe" },
      { schema: 1, action: "bubble.say", params: { text: "第三次" } },
    ]),
    getAvailableAuthorization: () => auth(),
    getAuthorization: (id) => (id ? auth() : undefined),
    observer: {
      async observe() {
        observations.push(now);
        return {
          ok: true,
          observation: {
            target: "win-42",
            summary: "已捕获",
            observedAt: now,
            expiresAt: now + 60_000,
            image: Uint8Array.from([1, 2, 3]),
          },
        };
      },
    },
    summarizer: {
      async summarizeImage() {
        return { ok: true, text: "屏幕上是代码编辑器" };
      },
    },
    canObserve: () => true,
  });

  const timed = await service.runTimed();
  assert.equal(timed.ok, true);
  assert.equal(timed.actionId, "bubble.say");
  assert.equal(observations.length, 1);
  assert.equal(emitted.length, 1);

  // 定时与回来是两条独立机会：等上一条气泡过场后，回来仍能触发。
  now += 5_000;
  const ret = await service.runReturn();
  assert.equal(ret.ok, true);
  assert.equal(observations.length, 2);

  now += 1_000;
  const timedAgain = await service.runTimed();
  assert.equal(timedAgain.ok, false);
  assert.equal(timedAgain.reason, "cooldown");
});

test("持续授权：同一份授权可驱动多次观察，不因一次使用失效", async () => {
  let now = 1_000;
  const emitted = [];
  const presence = new PresenceCoordinator({ now: () => now, onBubble: (b) => emitted.push(b) });
  const observations = [];
  let standing = auth({ usage: "standing" });
  const service = new InitiativeService({
    presence,
    now: () => now,
    getActor: () => ({
      characterId: "role-1",
      personaId: "persona-1",
      persona: createPersonaProfile("ENFP"),
    }),
    getFacts: () => [],
    getModelFacts: () => [],
    proposalSource: sequenceSource([
      { schema: 1, action: "window.observe" },
      { schema: 1, action: "bubble.say", params: { text: "第一次" } },
      { schema: 1, action: "window.observe" },
      { schema: 1, action: "bubble.say", params: { text: "第二次" } },
    ]),
    getAvailableAuthorization: () => (standing.status === "available" ? standing : undefined),
    getAuthorization: (id) => (id === standing.id ? standing : undefined),
    observer: {
      async observe() {
        // 模拟持续授权：使用后保持 available，只刷新 revision 与 lastUsedAt。
        standing = { ...standing, revision: standing.revision + 1, lastUsedAt: now };
        observations.push(now);
        return {
          ok: true,
          observation: {
            target: "win-42",
            summary: "已捕获",
            observedAt: now,
            expiresAt: now + 60_000,
            image: Uint8Array.from([1, 2, 3]),
          },
        };
      },
    },
    summarizer: {
      async summarizeImage() {
        return { ok: true, text: "屏幕上是代码编辑器" };
      },
    },
    canObserve: () => true,
  });

  const first = await service.runTimed();
  assert.equal(first.ok, true);
  assert.equal(standing.status, "available", "持续授权不应变成 consumed");

  now += 60_000;
  const second = await service.runTimed();
  assert.equal(second.ok, true);
  assert.equal(observations.length, 2, "持续授权应允许再次观察");
});