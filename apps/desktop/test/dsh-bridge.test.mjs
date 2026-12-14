import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { DshBridgeClient } from "../dist/main/agents/dsh-bridge.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

test("DshBridgeClient：发现文件不存在或 token 错误时静默 disconnected", async () => {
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
