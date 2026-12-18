import assert from "node:assert/strict";
import { test } from "node:test";

import { PresenceCoordinator } from "../dist/main/presence-coordinator.js";
import { StateHost } from "../dist/main/state-host.js";

function agentBubble(over = {}) {
  return {
    id: "agent:b1",
    state: "idle",
    title: "待机中",
    tone: "default",
    autoHideMs: 2_000,
    ...over,
  };
}

test("现有 Agent 气泡无变化接管：相同 id 不重发，变化才发，清空也照旧", () => {
  let now = 0;
  const emitted = [];
  const coordinator = new PresenceCoordinator({ now: () => now, onBubble: (b) => emitted.push(b) });
  const first = agentBubble({ id: "agent:b1" });
  assert.equal(coordinator.setAgentBubble(first), true);
  assert.deepEqual(emitted, [first]);
  assert.equal(coordinator.setAgentBubble({ ...first }), false);
  assert.equal(emitted.length, 1);

  const changed = agentBubble({ id: "agent:b2", title: "思考中", state: "thinking" });
  assert.equal(coordinator.setAgentBubble(changed), true);
  assert.equal(emitted.at(-1).title, "思考中");
  assert.equal(coordinator.setAgentBubble(undefined), true);
  assert.equal(emitted.at(-1), undefined);
  assert.equal(coordinator.setAgentBubble(undefined), false);
});

test("主动气泡：Agent 在场时被压住且不补播，显示后不重复，过期自动清理", () => {
  let now = 0;
  const emitted = [];
  const coordinator = new PresenceCoordinator({ now: () => now, onBubble: (b) => emitted.push(b) });
  coordinator.setAgentBubble(agentBubble({ id: "agent:waiting", state: "waiting", persistent: true }));
  assert.equal(
    coordinator.presentInitiative({ id: "i1", title: "注意到你回来了" }),
    "blocked_by_agent",
  );
  assert.equal(emitted.at(-1).id, "agent:waiting");

  coordinator.setAgentBubble(undefined);
  assert.equal(emitted.at(-1), undefined, "Agent 清空时被压住的主动气泡不能迟到补播");
  assert.equal(
    coordinator.presentInitiative({ id: "i1", title: "注意到你回来了", durationMs: 2_000 }),
    "shown",
  );
  assert.equal(emitted.at(-1).id, "initiative:i1");
  assert.equal(emitted.at(-1).title, "注意到你回来了");
  assert.equal(coordinator.presentInitiative({ id: "i1", title: "重复" }), "duplicate");
  assert.equal(coordinator.presentInitiative({ id: "i2", title: "并发第二条" }), "busy");
  assert.equal(emitted.length, 3, "undefined + 主动一条，没有重复输出");

  now = 2_000;
  assert.equal(coordinator.tick(now), true);
  assert.equal(emitted.at(-1), undefined, "主动气泡到期后清理");
  assert.equal(coordinator.tick(now), false);
  assert.equal(coordinator.snapshot().initiativeActive, false);
});

test("自动隐藏后的 Agent 气泡不再永久挡住主动表现；新 Agent 气泡仍优先", () => {
  let now = 0;
  const emitted = [];
  const coordinator = new PresenceCoordinator({ now: () => now, onBubble: (b) => emitted.push(b) });
  coordinator.setAgentBubble(agentBubble({ id: "agent:idle", autoHideMs: 2_000 }));
  now = 2_100;
  assert.equal(
    coordinator.presentInitiative({ id: "i1", title: "一起休息吗", durationMs: 3_000 }),
    "shown",
  );
  assert.equal(emitted.at(-1).id, "initiative:i1");

  coordinator.setAgentBubble(agentBubble({ id: "agent:error", state: "error", tone: "danger" }));
  assert.equal(emitted.at(-1).id, "agent:error");
  coordinator.setAgentBubble(undefined);
  assert.equal(emitted.at(-1), undefined, "新的 Agent 气泡结束后，旧主动气泡不恢复");
  assert.equal(
    coordinator.presentInitiative({ id: "i1", title: "重播" }),
    "duplicate",
  );
});

test("相同心跳不延长临时气泡，失焦不清掉后来显示的主动表达", () => {
  let now = 0;
  const emitted = [];
  const coordinator = new PresenceCoordinator({ now: () => now, onBubble: (bubble) => emitted.push(bubble) });
  const current = agentBubble();
  coordinator.setAgentBubble(current);
  now = 1_900;
  coordinator.setAgentBubble(current);
  assert.equal(coordinator.currentBubble().autoHideMs, 100);
  now = 2_000;
  assert.equal(coordinator.agentBlocks(), false);
  assert.equal(coordinator.currentBubble(), undefined);
  assert.equal(coordinator.tick(), true);
  assert.equal(coordinator.setAgentBubble(current), false);
  assert.equal(coordinator.presentInitiative({ id: "follow-up", title: "继续聊吧" }), "shown");
  assert.equal(coordinator.setAgentBubble(undefined), false);
  assert.equal(coordinator.currentBubble().title, "继续聊吧");
  assert.equal(emitted.length, 3);
});

test("StateHost 通过唯一协调器输出气泡，主动入口与旧气泡不重复", () => {
  const emitted = [];
  const host = new StateHost(
    () => {},
    { onStatus() {}, onCharacter() {}, onBubble: (b) => emitted.push(b) },
    { disableDecay: true, settings: () => ({ autoPlay: false }) },
  );
  const focus = {
    adapterId: "dsh",
    adapterName: "DeepSeek Harness",
    session: "dsh:s1",
    label: "demo",
    evidence: "工具 x1",
    confidence: "observed",
    state: "waiting",
  };
  host.apply("waiting", "agent:dsh", focus);
  assert.equal(emitted.at(-1).title, "需要你确认");
  assert.equal(
    host.presentInitiative({ id: "init:1", title: "想说一句" }),
    "blocked_by_agent",
  );
  host.resetAgent();
  assert.equal(emitted.at(-1), undefined);
  assert.equal(host.presentInitiative({ id: "init:1", title: "想说一句" }), "shown");
  assert.equal(host.status().bubble?.title, "想说一句");
  assert.equal(host.clearInitiative(), true);
  assert.equal(emitted.at(-1), undefined);
  assert.equal(host.status().bubble, undefined);
});
