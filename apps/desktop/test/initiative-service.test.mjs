import assert from "node:assert/strict";
import { test } from "node:test";

import { createPersonaProfile } from "@desktop-pet/core";

import { InitiativeService } from "../dist/main/initiative-service.js";
import { PresenceCoordinator } from "../dist/main/presence-coordinator.js";
import { SystemFacts } from "../dist/main/system-facts.js";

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
  assert.deepEqual(result.context.actionIds, ["bubble.say"]);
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
    usage: "standing",
    modelTarget: "verified-target",
    allowProactive: true,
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
        authorization.revision += 1;
        return {
          ok: true,
          receipt: { ...authorization },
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
    ...over.deps,
  });
  return { service, presence, emitted, source, observations };
}

const greeting = { schema: 1, action: "bubble.say", params: { text: "回来啦" } };

function pendingProposal(deps = {}) {
  let release;
  const result = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const source = {
    calls,
    propose(context, signal, isCurrent) {
      calls.push({ context, signal, isCurrent });
      return result;
    },
  };
  return {
    ...loopSetup({ source, deps }),
    answer: (proposal = greeting) => release({ ok: true, proposal }),
  };
}

test("同一分钟的空闲事实重采样不会误杀稍晚返回的有效提案", async () => {
  let now = 1_000;
  const facts = new SystemFacts({ now: () => now, idleSeconds: () => 360 });
  const env = pendingProposal({
    now: () => now,
    getFacts: () => facts.refs(),
    getModelFacts: () => facts.snapshot(),
  });
  const running = env.service.runReturn();
  now += 5;
  env.answer({ ...greeting, factIds: ["system.idle"] });
  assert.equal((await running).ok, true);
  assert.equal(env.emitted.length, 1);
});

test("暂停再恢复不会复活暂停前尚在等待的提案", async () => {
  const env = pendingProposal();
  const running = env.service.runReturn();
  env.service.setPaused(true);
  env.service.setPaused(false);
  env.answer();
  assert.equal((await running).ok, false);
  assert.equal(env.emitted.length, 0);
  assert.equal(env.source.calls[0].signal.aborted, true);
  assert.equal((await env.service.runReturn()).ok, true, "新机会不继承迟到提案的冷却");
});

test("从 A 切到 B 又切回 A，首轮 A 的提案不能借用当前会话", async () => {
  let characterId = "role-1";
  const env = pendingProposal({
    getActor: () => ({ characterId, personaId: "p", persona: createPersonaProfile("ENFP") }),
  });
  const running = env.service.runTimed();
  characterId = "role-2";
  env.service.invalidate(characterId);
  characterId = "role-1";
  env.service.invalidate(characterId);
  env.answer();
  assert.equal((await running).ok, false);
  assert.equal(env.emitted.length, 0);
  assert.equal((await env.service.runTimed()).ok, true);
});

test("声明过但不在本轮候选里的动作不能落到假执行器", async () => {
  const calls = [];
  const env = loopSetup({
    source: sequenceSource([{ schema: 1, action: "pet.approach" }]),
    deps: { onFakeAction: (id) => calls.push(id) },
  });
  const result = await env.service.runReturn();
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unavailable");
  assert.deepEqual(calls, []);
  assert.equal(env.emitted.length, 0);
});

test("提案等待时换授权版本、事实变义或原样本过期，不能继续消费或执行", async () => {
  for (const change of ["grant", "revision", "expired", "blocked"]) {
    let now = 1_000;
    let revision = "idle-6";
    let blocked;
    const grant = auth();
    const env = pendingProposal({
      now: () => now,
      getAvailableAuthorization: () => grant,
      getAuthorization: () => grant,
      getBlocker: () => blocked,
      getModelFacts: () => [
        { id: "system.idle", revision, summary: "空闲中", observedAt: now, expiresAt: now + 20 },
      ],
      getFacts: undefined,
    });
    const running = env.service.runReturn();
    if (change === "grant") grant.revision++;
    if (change === "revision") revision = "idle-7";
    if (change === "expired") now += 20;
    if (change === "blocked") blocked = "interacting";
    assert.equal(env.source.calls[0].isCurrent(), false, change);
    env.answer({ schema: 1, action: "window.observe" });
    assert.equal((await running).ok, false);
    assert.equal(env.observations.length, 0);
    assert.equal(env.emitted.length, 0);
  }
});

