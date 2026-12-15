import assert from "node:assert/strict";
import { test } from "node:test";

import { modelProposalSource } from "../dist/main/model-proposal-source.js";

test("模型适配层原样转发上下文并返回方案", async () => {
  const calls = [];
  const context = { version: 1, system: "s", user: "u", factIds: ["f"], actionIds: ["bubble.say"] };
  const source = modelProposalSource({
    async propose(received, signal) {
      calls.push({ received, signal });
      return { ok: true, proposal: { schema: 1, action: "no_action" } };
    },
  });

  const controller = new AbortController();
  const result = await source.propose(context, controller.signal);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].received, context);
  assert.equal(calls[0].signal, controller.signal);
});

test("模型失败原样返回，不包装成成功", async () => {
  const source = modelProposalSource({
    async propose() {
      return { ok: false, code: "timeout", message: "模型超时" };
    },
  });
  const result = await source.propose({ version: 1, system: "", user: "", factIds: [], actionIds: [] });
  assert.deepEqual(result, { ok: false, code: "timeout", message: "模型超时" });
});
