import assert from "node:assert/strict";
import { test } from "node:test";

import { StateHost } from "../dist/main/state-host.js";

function makeHost() {
  const emitted = [];
  const host = new StateHost(
    (state, group, actionFile, actionId, auto) => emitted.push({ state, group, actionFile, actionId, auto }),
    { onStatus() {}, onCharacter() {} },
    { disableDecay: true, settings: () => ({ autoPlay: false }) },
  );
  return { host, emitted };
}

test("waiting 不衰减，但 resetAgent 会强制回 idle", () => {
  const { host } = makeHost();
  host.apply("working", "test");
  host.apply("waiting", "test");
  assert.equal(host.status().state, "waiting");
  host.resetAgent();
  assert.equal(host.status().state, "idle");
  assert.equal(host.status().log[0].reason, "Agent 焦点丢失，复位");
});

test("resetAgent 在 working 中同样复位，不留下 pending", () => {
  const { host } = makeHost();
  host.apply("working", "test");
  host.resetAgent();
  assert.equal(host.status().state, "idle");
  assert.equal(host.status().pending, undefined);
});

test("status 带 auto 诊断块", () => {
  const { host } = makeHost();
  assert.deepEqual(host.status().auto, { active: false });
});
