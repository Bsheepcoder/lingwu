import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { DshBridgeClient } from "../dist/main/agents/dsh-bridge.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForSnapshot(client, predicate) {
  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline) {
    const snap = client.snapshot();
    if (predicate(snap)) return snap;
    await wait(20);
  }
  throw new Error(`等待桥接快照超时：${JSON.stringify(client.snapshot())}`);
}

test("DshBridgeClient：读取发现文件、轮询 /state、按短 id 取消会话", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-bridge-"));
  const token = "test-token";
  const controlCalls = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    if (req.method === "GET" && req.url === "/state") {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          schema: "lingwu-dsh-plugin/1",
          plugin: { name: "lingwu-plugin-dsh", version: "0.1.0" },
          sessions: [
            {
              id: "session-abc",
              label: "demo",
              live: true,
              status: "running",
              state: "waiting",
              turn: 1,
              step: 2,
              pendingTools: 1,
              updatedAt: 1000,
              lastSeq: 7,
              activity: { kind: "approval", label: "bash · npm test", toolName: "bash" },
            },
          ],
          approvals: [
            {
              id: "ap-1",
              sessionId: "session-abc",
              toolName: "bash",
              detail: "bash · npm test",
              reason: "需要审批",
              askedAt: 1000,
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/control") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const payload = JSON.parse(body);
        controlCalls.push(payload);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: payload.sessionId === "session-abc", action: "cancel", sessionId: payload.sessionId }));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const file = path.join(dir, "bridge.json");
    await writeFile(
      file,
      JSON.stringify({ schema: "lingwu-dsh-plugin/1", version: "0.1.0", port, token, pid: 1 }),
    );
    const client = new DshBridgeClient({ file: () => file, intervalMs: 50, timeoutMs: 800 });
    const updates = [];
    const unsubscribe = client.subscribe((snap) => updates.push(snap));
    client.start();
    for (let i = 0; i < 20 && !client.snapshot().connected; i += 1) await wait(30);
    const snap = client.snapshot();
    assert.equal(snap.connected, true);
    assert.equal(snap.pluginVersion, "0.1.0");
    assert.equal(snap.sessions.length, 1);
    assert.equal(snap.sessions[0].id, "session-abc");
    assert.equal(snap.approvals.length, 1);
    assert.equal(snap.approvals[0].detail, "bash · npm test");
    assert.ok(updates.length >= 1);

    // 视图里只拿得到短 id（session- 前缀被适配器去掉）也能定位到完整会话
    const result = await client.cancel("abc");
    assert.equal(result.ok, true);
    assert.deepEqual(controlCalls, [{ action: "cancel", sessionId: "session-abc" }]);

    unsubscribe();
    client.stop();
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("DshBridgeClient：stop 后在途轮询不回写，快速重启的旧响应也不覆盖新快照", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-bridge-"));
  let calls = 0;
  let releaseFirst;
  let releaseSecond;
  let startFirst;
  let startSecond;
  const firstStarted = new Promise((resolve) => (startFirst = resolve));
  const secondStarted = new Promise((resolve) => (startSecond = resolve));
  const firstGate = new Promise((resolve) => (releaseFirst = resolve));
  const secondGate = new Promise((resolve) => (releaseSecond = resolve));
  const state = (session) =>
    JSON.stringify({
      schema: "lingwu-dsh-plugin/1",
      plugin: { name: "lingwu-plugin-dsh", version: "0.1.0" },
      sessions: [{ id: session, live: true, state: "working" }],
      approvals: [],
    });
  const server = createServer((_req, res) => {
    calls += 1;
    const current = calls;
    res.setHeader("Content-Type", "application/json");
    if (current === 1) {
      startFirst();
      void firstGate.then(() => res.end(state("old")));
      return;
    }
    if (current === 2) {
      startSecond();
      void secondGate.then(() => res.end(state("new")));
      return;
    }
    res.end(state(`later-${current}`));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const file = path.join(dir, "bridge.json");
    await writeFile(
      file,
      JSON.stringify({ schema: "lingwu-dsh-plugin/1", version: "0.1.0", port, token: "t" }),
    );
    const client = new DshBridgeClient({ file: () => file, intervalMs: 10_000, timeoutMs: 2_000 });
    const updates = [];
    client.subscribe((snap) => updates.push(snap));

    client.start();
    await firstStarted;
    client.stop();
    await wait(40);
    assert.equal(client.snapshot().connected, false);
    assert.equal(updates.length, 0, "停止时不发布旧响应");

    client.start();
    await secondStarted;
    releaseSecond();
    const fresh = await waitForSnapshot(client, (snap) => snap.sessions[0]?.id === "new");
    assert.equal(fresh.sessions[0].id, "new");
    const updatesAfterFresh = updates.length;
    releaseFirst();
    await wait(60);
    assert.equal(client.snapshot().sessions[0]?.id, "new", "旧代响应不能覆盖新快照");
    assert.equal(updates.length, updatesAfterFresh);
    client.stop();
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("DshBridgeClient：发现文件不存在时静默 disconnected", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-bridge-"));
  try {
    const client = new DshBridgeClient({ file: () => path.join(dir, "missing.json") });
    client.start();
    await wait(80);
    assert.equal(client.snapshot().connected, false);
    for (let i = 0; i < 20 && !client.snapshot().connected; i += 1) await wait(30);
    const res = await client.cancel("abc");
    assert.equal(res.ok, false);
    client.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DshBridgeClient：发现文件坏 JSON、协议不匹配、缺端口或 token 时给出具体错误", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-bridge-"));
  try {
    const cases = [
      { raw: "{bad", expected: "桥接发现文件不是合法 JSON" },
      {
        raw: JSON.stringify({ schema: "wrong/1", port: 18731, token: "t" }),
        expected: "桥接发现文件协议不匹配",
      },
      {
        raw: JSON.stringify({ schema: "lingwu-dsh-plugin/1", port: 0, token: "t" }),
        expected: "桥接发现文件缺少合法端口",
      },
      {
        raw: JSON.stringify({ schema: "lingwu-dsh-plugin/1", port: 18731, token: "  " }),
        expected: "桥接发现文件缺少访问令牌",
      },
    ];
    for (const [index, entry] of cases.entries()) {
      const file = path.join(dir, `bad-${index}.json`);
      await writeFile(file, entry.raw);
      const client = new DshBridgeClient({ file: () => file, intervalMs: 20, timeoutMs: 300 });
      client.start();
      try {
        const snap = await waitForSnapshot(client, (it) => Boolean(it.error));
        assert.equal(snap.connected, false);
        assert.match(snap.error, new RegExp(entry.expected));
        const cancel = await client.cancel("abc");
        assert.equal(cancel.ok, false);
        assert.match(cancel.message, new RegExp(entry.expected));
      } finally {
        client.stop();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DshBridgeClient：HTTP 401 归类为鉴权失败，坏响应归类为格式错误", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-bridge-"));
  let mode = "unauthorized";
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (mode === "unauthorized") {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    if (mode === "bad-json") {
      res.end("{broken");
      return;
    }
    res.end(JSON.stringify({ schema: "future/2", sessions: [], approvals: [] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const file = path.join(dir, "bridge.json");
    await writeFile(
      file,
      JSON.stringify({ schema: "lingwu-dsh-plugin/1", version: "0.1.0", port, token: "expired" }),
    );
    const client = new DshBridgeClient({ file: () => file, intervalMs: 20, timeoutMs: 300 });
    client.start();
    try {
      const unauthorized = await waitForSnapshot(client, (it) => Boolean(it.error));
      assert.match(unauthorized.error, /鉴权失败（HTTP 401）/);
      const cancel = await client.cancel("abc");
      assert.equal(cancel.ok, false);
      assert.match(cancel.message, /鉴权失败（HTTP 401）/);

      mode = "bad-json";
      const badJson = await waitForSnapshot(client, (it) => it.error?.includes("不是合法 JSON"));
      assert.match(badJson.error, /不是合法 JSON/);

      mode = "bad-schema";
      const badSchema = await waitForSnapshot(client, (it) => it.error?.includes("协议不匹配"));
      assert.match(badSchema.error, /桥接返回协议不匹配/);
    } finally {
      client.stop();
    }
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
