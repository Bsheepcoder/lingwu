import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test } from "node:test";

import { IngestServer, isLoopbackHost } from "../dist/main/agents/ingest-server.js";

function freePorts() {
  const base = 28000 + Math.floor(Math.random() * 1000) * 10;
  return Array.from({ length: 10 }, (_, i) => base + i);
}

async function withServer(opts, fn) {
  const accepted = [];
  const server = new IngestServer({
    appVersion: "0.3.0",
    ports: opts.ports ?? freePorts(),
    onEvents: (events, meta) => {
      accepted.push({ events, meta });
      return events.filter((e) => e && typeof e === "object").length;
    },
    onHello: opts.onHello,
    onActivity: opts.onActivity,
    bodyTimeoutMs: opts.bodyTimeoutMs,
    stopTimeoutMs: opts.stopTimeoutMs,
  });
  const port = await server.start();
  try {
    await fn({ server, port, accepted });
  } finally {
    await server.stop();
  }
}

const H = { "content-type": "application/json", "x-lingwu-bridge": "1" };
const post = (port, pathname, body, extra = {}) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, { method: "POST", headers: { ...H, ...extra }, body });
const get = (port, pathname, headers = H) => fetch(`http://127.0.0.1:${port}${pathname}`, { headers });

function startPartialPost(port) {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/events",
        method: "POST",
        headers: { ...H, "transfer-encoding": "chunked" },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on("error", () => resolve({ status: 0, text: "" }));
    req.write('{"schema":"lingwu-ingest/1","events":[');
  });
}

