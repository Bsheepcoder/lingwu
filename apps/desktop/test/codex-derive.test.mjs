import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deriveCodexLine,
  sessionIdFromFile,
} from "../dist/main/agents/adapters/codex.derive.js";

const line = (type, payload, timestamp = "2026-12-11T08:24:31.721Z") => ({
  timestamp,
  type,
  payload,
});

test("session_meta：给出会话 id 与 cwd，但不产生状态", () => {
  const d = deriveCodexLine(
    line("session_meta", { id: "01a26434-2b4e-7a40-8bbe-141f0126ee2a", cwd: "/w/demo" }),
  );
  assert.equal(d.session, "01a26434-2b4e-7a40-8bbe-141f0126ee2a");
  assert.equal(d.cwd, "/w/demo");
  assert.equal(d.state, undefined);
  assert.ok(d.at > 0);
});

test("response_item/reasoning → thinking；function_call → working", () => {
  assert.equal(
    deriveCodexLine(line("response_item", { type: "reasoning", summary_text: ["x"] })).state,
    "thinking",
  );
  const tool = deriveCodexLine(
    line("response_item", { type: "function_call", name: "exec_command", call_id: "c1" }),
  );
  assert.equal(tool.state, "working");
  assert.match(tool.evidence, /exec_command/);
});

test("assistant message 视为 thinking，user message 不产生状态", () => {
  assert.equal(
    deriveCodexLine(line("response_item", { type: "message", role: "assistant" })).state,
    "thinking",
  );
  assert.equal(
    deriveCodexLine(line("response_item", { type: "message", role: "user" })).state,
    undefined,
  );
});

test("task_started → thinking；task_complete → done；turn_aborted → paused", () => {
  assert.equal(deriveCodexLine(line("event_msg", { type: "task_started" })).state, "thinking");
  assert.equal(deriveCodexLine(line("event_msg", { type: "task_complete" })).state, "done");
  assert.equal(deriveCodexLine(line("event_msg", { type: "turn_aborted" })).state, "paused");
});

test("error 事件 → error，并带出原因", () => {
  const d = deriveCodexLine(line("event_msg", { type: "error", message: "rate limited" }));
  assert.equal(d.state, "error");
  assert.match(d.evidence, /rate limited/);
});

test("token_count / turn_context 这类高频记录不改状态", () => {
  assert.equal(deriveCodexLine(line("event_msg", { type: "token_count" })).state, undefined);
  assert.equal(deriveCodexLine(line("turn_context", { turn_id: "t1" })).state, undefined);
});

test("坏时间戳不抛，at 为 undefined", () => {
  const d = deriveCodexLine(line("event_msg", { type: "task_started" }, "not-a-date"));
  assert.equal(d.at, undefined);
  assert.equal(d.state, "thinking");
});

test("从 rollout 文件名取会话 id", () => {
  assert.equal(
    sessionIdFromFile(
      "rollout-2026-12-11T16-24-30-01a26434-2b4e-7a40-8bbe-141f0126ee2a.jsonl",
    ),
    "01a26434-2b4e-7a40-8bbe-141f0126ee2a",
  );
  assert.equal(sessionIdFromFile("random.jsonl"), undefined);
});
