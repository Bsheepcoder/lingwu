import assert from "node:assert/strict";
import { test } from "node:test";

import {
  actionUsableFor,
  buildSceneBindings,
  poolFor,
  resolveAction,
} from "../dist/actions.js";

const baseScenes = [
  { key: "idle", group: "idle", required: true },
  { key: "working", group: "work", required: true },
  { key: "resting", group: "rest", required: true },
  { key: "feedback", group: "alert", required: true },
];

function a(id, sceneKey, group, states) {
  return states === undefined ? { id, sceneKey, group } : { id, sceneKey, group, states };
}

test("buildSceneBindings：基础场景绑定默认映射，扩展场景用 binds", () => {
  const scenes = buildSceneBindings([
    ...baseScenes,
    { key: "debugging", group: "debugging", required: false, binds: ["error", "waiting"] },
    { key: "dancing", group: "dancing", required: false },
  ]);
  const map = new Map(scenes.map((s) => [s.key, s]));
  assert.deepEqual(map.get("working").binds, ["thinking", "working"]);
  assert.deepEqual(map.get("feedback").binds, ["waiting", "done", "error"]);
  assert.deepEqual(map.get("debugging").binds, ["error", "waiting"]);
  assert.deepEqual(map.get("dancing").binds, []);
  assert.equal(map.get("dancing").kind, "extended");
});

test("只有四个基础场景的包：八态都能落到动作", () => {
  const scenes = buildSceneBindings(baseScenes);
  const actions = [
    a("idle1", "idle", "idle"),
    a("work1", "working", "work"),
    a("rest1", "resting", "rest"),
    a("feed1", "feedback", "alert"),
  ];
  for (const state of ["offline", "idle", "thinking", "working", "waiting", "done", "paused", "error"]) {
    assert.ok(resolveAction(state, scenes, actions, undefined), `${state} 应有动作`);
  }
  assert.ok(resolveAction("done", scenes, actions, undefined).sceneKey === "feedback");
  assert.ok(resolveAction("error", scenes, actions, undefined).sceneKey === "feedback");
  assert.ok(resolveAction("thinking", scenes, actions, undefined).sceneKey === "working");
});

test("动作 states 标签：同一基础场景里区分 thinking / working", () => {
  const scenes = buildSceneBindings(baseScenes);
  const actions = [
    a("think", "working", "work", ["thinking"]),
    a("type", "working", "work", ["working"]),
    a("idle1", "idle", "idle"),
  ];
  assert.equal(resolveAction("thinking", scenes, actions, undefined).id, "think");
  assert.equal(resolveAction("working", scenes, actions, undefined).id, "type");
  // 当前动作不属于新状态的 pool 时必须换掉（kept 陷阱）
  assert.equal(resolveAction("working", scenes, actions, "think").id, "type");
  // 当前动作属于新 pool 时保留
  assert.equal(resolveAction("thinking", scenes, actions, "think").id, "think");
});

test("扩展场景优先于基础场景；动作 states 不匹配时落回基础", () => {
  const scenes = buildSceneBindings([
    ...baseScenes,
    { key: "debugging", group: "debugging", required: false, binds: ["error", "waiting"] },
  ]);
  const actions = [
    a("feed", "feedback", "alert"),
    a("log", "debugging", "debugging", ["error"]),
    a("wait", "debugging", "debugging", ["waiting"]),
  ];
  assert.equal(resolveAction("error", scenes, actions, undefined).id, "log");
  assert.equal(resolveAction("waiting", scenes, actions, undefined).id, "wait");
  assert.equal(resolveAction("done", scenes, actions, undefined).id, "feed");
  // debugging 的动作不匹配 done → 走基础 feedback
  assert.equal(poolFor("done", scenes, actions).source, "base");
});

test("未写 binds 的扩展场景不参与自动映射", () => {
  const scenes = buildSceneBindings([
    ...baseScenes,
    { key: "dancing", group: "dancing", required: false },
  ]);
  const actions = [
    a("idle1", "idle", "idle"),
    a("dance", "dancing", "dancing"),
  ];
  assert.equal(resolveAction("idle", scenes, actions, undefined).id, "idle1");
});

test("声明 states 但全部非法（空数组）的动作不参与自动选择", () => {
  const scenes = buildSceneBindings(baseScenes);
  const actions = [
    a("bad", "working", "work", []),
    a("good", "working", "work"),
  ];
  assert.equal(actionUsableFor(actions[0], "working"), false);
  assert.equal(resolveAction("working", scenes, actions, undefined).id, "good");
});

test("两个扩展场景绑定同一状态 → 合并为一个池，LRU 不报错", () => {
  const scenes = buildSceneBindings([
    ...baseScenes,
    { key: "dbg", group: "dbg", required: false, binds: ["error"] },
    { key: "oops", group: "oops", required: false, binds: ["error"] },
  ]);
  const actions = [
    a("log", "dbg", "dbg"),
    a("oops1", "oops", "oops"),
  ];
  const first = resolveAction("error", scenes, actions, undefined, []);
  assert.ok(["log", "oops1"].includes(first.id));
  // 当前动作不属于 pool（换状态）时按 LRU 选：最近播过的排在后面，选另一段
  const second = resolveAction("error", scenes, actions, undefined, [first.id]);
  assert.notEqual(second.id, first.id, "LRU 应换另一段");
});

test("空包 / 无匹配 → undefined", () => {
  const scenes = buildSceneBindings(baseScenes);
  assert.equal(resolveAction("working", scenes, [], undefined), undefined);
});
