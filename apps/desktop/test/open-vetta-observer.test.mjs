import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, appendFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { deriveConversationState, OpenVettaLogObserver } from "../dist/main/agents/open-vetta-observer.js";
import { OpenVettaAdapter } from "../dist/main/agents/adapters/open-vetta.js";
import { generatePairingCode } from "../dist/main/agents/pairing.js";

const header = (session, cwd) =>
  JSON.stringify({ recordType: "conversation.header", schemaVersion: "2", sessionId: session, createdAt: "1", agentId: "coding-agent", cwd });

let seq = 0;
const evt = (event, ts = 1000) =>
  JSON.stringify({ recordType: "conversation.event", schemaVersion: "2", sequence: String(++seq), event: { ...event, sessionId: "s1", timestamp: ts } });

const lines = (...items) => items.join("\n") + "\n";

function freePorts() {
  const base = 30000 + Math.floor(Math.random() * 1000) * 10;
  return Array.from({ length: 10 }, (_, i) => base + i);
}

test("deriveConversationState：turn.started → thinking；assistant toolCall → working；toolResult → thinking；turn.completed → done", () => {
  const base = [header("s1", "/Users/me/demo")];
  let d = deriveConversationState(lines(...base, evt({ type: "turn.started" }, 1)));
  assert.equal(d.state, "thinking");
  assert.equal(d.cwd, "/Users/me/demo");
  assert.equal(d.session, "s1");

  d = deriveConversationState(
    lines(
      ...base,
      evt({ type: "turn.started" }, 1),
      evt(
        { type: "message.appended", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: "{}" }] } },
        2,
      ),
    ),
  );
  assert.equal(d.state, "working");
  assert.equal(d.evidence.raw, "bash");

  d = deriveConversationState(
    lines(
      ...base,
      evt({ type: "turn.started" }, 1),
      evt({ type: "message.appended", message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } }, 3),
    ),
  );
  assert.equal(d.state, "thinking");

  d = deriveConversationState(lines(...base, evt({ type: "turn.started" }, 1), evt({ type: "turn.completed", stopReason: "stop" }, 4)));
  assert.equal(d.state, "done");
});

test("deriveConversationState：cancelled → paused；failed → error；aborted → paused", () => {
  const base = [header("s1", "/tmp/x")];
  assert.equal(
    deriveConversationState(lines(...base, evt({ type: "turn.cancelled", reason: "aborted" }, 1))).state,
    "paused",
  );
  const failed = deriveConversationState(
    lines(...base, evt({ type: "turn.failed", error: { message: "boom" } }, 2)),
  );
  assert.equal(failed.state, "error");
  assert.match(failed.evidence.raw, /boom/);
  assert.equal(
    deriveConversationState(lines(...base, evt({ type: "turn.completed", stopReason: "aborted" }, 3))).state,
    "paused",
  );
});

test("观察器：读 JSONL 尾部并发 inferred 事件；状态不变不重复发", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vetta-log-"));
  const proj = path.join(root, "agent", "sessions", "--Users-me-demo--");
  await mkdir(proj, { recursive: true });
  const file = path.join(proj, "sess-1.conversation.jsonl");
  const now = Date.now();
  await writeFile(
    file,
    lines(header("sess-1", "/Users/me/demo"), evt({ type: "turn.started" }, now), evt({
      type: "message.appended",
      message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "read", arguments: "{}" }] },
    }, now + 1)),
    "utf8",
  );
  const emitted = [];
  const obs = new OpenVettaLogObserver({ roots: [path.join(root, "agent", "sessions")], intervalMs: 10_000, onSession: (s) => emitted.push(s) });
  await obs.pollOnce();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].state, "working");
  assert.equal(emitted[0].confidence, "inferred");
  assert.equal(emitted[0].label, "demo");
  assert.equal(emitted[0].evidence.raw, "read");

  // 文件没变：不重复上报
  await obs.pollOnce();
  assert.equal(emitted.length, 1);

  // 追加 toolResult → thinking
  await appendFile(file, lines(evt({ type: "message.appended", message: { role: "toolResult", content: [] } }, now + 2)), "utf8");
  await obs.pollOnce();
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].state, "thinking");
});

test("适配器：插件未连接时由日志观察兜底，详情显示仅观察", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vetta-log-adapter-"));
  const dir = path.join(root, "sessions", "--Users-me-demo--");
  await mkdir(dir, { recursive: true });
  const now = Date.now();
  await writeFile(
    path.join(dir, "s1.conversation.jsonl"),
    lines(header("s1", "/Users/me/demo"), evt({ type: "turn.started" }, now)),
    "utf8",
  );
  const events = [];
  const adapter = new OpenVettaAdapter({
    code: generatePairingCode(),
    ports: freePorts(),
    appVersion: "0.2.9",
    observeRoots: [root],
    observerIntervalMs: 20,
  });
  await adapter.start({ emit: (e) => events.push(e), reportError() {}, now: () => Date.now() });
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(events.some((e) => e.adapterId === "open-vetta" && e.state === "thinking" && e.confidence === "inferred"));
    assert.match(adapter.status().detail, /仅观察/);
  } finally {
    await adapter.stop();
  }
});
