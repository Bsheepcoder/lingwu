import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_GROUP_MAPPING, explainGroup, pickGroup } from "../dist/mapping.js";
import { STATE_PRIORITY } from "../dist/state.js";

test("所有 8 态都能拿到回落链", () => {
  for (const state of Object.keys(DEFAULT_GROUP_MAPPING)) {
    assert.ok(DEFAULT_GROUP_MAPPING[state].length > 0, `${state} 的回落链不能为空`);
  }
});

test("只有 idle 的包在任何状态下都不为空", () => {
  const groups = new Set(["idle"]);
  for (const state of Object.keys(DEFAULT_GROUP_MAPPING)) {
    const g = pickGroup(state, groups);
    assert.equal(g, "idle", `${state} 应回落到 idle`);
  }
});

test("优先选首选组，其次回落（只认四个基础场景）", () => {
  const full = new Set(["idle", "work", "rest", "alert"]);
  assert.equal(pickGroup("thinking", full), "work");
  assert.equal(pickGroup("waiting", full), "alert");
  assert.equal(pickGroup("done", full), "alert");
  assert.equal(pickGroup("error", full), "alert");
  assert.equal(pickGroup("paused", full), "rest");

  // 隐式的 think / done / error 不再参与映射
  const legacy = new Set(["idle", "think", "done", "error"]);
  assert.equal(pickGroup("thinking", legacy), "idle");
  assert.equal(pickGroup("done", legacy), "idle");
  assert.equal(pickGroup("error", legacy), "idle");

  const partial = new Set(["idle", "work"]);
  assert.equal(pickGroup("thinking", partial), "work");
  assert.equal(pickGroup("waiting", partial), "work");
  assert.equal(pickGroup("error", partial), "idle");
});

test("新优先级：paused 降到 working 之下", () => {
  const order = ["waiting", "error", "working", "thinking", "done", "paused", "idle", "offline"];
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(STATE_PRIORITY[order[i - 1]] > STATE_PRIORITY[order[i]], `${order[i - 1]} > ${order[i]}`);
  }
});

test("完全没匹配时返回 undefined，而不是抛错", () => {
  assert.equal(pickGroup("working", new Set()), undefined);
});

test("explainGroup 标出是否回落及尝试顺序", () => {
  const r = explainGroup("waiting", new Set(["idle", "work"]));
  assert.equal(r.group, "work");
  assert.equal(r.fellBack, true);
  assert.deepEqual(r.tried, ["alert", "work"]);

  const direct = explainGroup("working", new Set(["work"]));
  assert.equal(direct.fellBack, false);
});
