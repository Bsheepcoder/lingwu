import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_TYPING,
  typingCount,
  typingDuration,
  typingSchedule,
  typingSlice,
} from "../dist/shared/typing.js";

test("逐字节奏单调递增，标点比普通字停得久", () => {
  const schedule = typingSchedule("好，呀", DEFAULT_TYPING);
  assert.equal(schedule.length, 3);
  assert.ok(schedule[0] < schedule[1]);
  assert.ok(schedule[1] < schedule[2]);
  const commaGap = schedule[1] - schedule[0];
  const plainGap = schedule[2] - schedule[1];
  assert.ok(commaGap > plainGap, "标点后的停留应更长");
});

test("首字前有停顿，整段时长受上限约束", () => {
  const short = typingDuration("在", DEFAULT_TYPING);
  assert.ok(short >= DEFAULT_TYPING.leadMs);

  const long = "啊".repeat(2000);
  assert.ok(typingDuration(long, DEFAULT_TYPING) <= DEFAULT_TYPING.maxMs + 1);
});

test("按时间取片段不会切开代理对", () => {
  const text = "🐟在吗";
  assert.equal(typingSlice(text, 0, DEFAULT_TYPING), "");
  const day = typingDuration(text, DEFAULT_TYPING);
  assert.equal(typingSlice(text, day + 1, DEFAULT_TYPING), text);
  assert.equal(typingCount("", 1000, DEFAULT_TYPING), 0);
  assert.equal(typingSlice(text, day / 2, DEFAULT_TYPING).length <= text.length, true);
});

test("空文本没有节奏也没有时长", () => {
  assert.deepEqual(typingSchedule("", DEFAULT_TYPING), []);
  assert.equal(typingDuration("", DEFAULT_TYPING), 0);
  assert.equal(typingCount("", Number.POSITIVE_INFINITY, DEFAULT_TYPING), 0);
});
