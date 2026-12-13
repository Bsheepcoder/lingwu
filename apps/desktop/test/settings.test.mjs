import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BASE_EDGE,
  SCALE_DEFAULT,
  SettingsStore,
  isThemePref,
  scaleToEdge,
} from "../dist/main/settings.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-settings-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("没有文件时用默认值：跟随系统、中点、不自启", async () => {
  await withTmp(async (dir) => {
    const s = new SettingsStore(path.join(dir, "settings.json"));
    const all = await s.load();
    assert.equal(all.theme, "auto");
    assert.equal(all.scale, SCALE_DEFAULT);
    assert.equal(all.autostart, false);
    assert.equal(all.showPet, true);
    assert.equal(all.previewCollapsed, false);
    assert.equal(all.updateCheck, true);
    assert.equal(all.updateBehavior, "download");
    assert.ok(all.deviceId, "首次加载应生成本机设备 id");
    assert.equal(s.edge(), BASE_EDGE);
  });
});

test("文件坏了也不抛，回落默认值", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    await writeFile(file, "{ 这不是 json", "utf8");
    const s = new SettingsStore(file);
    const all = await s.load();
    assert.equal(all.theme, "auto");
    assert.equal(all.scale, SCALE_DEFAULT);
    assert.equal(all.autostart, false);
    assert.equal(all.showPet, true);
  });
});

test("不认识的值被忽略，不会把宠物缩成 0", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    await writeFile(
      file,
      JSON.stringify({
        theme: "sepia",
        scale: 900,
        autostart: "yes",
        showPet: "no",
        position: { x: "a" },
      }),
      "utf8",
    );
    const s = new SettingsStore(file);
    const all = await s.load();
    assert.equal(all.theme, "auto");
    assert.equal(all.scale, SCALE_DEFAULT);
    assert.equal(all.autostart, false);
    assert.equal(all.showPet, true);
    assert.equal(all.position, undefined);
  });
});

test("改完能落盘并再读回（含位置与在用角色）", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    const s = new SettingsStore(file);
    await s.load();
    s.setTheme("light");
    s.setScale(100);
    s.setAutostart(true);
    s.setShowPet(false);
    s.setPreviewCollapsed(true);
    s.setPosition({ x: 120, y: 340 });
    s.setCharacterId("builtin_dafiyu");
    await s.flush();

    const raw = JSON.parse(await readFile(file, "utf8"));
    assert.equal(raw.theme, "light");
    assert.equal(raw.scale, 100);
    assert.equal(raw.autostart, true);
    assert.equal(raw.showPet, false);
    assert.equal(raw.previewCollapsed, true);
    assert.deepEqual(raw.position, { x: 120, y: 340 });
    assert.equal(raw.characterId, "builtin_dafiyu");

    const again = new SettingsStore(file);
    const all = await again.load();
    assert.equal(all.theme, "light");
    assert.equal(all.showPet, false);
    assert.equal(all.previewCollapsed, true);
    assert.equal(again.edge(), 480);
  });
});

test("角色更新通道按角色落盘，清空即删除", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    const s = new SettingsStore(file);
    await s.load();
    s.setCharacterUpdateSource("pack_a", "https://example.com/a.json");
    s.setCharacterUpdateSource("pack_b", "https://example.com/registry.json");
    await s.flush();

    let raw = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(raw.characterUpdateSources, {
      pack_a: "https://example.com/a.json",
      pack_b: "https://example.com/registry.json",
    });

    s.setCharacterUpdateSource("pack_a", "");
    await s.flush();
    raw = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(raw.characterUpdateSources, {
      pack_b: "https://example.com/registry.json",
    });
  });
});

test("同步配置：旧文件补齐分项，旧的设备名不再保留", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    await writeFile(
      file,
      JSON.stringify({
        sync: {
          owner: "Bsheepcoder",
          repo: "desktop-pet-hub",
          branch: "main",
          deviceName: "旧设备",
        },
      }),
      "utf8",
    );
    const s = new SettingsStore(file);
    const all = await s.load();
    assert.deepEqual(all.sync, {
      enabled: false,
      syncSettings: true,
      syncCharacters: true,
      owner: "Bsheepcoder",
      repo: "desktop-pet-hub",
      branch: "main",
    });
  });
});

test("滑条位置 → 像素：中点 = 基准，两端各一半与一倍半", () => {
  assert.equal(scaleToEdge(50), BASE_EDGE);
  assert.equal(scaleToEdge(0), Math.round(BASE_EDGE * 0.5));
  assert.equal(scaleToEdge(100), Math.round(BASE_EDGE * 1.5));

  // 越界与 NaN 都夹回来，不产生 0px 或负数窗口
  assert.equal(scaleToEdge(-20), scaleToEdge(0));
  assert.equal(scaleToEdge(400), scaleToEdge(100));
  assert.equal(scaleToEdge(Number.NaN), BASE_EDGE);

  // 单调：滑条往右一定不会变小
  assert.ok(scaleToEdge(30) < scaleToEdge(70));
});

test("主题只收三个词", () => {
  assert.equal(isThemePref("auto"), true);
  assert.equal(isThemePref("light"), true);
  assert.equal(isThemePref("dark"), true);
  assert.equal(isThemePref("system"), false);
  assert.equal(isThemePref(undefined), false);
});