test("缺桥接头、带 Origin 或网页 Sec-Fetch-Site → 403；正常头 selftest 200", async () => {
  await withServer({}, async ({ port }) => {
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/selftest`)).status, 403);
    assert.equal((await get(port, "/v1/selftest", { "x-lingwu-bridge": "0" })).status, 403);
    assert.equal((await get(port, "/v1/selftest", { ...H, origin: "http://evil.example" })).status, 403);
    for (const site of ["same-origin", "same-site", "cross-site"]) {
      assert.equal(
        (
          await get(port, "/v1/selftest", {
            ...H,
            "sec-fetch-site": site,
            "sec-fetch-mode": "cors",
            "sec-fetch-dest": "empty",
          })
        ).status,
        403,
      );
    }
    const ok = await get(port, "/v1/selftest");
    assert.equal(ok.status, 200);
    const json = await ok.json();
    assert.equal(json.protocol, "lingwu-ingest/1");
    assert.equal(json.appVersion, "0.3.0");
  });
});

test("Host 必须是回环名：DNS rebinding 与外部网页拿不到桥接口", async () => {
  assert.equal(isLoopbackHost("127.0.0.1:18731"), true);
  assert.equal(isLoopbackHost("localhost:18731"), true);
  assert.equal(isLoopbackHost("[::1]:18731"), true);
  assert.equal(isLoopbackHost("evil.example:18731"), false);
  assert.equal(isLoopbackHost(undefined), false);

  await withServer({}, async ({ port }) => {
    const viaHost = (host) =>
      new Promise((resolve) => {
        const req = httpRequest(
          { host: "127.0.0.1", port, path: "/v1/selftest", headers: { ...H, host } },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on("error", () => resolve(0));
        req.end();
      });

    assert.equal(await viaHost(`evil.example:${port}`), 403);
    assert.equal(await viaHost(`127.0.0.1:${port}`), 200);
    assert.equal(await viaHost(`localhost:${port}`), 200);
  });
});

test("open-vetta 0.6.53 附带 Sec-Fetch-Site: none 可完成握手和事件上报", async () => {
  await withServer({}, async ({ port, accepted, server }) => {
    const pluginHeaders = {
      ...H,
      "sec-fetch-site": "none",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
    };
    assert.equal((await get(port, "/v1/selftest", { "sec-fetch-site": "none" })).status, 403);
    assert.equal(
      (await get(port, "/v1/selftest", { ...pluginHeaders, origin: "http://127.0.0.1:18731" })).status,
      403,
    );

    const before = await get(port, "/v1/selftest", pluginHeaders);
    assert.equal(before.status, 200);
    assert.equal((await before.json()).lastEventAt, null);

    const hello = await post(
      port,
      "/v1/hello",
      JSON.stringify({ plugin: { id: "lingwu-plugin-vetta", version: "0.6.53" } }),
      pluginHeaders,
    );
    assert.equal(hello.status, 200);

    const events = await post(
      port,
      "/v1/events",
      JSON.stringify({
        schema: "lingwu-ingest/1",
        plugin: { id: "lingwu-plugin-vetta", version: "0.6.53" },
        events: [{ session: "s1", state: "working" }],
      }),
      { "sec-fetch-site": "none", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" },
    );
    assert.equal(events.status, 200);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].meta.plugin.version, "0.6.53");

    const after = await get(port, "/v1/selftest", pluginHeaders);
    assert.equal(after.status, 200);
    assert.equal(typeof (await after.json()).lastEventAt, "number");
    assert.equal(typeof server.lastEventTime(), "number");
  });
});

test("hello 返回宿主版本与协议", async () => {
  let hello = null;
  await withServer({ onHello: (m) => (hello = m) }, async ({ port }) => {
    const res = await post(port, "/v1/hello", JSON.stringify({ plugin: { id: "lingwu-plugin-vetta", version: "0.1.0" } }));
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.appVersion, "0.3.0");
    assert.equal(json.protocol, "lingwu-ingest/1");
    assert.equal(hello.plugin.version, "0.1.0");
    assert.ok(Array.isArray(json.ports));
  });
});

test("坏 JSON → 400；schema 不匹配 → 400；坏条目计入 dropped", async () => {
  await withServer({}, async ({ port, accepted }) => {
    assert.equal((await post(port, "/v1/events", "{not json")).status, 400);
    assert.equal((await post(port, "/v1/events", JSON.stringify({ schema: "x", events: [] }))).status, 400);
    const ok = await post(
      port,
      "/v1/events",
      JSON.stringify({ schema: "lingwu-ingest/1", plugin: { id: "p", version: "1" }, events: [{ state: "working" }, null, 3] }),
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, dropped: 2 });
    assert.equal(accepted.length, 1);
  });
});

test("全部条目无效时不刷新 lastEventAt，也不触发活动回调", async () => {
  let activity = 0;
  await withServer({ onActivity: () => (activity += 1) }, async ({ port, server }) => {
    const res = await post(
      port,
      "/v1/events",
      JSON.stringify({ schema: "lingwu-ingest/1", events: [null, 3] }),
    );
    assert.deepEqual(await res.json(), { ok: true, dropped: 2 });
    assert.equal(server.lastEventTime(), undefined);
    assert.equal(activity, 0);

    const empty = await post(port, "/v1/events", JSON.stringify({ schema: "lingwu-ingest/1", events: [] }));
    assert.equal(empty.status, 200);
    assert.equal(server.lastEventTime(), undefined);
    assert.equal(activity, 0);
  });
});

test("请求体迟迟不结束 → 408，服务仍可继续处理请求", async () => {
  await withServer({ bodyTimeoutMs: 60 }, async ({ port, server }) => {
    const partial = await startPartialPost(port);
    assert.equal(partial.status, 408);
    assert.deepEqual(JSON.parse(partial.text), { ok: false, error: "request-timeout" });
    assert.equal(server.lastEventTime(), undefined);
    assert.equal((await get(port, "/v1/selftest")).status, 200);
  });
});

test("stop 在宽限期后主动断开半开请求，不无限等待", async () => {
  const server = new IngestServer({
    appVersion: "0.3.0",
    ports: freePorts(),
    onEvents: () => 0,
    stopTimeoutMs: 50,
    bodyTimeoutMs: 5_000,
  });
  const port = await server.start();
  void startPartialPost(port);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const startedAt = Date.now();
  await server.stop();
  assert.ok(Date.now() - startedAt < 1_000);
  assert.equal(server.port(), undefined);
});

test("超过 64KB → 413", async () => {
  await withServer({}, async ({ port }) => {
    const big = "x".repeat(70 * 1024);
    const res = await post(port, "/v1/events", JSON.stringify({ schema: "lingwu-ingest/1", events: [big] }));
    assert.equal(res.status, 413);
  });
});

test("限流：突发 60 后返回 429", async () => {
  await withServer({}, async ({ port }) => {
    let saw429 = false;
    const body = JSON.stringify({ schema: "lingwu-ingest/1", events: [] });
    for (let i = 0; i < 80; i += 1) {
      const res = await post(port, "/v1/events", body);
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
  const blocker = new IngestServer({ appVersion: "x", ports: [ports[0]], onEvents: () => 0 });
  await blocker.start();
  try {
    await withServer({ ports: ports.slice(0, 2) }, async ({ port }) => {
      assert.equal(port, ports[1]);
    });
  } finally {
    await blocker.stop();
  }
});
