import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import atomicFile from "../dist/main/atomic-file.js";
import { AuthorizationStore } from "../dist/main/authorization-store.js";
import { AuthorizedWindowObserver, ObservationGateway } from "../dist/main/window-observer.js";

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
  const state = {
    stamp: { roleId: "role-1", activationEpoch: 1, profileRevision: 1, runtimeNonce: "runtime-1" },
    fingerprint: "model-a",
    now: over.now ?? 10_000,
  };
  const now = () => state.now;
  const authorizations = new AuthorizationStore(path.join(dir, "authorizations.json"), undefined, {
    now,
  });
  await authorizations.load();
  const auth = await authorizations.issue({
    characterId: "role-1",
    actionId: "window.observe",
    target: over.target ?? "win-42",
    ttlMs: over.ttlMs ?? 60_000,
    modelTarget: over.modelTarget,
    allowProactive: over.allowProactive,
    ...(over.usage ? { usage: over.usage } : {}),
    ...(over.scope ? { scope: over.scope } : {}),
  });
  const calls = [];
  const provider = {
    async observe(target) {
      calls.push(target);
      await over.duringCapture?.();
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
    targetResolver: over.resolveTarget || over.targetValid !== undefined
      ? { isValid: over.resolveTarget ?? (() => over.targetValid) }
      : undefined,
    now,
  });
  const gateway = new ObservationGateway({
    authorizations,
    observer,
    now,
    current: () => state.stamp,
    targetFingerprint: () => state.fingerprint,
    ...(over.permissionEnabled ? { permissionEnabled: over.permissionEnabled } : {}),
  });
  return { authorizations, auth, observer, gateway, calls, state };
}

test("最近预览同时受画面与回执期限限制，过期不能凭原回执复活", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway, state } = await setup(dir, { usage: "once", ttlMs: 1_000 });
    const result = await gateway.capture("preview", auth);
    assert.equal(result.ok, true);
    gateway.remember(result.observation, result.receipt);
    const recent = gateway.latest();
    assert.equal(recent.expiresAt, auth.expiresAt);
    assert.equal(gateway.latest(), recent);
    state.now = auth.expiresAt;
    assert.equal(gateway.latest(), undefined);
    state.now -= 1;
    gateway.remember(result.observation, result.receipt);
    assert.equal(gateway.latest(), undefined);
  });
});

test("最近主动观察只用原始回执；切换模型、换人或撤权后丢弃", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway, state, authorizations } = await setup(dir, { modelTarget: "model-a", allowProactive: true });
    const initial = state.stamp;
    for (const invalidate of [
      () => { state.fingerprint = "model-b"; },
      () => { state.stamp = { ...initial, activationEpoch: 3 }; },
      () => { state.stamp = { ...initial, profileRevision: 2 }; },
      () => { state.stamp = { ...initial, runtimeNonce: "runtime-2" }; },
      () => {
        const { runtimeNonce: _runtimeNonce, ...withoutNonce } = initial;
        state.stamp = withoutNonce;
      },
      () => authorizations.revoke(auth.id),
    ]) {
      state.stamp = initial;
      state.fingerprint = "model-a";
      const result = await gateway.observe(decision(gateway.available("proactive")));
      assert.equal(result.ok, true);
      gateway.remember(result.observation, { ...result.receipt });
      assert.equal(gateway.latest(), undefined);
      gateway.remember({ ...result.observation }, result.receipt);
      assert.equal(gateway.latest().target, auth.target);
      await invalidate();
      assert.equal(gateway.latest(), undefined);
    }
  });
});

test("聊天附图不能写入最近观察；停止观察作废在途签发和迟到的预览", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway, state } = await setup(dir, { modelTarget: "model-a" });
    const current = gateway.requestIsCurrent();
    const chat = await gateway.capture("chat", auth);
    gateway.remember(chat.observation, chat.receipt);
    assert.equal(gateway.latest(), undefined);
    gateway.clear();
    assert.equal(current(), true);
    const preview = await gateway.capture("preview", gateway.available("preview"));
    gateway.invalidate();
    assert.equal(current(), false);
    gateway.remember(preview.observation, preview.receipt);
    assert.equal(gateway.latest(), undefined);
    const active = gateway.requestIsCurrent();
    state.stamp = { ...state.stamp, activationEpoch: 3 };
    assert.equal(active(), false);
  });
});

test("最近观察即使无人读取也定时释放，手动清理不影响授权", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway } = await setup(dir, { ttlMs: 10 });
    const preview = await gateway.capture("preview", auth);
    gateway.remember(preview.observation, preview.receipt);
    assert.equal(gateway.latest().target, auth.target);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(gateway.latest(), undefined);
    const again = await gateway.capture("preview", gateway.available("preview"));
    gateway.remember(again.observation, again.receipt);
    assert.equal(gateway.latest().target, auth.target);
    gateway.clear();
    assert.equal(gateway.latest(), undefined);
    assert.equal(again.isCurrent(), true);
  });
});

