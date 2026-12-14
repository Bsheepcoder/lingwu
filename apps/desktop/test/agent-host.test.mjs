import assert from "node:assert/strict";
import { test } from "node:test";

import { AgentHost } from "../dist/main/agents/agent-host.js";
import { SessionStore } from "../dist/main/agents/session-store.js";

const evt = (adapterId, session, state, ts) => ({
  schema: "lingwu-agent/1",
  adapterId,
  agent: { key: `${adapterId}:${session}`, session, cwd: "D:\\ws", label: "ws" },
  state,
  confidence: "observed",
  ts,
});

function makeSink() {
  const calls = [];
  let active = false;
  return {
    calls,
    get active() {
      return active;
    },
    apply(state, source) {
      calls.push({ state, source });
    },
    setAgentActive(v) {
      active = v;
    },
    last() {
      return calls[calls.length - 1];
    },
  };
}

test("ingest → 按焦点喂给 StateHost，并打开衰减", () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => ({ enabled: true, adapters: {} }),
    now: () => 1000,
    sweepMs: 1e9,
  });
  host.ingest(evt("dsh", "s1", "working", 1000));
  assert.equal(sink.active, true);
  assert.equal(sink.last().state, "working");
  assert.equal(sink.last().source, "agent:dsh");
});

test("跨会话/跨 Agent 取最高优先级焦点", () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => ({ enabled: true, adapters: {} }),
    now: () => 1000,
    sweepMs: 1e9,
  });
  host.ingest(evt("dsh", "a", "working", 1000));
  host.ingest(evt("codex", "b", "waiting", 1000));
  assert.equal(sink.last().state, "waiting");
  const st = host.status();
  assert.equal(st.focusKey, "codex:b");
  assert.equal(st.sessions.length, 2);
});

test("非法状态事件被忽略（不喂给 sink）", () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => ({ enabled: true, adapters: {} }),
    now: () => 1,
    sweepMs: 1e9,
  });
  host.ingest({ ...evt("dsh", "x", "sleeping", 1) });
  assert.equal(sink.calls.length, 0);
});

test("SessionStore：prune 过期、focus 优先级与平手取最新", () => {
  const s = new SessionStore();
  s.upsert({ key: "a", adapterId: "dsh", state: "idle", confidence: "observed", updatedAt: 10 });
  s.upsert({ key: "b", adapterId: "dsh", state: "working", confidence: "observed", updatedAt: 20 });
  s.upsert({ key: "c", adapterId: "dsh", state: "working", confidence: "observed", updatedAt: 30 });
  // 活跃窗口 [25,∞)：只剩 c
  assert.equal(s.focus(25).key, "c");
  // 窗口 [15,∞)：b/c 同为 working，取更新（c）
  assert.equal(s.focus(15).key, "c");
  assert.equal(s.focus(0).key, "c");
  const removed = s.prune(15);
  assert.deepEqual(removed, ["a"]);
  assert.equal(s.get("a"), undefined);
});

test("会话变化投影为 AgentFacts 给感知层", () => {
  const facts = [];
  const host = new AgentHost({
    sink: { apply() {}, setAgentActive() {} },
    settings: () => ({ enabled: true, adapters: {} }),
    now: () => 1000,
    sweepMs: 1e9,
    onSessions: (f) => {
      facts.length = 0;
      facts.push(...f);
    },
  });
  host.ingest(evt("dsh", "s1", "working", 1000));
  assert.equal(facts.length, 1);
  assert.equal(facts[0].id, "dsh");
  assert.equal(facts[0].state, "working");
  assert.equal(facts[0].confidence, "observed");
});

test("关闭总闸清空会话并交还心跳衰减", async () => {
  const sink = makeSink();
  const facts = [];
  let enabled = true;
  const host = new AgentHost({
    sink,
    settings: () => ({ enabled, adapters: {} }),
    now: () => 1000,
    sweepMs: 1e9,
    onSessions: (f) => {
      facts.length = 0;
      facts.push(...f);
    },
  });
  host.ingest(evt("dsh", "s1", "working", 1000));
  assert.equal(facts.length, 1);
  enabled = false;
  await host.applySettings();
  assert.equal(facts.length, 0);
  assert.equal(host.status().sessions.length, 0);
  assert.equal(host.status().focusKey, undefined);
  assert.equal(sink.active, false);
});
