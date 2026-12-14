import assert from "node:assert/strict";
import { test } from "node:test";

import { PerceptionService, isStale } from "../dist/main/perception/index.js";

const MAIN = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  scaleFactor: 1,
  rotation: 0,
};

const LEFT = {
  id: 2,
  bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
  workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
  scaleFactor: 1.25,
  rotation: 0,
};

function screens(displays = [MAIN]) {
  return {
    getDisplayMatching: (rect) =>
      displays.find(
        (d) =>
          rect.x < d.bounds.x + d.bounds.width &&
          rect.x + rect.width > d.bounds.x &&
          rect.y < d.bounds.y + d.bounds.height &&
          rect.y + rect.height > d.bounds.y,
      ) ??
      displays[0] ??
      MAIN,
    getAllDisplays: () => displays,
  };
}

function makeService(overrides = {}) {
  const seen = [];
  let bounds = { x: 1600, y: 700, width: 320, height: 320 };
  let clock = 1_000;
  const svc = new PerceptionService({
    screens: screens(),
    getBounds: () => bounds,
    getBody: () => undefined,
    isDragging: () => false,
    onChange: (snapshot) => seen.push(snapshot),
    now: () => clock,
    ...overrides,
  });
  return {
    svc,
    seen,
    setBounds: (next) => {
      bounds = next;
    },
    advance: (ms) => {
      clock += ms;
    },
  };
}

test("快照包含位置、屏幕与系统字段", () => {
  const { svc } = makeService();
  const snap = svc.refreshDisplays();
  assert.equal(snap.pet.displayId, 1);
  assert.equal(snap.displays.length, 1);
  assert.equal(snap.displays[0].primary, true);
  assert.equal(snap.agents.length, 0);
  assert.equal(snap.schema, 1);
  assert.ok(snap.pet.margins.right <= 12, "1600+320 距右缘 0，应判贴边");
});

test("位置没变不重复回调", () => {
  const { svc, seen } = makeService();
  svc.refreshDisplays();
  svc.refreshDisplays();
  assert.equal(seen.length, 1);
});

test("位置变化会回调，并带上新的坐标", () => {
  const { svc, seen, setBounds } = makeService();
  svc.refreshDisplays();
  setBounds({ x: 400, y: 300, width: 320, height: 320 });
  const snap = svc.refreshDisplays();
  assert.equal(seen.length, 2);
  assert.equal(snap.pet.bounds.x, 400);
  assert.equal(snap.pet.edges.horizontal, undefined);
});

test("10Hz 节流：短时间内多次触发只合并成一次推送", async () => {
  const { svc, seen } = makeService();
  for (let i = 0; i < 30; i += 1) svc.notifyPetChanged();
  assert.equal(seen.length, 0, "节流期内不应同步回调");
  await new Promise((r) => setTimeout(r, 180));
  assert.ok(seen.length >= 1 && seen.length <= 2, `实际 ${seen.length} 次`);
});

test("左侧负坐标副屏：displayId 与缩放都能正确带出", () => {
  const { svc, setBounds } = makeService({ screens: screens([LEFT, MAIN]) });
  svc.refreshDisplays();
  setBounds({ x: -900, y: 400, width: 320, height: 320 });
  const snap = svc.refreshDisplays();
  assert.equal(snap.pet.displayId, 2);
  assert.equal(snap.displays.find((d) => d.id === 2)?.scaleFactor, 1.25);
  assert.ok(Number.isFinite(snap.pet.normalized.x));
});

test("屏幕接口抛错时降级为最小快照，不抛给调用方", () => {
  const { svc } = makeService({
    screens: {
      getDisplayMatching: () => {
        throw new Error("boom");
      },
      getAllDisplays: () => {
        throw new Error("boom");
      },
    },
  });
  const snap = svc.refreshDisplays();
  assert.equal(snap.pet.visibleRatio, 1);
  assert.equal(snap.displays.length, 1);
});

test("setAgents 只更新 agents，不动 pet/displays", () => {
  const { svc, seen } = makeService();
  const before = svc.refreshDisplays();
  svc.setAgents([
    {
      id: "codex",
      confidence: "observed",
      project: "desktop-pet-hub",
      at: 1_000,
    },
  ]);
  const after = svc.snapshot();
  assert.equal(seen.length, 2);
  assert.equal(after.agents.length, 1);
  assert.deepEqual(after.pet.bounds, before.pet.bounds);
});

test("stale：快照超时后读取才置真，刚采的仍是 false", () => {
  const { svc, advance } = makeService();
  const fresh = svc.refreshDisplays();
  assert.equal(fresh.stale, false);
  assert.equal(isStale(fresh, 1_000), false);

  advance(3_000);
  assert.equal(svc.snapshot().stale, true, "3 秒未更新应按旧数据处理");
  assert.equal(isStale(fresh, 4_000), true);
});

test("主屏以 getPrimaryDisplay 为准，而非数组第一个", () => {
  // 数组首位是副屏 LEFT，但系统主屏是 MAIN。
  const { svc } = makeService({
    screens: {
      getDisplayMatching: () => MAIN,
      getAllDisplays: () => [LEFT, MAIN],
      getPrimaryDisplay: () => MAIN,
    },
  });
  const snap = svc.refreshDisplays();
  assert.equal(snap.displays.find((d) => d.id === 1)?.primary, true);
  assert.equal(snap.displays.find((d) => d.id === 1)?.label, "主屏");
  assert.equal(snap.displays.find((d) => d.id === 2)?.primary, false);
});