test("旧授权只能本地预览，不能在调用端补写模型或主动许可", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway, calls } = await setup(dir);
    const modified = { ...auth, modelTarget: "model-a", allowProactive: true };
    assert.equal(gateway.available("preview").id, auth.id);
    assert.equal(gateway.available("chat"), undefined);
    assert.equal(gateway.available("proactive"), undefined);
    assert.equal((await gateway.capture("chat", modified)).ok, false);
    assert.equal((await gateway.observe(decision(modified))).ok, false);
    assert.deepEqual(calls, []);
    assert.equal((await gateway.capture("preview", auth)).ok, true);
  });
});

test("聊天看图须匹配当前模型，且不自动允许主动观察", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway, calls, state } = await setup(dir, { modelTarget: "model-a" });
    assert.equal(gateway.available("chat").id, auth.id);
    assert.equal((await gateway.observe(decision(auth))).ok, false);
    state.fingerprint = "model-b";
    assert.equal((await gateway.capture("chat", auth)).ok, false);
    assert.equal(gateway.available("preview").id, auth.id);
    state.fingerprint = undefined;
    assert.equal(gateway.available("chat"), undefined);
    assert.deepEqual(calls, []);
  });
});

test("候选按角色和用途筛选，多个符合的目标不能由列表顺序决定", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway, calls, authorizations } = await setup(dir, { modelTarget: "model-a", allowProactive: true });
    const other = { actionId: "window.observe", target: "win-99", modelTarget: "model-a", allowProactive: true };
    await authorizations.issue({ ...other, characterId: "role-2" });
    assert.equal(gateway.available("proactive").id, auth.id);
    const second = await authorizations.issue({ ...other, characterId: "role-1" });
    for (const purpose of ["preview", "chat", "proactive"]) {
      assert.equal(gateway.available(purpose), undefined);
    }
    assert.equal((await gateway.capture("chat", second)).ok, false);
    assert.equal((await gateway.observe(decision(auth))).ok, false);
    assert.deepEqual(calls, []);
    await authorizations.revoke(second.id);
    const accepted = await gateway.observe(decision(auth));
    assert.equal(accepted.ok, true);
    assert.equal(accepted.receipt.revision, auth.revision + 1);
    assert.equal((await gateway.observe(decision(auth))).ok, false);
    assert.deepEqual(calls, [auth.target]);
  });
});

test("预览和聊天并发抢一次授权时，只捕获一次，已消耗回执仅供该请求使用", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway, calls, authorizations } = await setup(dir, {
      usage: "once", modelTarget: "model-a", allowProactive: true,
    });
    assert.equal(gateway.available("proactive"), undefined);
    const results = await Promise.all([gateway.capture("chat", auth), gateway.capture("preview", auth)]);
    const accepted = results.filter((result) => result.ok);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].isCurrent(), true);
    assert.equal(accepted[0].receipt.status, "consumed");
    assert.deepEqual(accepted[0].receipt, authorizations.get(auth.id));
    assert.equal((await gateway.capture("chat", accepted[0].receipt)).ok, false);
    assert.deepEqual(calls, [auth.target]);
  });
});

test("验证窗口尚未完成时取消、切人再切回、换模型或网关失效均不消耗", async () => {
  await withTmp(async (dir) => {
    let change;
    const { auth, state, gateway, calls, authorizations } = await setup(dir, {
      usage: "once", modelTarget: "model-a",
      resolveTarget: async () => { change(); return true; },
    });
    const controller = new AbortController();
    for (const invalidate of [
      () => gateway.invalidate(),
      () => { state.stamp = { ...state.stamp, activationEpoch: state.stamp.activationEpoch + 2 }; },
      () => { state.stamp = { ...state.stamp, profileRevision: state.stamp.profileRevision + 1 }; },
      () => { state.stamp = { ...state.stamp, runtimeNonce: "runtime-2" }; },
      () => { state.fingerprint = "model-b"; },
      () => controller.abort(),
    ]) {
      change = invalidate;
      state.fingerprint = "model-a";
      const result = await gateway.capture("chat", auth, controller.signal);
      assert.equal(result.reason, "cancelled");
      assert.deepEqual(authorizations.get(auth.id), auth);
    }
    assert.deepEqual(calls, []);
  });
});