test("取消不会清除暂停，无法中止的旧提案也不能阻塞下一轮或抢走它的执行权", async () => {
  const env = pendingProposal();
  const first = env.service.runTimed();
  assert.equal((await env.service.runReturn()).reason, "busy");
  env.service.cancelPending();
  assert.equal(env.source.calls[0].signal.aborted, true);
  const second = env.service.runReturn();
  assert.equal((await first).ok, false);
  assert.equal((await env.service.runReturn()).reason, "busy");
  env.answer();
  assert.equal((await second).ok, true);
  assert.equal(env.emitted.length, 1);
  env.service.setPaused(true);
  env.service.cancelPending();
  assert.equal(env.service.isPaused(), true);
});

test("总超时会中止信号并解除对失联提案源的等待，失败后进入冷却", async () => {
  const env = pendingProposal({ timeoutMs: 20 });
  assert.equal((await env.service.runReturn()).reason, "timeout");
  assert.equal(env.source.calls[0].signal.aborted, true);
  assert.equal((await env.service.runReturn()).reason, "cooldown");
  env.answer();
  assert.equal(env.emitted.length, 0);
});

test("系统时钟跳变不绕过冷却或模型预算；预算不足不先捕获画面", async () => {
  let wall = 1_000;
  let elapsed = 0;
  const source = sequenceSource([
    { schema: 1, action: "window.observe" }, greeting,
    greeting,
    { schema: 1, action: "window.observe" },
    greeting,
  ]);
  const env = loopSetup({ source, deps: { now: () => wall, monotonicNow: () => elapsed } });
  assert.equal((await env.service.runReturn()).ok, true);
  env.presence.clearInitiative();
  wall += 31_000;
  assert.equal((await env.service.runReturn()).reason, "cooldown");
  assert.equal((await env.service.runTimed()).ok, true);
  env.presence.clearInitiative();
  elapsed += 30_000;
  assert.equal((await env.service.runReturn()).ok, false);
  assert.deepEqual(source.calls[3].context.actionIds, ["bubble.say"]);
  assert.equal(env.observations.length, 1);
  env.service.invalidate();
  assert.equal((await env.service.runReturn()).ok, true);
  env.service.invalidate();
  assert.equal((await env.service.runReturn()).reason, "budget");
  elapsed += 30_000;
  env.presence.clearInitiative();
  assert.equal((await env.service.runReturn()).ok, true);
});

test("没有只供后台的有效持续授权，模型只看得到说话动作；空定时不打扰", async () => {
  for (const patch of [{ usage: "once" }, { modelTarget: undefined }, { allowProactive: false }, { status: "revoked" }]) {
    const env = loopSetup({ authorization: auth(patch) });
    assert.equal((await env.service.runTimed()).reason, "no_opportunity");
    assert.equal(env.source.calls.length, 0);
    assert.equal((await env.service.runReturn()).ok, false);
    assert.deepEqual(env.source.calls[0].context.actionIds, ["bubble.say"]);
    assert.equal(env.observations.length, 0);
  }
});

test("观察后必须有本轮有效回执，缺失、撤销、目标变化都不能发图", async () => {
  for (const mode of ["missing", "revoked", "target"]) {
    const grant = auth();
    let sent = false;
    const env = loopSetup({
      authorization: grant,
      deps: {
        observer: {
          async observe(decision, signal, isCurrent) {
            assert.equal(isCurrent(), true);
            assert.equal(signal.aborted, false);
            grant.revision++;
            const receipt = { ...grant };
            if (mode === "revoked") grant.status = "revoked";
            return {
              ok: true,
              receipt: mode === "missing" ? undefined : receipt,
              observation: {
                target: mode === "target" ? "win-other" : grant.target,
                observedAt: 1_000,
                expiresAt: 4_000,
                image: Uint8Array.of(1),
              },
            };
          },
        },
        summarizer: { async summarizeImage() { sent = true; return { ok: true, text: "不应发图" }; } },
      },
    });
    assert.equal((await env.service.runReturn()).ok, false);
    assert.equal(sent, false);
    assert.equal(env.source.calls.length, 1);
  }
});

