import assert from "node:assert/strict";
import { test } from "node:test";

import { StateMachine } from "../dist/machine.js";
import { MIN_DWELL_MS, TERMINAL_DWELL_MS } from "../dist/state.js";

test("初始为 offline", () => {
  const m = new StateMachine(0);
  assert.equal(m.snapshot().state, "offline");
});

test("低优先级切换要等驻留期满", () => {
  const m = new StateMachine(0);
  m.apply("working", 0); // offline(0) -> working(4)：更高，立刻生效
  assert.equal(m.snapshot().state, "working");

  // 驻留期内请求降到 thinking(3)：更低，进 pending
  assert.equal(m.apply("thinking", 100), undefined);
  assert.equal(m.snapshot().state, "working");
  assert.equal(m.snapshot().pending, "thinking");

  // 未满 400ms，不切
  assert.deepEqual(m.tick(MIN_DWELL_MS - 1), []);
  assert.equal(m.snapshot().state, "working");

  // 满 400ms，切过去
  const ticks = m.tick(MIN_DWELL_MS);
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0]?.to, "thinking");
  assert.equal(ticks[0]?.reason, "dwell");
});

test("waiting 可以插队，不等驻留", () => {
  const m = new StateMachine(0);
  m.apply("working", 0);
  const t = m.apply("waiting", 10);
  assert.ok(t, "waiting 应当立即生效");
  assert.equal(t.reason, "preempt");
  assert.equal(m.snapshot().state, "waiting");
});

test("waiting 插队会丢弃排队中的低优先级状态", () => {
  const m = new StateMachine(0);
  m.apply("working", 0);
  assert.equal(m.apply("thinking", 100), undefined);
  assert.equal(m.snapshot().pending, "thinking");

  const t = m.apply("waiting", 120);
  assert.ok(t, "waiting 应当立即插队");
  assert.equal(m.snapshot().pending, undefined);

  // waiting 驻留期满后，旧的 thinking 不能补播
  assert.deepEqual(m.tick(1_000), []);
  assert.equal(m.snapshot().state, "waiting");
});

test("同态重复提交会清掉过期 pending", () => {
  const m = new StateMachine(0);
  m.apply("working", 0);
  assert.equal(m.apply("thinking", 100), undefined);
  assert.equal(m.snapshot().pending, "thinking");

  // 最新事件仍是 working：排队中的 thinking 已经过期
  assert.equal(m.apply("working", 120), undefined);
  assert.equal(m.snapshot().pending, undefined);

  assert.deepEqual(m.tick(1_000), []);
  assert.equal(m.snapshot().state, "working");
});

test("终态驻留 3 秒后回落 idle", () => {
  const m = new StateMachine(0);
  m.apply("done", 0);
  assert.equal(m.snapshot().state, "done");

  assert.deepEqual(m.tick(TERMINAL_DWELL_MS - 1), []);
  const ticks = m.tick(TERMINAL_DWELL_MS);
  assert.equal(ticks[0]?.to, "idle");
  assert.equal(ticks[0]?.reason, "terminal");
});

test("waiting 不衰减", () => {
  const m = new StateMachine(0);
  m.apply("waiting", 0);
  // 远超 5 分钟也不回 offline
  assert.deepEqual(m.tick(600_000), []);
  assert.equal(m.snapshot().state, "waiting");
});

test("90 秒无心跳回 idle，5 分钟回 offline", () => {
  const m = new StateMachine(0);
  m.apply("working", 0);
  assert.equal(m.snapshot().state, "working");

  const idleTicks = m.tick(90_000);
  assert.equal(idleTicks[0]?.to, "idle");
  assert.equal(idleTicks[0]?.reason, "decay");

  const offlineTicks = m.tick(300_000);
  assert.equal(offlineTicks[0]?.to, "offline");
});

test("驻留期内多个请求只保留最后一个", () => {
  const m = new StateMachine(0);
  m.apply("working", 0);
  m.apply("thinking", 50); // pending
  m.apply("done", 60); // 覆盖 pending
  m.apply("idle", 70); // 再覆盖
  assert.equal(m.snapshot().pending, "idle");
});

test("关闭衰减后不会自动回落", () => {
  const m = new StateMachine(0, { disableDecay: true });
  m.apply("working", 0);
  assert.deepEqual(m.tick(600_000), []);
  assert.equal(m.snapshot().state, "working");
});

test("reset 强制复位，绕过驻留与 pending", () => {
  const m = new StateMachine(0);
  m.apply("working", 0);
  m.apply("waiting", 10);
  assert.equal(m.snapshot().state, "waiting");

  const t = m.reset("idle", 20);
  assert.equal(t?.to, "idle");
  assert.equal(t?.reason, "agent-reset");
  assert.equal(m.snapshot().state, "idle");
  assert.equal(m.snapshot().pending, undefined);

  // 已在目标状态：只清 pending，不产生切换
  m.apply("working", 30);
  m.apply("thinking", 35);
  assert.equal(m.snapshot().pending, "thinking");
  assert.equal(m.reset("working", 40), undefined);
  assert.equal(m.snapshot().pending, undefined);
  assert.equal(m.snapshot().state, "working");
});
