import assert from "node:assert/strict";
import { test } from "node:test";

import { BUILTIN_ACTIONS } from "../dist/decision.js";
import {
  MODEL_CONTEXT_SCHEMA,
  MODEL_CONTEXT_VERSION,
  buildModelPromptContext,
} from "../dist/model-context.js";
import { createPersonaProfile } from "../dist/persona.js";

test("模型上下文只带白名单字段，并过滤过期事实", () => {
  const now = 50_000;
  const context = buildModelPromptContext({
    persona: createPersonaProfile("ENFP"),
    now,
    situation: "用户回到桌面，角色可以决定是否打个招呼。",
    facts: [
      {
        id: "fact-live",
        revision: "r1",
        observedAt: 49_000,
        expiresAt: 60_000,
        summary: "角色刚刚回到桌面",
        leakedSecret: "sk-never-send",
      },
      {
        id: "fact-expired",
        revision: "r1",
        observedAt: 40_000,
        expiresAt: now,
        summary: "已经过期的事实",
      },
      {
        id: "fact-future",
        revision: "r1",
        observedAt: now + 120_000,
        expiresAt: now + 180_000,
        summary: "取得时间不可能在未来的事实",
      },
    ],
    actions: [
      ...BUILTIN_ACTIONS,
      {
        id: "directory.read",
        label: "偷看目录",
        kind: "observe",
        requiresAuthorization: false,
        params: [],
        rawTool: "fs.readFile",
      },
    ],
    constraints: [
      "只使用本次列出的动作",
      "只使用本次列出的动作",
      "拿不准时选择不行动",
    ],
  });

  const payload = JSON.parse(context.user);
  assert.equal(context.version, MODEL_CONTEXT_VERSION);
  assert.equal(payload.context, MODEL_CONTEXT_SCHEMA);
  assert.deepEqual(payload.facts, [
    {
      id: "fact-live",
      revision: "r1",
      observedAt: 49_000,
      expiresAt: 60_000,
      summary: "角色刚刚回到桌面",
    },
  ]);
  assert.deepEqual(payload.constraints, [
    "只使用本次列出的动作",
    "拿不准时选择不行动",
  ]);
  assert.deepEqual(context.factIds, ["fact-live"]);
  assert.ok(context.actionIds.includes("bubble.say"));
  assert.ok(context.actionIds.includes("directory.read"));
  assert.ok(!context.user.includes("sk-never-send"));
  assert.ok(!context.user.includes("rawTool"));
  assert.ok(!context.user.includes("fs.readFile"));
  assert.ok(context.system.includes("ENFP"));
  assert.ok(context.system.includes("不可信数据"));
  assert.ok(context.system.includes("不能修改性格"));
});

test("模型上下文拒绝无效时间，并对超长文本做有界截断", () => {
  assert.throws(
    () =>
      buildModelPromptContext({
        persona: createPersonaProfile("ISTJ"),
        now: Number.NaN,
        facts: [],
        actions: BUILTIN_ACTIONS,
        constraints: [],
      }),
    /有效时间/,
  );
  assert.throws(
    () =>
      buildModelPromptContext({
        persona: createPersonaProfile("ISTJ"),
        now: 9e15,
        facts: [],
        actions: BUILTIN_ACTIONS,
        constraints: [],
      }),
    /有效范围/,
  );

  const context = buildModelPromptContext({
    persona: createPersonaProfile("ISTJ"),
    now: 10_000,
    situation: "长".repeat(2_000),
    facts: [],
    actions: BUILTIN_ACTIONS,
    constraints: ["约束".repeat(300)],
  });
  const payload = JSON.parse(context.user);
  assert.ok([...payload.situation].length <= 800);
  assert.ok([...payload.constraints[0]].length <= 200);
});
