import assert from "node:assert/strict";
import { test } from "node:test";

import { AGENT_SCHEMA } from "@desktop-pet/core";
import { OpenVettaAdapter } from "../dist/main/agents/adapters/open-vetta.js";
import { generatePairingCode } from "../dist/main/agents/pairing.js";

function freePorts() {
  const base = 29000 + Math.floor(Math.random() * 1000) * 10;
  return Array.from({ length: 10 }, (_, i) => base + i);
}

async function startAdapter() {
  const code = generatePairingCode();
  const events = [];
  const errors = [];
  const adapter = new OpenVettaAdapter({ code, ports: freePorts(), appVersion: "0.2.6", now: () => 1000, observe: false });
  await adapter.start({
    emit: (e) => events.push(e),
    reportError: (m) => errors.push(m),
    now: () => 1000,
  });
  const port = adapter.pairing().boundPort;
  return { adapter, code, port, events, errors };
}

async function send(port, code, events) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/events`, {
    method: "POST",
    headers: { authorization: `Bearer ${code}`, "content-type": "application/json" },
    body: JSON.stringify({ schema: "lingwu-ingest/1", plugin: { id: "lingwu-pet-bridge", version: "0.1.0" }, events }),
  });
  return { status: res.status, json: await res.json() };
}

test("合法事件 → AgentEvent；别名归一化；未知状态丢弃", async () => {
  const { adapter, code, port, events } = await startAdapter();
  try {
    const res = await send(port, code, [
      { session: "s1", cwd: "/Users/me/demo", state: "waiting_input", ts: 123, seq: 2, evidence: { kind: "tool", raw: "edit" } },
      { session: "s2", state: "success", ts: 124 },
      { session: "s3", state: "sleeping" },
      { session: "s4", state: "working", confidence: "inferred" },
    ]);
    assert.equal(res.status, 200);
    assert.equal(res.json.dropped, 1);
    assert.equal(events.length, 3);
    const e = events[0];
    assert.equal(e.schema, AGENT_SCHEMA);
    assert.equal(e.adapterId, "open-vetta");
    assert.equal(e.agent.key, "open-vetta:s1");
    assert.equal(e.agent.label, "demo");
    assert.equal(e.state, "waiting");
    assert.equal(e.confidence, "observed");
    assert.equal(e.evidence.raw, "edit");
    assert.equal(e.seq, 2);
    assert.equal(events[1].state, "done");
    assert.equal(events[2].confidence, "inferred");
    assert.match(adapter.status().detail, /待连接|等待连接|已连接/);
    assert.match(adapter.status().detail, /插件 v0\.1\.0/);
  } finally {
    await adapter.stop();
  }
});

test("重置配对码后旧码立即失效", async () => {
  const { adapter, code, port } = await startAdapter();
  try {
    const before = await fetch(`http://127.0.0.1:${port}/v1/selftest`, { headers: { authorization: `Bearer ${code}` } });
    assert.equal(before.status, 200);
    const next = await adapter.resetPairing();
    assert.notEqual(next.code, code);
    assert.match(next.code, /^lw_[A-Za-z0-9_-]{32}$/);
    const oldPort = adapter.pairing().boundPort;
    const res = await fetch(`http://127.0.0.1:${oldPort}/v1/selftest`, { headers: { authorization: `Bearer ${code}` } });
    assert.equal(res.status, 401);
  } finally {
    await adapter.stop();
  }
});
