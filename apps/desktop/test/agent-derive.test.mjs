import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveHarnessState } from "../dist/main/agents/adapters/deepseek-harness.derive.js";

const rows = (over = {}) => ({
  turnBoundary: { ver: 2, seq: 10, val: { openTurnStartSeq: 4, lastStepBoundary: { kind: "start", seq: 9 }, lastTurn: 1 } },
  sessionStats: { ver: 1, seq: 10, val: { turns: 1, openStep: null, pendingCalls: {} } },
  userQuestions: { ver: 2, seq: 10, val: { questions: { active: [], settled: [] } } },
  goal: { ver: 6, seq: 10, val: { failure: null } },
  ...over,
});

test("openStep 非空 → thinking", () => {
  const d = deriveHarnessState(
    rows({ sessionStats: { ver: 1, seq: 10, val: { turns: 1, openStep: { step: 5 }, pendingCalls: {} } } }),
  );
  assert.equal(d.state, "thinking");
  assert.equal(d.confidence, "observed");
});

test("pendingCalls 非空 → working（且优先于 thinking）", () => {
  const d = deriveHarnessState(
    rows({
      sessionStats: {
        ver: 1,
        seq: 10,
        val: { turns: 1, openStep: { step: 6 }, pendingCalls: { call_1: 123 } },
      },
    }),
  );
  assert.equal(d.state, "working");
  assert.equal(d.pending, 1);
});

test("userQuestions.active 非空 → waiting（最高优先）", () => {
  const d = deriveHarnessState(
    rows({
      sessionStats: { ver: 1, seq: 10, val: { turns: 1, openStep: { step: 6 }, pendingCalls: { c: 1 } } },
      userQuestions: { ver: 2, seq: 10, val: { questions: { active: [{}, {}], settled: [] } } },
    }),
  );
  assert.equal(d.state, "waiting");
});

test("goal.failure → error", () => {
  const d = deriveHarnessState(rows({ goal: { ver: 6, seq: 10, val: { failure: { reason: "boom" } } } }));
  assert.equal(d.state, "error");
});

test("回合结束、无工具无 step → idle", () => {
  const d = deriveHarnessState(
    rows({
      turnBoundary: { ver: 2, seq: 20, val: { openTurnStartSeq: null, lastStepBoundary: { kind: "end", seq: 19 }, lastTurn: 1 } },
      sessionStats: { ver: 1, seq: 20, val: { turns: 1, openStep: null, pendingCalls: {} } },
    }),
  );
  assert.equal(d.state, "idle");
});
