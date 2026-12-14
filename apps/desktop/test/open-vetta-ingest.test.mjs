import assert from "node:assert/strict";
import { test } from "node:test";

import { IngestServer } from "../dist/main/agents/ingest-server.js";
import { generatePairingCode } from "../dist/main/agents/pairing.js";

function freePorts() {
  // 用高位端口避免与本机真实服务冲突
  const base = 28000 + Math.floor(Math.random() * 1000) * 10;
  return Array.from({ length: 10 }, (_, i) => base + i);
}

async function withServer(opts, fn) {
  const code = opts.code ?? generatePairingCode();
  const accepted = [];
  const server = new IngestServer({
    token: code,
    appVersion: "0.2.6",
    ports: opts.ports ?? freePorts(),
    onEvents: (events, meta) => {
      accepted.push({ events, meta });
      return events.filter((e) => e && typeof e === "object").length;
    },
    onHello: opts.onHello,
  });
  const port = await server.start();
  try {
    await fn({ server, port, code, accepted });
  } finally {
    await server.stop();
  }
}

const post = (port, code, pathname, body, extra = {}) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: { authorization: `Bearer ${code}`, "content-type": "application/json", ...extra },
    body,
  });

test("无码 / 错码 → 401（不区分原因）", async () => {
  await withServer({}, async ({ port, code }) => {
    const noAuth = await fetch(`http://127.0.0.1:${port}/v1/selftest`);
    assert.equal(noAuth.status, 401);
    const wrong = await fetch(`http://127.0.0.1:${port}/v1/selftest`, {
      headers: { authorization: `Bearer ${generatePairingCode()}` },
    });
    assert.equal(wrong.status, 401);
    const ok = await fetch(`http://127.0.0.1:${port}/v1/selftest`, {
      headers: { authorization: `Bearer ${code}` },
    });
    assert.equal(ok.status, 200);
    const json = await ok.json();
    assert.equal(json.protocol, "lingwu-ingest/1");
  });
});

test("hello 返回宿主版本与协议", async () => {
  let hello = null;
  await withServer({ onHello: (m) => (hello = m) }, async ({ port, code }) => {
    const res = await post(port, code, "/v1/hello", JSON.stringify({ plugin: { id: "lingwu-pet-bridge", version: "0.1.0" } }));
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.appVersion, "0.2.6");
    assert.equal(json.protocol, "lingwu-ingest/1");
    assert.equal(hello.plugin.version, "0.1.0");
    assert.ok(Array.isArray(json.ports));
  });
});

test("坏 JSON → 400；schema 不匹配 → 400；坏条目计入 dropped", async () => {
  await withServer({}, async ({ port, code, accepted }) => {
    const bad = await post(port, code, "/v1/events", "{not json");
    assert.equal(bad.status, 400);
    const wrongSchema = await post(port, code, "/v1/events", JSON.stringify({ schema: "x", events: [] }));
    assert.equal(wrongSchema.status, 400);

    const ok = await post(
      port,
      code,
      "/v1/events",
      JSON.stringify({ schema: "lingwu-ingest/1", plugin: { id: "p", version: "1" }, events: [{ state: "working" }, null, 3] }),
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, dropped: 2 });
    assert.equal(accepted.length, 1);
  });
});

test("超过 64KB → 413", async () => {
  await withServer({}, async ({ port, code }) => {
    const big = "x".repeat(70 * 1024);
    const res = await post(port, code, "/v1/events", JSON.stringify({ schema: "lingwu-ingest/1", events: [big] }));
    assert.equal(res.status, 413);
  });
});

test("限流：突发 60 后返回 429", async () => {
  await withServer({}, async ({ port, code }) => {
    let saw429 = false;
    const body = JSON.stringify({ schema: "lingwu-ingest/1", events: [] });
    for (let i = 0; i < 80; i += 1) {
      const res = await post(port, code, "/v1/events", body);
      if (res.status === 429) {
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true);
  });
});

test("端口被占时顺延到下一个端口", async () => {
  const ports = freePorts();
  const blocker = new IngestServer({ token: generatePairingCode(), appVersion: "x", ports: [ports[0]], onEvents: () => 0 });
  await blocker.start();
  try {
    await withServer({ ports: ports.slice(0, 2) }, async ({ port }) => {
      assert.equal(port, ports[1]);
    });
  } finally {
    await blocker.stop();
  }
});
