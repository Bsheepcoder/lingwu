import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AGENT_SCHEMA,
  mergeStates,
  parseAgentEvent,
  sessionKeyOf,
} from "../dist/index.js";

const base = {
  schema: AGENT_SCHEMA,
  adapterId: "deepseek-harness",
  agent: { key: "deepseek-harness:s1", session: "s1", cwd: "D:\\ws", label: "ws" },
  state: "working",
  confidence: "observed",
  ts: 1000,
};

test("解析合法事件；缺 key 时用 adapterId:session 补", () => {
  const e = parseAgentEvent({ ...base, agent: { session: "s1" } });
  assert.ok(e);
  assert.equal(e.state, "working");
  assert.equal(e.agent.key, "deepseek-harness:s1");
  assert.equal(sessionKeyOf("deepseek-harness", "s1"), "deepseek-harness:s1");
});

test("拒绝非法 schema / 非法状态 / 缺 adapterId", () => {
  assert.equal(parseAgentEvent({ ...base, schema: "x/1" }), undefined);
  assert.equal(parseAgentEvent({ ...base, state: "sleeping" }), undefined);
  assert.equal(parseAgentEvent({ ...base, adapterId: "" }), undefined);
  assert.equal(parseAgentEvent(null), undefined);
});

test("非法置信度回落 inferred", () => {
  const e = parseAgentEvent({ ...base, confidence: "guessed" });
  assert.ok(e);
  assert.equal(e.confidence, "inferred");
});

test("合并按优先级：waiting 最高，空集合为 offline", () => {
  assert.equal(mergeStates(["idle", "working", "thinking"]), "working");
  assert.equal(mergeStates(["working", "waiting", "done"]), "waiting");
  assert.equal(mergeStates(["idle", "offline"]), "idle");
  assert.equal(mergeStates([]), "offline");
});
