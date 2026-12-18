import assert from "node:assert/strict";
import { test } from "node:test";

import { DeepSeekHarnessAdapter } from "../dist/main/agents/adapters/deepseek-harness.js";

function makeBridge(snapshot) {
  return {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    cancel: async () => ({ ok: true, message: "" }),
  };
}

const baseSession = {
  id: "session-abc",
  label: "demo",
  live: true,
  status: "running",
  state: "working",
  confidence: "observed",
  turn: 1,
  step: 2,
  pendingTools: 0,
  updatedAt: Date.now(),
  lastSeq: 7,
  activity: { kind: "tool", label: "bash · npm test", toolName: "bash" },
};

test("桥接插件：审批存在时 waiting 且证据带审批内容；否则沿用插件过程", () => {
  const events = [];
  const ctx = {
    emit: (e) => events.push(e),
    reportError: () => {},
    now: () => Date.now(),
  };

  const empty = makeBridge({ connected: true, approvals: [], sessions: [baseSession] });
  const a = new DeepSeekHarnessAdapter({ bridge: empty });
  a.ctxRef.ctx = ctx;
  a.emitBridge(ctx);
  assert.equal(events.length, 1);
  assert.equal(events[0].state, "working");
  assert.equal(events[0].eventId, undefined);
  assert.equal(events[0].agent.key, "deepseek-harness:abc");
  assert.match(events[0].evidence.raw, /npm test/);
  assert.equal(events[0].seq, 7);
  assert.equal(a.bridgeOwns("abc"), true);
  assert.equal(a.bridgeOwns("other"), false);

  events.length = 0;
  const withApproval = makeBridge({
    connected: true,
    approvals: [
      {
        id: "ap-1",
        sessionId: "session-abc",
        toolName: "bash",
        detail: "bash · rm -rf build",
        reason: "需要在工作区外执行命令",
        askedAt: Date.now(),
      },
    ],
    sessions: [baseSession],
  });
  const b = new DeepSeekHarnessAdapter({ bridge: withApproval });
  b.ctxRef.ctx = ctx;
  b.emitBridge(ctx);
  assert.equal(events.length, 1);
  assert.equal(events[0].state, "waiting");
  assert.equal(events[0].eventId, "ap-1");
  assert.match(events[0].evidence.raw, /待审批：bash · rm -rf build/);
  assert.match(events[0].evidence.raw, /工作区外/);
  b.ctxRef.ctx = { ...ctx };
  b.emitBridge(ctx);
  assert.equal(events.length, 1);
});

test("桥接未连接时不产生事件（projcache 观察器兜底）", () => {
  const events = [];
  const adapter = new DeepSeekHarnessAdapter({
    bridge: makeBridge({ connected: false, approvals: [], sessions: [] }),
  });
  adapter.ctxRef.ctx = { emit: (e) => events.push(e), reportError: () => {}, now: () => 0 };
  adapter.emitBridge(adapter.ctxRef.ctx);
  assert.equal(events.length, 0);
});
