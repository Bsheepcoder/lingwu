import assert from "node:assert/strict";
import { test } from "node:test";

import { CODEX_ICON } from "../dist/shared/agent-icons.js";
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
  assert.equal(buildAgentBubble("waiting", focus({ state: "working" })), undefined);
  const b = buildAgentBubble("thinking", focus({ state: "thinking", label: undefined, cwd: "/Users/me/proj", evidence: undefined }));
  assert.equal(b.detail, "proj");
  assert.equal(b.title, "思考中");
});

test("Agent 气泡携带来源名称与受控 SVG 图标，非法图标被丢弃", () => {
  const bubble = buildAgentBubble(
    "working",
    focus({ adapterName: "Codex", icon: CODEX_ICON, state: "working" }),
  );
  assert.equal(bubble?.source, "Codex");
  assert.equal(bubble?.icon, CODEX_ICON);
  assert.ok(bubble?.id);

  for (const icon of [
    "https://example.com/codex.svg",
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    `data:image/svg+xml;charset=utf-8,${"x".repeat(17_000)}`,
  ]) {
    const invalid = buildAgentBubble("working", focus({ icon, state: "working" }));
    assert.equal(invalid?.icon, undefined);
  }
  assert.equal(
    buildAgentBubble("working", focus({ adapterName: undefined, state: "working" }))?.source,
    "dsh",
  );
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

test("StateHost：面板调试和随机灌态只改动画，不生成也不清除真实审批", () => {
  const bubbles = [];
  const host = new StateHost(
    () => {},
    { onStatus() {}, onCharacter() {}, onBubble: (b) => bubbles.push(b) },
    { disableDecay: true, settings: () => ({ autoPlay: false }) },
  );
  host.apply("waiting", "panel", focus());
  host.flood(2, ["error"]);
  assert.equal(bubbles.length, 0);
  assert.equal(host.agentBlocks(), false);
  host.apply("waiting", "agent:dsh", focus());
  host.apply("idle", "panel");
  host.flood(2, ["error"]);
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles.at(-1)?.state, "waiting");
  assert.equal(host.agentBlocks(), true);
  host.resetAgent();
  assert.equal(host.agentBlocks(), false);
});

test("StateHost：A 的等待动画仍在驻留时，B 立即显示工作事实，不收到审批通知", () => {
  let now = 1000;
  const bubbles = [];
  const notices = [];
  const host = new StateHost(
    () => {},
    {
      onStatus() {},
      onCharacter() {},
      onBubble(bubble, notifyAgent) {
        bubbles.push(bubble);
        if (notifyAgent) notices.push(bubble.detail);
      },
    },
    { now: () => now, disableDecay: true, settings: () => ({ autoPlay: false }) },
  );
  host.apply("waiting", "agent:dsh", focus({ label: "A" }));
  now += 100;
  host.apply("working", "agent:dsh", focus({ session: "dsh:s2", label: "B", state: "working" }));
  assert.equal(host.status().state, "waiting");
  assert.equal(host.status().pending, "working");
  assert.equal(host.status().bubble?.title, "正在干活");
  assert.equal(host.status().bubble?.detail, "B · 工具 x1");
  now += 400;
  host.tick();
  assert.equal(host.status().state, "working");
  assert.deepEqual(bubbles.map((bubble) => bubble?.state), ["waiting", "working"]);
  assert.deepEqual(notices, ["A · 工具 x1"]);
});

test("StateHost：更换角色后只恢复仍有效的工作提示，不重复通知", () => {
  const events = [];
  const host = new StateHost(() => {}, {
    onStatus() {},
    onCharacter: () => events.push("角色"),
    onBubble: (bubble, notifyAgent) => events.push([bubble?.state, notifyAgent]),
  });
  host.apply("waiting", "agent:dsh", focus());
  host.setCharacter({ view: { id: "new", groups: [], actions: [], scenes: [] } });
  assert.deepEqual(events, [["waiting", true], "角色", ["waiting", false]]);
});