test("视觉摘要不延长原始机会；过期、暂停、撤权后不再请求第二轮", async () => {
  for (const change of ["deadline", "paused", "revoked"]) {
    let elapsed = 0;
    const grant = auth();
    const env = loopSetup({
      authorization: grant,
      deps: {
        timeoutMs: 30_000,
        monotonicNow: () => elapsed,
        summarizer: {
          async summarizeImage(image, signal, isCurrent) {
            assert.equal(isCurrent(), true);
            assert.equal(signal, env.source.calls[0].signal);
            if (change === "deadline") elapsed += 30_000;
            if (change === "revoked") grant.status = "revoked";
            if (change === "paused") {
              env.service.setPaused(true);
              env.service.setPaused(false);
            }
            assert.equal(isCurrent(), false);
            return { ok: true, text: "过时" };
          },
        },
      },
    });
    assert.equal((await env.service.runTimed()).ok, false);
    assert.equal(env.source.calls.length, 1);
    assert.equal(env.emitted.length, 0);
  }
});

test("第二轮不得再次观察，且回复前再次检查已登记的回执", async () => {
  for (const revoke of [false, true]) {
    const grant = auth();
    const env = loopSetup({
      authorization: grant,
      source: {
        calls: [],
        async propose(context, signal, isCurrent) {
          this.calls.push(context);
          if (this.calls.length === 2 && revoke) {
            grant.status = "revoked";
            assert.equal(isCurrent(), false);
            return { ok: true, proposal: greeting };
          }
          return { ok: true, proposal: { schema: 1, action: "window.observe" } };
        },
      },
    });
    assert.equal((await env.service.runReturn()).ok, false);
    assert.equal(env.observations.length, 1);
    assert.equal(env.source.calls.length, 2);
    assert.deepEqual(env.source.calls[1].actionIds, ["bubble.say"]);
    assert.equal(env.emitted.length, 0);
  }
});

test("忽略定时表达只影响定时机会，不影响返回提醒；旧表达不能操作新角色", async () => {
  const env = loopSetup({ source: sequenceSource([greeting]) });
  assert.equal((await env.service.runTimed()).ok, true);
  assert.equal(env.service.ignoreCurrent("unknown"), false);
  assert.equal(env.service.ignoreCurrent(env.emitted[0].id), true);
  assert.equal((await env.service.runTimed()).reason, "ignored");
  env.presence.clearInitiative();
  assert.equal((await env.service.runReturn()).ok, true);
  env.service.invalidate();
  assert.equal(env.service.ignoreCurrent(env.emitted.at(-1).id), false);
});

