import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { AuthorizationStore } from "../dist/main/authorization-store.js";
import { AuthorizedWindowObserver } from "../dist/main/window-observer.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-window-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function decision(authorization, over = {}) {
  return {
    schema: 1,
    id: "decision-1",
    opportunityId: "opp-1",
    opportunityKey: "return:desk",
    decision: "act",
    reason: "accepted",
    policyVersion: 1,
    score: 0.9,
    threshold: 0.35,
    actionId: "window.observe",
    identity: {
      characterId: "role-1",
      personaId: "persona-1",
      personaSignature: "sig",
      facts: [],
      ...(authorization
        ? { authorization: { id: authorization.id, revision: authorization.revision } }
        : {}),
      sessionEpoch: 1,
      actionCatalogVersion: 1,
    },
    createdAt: 0,
    expiresAt: 100_000,
    ...over,
  };
}

async function setup(dir, over = {}) {
  const authorizations = new AuthorizationStore(path.join(dir, "authorizations.json"), undefined, {
    now: () => over.now ?? 10_000,
  });
  await authorizations.load();
  const auth = await authorizations.issue({
    characterId: "role-1",
    actionId: "window.observe",
    target: over.target ?? "win-42",
    ttlMs: 60_000,
    ...(over.usage ? { usage: over.usage } : {}),
    ...(over.scope ? { scope: over.scope } : {}),
  });
  const calls = [];
  const provider = {
    async observe(target) {
      calls.push(target);
      if (over.providerError) throw new Error(over.providerError);
      return {
        target: over.observationTarget ?? target,
        summary: "窗口里是一封写到一半的邮件",
        observedAt: 10_000,
        expiresAt: 40_000,
      };
    },
  };
  const observer = new AuthorizedWindowObserver({
    authorizations,
    provider,
    ...(over.targetValid === undefined ? {} : { targetResolver: { isValid: () => over.targetValid } }),
    now: () => over.now ?? 10_000,
  });
  return { authorizations, auth, observer, calls };
}

test("有效授权：先登记使用、再观察，只把授权目标交给能力层", async () => {
  await withTmp(async (dir) => {
    const env = await setup(dir, { usage: "once" });
    const result = await env.observer.observe(decision(env.auth));
    assert.equal(result.ok, true);
    assert.equal(result.observation.target, "win-42");
    assert.deepEqual(env.calls, ["win-42"]);
    assert.equal(env.authorizations.get(env.auth.id).status, "consumed");
  });
});

test("持续授权：可重复观察，不因一次使用作废", async () => {
  await withTmp(async (dir) => {
    const env = await setup(dir, { usage: "standing" });
    const first = await env.observer.observe(decision(env.auth));
    assert.equal(first.ok, true);
    assert.equal(env.authorizations.get(env.auth.id).status, "available");
    assert.ok(env.authorizations.get(env.auth.id).lastUsedAt > 0, "应记录最近使用时间");

    const refreshed = env.authorizations.get(env.auth.id);
    const second = await env.observer.observe(decision(refreshed));
    assert.equal(second.ok, true);
    assert.equal(env.authorizations.get(env.auth.id).status, "available");
    assert.deepEqual(env.calls, ["win-42", "win-42"]);
  });
});

test("整屏授权：可截取整屏；窗口授权不能拿整屏目标", async () => {
  await withTmp(async (dir) => {
    const screen = await setup(dir, { usage: "standing", scope: "screen", target: "screen:primary" });
    const ok = await screen.observer.observe(decision(screen.auth));
    assert.equal(ok.ok, true);
    assert.equal(ok.observation.target, "screen:primary");

    const screenTargetWithWindowScope = await setup(dir, {
      usage: "standing",
      scope: "window",
      target: "screen:primary",
    });
    const blocked = await screenTargetWithWindowScope.observer.observe(
      decision(screenTargetWithWindowScope.auth),
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "mismatch");
    assert.deepEqual(screenTargetWithWindowScope.calls, []);
  });
});

test("目标窗口已失效：不消耗、不调用观察，并把该目标上的授权作废", async () => {
  await withTmp(async (dir) => {
    const env = await setup(dir, { targetValid: false });
    const result = await env.observer.observe(decision(env.auth));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "target_invalid");
    assert.deepEqual(env.calls, []);
    assert.equal(env.authorizations.get(env.auth.id).status, "expired");
  });
});

test("暂时无法确认目标窗口时不消耗、不作废授权", async () => {
  await withTmp(async (dir) => {
    const env = await setup(dir);
    const observer = new AuthorizedWindowObserver({
      authorizations: env.authorizations,
      provider: { observe: async () => { throw new Error("不应调用"); } },
      targetResolver: { isValid: () => { throw new Error("列表暂时不可用"); } },
      now: () => 10_000,
    });
    const result = await observer.observe(decision(env.auth));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "target_unknown");
    assert.equal(env.authorizations.get(env.auth.id).status, "available");
  });
});

test("观察实现失败：一次性授权保持已消耗，不自动重试、不退回整屏", async () => {
  await withTmp(async (dir) => {
    const env = await setup(dir, { providerError: "截图失败", usage: "once" });
    const first = await env.observer.observe(decision(env.auth));
    assert.equal(first.ok, false);
    assert.equal(first.reason, "provider_failed");
    assert.deepEqual(env.calls, ["win-42"]);
    assert.equal(env.authorizations.get(env.auth.id).status, "consumed");

    const second = await env.observer.observe(decision(env.auth));
    assert.equal(second.ok, false);
    assert.ok(second.reason === "mismatch" || second.reason === "unavailable");
    assert.equal(env.calls.length, 1, "不允许自动重试");
  });
});

test("没有授权引用或动作不是观察时，能力层拒绝执行", async () => {
  await withTmp(async (dir) => {
    const env = await setup(dir);
    assert.equal((await env.observer.observe(decision(undefined))).reason, "missing_authorization");

    const bubble = decision(env.auth, { actionId: "bubble.say" });
    assert.equal((await env.observer.observe(bubble)).reason, "not_observation");
    assert.equal(env.authorizations.get(env.auth.id).status, "available");
  });
});

test("revision 不匹配的晚到方案不能使用新授权", async () => {
  await withTmp(async (dir) => {
    const env = await setup(dir);
    const stale = decision(env.auth);
    stale.identity.authorization.revision = env.auth.revision + 1;
    const result = await env.observer.observe(stale);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "mismatch");
    assert.equal(env.authorizations.get(env.auth.id).status, "available");
  });
});

test("观察实现返回别的目标时丢弃结果", async () => {
  await withTmp(async (dir) => {
    const env = await setup(dir, { observationTarget: "win-99" });
    const result = await env.observer.observe(decision(env.auth));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "provider_failed");
    assert.match(result.message, /不一致/);
  });
});

test("调用前已取消：不消耗授权、不调用观察", async () => {
  await withTmp(async (dir) => {
    const env = await setup(dir);
    const controller = new AbortController();
    controller.abort();
    const result = await env.observer.observe(decision(env.auth), controller.signal);
    assert.equal(result.reason, "cancelled");
    assert.deepEqual(env.calls, []);
    assert.equal(env.authorizations.get(env.auth.id).status, "available");
  });
});
