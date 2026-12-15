import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  LEGACY_PRODUCT_NAMES,
  MIGRATION_MARKER,
  migrateLegacyUserData,
} from "../dist/main/user-data-migration.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-migrate-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function seedLegacy(appData, name = "Lingwu", settings = '{"theme":"dark","scale":62}') {
  const legacy = path.join(appData, name);
  await mkdir(path.join(legacy, "characters", "dafiyu"), { recursive: true });
  await writeFile(path.join(legacy, "settings.json"), settings);
  await writeFile(path.join(legacy, "character-profiles.json"), '{"version":1}');
  await writeFile(path.join(legacy, "model-config.json"), '{"baseUrl":"https://example.test/v1"}');
  await writeFile(path.join(legacy, "characters", "dafiyu", "character.json"), '{"name":"大肥鱼"}');
  // 凭据是刻意不迁移的：safeStorage 的密钥可能随应用名变化。
  await writeFile(path.join(legacy, "model-credential.bin"), "ciphertext");
  await writeFile(path.join(legacy, "github-token.bin"), "ciphertext");
  return legacy;
}

test("迁移只复制用户可见数据，不搬凭据，旧目录原样保留", async () => {
  await withTmp(async (appData) => {
    const legacy = await seedLegacy(appData, "Lingwu");
    const current = path.join(appData, "Lumi");

    const result = migrateLegacyUserData({
      appDataDir: appData,
      currentDir: current,
      currentName: "Lumi",
    });

    assert.equal(result.status, "migrated");
    assert.deepEqual(result.copied.sort(), ["character-profiles.json", "characters", "model-config.json", "settings.json"]);
    assert.equal(result.errors.length, 0);

    assert.equal(await readFile(path.join(current, "settings.json"), "utf8"), '{"theme":"dark","scale":62}');
    assert.equal(await readFile(path.join(current, "characters", "dafiyu", "character.json"), "utf8"), '{"name":"大肥鱼"}');
    assert.equal(await exists(path.join(current, "model-config.json")), true);
    assert.equal(await exists(path.join(current, "character-profiles.json")), true);

    assert.equal(await exists(path.join(current, "model-credential.bin")), false, "凭据不能复制");
    assert.equal(await exists(path.join(current, "github-token.bin")), false, "凭据不能复制");

    // 源目录必须原封不动，用户回退旧版本还能用。
    assert.equal(await exists(path.join(legacy, "settings.json")), true);
    assert.equal(await exists(path.join(legacy, "model-credential.bin")), true);

    const marker = JSON.parse(await readFile(path.join(current, MIGRATION_MARKER), "utf8"));
    assert.equal(marker.complete, true);
    assert.equal(marker.version, 1);
    assert.equal(marker.from, legacy);
  });
});

test("迁移是幂等的：第二次启动直接跳过", async () => {
  await withTmp(async (appData) => {
    await seedLegacy(appData, "Lingwu");
    const current = path.join(appData, "Lumi");
    const options = { appDataDir: appData, currentDir: current, currentName: "Lumi" };

    assert.equal(migrateLegacyUserData(options).status, "migrated");
    assert.equal(migrateLegacyUserData(options).status, "skipped-current");
  });
});

test("没有旧目录或没有改过名时不动作", async () => {
  await withTmp(async (appData) => {
    assert.equal(
      migrateLegacyUserData({ appDataDir: appData, currentDir: path.join(appData, "Lumi"), currentName: "Lumi" }).status,
      "skipped-no-legacy",
    );

    await seedLegacy(appData, "Lingwu");
    assert.equal(
      migrateLegacyUserData({
        appDataDir: appData,
        currentDir: path.join(appData, "Lumi"),
        currentName: "Lumi",
        legacyNames: ["Lumi"],
      }).status,
      "skipped-same-name",
    );
  });
});

test("开发态/旧包使用的 @desktop-pet/desktop 目录也能作为来源", async () => {
  await withTmp(async (appData) => {
    await seedLegacy(appData, "@desktop-pet/desktop", '{"theme":"light"}');
    const current = path.join(appData, "Lumi");
    const result = migrateLegacyUserData({
      appDataDir: appData,
      currentDir: current,
      currentName: "Lumi",
    });
    assert.equal(result.status, "migrated");
    assert.equal(await readFile(path.join(current, "settings.json"), "utf8"), '{"theme":"light"}');
  });
});

test("更早的 Homeport 目录也能作为来源", async () => {
  await withTmp(async (appData) => {
    await seedLegacy(appData, "Homeport", '{"theme":"light"}');
    const current = path.join(appData, "Lumi");

    const result = migrateLegacyUserData({
      appDataDir: appData,
      currentDir: current,
      currentName: "Lumi",
    });

    assert.equal(result.status, "migrated");
    assert.equal(await readFile(path.join(current, "settings.json"), "utf8"), '{"theme":"light"}');
  });
});

test("Lingwu 与 Homeport 同时存在时，以较新的 Lingwu 为准", async () => {
  await withTmp(async (appData) => {
    await seedLegacy(appData, "Lingwu", '{"theme":"dark"}');
    await seedLegacy(appData, "Homeport", '{"theme":"light"}');
    const homeport = path.join(appData, "Homeport");
    await mkdir(path.join(homeport, "characters", "old-only"), { recursive: true });
    await writeFile(path.join(homeport, "characters", "old-only", "character.json"), "{}");

    const current = path.join(appData, "Lumi");
    const result = migrateLegacyUserData({
      appDataDir: appData,
      currentDir: current,
      currentName: "Lumi",
      legacyNames: LEGACY_PRODUCT_NAMES,
    });

    assert.equal(result.status, "migrated");
    assert.equal(await readFile(path.join(current, "settings.json"), "utf8"), '{"theme":"dark"}');
    assert.equal(await exists(path.join(current, "characters", "old-only")), false, "不能把更早删除的角色复活");
  });
});

test("当前目录已经有设置时不覆盖，也不合并角色", async () => {
  await withTmp(async (appData) => {
    await seedLegacy(appData, "Lingwu");
    const current = path.join(appData, "Lumi");
    await mkdir(current, { recursive: true });
    await writeFile(path.join(current, "settings.json"), '{"theme":"light"}');

    const result = migrateLegacyUserData({
      appDataDir: appData,
      currentDir: current,
      currentName: "Lumi",
    });

    assert.equal(result.status, "skipped-current");
    assert.equal(await readFile(path.join(current, "settings.json"), "utf8"), '{"theme":"light"}');
    assert.equal(await exists(path.join(current, "characters")), false);
  });
});
