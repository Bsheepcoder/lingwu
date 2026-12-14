import assert from "node:assert/strict";
import { test } from "node:test";

import {
  REQUIRED_SCENES,
  isRequiredSceneKey,
  missingRequiredScenes,
  sceneGroupOf,
  stateOfSceneGroup,
} from "../dist/scenes.js";

test("四个基础场景齐全，顺序固定", () => {
  assert.deepEqual(
    REQUIRED_SCENES.map((s) => s.key),
    ["idle", "working", "resting", "feedback"],
  );
});

test("包 key → core 组名：四个都要对", () => {
  assert.equal(sceneGroupOf("idle"), "idle");
  assert.equal(sceneGroupOf("working"), "work");
  assert.equal(sceneGroupOf("resting"), "rest");
  assert.equal(sceneGroupOf("feedback"), "alert");
});

test("未知 key 不猜语义", () => {
  assert.equal(sceneGroupOf("dancing"), undefined);
  assert.equal(isRequiredSceneKey("dancing"), false);
  assert.equal(stateOfSceneGroup("dancing"), undefined);
});

test("core 组名 → 主状态", () => {
  assert.equal(stateOfSceneGroup("idle"), "idle");
  assert.equal(stateOfSceneGroup("work"), "working");
  assert.equal(stateOfSceneGroup("rest"), "paused");
  assert.equal(stateOfSceneGroup("alert"), "waiting");
});

test("齐全时不报缺失", () => {
  assert.deepEqual(missingRequiredScenes(["idle", "working", "resting", "feedback"]), []);
});

test("缺一个场景时只报那一个", () => {
  assert.deepEqual(missingRequiredScenes(["idle", "resting", "feedback"]), ["working"]);
});

test("空数组算全缺", () => {
  assert.deepEqual(missingRequiredScenes([]), [
    "idle",
    "working",
    "resting",
    "feedback",
  ]);
});

test("自定义场景不影响必备判断", () => {
  assert.deepEqual(
    missingRequiredScenes(["idle", "working", "resting", "feedback", "dancing"]),
    [],
  );
});
