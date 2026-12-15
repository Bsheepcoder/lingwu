import assert from "node:assert/strict";
import { test } from "node:test";

import { buildAgentBubble } from "../dist/shared/bubble.js";
import { StateHost } from "../dist/main/state-host.js";

const focus = (over = {}) => ({
  adapterId: "dsh",
  adapterName: "DeepSeek Harness",
  session: "dsh:s1",
  label: "demo",
  evidence: "工具 x1",
  confidence: "observed",
  state: "waiting",
  ...over,
});

test("气泡文案：waiting 持久并带项目与证据；working 自动隐藏", () => {
  const waiting = buildAgentBubble("waiting", focus());
  assert.equal(waiting.title, "需要你确认");
  assert.equal(waiting.tone, "warning");
  assert.equal(waiting.persistent, true);
  assert.equal(waiting.detail, "demo · 工具 x1");
  assert.equal(waiting.state, "waiting");

  const working = buildAgentBubble("working", focus({ state: "working", evidence: "bash" }));
  assert.equal(working.title, "正在干活");
  assert.equal(working.tone, "accent");
  assert.equal(working.persistent, undefined);
  assert.ok(working.autoHideMs > 0);
  assert.equal(working.detail, "demo · bash");

  const error = buildAgentBubble("error", focus({ state: "error", evidence: "boom" }));
  assert.equal(error.title, "出错了");
  assert.equal(error.tone, "danger");
});

test("气泡文案：没有焦点或 offline 时不出气泡；无 label 时用 cwd 目录名", () => {
  assert.equal(buildAgentBubble("waiting", undefined), undefined);
  assert.equal(buildAgentBubble("offline", focus()), undefined);
  const b = buildAgentBubble("thinking", focus({ label: undefined, cwd: "/Users/me/proj", evidence: undefined }));
  assert.equal(b.detail, "proj");
  assert.equal(b.title, "思考中");
});

test("StateHost：焦点变化下发气泡，重复内容不重发，evidence 变化会更新", () => {
  const bubbles = [];
  const host = new StateHost(
    () => {},
    { onStatus() {}, onCharacter() {}, onBubble: (b) => bubbles.push(b) },
    { disableDecay: true, settings: () => ({ autoPlay: false }) },
  );
  host.apply("waiting", "agent:dsh", focus());
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].title, "需要你确认");
  assert.equal(bubbles[0].detail, "demo · 工具 x1");

  host.apply("waiting", "agent:dsh", focus());
  assert.equal(bubbles.length, 1, "相同气泡不重复发");

  host.apply("waiting", "agent:dsh", focus({ evidence: "工具 x2" }));
  assert.equal(bubbles.length, 2);
  assert.equal(bubbles[1].detail, "demo · 工具 x2");

  host.resetAgent();
  assert.equal(bubbles.at(-1), undefined, "焦点丢失清空气泡");
});

test("StateHost：非 Agent 来源（面板调试）清空气泡", () => {
  const bubbles = [];
  const host = new StateHost(
    () => {},
    { onStatus() {}, onCharacter() {}, onBubble: (b) => bubbles.push(b) },
    { disableDecay: true, settings: () => ({ autoPlay: false }) },
  );
  host.apply("working", "agent:open-vetta", focus({ adapterId: "open-vetta", session: "open-vetta:s1" }));
  assert.ok(bubbles.at(-1)?.title);
  host.apply("idle", "panel");
  assert.equal(bubbles.at(-1), undefined);
});
