import assert from "node:assert/strict";
import { test } from "node:test";

import { CompanionRuntime } from "../dist/main/companion-runtime.js";

function setup(result) {
  const stamp = {
    roleId: "role-1",
    activationEpoch: 1,
    profileRevision: 1,
    runtimeNonce: "runtime-1",
  };
  const changes = [];
  const companion = new CompanionRuntime({
    roles: {
      current: () => ({ stamp }),
      isCurrent: expected => expected?.runtimeNonce === stamp.runtimeNonce,
    },
    initiatives: {
      runReturn: async () => result,
      runTimed: async () => result,
      cancelPending() {},
      invalidate() {},
      isPaused: () => false,
      setPaused() {},
      ignoreCurrent: () => false,
    },
    chats: [],
    preferences: () => ({ proactive: true }),
    invalidateObservation() {},
    onChanged: () => changes.push(companion.status()),
    now: () => 1234,
  });
  return { companion, changes };
}

test("主动观察成功时把模型摘要留在内存状态，供界面与验收读取", async () => {
  const { companion, changes } = setup({
    ok: true,
    actionId: "bubble.say",
    reason: "accepted",
    summary: "  当前页是\u0000测试报告，\n进度为 42%。  ",
  });
  await companion.trigger("return");
  assert.deepEqual(companion.status().last, {
    at: 1234,
    ok: true,
    actionId: "bubble.say",
    reason: "accepted",
    summary: "当前页是 测试报告， 进度为 42%。",
  });
  assert.equal(changes.length, 1);
});

test("主动摘要截断到 280 字，未开口或失败时仍保留已经生成的分析摘要", async () => {
  const long = setup({
    ok: true,
    actionId: "bubble.say",
    summary: "摘".repeat(320),
  });
  await long.companion.trigger("timed");
  assert.equal([...long.companion.status().last.summary].length, 280);
  assert.match(long.companion.status().last.summary, /…$/);

  const blocked = setup({
    ok: false,
    actionId: "bubble.say",
    reason: "blocked_by_agent",
    summary: "画面里是测试报告，进度 42%。",
  });
  await blocked.companion.trigger("return");
  assert.equal(blocked.companion.status().last.ok, false);
  assert.equal(blocked.companion.status().last.reason, "blocked_by_agent");
  assert.equal(blocked.companion.status().last.summary, "画面里是测试报告，进度 42%。");

  const failed = setup({ ok: false, reason: "below_threshold" });
  await failed.companion.trigger("return");
  assert.equal(failed.companion.status().last.ok, false);
  assert.equal(failed.companion.status().last.summary, undefined);
});
