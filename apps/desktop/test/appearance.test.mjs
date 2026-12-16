import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  DEFAULT_APPEARANCE,
  OFFICIAL_THEMES,
  applyCharacterAppearanceHint,
  migrateLegacyAppearance,
  normalizeAppearance,
  readCharacterAppearanceHint,
  resolveAppearance,
} from "../dist/shared/appearance.js";
import { SettingsStore } from "../dist/main/settings.js";

function luminance(hex) {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((value) =>
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function contrast(first, second) {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test("六套官方主题都提供可完整解析的语义、组件与体验 Token", () => {
  assert.deepEqual(
    OFFICIAL_THEMES.map((theme) => theme.id),
    ["native", "glass", "studio", "organic", "atelier", "lab"],
  );
  assert.equal(new Set(OFFICIAL_THEMES.map((theme) => theme.recipe.variant)).size, 6);
  for (const theme of OFFICIAL_THEMES) {
    for (const mode of theme.supportedModes) {
      for (const accent of theme.accents) {
        const resolved = resolveAppearance(
          { ...DEFAULT_APPEARANCE, themeId: theme.id, mode, accentId: accent.id },
          false,
        );
        for (const name of [
          "--bg",
          "--panel",
          "--fg",
          "--primary",
          "--on-primary",
          "--danger",
          "--warning",
          "--menu-bg",
          "--dialog-bg",
          "--input-bg",
          "--tooltip-bg",
          "--card-bg",
        ]) {
          assert.ok(resolved.variables[name], `${theme.id}/${mode}/${accent.id} 缺少 ${name}`);
        }
        assert.ok(contrast(resolved.variables["--fg"], resolved.variables["--bg"]) >= 4.5);
        assert.ok(contrast(resolved.variables["--on-primary"], resolved.variables["--primary"]) >= 4.5);
      }
    }
  }
});

test("无效组合回退到主题推荐值，固定模式主题不会被强行套用另一明暗", () => {
  const fallback = normalizeAppearance({ themeId: "unknown", accentId: "unknown" });
  assert.equal(fallback.themeId, "native");
  assert.equal(fallback.accentId, "cobalt");
  const midnight = normalizeAppearance({
    ...DEFAULT_APPEARANCE,
    themeId: "studio",
    mode: "invalid",
    accentId: "not-a-theme-accent",
  });
  assert.equal(midnight.mode, "light");
  assert.equal(midnight.accentId, "ink");
});

test("上一版官方主题 ID 自动迁移，不会因主题改名丢失选择", () => {
  assert.equal(normalizeAppearance({ themeId: "cloud", accentId: "mist" }).themeId, "native");
  assert.equal(normalizeAppearance({ themeId: "obsidian", accentId: "glacier" }).themeId, "atelier");
  assert.equal(normalizeAppearance({ themeId: "abyss", accentId: "tide" }).themeId, "lab");
});

test("旧皮肤迁移保留明暗意图并落到对应主题", () => {
  assert.equal(migrateLegacyAppearance("dark", "jade", false).themeId, "organic");
  assert.equal(migrateLegacyAppearance("dark", "dusk", false).themeId, "atelier");
  assert.equal(migrateLegacyAppearance("light", "tide", true).themeId, "glass");
  assert.equal(migrateLegacyAppearance("auto", "jade", true).mode, "system");
  assert.equal(migrateLegacyAppearance("auto", "violet", true).themeId, "glass");
});

test("角色定调只引用官方主题，非法值降级并保留用户偏好", () => {
  const warnings = [];
  assert.deepEqual(
    readCharacterAppearanceHint({ themeId: "glass", accentId: "ether", mode: "dark" }, warnings),
    { themeId: "glass", accentId: "ether", mode: "dark" },
  );
  assert.deepEqual(warnings, []);

  assert.equal(readCharacterAppearanceHint({ themeId: "unknown" }, warnings), undefined);
  assert.deepEqual(
    readCharacterAppearanceHint({ themeId: "organic", accentId: "ember" }, warnings),
    { themeId: "organic", accentId: "leaf" },
  );
  assert.deepEqual(
    readCharacterAppearanceHint({ themeId: "atelier", mode: "light" }, warnings),
    { themeId: "atelier", accentId: "amber" },
  );
  assert.ok(warnings.some((w) => w.includes("appearance.themeId")));
  assert.ok(warnings.some((w) => w.includes("appearance.accentId")));
  assert.ok(warnings.some((w) => w.includes("appearance.mode")));
});

test("应用角色定调保留密度与动效，已经是同一套时不重复写", () => {
  const current = normalizeAppearance({
    themeId: "native",
    mode: "light",
    accentId: "sage",
    density: "compact",
    motion: "reduce",
  });
  const next = applyCharacterAppearanceHint(current, {
    themeId: "glass",
    accentId: "ether",
    mode: "dark",
  });
  assert.equal(next.themeId, "glass");
  assert.equal(next.mode, "dark");
  assert.equal(next.accentId, "ether");
  assert.equal(next.density, "compact");
  assert.equal(next.motion, "reduce");
  assert.equal(applyCharacterAppearanceHint(next, { themeId: "glass", accentId: "ether" }), undefined);
  assert.equal(applyCharacterAppearanceHint(current, undefined), undefined);
});

test("官方外观修改经设置存储落盘，并在重启后恢复", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-appearance-"));
  try {
    const file = path.join(dir, "settings.json");
    const store = new SettingsStore(file);
    await store.load();
    store.setAppearance({ themeId: "organic", mode: "dark", accentId: "apricot", density: "compact" });
    assert.equal(await store.flush(), true);
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.equal(saved.appearance.themeId, "organic");
    assert.equal(saved.appearance.density, "compact");

    const reopened = new SettingsStore(file);
    const loaded = await reopened.load();
    assert.equal(loaded.appearance.themeId, "organic");
    assert.equal(loaded.appearance.accentId, "apricot");
    assert.equal(loaded.appearance.motion, "standard");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
