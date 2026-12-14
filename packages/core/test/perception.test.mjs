import assert from "node:assert/strict";
import { test } from "node:test";

import {
  EDGE_SNAP_DIP,
  deriveCues,
  derivePlacement,
  visibleRatio,
} from "../dist/perception.js";

const AREA = { x: 0, y: 0, width: 1920, height: 1040 };
const DISPLAY = { x: 0, y: 0, width: 1920, height: 1080 };

/** 320×320 的窗口，中心落在给定点；`body` 缺省表示没有视频。 */
function at(cx, cy, overrides = {}) {
  const bounds = { x: cx - 160, y: cy - 160, width: 320, height: 320 };
  return derivePlacement({
    bounds,
    body: undefined,
    workArea: AREA,
    displayBounds: DISPLAY,
    dragging: false,
    ...overrides,
  });
}

test("屏幕中央：不贴边、无角落、归一化约 0.5", () => {
  const p = at(960, 520);
  assert.equal(p.edges.horizontal, undefined);
  assert.equal(p.edges.vertical, undefined);
  assert.equal(p.corner, undefined);
  assert.ok(Math.abs(p.normalized.x - 0.5) < 0.01);
  assert.ok(Math.abs(p.normalized.y - 0.5) < 0.01);
});

test("贴右边缘：阈值内判定为 right，并给出深度", () => {
  // 窗口右边 = 1912，工作区右边 = 1920 → 8px
  const p = at(1912 - 160 + 0, 520);
  assert.equal(p.edges.horizontal, "right");
  assert.equal(p.margins.right, 8);
  assert.equal(p.corner, undefined);
});

test("边距 13px 不再算贴边（阈值是 12）", () => {
  assert.equal(EDGE_SNAP_DIP, 12);
  const p = at(1920 - 13 - 160, 520);
  assert.equal(p.edges.horizontal, undefined);
});

test("贴右下角：corner 优先于单边", () => {
  const p = at(1920 - 5 - 160, 1040 - 5 - 160);
  assert.equal(p.corner, "br");
  assert.equal(p.edges.horizontal, "right");
  assert.equal(p.edges.vertical, "bottom");
});

test("左侧副屏负坐标：归一化正确且不出现 NaN", () => {
  const leftArea = { x: -1920, y: 0, width: 1920, height: 1040 };
  const leftDisplay = { x: -1920, y: 0, width: 1920, height: 1080 };
  const p = derivePlacement({
    bounds: { x: -1920 + 800 - 160, y: 520 - 160, width: 320, height: 320 },
    body: undefined,
    workArea: leftArea,
    displayBounds: leftDisplay,
    dragging: false,
  });
  assert.ok(Number.isFinite(p.normalized.x));
  assert.ok(Math.abs(p.normalized.x - 800 / 1920) < 0.01);
});

test("贴边按角色本体算：窗口留白不算", () => {
  // 窗口横跨屏幕右缘（留白出屏），但本体在窗口左侧、离右缘还有 20px
  const p = derivePlacement({
    bounds: { x: 1800, y: 400, width: 400, height: 320 },
    body: { x: 0, y: 0, width: 100, height: 320 },
    workArea: AREA,
    displayBounds: DISPLAY,
    dragging: false,
  });
  assert.equal(p.edges.horizontal, undefined);
  assert.equal(p.margins.right, 20);
  // 同一窗口、没有本体信息时，窗口右缘已出屏，会被判成贴右边
  const withWindow = derivePlacement({
    bounds: { x: 1800, y: 400, width: 400, height: 320 },
    body: undefined,
    workArea: AREA,
    displayBounds: DISPLAY,
    dragging: false,
  });
  assert.equal(withWindow.edges.horizontal, "right");
});

test("可见比例：窗口一半出屏约等于 0.5", () => {
  const bounds = { x: 1920 - 160, y: 0, width: 320, height: 320 };
  const ratio = visibleRatio(bounds, DISPLAY);
  assert.ok(Math.abs(ratio - 0.5) < 0.01, `期望约 0.5，实际 ${ratio}`);
});

test("首次采样不产提示；位置不变也不产", () => {
  const p = at(960, 520);
  assert.deepEqual(deriveCues(undefined, { placement: p, displayId: 1 }), []);
  assert.deepEqual(
    deriveCues({ placement: p, displayId: 1 }, { placement: at(960, 520), displayId: 1 }),
    [],
  );
});

test("跨屏产出 display-changed", () => {
  const p = at(960, 520);
  const cues = deriveCues(
    { placement: p, displayId: 1 },
    { placement: at(960, 520), displayId: 2 },
  );
  assert.deepEqual(cues, [{ kind: "display-changed", fromId: 1, toId: 2 }]);
});

test("走进角落只发一条 corner，不叠加两条 edge", () => {
  const center = at(960, 520);
  const corner = at(1920 - 5 - 160, 1040 - 5 - 160);
  const cues = deriveCues(
    { placement: center, displayId: 1 },
    { placement: corner, displayId: 1 },
  );
  assert.equal(cues.length, 1);
  assert.deepEqual(cues[0], { kind: "corner", corner: "br" });
});

test("从中央贴到右边缘：产出一条 edge，深度为实际间距", () => {
  const center = at(960, 520);
  const right = at(1920 - 8 - 160, 520);
  const cues = deriveCues(
    { placement: center, displayId: 1 },
    { placement: right, displayId: 1 },
  );
  assert.deepEqual(cues, [{ kind: "edge", side: "right", depth: 8 }]);
});
