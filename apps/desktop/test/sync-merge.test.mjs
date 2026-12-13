import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeSettings, snapshotOf, syncSelection } from "../dist/main/sync-merge.js";

const base = {
  theme: "auto",
  scale: 50,
  autostart: false,
  showPet: true,
  updateCheck: true,
  updateBehavior: "download",
  deviceId: "d1",
};

test("首次同步：本机有值就用本机，位置不进入文档", () => {
  const local = snapshotOf({ ...base, theme: "light", scale: 70, characterId: "fish" });
  const r = mergeSettings(undefined, local, undefined, "d1", 1000);
  assert.equal(r.doc.fields.theme.value, "light");
  assert.equal(r.doc.fields.scale.value, 70);
  assert.equal(r.doc.fields.characterId.value, "fish");
  assert.ok(!("position" in r.doc.fields));
  assert.deepEqual(r.apply, {});
});

test("首次同步：本机没有 characterId 时让远端赢", () => {
  const local = snapshotOf({ ...base });
  const remote = {
    schema: 1,
    fields: { characterId: { value: "cat", at: 900, by: "d2" } },
  };
  const r = mergeSettings(remote, local, undefined, "d1", 1000);
  assert.equal(r.apply.characterId, "cat");
  assert.equal(r.doc.fields.characterId.value, "cat");
});

test("首次同步且云端已有文档：整份以云端为基线，本机默认值不覆盖", () => {
  const local = snapshotOf({ ...base, theme: "light", scale: 50 });
  const remote = {
    schema: 1,
    fields: {
      theme: { value: "dark", at: 900, by: "d2" },
      scale: { value: 80, at: 900, by: "d2" },
      autostart: { value: false, at: 900, by: "d2" },
      showPet: { value: true, at: 900, by: "d2" },
      characterId: { value: "fish", at: 900, by: "d2" },
    },
  };
  const r = mergeSettings(remote, local, undefined, "d1", 1000);
  assert.equal(r.apply.theme, "dark");
  assert.equal(r.apply.scale, 80);
  assert.equal(r.doc.fields.theme.value, "dark");
  assert.equal(r.doc.fields.scale.value, 80);
  assert.deepEqual(r.pushed, []);
});

test("远端时间戳在未来：按本机当前时间封顶，不会永久压住本机", () => {
  const local = snapshotOf({ ...base, theme: "light" });
  const lastSynced = snapshotOf({ ...base, theme: "auto" });
  const remote = {
    schema: 1,
    fields: { theme: { value: "dark", at: 9_999_999_999_999, by: "d2" } },
  };
  const r = mergeSettings(remote, local, lastSynced, "d1", 1000);
  assert.equal(r.doc.fields.theme.value, "light");
  assert.ok(r.pushed.includes("theme"));
});

test("远端时间更新时采用远端", () => {
  const local = snapshotOf({ ...base, theme: "auto" });
  const lastSynced = snapshotOf({ ...base, theme: "auto" });
  const remote = {
    schema: 1,
    fields: { theme: { value: "dark", at: 2000, by: "d2" } },
  };
  const r = mergeSettings(remote, local, lastSynced, "d1", 1000);
  assert.equal(r.apply.theme, "dark");
  assert.equal(r.doc.fields.theme.value, "dark");
});

test("本机改过且时间更新时推本机", () => {
  const local = snapshotOf({ ...base, theme: "light" });
  const lastSynced = snapshotOf({ ...base, theme: "auto" });
  const remote = {
    schema: 1,
    fields: { theme: { value: "dark", at: 500, by: "d2" } },
  };
  const r = mergeSettings(remote, local, lastSynced, "d1", 1000);
  assert.equal(r.doc.fields.theme.value, "light");
  assert.ok(r.pushed.includes("theme"));
  assert.equal(r.apply.theme, undefined);
});

test("字段级：主题取远端，比例取本机，互不覆盖", () => {
  const local = snapshotOf({ ...base, theme: "auto", scale: 80 });
  const lastSynced = snapshotOf({ ...base, theme: "auto", scale: 50 });
  const remote = {
    schema: 1,
    fields: {
      theme: { value: "dark", at: 2000, by: "d2" },
      scale: { value: 30, at: 500, by: "d2" },
    },
  };
  const r = mergeSettings(remote, local, lastSynced, "d1", 1000);
  assert.equal(r.doc.fields.theme.value, "dark");
  assert.equal(r.doc.fields.scale.value, 80);
  assert.equal(r.apply.theme, "dark");
  assert.equal(r.apply.scale, undefined);
});

test("总开关关闭：两项内容都不参与同步", () => {
  assert.deepEqual(
    syncSelection({ enabled: false, syncSettings: true, syncCharacters: true }),
    { settings: false, characters: false },
  );
});

test("只勾设置：角色库不参与同步", () => {
  assert.deepEqual(
    syncSelection({ enabled: true, syncSettings: true, syncCharacters: false }),
    { settings: true, characters: false },
  );
});

test("只勾角色库：设置不参与同步", () => {
  assert.deepEqual(
    syncSelection({ enabled: true, syncSettings: false, syncCharacters: true }),
    { settings: false, characters: true },
  );
});
