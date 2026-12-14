import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AutoDirector,
  AUTO_DEFAULT_DURATION,
  RESUME_DELAY_MS,
  durationFor,
  getAutoActionPeriod,
} from "../dist/main/auto-director.js";

function makeAction(id, group, extra = {}) {
  return { id, name: id, group, loop: true, ...extra };
}

function pickFromTable(table) {
  return (group, currentId) => {
    const list = table[group] ?? [];
    return list.find((a) => a.id !== currentId) ?? list[0];
  };
}

test("时段划分与 Vetta 一致", () => {
  assert.equal(getAutoActionPeriod(2), "overnight");
  assert.equal(getAutoActionPeriod(9), "workday");
  assert.equal(getAutoActionPeriod(18), "evening");
  assert.equal(getAutoActionPeriod(23), "night");
  assert.equal(AUTO_DEFAULT_DURATION.work[0], 90_000);
  assert.deepEqual(durationFor(makeAction("a", "work", { autoDuration: [1000, 2000] })), [1000, 2000]);
});

test("空闲时按权重挑动作并按时长停留", () => {
  let now = new Date(2026, 0, 5, 10, 0, 0).getTime(); // 本地时间 10 点 workday
  const applied = [];
  const d = new AutoDirector({ now: () => now, random: () => 0.5, onApply: (a, scene) => applied.push([a.id, scene]) });
  const pick = pickFromTable({ work: [makeAction("w1", "work"), makeAction("w2", "work")], idle: [makeAction("i", "idle")] });
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now);
  assert.equal(d.status().active, true);
  assert.equal(d.status().actionId, "w1");
  assert.equal(applied.length, 1);
  // 停留期内不换
  now += 1000;
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now);
  assert.equal(applied.length, 1);
  now += 200_000;
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now);
  assert.ok(applied.length >= 2, "到点后应换下一段");
});

test("Agent 忙碌立即停表，回到 idle 延迟 10s 恢复", () => {
  let now = 0;
  const applied = [];
  const d = new AutoDirector({ now: () => now, random: () => 0, onApply: (a) => applied.push(a.id) });
  const pick = pickFromTable({ idle: [makeAction("i", "idle")], work: [makeAction("w", "work")] });
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now);
  assert.equal(d.status().active, true);

  d.notifyState("working", now);
  assert.equal(d.status().active, false);

  now += 5000;
  d.notifyState("idle", now);
  const before = applied.length;
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now + 1000);
  assert.equal(d.status().active, false, "10s 内不恢复");
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now + RESUME_DELAY_MS);
  assert.equal(d.status().active, true);
  assert.ok(applied.length > before);
});

test("autoPlay 关闭 / 锁屏 / 不可见时停表", () => {
  let now = 0;
  const d = new AutoDirector({ now: () => now, random: () => 0 });
  const pick = pickFromTable({ idle: [makeAction("i", "idle")] });
  d.tick({ state: "idle", autoPlay: false, visible: true, locked: false, pick }, now);
  assert.equal(d.status().active, false);
  d.tick({ state: "idle", autoPlay: true, visible: false, locked: false, pick }, now);
  assert.equal(d.status().active, false);
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: true, pick }, now);
  assert.equal(d.status().active, false);
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now);
  assert.equal(d.status().active, true);
});

test("手动试播后 manualHold，真实状态变化解除", () => {
  let now = 0;
  const d = new AutoDirector({ now: () => now, random: () => 0 });
  const pick = pickFromTable({ idle: [makeAction("i", "idle")] });
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now);
  d.noteManual();
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now + 1000);
  assert.equal(d.status().active, false);
  d.notifyState("idle", now + 2000);
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick }, now + 3000);
  assert.equal(d.status().active, true);
});

test("没有可循环动作时停表，不空转", () => {
  let now = 0;
  const d = new AutoDirector({ now: () => now, random: () => 0 });
  d.tick({ state: "idle", autoPlay: true, visible: true, locked: false, pick: () => undefined }, now);
  assert.equal(d.status().active, false);
});