test("主动方案在目标校验期间到期或被暂停，不能登记使用或开始捕获", async () => {
  await withTmp(async (dir) => {
    let active = true;
    const { auth, state, gateway, calls, authorizations } = await setup(dir, {
      modelTarget: "model-a", allowProactive: true,
      resolveTarget: async () => { state.now += 100; active = false; return true; },
    });
    const stale = await gateway.observe(decision(auth, { expiresAt: state.now + 100 }));
    assert.equal(stale.reason, "cancelled");
    active = true;
    const paused = await gateway.observe(decision(auth), undefined, () => active);
    assert.equal(paused.reason, "cancelled");
    assert.deepEqual(authorizations.get(auth.id), auth);
    assert.deepEqual(calls, []);
  });
});

test("一次性授权登记写盘期间取消：已消耗不可恢复，但不调用捕获", async (context) => {
  await withTmp(async (dir) => {
    const { auth, gateway, calls, authorizations } = await setup(dir, { usage: "once" });
    const controller = new AbortController();
    const write = atomicFile.writeFileAtomic;
    context.mock.method(atomicFile, "writeFileAtomic", async (target, data) => {
      controller.abort();
      return write(target, data);
    }, { times: 1 });
    const result = await gateway.capture("preview", auth, controller.signal);
    assert.equal(result.reason, "cancelled");
    assert.equal(authorizations.get(auth.id).status, "consumed");
    assert.equal((await gateway.capture("preview", auth)).ok, false);
    assert.deepEqual(calls, []);
  });
});

test("捕获中撤权、切人或变更接收模型，晚到的画面直接丢弃", async () => {
  await withTmp(async (dir) => {
    let change;
    const { auth, state, gateway, calls, authorizations } = await setup(dir, {
      modelTarget: "model-a", duringCapture: () => change(),
    });
    const original = state.stamp;
    for (const invalidate of [
      () => { state.stamp = { ...original, roleId: "role-2" }; },
      () => { state.fingerprint = "model-b"; },
      () => authorizations.revoke(auth.id),
    ]) {
      change = invalidate;
      state.stamp = original;
      state.fingerprint = "model-a";
      const result = await gateway.capture("chat", gateway.available("chat"));
      assert.equal(result.reason, "cancelled");
      assert.equal(result.observation, undefined);
    }
    assert.deepEqual(calls, [auth.target, auth.target, auth.target]);
  });
});

test("捕获后外发前重新验回执：取消、画面过期或续期均使旧结果失效", async () => {
  await withTmp(async (dir) => {
    const { auth, state, gateway, authorizations } = await setup(dir, { modelTarget: "model-a" });
    const controller = new AbortController();
    const first = await gateway.capture("chat", auth, controller.signal);
    assert.equal(first.isCurrent(), true);
    controller.abort();
    assert.equal(first.isCurrent(), false);
    const second = await gateway.capture("chat", gateway.available("chat"));
    assert.equal(second.isCurrent(), true);
    await authorizations.extend(auth.id, 100_000);
    assert.equal(second.isCurrent(), false);
    const last = await gateway.capture("chat", gateway.available("chat"));
    assert.equal(last.isCurrent(), true);
    state.now = last.observation.expiresAt;
    assert.equal(authorizations.get(auth.id).status, "available");
    assert.equal(last.isCurrent(), false);
  });
});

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

test("inspect 区分无角色、无授权、模型不匹配、多授权和主动未获准", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway, state, authorizations } = await setup(dir, { modelTarget: "model-a" });

    const ready = gateway.inspect("chat");
    assert.equal(ready.ready, true);
    assert.equal(ready.reason, "ready");
    assert.equal(ready.authorization.id, auth.id);
    assert.equal(ready.grantCount, 1);
    assert.equal(gateway.available("chat").id, auth.id);

    const preview = gateway.inspect("preview");
    assert.equal(preview.ready, true);
    assert.equal(preview.modelMismatchCount, 0);

    const proactive = gateway.inspect("proactive");
    assert.equal(proactive.ready, false);
    assert.equal(proactive.reason, "proactive_not_allowed");
    assert.equal(proactive.authorization, undefined);
    assert.equal(proactive.purposeMismatchCount, 1);
    assert.equal(gateway.available("proactive"), undefined);

    state.fingerprint = "model-b";
    const mismatch = gateway.inspect("chat");
    assert.equal(mismatch.ready, false);
    assert.equal(mismatch.reason, "model_mismatch");
    assert.equal(mismatch.modelMismatchCount, 1);
    assert.deepEqual(mismatch.eligible, []);
    assert.equal(gateway.inspect("preview").reason, "ready", "本地预览不受模型切换影响");

    state.fingerprint = "model-a";
    const second = await authorizations.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-99",
      ttlMs: 60_000,
      modelTarget: "model-a",
      allowProactive: true,
      usage: "standing",
    });
    const ambiguous = gateway.inspect("chat");
    assert.equal(ambiguous.ready, false);
    assert.equal(ambiguous.reason, "multiple_authorizations");
    assert.equal(ambiguous.eligible.length, 2);
    assert.equal(ambiguous.authorization, undefined);
    assert.equal(gateway.available("chat"), undefined);

    await authorizations.revoke(second.id);
    assert.equal(gateway.inspect("chat").reason, "ready");
    await authorizations.revoke(auth.id);
    assert.equal(gateway.inspect("chat").reason, "no_authorization");

    state.stamp = undefined;
    const noRole = gateway.inspect("chat");
    assert.equal(noRole.ready, false);
    assert.equal(noRole.reason, "no_role");
    assert.equal(noRole.grantCount, 0);
  });
});

