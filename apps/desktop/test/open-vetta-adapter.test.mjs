import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test } from "node:test";

import { AGENT_SCHEMA } from "@desktop-pet/core";
import { OpenVettaAdapter } from "../dist/main/agents/adapters/open-vetta.js";

function freePorts() {
  const base = 29000 + Math.floor(Math.random() * 1000) * 10;
  return Array.from({ length: 10 }, (_, i) => base + i);
}

async function startAdapter(now = () => 1000) {
  const events = [];
  const errors = [];
  const adapter = new OpenVettaAdapter({ ports: freePorts(), appVersion: "0.3.0", now });
  await adapter.start({
    emit: (e) => events.push(e),
    reportError: (m) => errors.push(m),
    now,
  });
  const port = adapter.plugin().port;
  return { adapter, port, events, errors };
}

async function send(port, events) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/events`, {
    method: "POST",
    headers: { "x-lingwu-bridge": "1", "content-type": "application/json" },
    body: JSON.stringify({ schema: "lingwu-ingest/1", plugin: { id: "lingwu-plugin-vetta", version: "0.1.0" }, events }),
  });
  return { status: res.status, json: await res.json() };
}

async function sendHello(port, version = "0.6.53") {
  const res = await fetch(`http://127.0.0.1:${port}/v1/hello`, {
    method: "POST",
    headers: { "x-lingwu-bridge": "1", "content-type": "application/json" },
    body: JSON.stringify({ plugin: { id: "lingwu-plugin-vetta", version } }),
  });
  return { status: res.status, json: await res.json() };
}

test("合法事件 → AgentEvent；别名归一化；未知状态丢弃", async () => {
  const { adapter, port, events } = await startAdapter();
  try {
    const res = await send(port, [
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
    assert.match(adapter.status().detail, /已连接/);
    assert.match(adapter.status().detail, /插件 v0\.1\.0/);
    assert.equal(adapter.isConnected(), true);
  } finally {
    await adapter.stop();
  }
});

test("整批无效事件不会把插件误判为已连接", async () => {
  const { adapter, port, events } = await startAdapter();
  try {
    const res = await send(port, [{ session: "s1", state: "sleeping" }, null]);
    assert.equal(res.status, 200);
    assert.equal(res.json.dropped, 2);
    assert.equal(events.length, 0);
    assert.equal(adapter.isConnected(), false);
    assert.match(adapter.status().detail, /等待 lingwu-plugin-vetta/);
  } finally {
    await adapter.stop();
  }
});

test("握手后长时间空闲仍保持已连接，不会因 45 秒无事件误掉线", async () => {
  let clock = 1000;
  const { adapter, port } = await startAdapter(() => clock);
  try {
    const hello = await sendHello(port);
    assert.equal(hello.status, 200);
    assert.equal(adapter.isConnected(), true);
    clock += 24 * 60 * 60 * 1000;
    assert.equal(adapter.isConnected(), true);
    assert.match(adapter.status().detail, /已连接/);
  } finally {
    await adapter.stop();
  }
});

test("stop 期间在途 hello 完成也不能重新写活连接态", async () => {
  const { adapter, port, events } = await startAdapter();
  const body = JSON.stringify({ plugin: { id: "lingwu-plugin-vetta", version: "0.6.53" } });
  let stopping;
  const response = new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/hello",
        method: "POST",
        headers: {
          "x-lingwu-bridge": "1",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          connection: "close",
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.write(body.slice(0, 12));
    setTimeout(() => {
      stopping = adapter.stop();
      req.end(body.slice(12));
    }, 40);
  });
  try {
    const status = await response;
    await stopping;
    assert.equal(status, 200);
    assert.equal(adapter.isConnected(), false);
    assert.equal(events.length, 0);
    assert.match(adapter.status().detail, /等待 lingwu-plugin-vetta/);
  } finally {
    await adapter.stop();
  }
});

test("没有插件连接时 detail 提示等待 lingwu-plugin-vetta，且不存在 pairing 方法", async () => {
  const { adapter, port } = await startAdapter();
  try {
    assert.ok(port > 0);
    assert.equal(adapter.isConnected(), false);
    assert.match(adapter.status().detail, /等待 lingwu-plugin-vetta/);
    assert.equal(typeof adapter.resetPairing, "undefined");
    assert.equal(typeof adapter.pairing, "undefined");
  } finally {
    await adapter.stop();
  }
});

test("缺少桥接头的请求被 403", async () => {
  const { adapter, port } = await startAdapter();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/selftest`);
    assert.equal(res.status, 403);
  } finally {
    await adapter.stop();
  }
});

test("open-vetta 0.6.53 附带 Fetch Metadata 请求头可完成握手并上报事件", async () => {
  const { adapter, port, events } = await startAdapter();
  const headers = {
    "content-type": "application/json",
    "x-lingwu-bridge": "1",
    "sec-fetch-site": "none",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
  };
  try {
    const before = await fetch(`http://127.0.0.1:${port}/v1/selftest`, { headers });
    assert.equal(before.status, 200);
    assert.equal((await before.json()).lastEventAt, null);
    assert.equal(adapter.isConnected(), false);

    const hello = await fetch(`http://127.0.0.1:${port}/v1/hello`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plugin: { id: "lingwu-plugin-vetta", version: "0.6.53" } }),
    });
    assert.equal(hello.status, 200);
    assert.equal(adapter.isConnected(), true);
    assert.equal(adapter.plugin().version, "0.6.53");

    const reported = await fetch(`http://127.0.0.1:${port}/v1/events`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        schema: "lingwu-ingest/1",
        plugin: { id: "lingwu-plugin-vetta", version: "0.6.53" },
        events: [{ session: "s1", cwd: "/work/demo", state: "working", seq: 7 }],
      }),
    });
    assert.equal(reported.status, 200);
    assert.deepEqual(await reported.json(), { ok: true, dropped: 0 });
    assert.equal(events.length, 1);
    assert.equal(events[0].schema, AGENT_SCHEMA);
    assert.equal(events[0].adapterId, "open-vetta");
    assert.equal(events[0].agent.key, "open-vetta:s1");
    assert.equal(events[0].state, "working");

    const after = await fetch(`http://127.0.0.1:${port}/v1/selftest`, { headers });
    assert.equal(after.status, 200);
    assert.equal(typeof (await after.json()).lastEventAt, "number");
  } finally {
    await adapter.stop();
  }
});