test("回来触发：观察授权窗口 → 视觉摘要 → 第二轮只能说一句", async () => {
  const observations = [];
  const env = loopSetup({ deps: { onObservation: (observation, receipt) => observations.push({ observation, receipt }) } });
  const result = await env.service.runReturn();
  assert.equal(result.ok, true);
  assert.equal(result.actionId, "bubble.say");
  assert.equal(result.summary, "屏幕上是代码编辑器");
  assert.equal(env.observations.length, 1);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].observation.actorId, "role-1");
  assert.equal(observations[0].receipt.id, "auth-1");
  assert.equal(observations[0].receipt.revision, env.observations[0].identity.authorization.revision + 1);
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
  assert.deepEqual(env.source.calls[0].context.actionIds, ["bubble.say"]);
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
  const authorization = auth();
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
    getAvailableAuthorization: () => authorization,
    getAuthorization: (id) => (id === authorization.id ? authorization : undefined),
    observer: {
      async observe() {
        observations.push(now);
        authorization.revision += 1;
        return {
          ok: true,
          receipt: { ...authorization },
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

test("定时观察首轮明确优先看图，取得摘要后的第二轮只允许气泡回应", async () => {
  const env = loopSetup();
  const result = await env.service.runTimed();
  assert.equal(result.ok, true);
  const firstRound = JSON.parse(env.source.calls[0].context.user);
  assert.match(firstRound.situation, /请优先选择 window\.observe/);
  assert.ok(firstRound.actions.some((action) => action.id === "window.observe"));
  const secondRound = JSON.parse(env.source.calls[1].context.user);
  assert.match(secondRound.situation, /已授权的画面摘要/);
  assert.match(secondRound.situation, /只能根据摘要决定是否使用 bubble\.say/);
  assert.deepEqual(secondRound.actions.map((action) => action.id), ["bubble.say"]);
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
          receipt: standing,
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

test("主动摘要只返回清洗截断后的模型文本，第二轮情境不带目标标识或捕获占位摘要", async () => {
  let contextSeen;
  const raw = `  模型摘要\u0000\u009f\u202e ${"画面".repeat(200)}`;
  const env = loopSetup({
    deps: {
      summarizer: {
        async summarizeImage(_image, _signal, _isCurrent, context) {
          contextSeen = context;
          return { ok: true, text: raw };
        },
      },
    },
  });

  const result = await env.service.runReturn();
  assert.equal(result.ok, true);
  assert.deepEqual(contextSeen, { scope: "window" });
  assert.equal([...result.summary].length, 240);
  assert.equal(result.summary.includes("\u0000"), false);
  assert.equal(result.summary.includes("\u009f"), false);
  assert.equal(result.summary.includes("\u202e"), false);
  assert.match(result.summary, /模型摘要/);
  assert.equal(result.summary.includes("已捕获窗口画面"), false);

  const secondSituation = JSON.parse(env.source.calls[1].context.user).situation;
  assert.match(secondSituation, /已授权的画面摘要/);
  assert.ok(secondSituation.includes(result.summary));
  assert.equal(secondSituation.includes("win-42"), false);
  assert.equal(secondSituation.includes("已捕获窗口画面"), false);
  assert.equal(env.source.calls[1].context.user.includes("data:image"), false);
});

test("主动整屏观察只向摘要器传固定范围，摘要失败或为空时不产出 summary", async () => {
  let contextSeen;
  const grant = auth({ target: "screen:primary", scope: "screen" });
  const env = loopSetup({
    authorization: grant,
    deps: {
      observer: {
        async observe() {
          grant.revision += 1;
          return {
            ok: true,
            receipt: { ...grant },
            observation: {
              target: grant.target,
              summary: "已捕获整屏画面",
              observedAt: 1_000,
              expiresAt: 61_000,
              image: Uint8Array.of(1),
            },
          };
        },
      },
      summarizer: {
        async summarizeImage(_image, _signal, _isCurrent, context) {
          contextSeen = context;
          return { ok: true, text: "整屏左侧是聊天窗口，右侧是终端。" };
        },
      },
    },
  });
  const result = await env.service.runReturn();
  assert.equal(result.ok, true);
  assert.deepEqual(contextSeen, { scope: "screen" });
  assert.equal(result.summary, "整屏左侧是聊天窗口，右侧是终端。");

  const failed = loopSetup({ summaryError: "timeout" });
  const failedResult = await failed.service.runReturn();
  assert.equal(failedResult.ok, false);
  assert.equal(failedResult.reason, "timeout");
  assert.equal("summary" in failedResult, false);
  assert.equal(JSON.stringify(failedResult).includes("画面"), false);

  const empty = loopSetup({
    deps: {
      summarizer: {
        async summarizeImage() {
          return { ok: true, text: " \u0000 " };
        },
      },
    },
  });
  const emptyResult = await empty.service.runReturn();
  assert.equal(emptyResult.ok, false);
  assert.equal(emptyResult.reason, "observe_empty");
  assert.equal("summary" in emptyResult, false);
});
