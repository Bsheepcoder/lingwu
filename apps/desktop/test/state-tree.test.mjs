import assert from "node:assert/strict";
import { test } from "node:test";

import {
  STATE_ORDER,
  buildStateTree,
  chainOf,
  describeHit,
} from "../dist/shared/state-tree.js";

const action = (group, name) => ({
  id: `${group}\u0000${name}\u00000`,
  name,
  group,
  url: `pet-media://${group}/${name}.webm`,
  loop: true,
});

const scene = (key, label, group, actions = []) => ({
  key,
  label,
  group,
  actions,
  required: ["idle", "working", "resting", "feedback"].includes(key),
});

/** 一个典型的包：有待机、休息与反馈，缺工作素材。 */
const SCENES = [
  scene("idle", "待机", "idle", [action("idle", "东张西望")]),
  scene("working", "工作", "work", []),
  scene("resting", "休息", "rest", [action("rest", "打盹")]),
  scene("feedback", "反馈", "alert", [action("alert", "放大镜")]),
];

const ACTIONS = SCENES.flatMap((s) => s.actions);

test("主干永远是 8 个状态，顺序按优先级排", () => {
  const tree = buildStateTree({
    characterId: "fish",
    characterName: "大肥鱼",
    scenes: SCENES,
    actions: ACTIONS,
  });
  assert.deepEqual(
    tree.branches.map((b) => b.state),
    [...STATE_ORDER],
  );
  assert.equal(tree.total, 8);
  assert.equal(tree.active, false);
});

test("拥有状态按映射链实际兜得住算，缺素材就不算", () => {
  const tree = buildStateTree({
    characterId: "fish",
    characterName: "大肥鱼",
    scenes: SCENES,
    actions: ACTIONS,
  });
  const byState = new Map(tree.branches.map((b) => [b.state, b]));
  // idle / offline 落到 idle；thinking / working 落到 idle 的回落（因为 work 空）
  assert.equal(byState.get("idle").group, "idle");
  assert.equal(byState.get("working").group, "idle");
  assert.equal(byState.get("working").hitStep, 1);
  assert.equal(byState.get("waiting").group, "alert");
  assert.equal(byState.get("paused").group, "rest");
  // done / error 现在首选 feedback（alert）
  assert.equal(byState.get("done").group, "alert");
  assert.equal(byState.get("error").group, "alert");
  // covered 只数直接命中：offline / idle / waiting / done / paused / error
  assert.equal(tree.covered, 6);
});

test("完全没有任何动作时，8 条分支都标未覆盖", () => {
  const tree = buildStateTree({
    characterId: "empty",
    characterName: "空包",
    scenes: [],
    actions: [],
  });
  assert.equal(tree.covered, 0);
  assert.ok(tree.branches.every((b) => b.group === undefined));
  assert.ok(tree.branches.every((b) => b.hitStep === -1));
});

test("当前状态：命中叶子标 current，被跳过的链节点标 skipped", () => {
  const tree = buildStateTree({
    characterId: "fish",
    characterName: "大肥鱼",
    scenes: SCENES,
    actions: ACTIONS,
    current: { state: "working", group: "idle" },
  });
  const working = tree.branches.find((b) => b.state === "working");
  assert.equal(working.current, true);
  const work = working.leaves.find((l) => l.group === "work");
  const idle = working.leaves.find((l) => l.group === "idle");
  assert.equal(work.skipped, true);
  assert.equal(idle.current, true);
  assert.equal(tree.active, true);
  assert.equal(tree.currentState, "working");
});

test("手动试播不在映射链上的组：分支仍能显示，并标 manual", () => {
  const tree = buildStateTree({
    characterId: "fish",
    characterName: "大肥鱼",
    scenes: SCENES,
    actions: ACTIONS,
    current: { state: "idle", group: "rest" },
  });
  const idle = tree.branches.find((b) => b.state === "idle");
  const rest = idle.leaves.find((l) => l.group === "rest");
  assert.equal(rest.manual, true);
  assert.equal(rest.current, true);
  assert.match(describeHit(idle), /手动试播/);
});

test("自定义场景不进任何映射链时单独列出", () => {
  const custom = scene("dance", "跳舞", "dance", [action("dance", "转圈")]);
  const tree = buildStateTree({
    characterId: "fish",
    characterName: "大肥鱼",
    scenes: [...SCENES, custom],
    actions: [...ACTIONS, ...custom.actions],
  });
  assert.deepEqual(tree.customScenes, [
    { key: "dance", label: "跳舞", group: "dance", actions: 1 },
  ]);
});

test("回落链与命中说明：直接命中不写「回落」", () => {
  const tree = buildStateTree({
    characterId: "fish",
    characterName: "大肥鱼",
    scenes: SCENES,
    actions: ACTIONS,
  });
  const waiting = tree.branches.find((b) => b.state === "waiting");
  assert.equal(chainOf(waiting), "alert → work → idle");
  assert.match(describeHit(waiting), /直接命中 alert/);

  const working = tree.branches.find((b) => b.state === "working");
  assert.match(describeHit(working), /回落 1 层/);
  const idle = tree.branches.find((b) => b.state === "idle");
  assert.equal(chainOf(idle), "idle");
});
