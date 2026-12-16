import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeSettings, snapshotOf, syncSelection } from "../dist/main/sync-merge.js";

const base = {
  theme: "auto",
  skin: "jade",
  pattern: "none",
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
  assert.equal(r.doc.fields.skin.value, "jade");
  assert.equal(r.doc.fields.pattern.value, "none");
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
      skin: { value: "dusk", at: 900, by: "d2" },
      pattern: { value: "grid", at: 900, by: "d2" },
      scale: { value: 80, at: 900, by: "d2" },
      autostart: { value: false, at: 900, by: "d2" },
      showPet: { value: true, at: 900, by: "d2" },
      characterId: { value: "fish", at: 900, by: "d2" },
    },
  };
  const r = mergeSettings(remote, local, undefined, "d1", 1000);
  assert.equal(r.apply.theme, "dark");
  assert.equal(r.apply.skin, "dusk");
  assert.equal(r.apply.pattern, "grid");
  assert.equal(r.apply.scale, 80);
  assert.equal(r.doc.fields.theme.value, "dark");
  assert.equal(r.doc.fields.skin.value, "dusk");
  assert.equal(r.doc.fields.pattern.value, "grid");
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

test("字段级：皮肤与纹理独立合并，互不影响其他外观字段", () => {
  const local = snapshotOf({
    ...base,
    skin: "dusk",
    pattern: "none",
    theme: "auto",
  });
  const lastSynced = snapshotOf({
    ...base,
    skin: "jade",
    pattern: "none",
    theme: "auto",
  });
  const remote = {
    schema: 1,
    fields: {
      theme: { value: "dark", at: 500, by: "d2" },
      skin: { value: "tide", at: 500, by: "d2" },
      pattern: { value: "grid", at: 500, by: "d2" },
    },
  };
  const r = mergeSettings(remote, local, lastSynced, "d1", 1000);
  assert.equal(r.apply.skin, undefined, "本机刚改过皮肤，不应被远端旧值盖掉");
  assert.equal(r.doc.fields.skin.value, "dusk");
  assert.ok(r.pushed.includes("skin"));
  assert.equal(r.apply.pattern, "grid", "本机未改纹理，应跟随远端");
  assert.equal(r.doc.fields.pattern.value, "grid");
  assert.equal(r.apply.theme, "dark");
});

test("旧版本同步基线缺少新字段：采用远端已有值，不把本机默认值当修改", () => {
  const local = snapshotOf({ ...base, skin: "jade", pattern: "none" });
  const oldLastSynced = {
    theme: "auto",
    scale: 50,
    autostart: false,
    showPet: true,
  };
  const remote = {
    schema: 1,
    fields: {
      skin: { value: "violet", at: 900, by: "d2" },
      pattern: { value: "aurora", at: 900, by: "d2" },
    },
  };
  const r = mergeSettings(remote, local, oldLastSynced, "d1", 1000);
  assert.equal(r.apply.skin, "violet");
  assert.equal(r.apply.pattern, "aurora");
  assert.equal(r.doc.fields.skin.value, "violet");
  assert.equal(r.doc.fields.pattern.value, "aurora");
  assert.ok(!r.pushed.includes("skin"));
  assert.ok(!r.pushed.includes("pattern"));
});

test("旧版本同步基线且远端没有新字段：本机补写一次且不抢占未来修改", () => {
  const local = snapshotOf({ ...base, skin: "silver", pattern: "diagonal" });
  const oldLastSynced = {
    theme: "auto",
    scale: 50,
    autostart: false,
    showPet: true,
  };
  const r = mergeSettings(
    { schema: 1, fields: { theme: { value: "auto", at: 500, by: "d2" } } },
    local,
    oldLastSynced,
    "d1",
    1000,
  );
  assert.equal(r.doc.fields.skin.value, "silver");
  assert.equal(r.doc.fields.pattern.value, "diagonal");
  assert.equal(r.doc.fields.skin.at, 0);
  assert.equal(r.doc.fields.pattern.at, 0);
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

test("官方主题按整份外观记录合并，不拼接两台设备的主题和强调色", () => {
  const appearance = {
    version: 2,
    themeId: "forest",
    mode: "dark",
    accentId: "cedar",
    density: "compact",
    motion: "standard",
  };
  const local = snapshotOf({ ...base, appearance });
  const last = snapshotOf({ ...base, appearance: { ...appearance, themeId: "cloud", accentId: "mist" } });
  const remoteAppearance = {
    ...appearance,
    themeId: "moonlight",
    mode: "light",
    accentId: "lunar",
  };
  const remote = {
    schema: 1,
    fields: { appearance: { value: remoteAppearance, at: 900, by: "d2" } },
  };
  const result = mergeSettings(remote, local, last, "d1", 1000);
  assert.deepEqual(result.doc.fields.appearance.value, appearance);
  assert.deepEqual(result.apply, {});
  assert.ok(result.pushed.includes("appearance"));
});
