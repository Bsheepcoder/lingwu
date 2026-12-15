import assert from "node:assert/strict";
import { test } from "node:test";

import {
  INITIATIVE_POLICY_VERSION,
  evaluateInitiative,
  firstDecisionBlocker,
} from "../dist/initiative.js";
import { createPersonaProfile } from "../dist/persona.js";

const quiet = { relevance: 0.8, interruption: 0, resistance: 0 };

test("硬条件先阻止行动，性格再高也不能绕过", () => {
  const result = evaluateInitiative(
    "observe",
    createPersonaProfile("ENFP"),
    { relevance: 1, interruption: 0, resistance: 0 },
    ["stale", "unauthorized"],
  );
  assert.equal(result.decision, "no_action");
  assert.equal(result.reason, "unauthorized");
  assert.equal(result.score, 0);
  assert.equal(result.policyVersion, INITIATIVE_POLICY_VERSION);
});

test("阻止原因有固定优先级", () => {
  assert.equal(firstDecisionBlocker(["stale", "paused", "silent"]), "paused");
  assert.equal(firstDecisionBlocker(["unavailable", "silent"]), "silent");
  assert.equal(firstDecisionBlocker([]), undefined);
});

test("高好奇与高主动更容易观察，单次相关性不足则保持沉默", () => {
  const reserved = evaluateInitiative("observe", createPersonaProfile("ISTJ"), quiet);
  const curious = evaluateInitiative("observe", createPersonaProfile("ENFP"), quiet);
  assert.ok(curious.score > reserved.score);
  assert.equal(curious.decision, "act");
  assert.equal(
    evaluateInitiative("observe", createPersonaProfile("ENFP"), {
      relevance: 0.2,
      interruption: 0,
      resistance: 0,
    }).reason,
    "below_threshold",
  );
});

test("体察度提高忙碌时的打断成本，低体察度不是获得权限", () => {
  const busy = { relevance: 0.9, interruption: 1, resistance: 0 };
  const gentle = evaluateInitiative("observe", createPersonaProfile("ISFJ"), busy);
  const direct = evaluateInitiative("observe", createPersonaProfile("ENTP"), busy);
  assert.ok(direct.score > gentle.score);
  assert.equal(gentle.decision, "no_action");
  assert.equal(direct.decision, "act");
});

test("随性与好奇影响玩耍倾向，拒绝阻力只降低本次会话意愿", () => {
  const direct = createPersonaProfile("ESTP");
  const gentle = createPersonaProfile("ISFJ");
  const playQuiet = evaluateInitiative("play", direct, quiet);
  const playGentle = evaluateInitiative("play", gentle, quiet);
  const resisted = evaluateInitiative("play", direct, { ...quiet, resistance: 1 });
  assert.ok(playQuiet.score > playGentle.score);
  assert.ok(resisted.score < playQuiet.score);
  assert.equal(resisted.decision, "no_action");
});