test("屏幕观察权限关闭时立即阻断所有用途，不在捕获或观察实现中途继续执行", async () => {
  await withTmp(async (dir) => {
    let enabled = false;
    const { auth, gateway, calls } = await setup(dir, {
      modelTarget: "model-a",
      allowProactive: true,
      permissionEnabled: () => enabled,
    });

    for (const purpose of ["preview", "chat", "proactive"]) {
      const inspected = gateway.inspect(purpose);
      assert.equal(inspected.ready, false);
      assert.equal(inspected.reason, "permission_disabled");
      assert.equal(inspected.authorization, undefined);
      assert.deepEqual(inspected.eligible, []);
    }
    const capture = await gateway.capture("chat", auth);
    assert.equal(capture.ok, false);
    assert.equal(capture.reason, "permission_disabled");
    assert.match(capture.message, /设置中关闭/);
    const observe = await gateway.observe(decision(auth));
    assert.equal(observe.ok, false);
    assert.equal(observe.reason, "permission_disabled");
    assert.deepEqual(calls, []);

    enabled = true;
    assert.equal(gateway.inspect("chat").reason, "ready");
  });
});

test("捕获途中关闭屏幕观察权限时丢弃画面并阻止后续使用", async () => {
  await withTmp(async (dir) => {
    let enabled = true;
    const { auth, gateway, calls, authorizations } = await setup(dir, {
      modelTarget: "model-a",
      permissionEnabled: () => enabled,
      duringCapture: () => {
        enabled = false;
      },
    });
    const result = await gateway.capture("chat", auth);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "cancelled");
    assert.equal(result.observation, undefined);
    assert.deepEqual(calls, [auth.target]);
    assert.equal(authorizations.get(auth.id).status, "available");
    assert.equal(gateway.inspect("chat").reason, "permission_disabled");
  });
});

test("执行入口复用 inspect 的真实阻断原因，且不擅自选择多个目标", async () => {
  await withTmp(async (dir) => {
    const { auth, gateway, state, authorizations } = await setup(dir, { modelTarget: "model-a" });

    state.fingerprint = "model-b";
    const mismatchCapture = await gateway.capture("chat", auth);
    assert.equal(mismatchCapture.ok, false);
    assert.equal(mismatchCapture.reason, "model_mismatch");
    assert.match(mismatchCapture.message, /仍绑定旧模型/);
    const mismatchObserve = await gateway.observe(decision(auth));
    assert.equal(mismatchObserve.reason, "model_mismatch");

    state.fingerprint = "model-a";
    const proactive = await gateway.observe(decision(auth));
    assert.equal(proactive.ok, false);
    assert.equal(proactive.reason, "proactive_not_allowed");
    assert.match(proactive.message, /未允许主动观察/);

    const second = await authorizations.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-99",
      ttlMs: 60_000,
      modelTarget: "model-a",
      allowProactive: true,
      usage: "standing",
    });
    const third = await authorizations.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-77",
      ttlMs: 60_000,
      modelTarget: "model-a",
      allowProactive: true,
      usage: "standing",
    });
    const ambiguousCapture = await gateway.capture("chat", auth);
    assert.equal(ambiguousCapture.reason, "multiple_authorizations");
    assert.match(ambiguousCapture.message, /屏幕观察状态异常/);
    const ambiguousObserve = await gateway.observe(decision(auth));
    assert.equal(ambiguousObserve.reason, "multiple_authorizations");

    await authorizations.revoke(second.id);
    await authorizations.revoke(third.id);
    await authorizations.revoke(auth.id);
    const none = await gateway.observe(decision(auth));
    assert.equal(none.reason, "no_authorization");
    assert.match(none.message, /屏幕观察尚未就绪/);

    state.stamp = undefined;
    const noRole = await gateway.capture("preview", auth);
    assert.equal(noRole.reason, "no_role");
    assert.match(noRole.message, /没有当前数字人/);
  });
});
