import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_GROUP_MAPPING, explainGroup, pickGroup } from "../dist/mapping.js";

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

test("优先选首选组，其次回落", () => {
  const full = new Set(["idle", "think", "work", "alert", "done", "error"]);
  assert.equal(pickGroup("thinking", full), "think");
  assert.equal(pickGroup("waiting", full), "alert");

  const partial = new Set(["idle", "work"]);
  assert.equal(pickGroup("thinking", partial), "work");
  assert.equal(pickGroup("waiting", partial), "work");
  assert.equal(pickGroup("error", partial), "idle");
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
