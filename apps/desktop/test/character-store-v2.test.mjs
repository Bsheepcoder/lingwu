import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";

import {
  PackError,
  buildExportPack,
  hasPrevious,
  importPack,
  inspectEntries,
  loadInstalledAt,
  loadPackDir,
  rollbackInstalled,
} from "../dist/main/character-store.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-pack-v2-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const VIDEO = new Uint8Array([1, 2, 3, 4]);

function zip(files) {
  const record = {};
  for (const [name, value] of Object.entries(files)) {
    record[name] = typeof value === "string" ? strToU8(value) : value;
  }
  return new Uint8Array(zipSync(record));
}

function v2(version, actions) {
  return {
    format: "homeport-pack/2",
    id: "fish",
    version,
    character: "鱼",
    description: "测试角色",
    update: { url: "https://example.test/fish.json" },
    appearance: { themeId: "glass", accentId: "ether", mode: "dark" },
    states: {
      idle: { label_zh: "待机", actions },
    },
  };
}

test("v2 包：带 id/version，装到 characters/<id>，元数据完整", async () => {
  await withTmp(async (dir) => {
    const bytes = zip({
      "states.json": JSON.stringify(
        v2("1.0.0", [{ scene: "游", animation: "idle/a.webm", pack_key: "a" }]),
      ),
      "idle/a.webm": VIDEO,
    });
    const c = await importPack(bytes, dir);
    assert.equal(c.meta.id, "fish");
    assert.equal(c.meta.packId, "fish");
    assert.equal(c.meta.version, "1.0.0");
    assert.equal(c.meta.updateUrl, "https://example.test/fish.json");
    assert.deepEqual(c.meta.appearance, { themeId: "glass", accentId: "ether", mode: "dark" });
    assert.equal(c.meta.legacy, false);
    assert.equal(c.updated, false);

    const again = await loadInstalledAt(dir, "fish");
    assert.ok(again);
    assert.equal(again.meta.version, "1.0.0");
  });
});

test("v2 包：同 id 覆盖更新是原子的，旧版可回退", async () => {
  await withTmp(async (dir) => {
    const first = zip({
      "states.json": JSON.stringify(
        v2("1.0.0", [{ scene: "游", animation: "idle/a.webm", pack_key: "a" }]),
      ),
      "idle/a.webm": VIDEO,
    });
    const a = await importPack(first, dir);
    assert.equal(a.meta.version, "1.0.0");

    const second = zip({
      "states.json": JSON.stringify(
        v2("1.1.0", [{ scene: "游", animation: "idle/a.webm", pack_key: "a" }]),
      ),
      "idle/a.webm": new Uint8Array([9, 9, 9]),
    });
    const b = await importPack(second, dir);
    assert.equal(b.updated, true);
    assert.equal(b.previousVersion, "1.0.0");
    assert.equal(b.meta.version, "1.1.0");
    assert.equal(hasPrevious(dir, "fish"), true);

    const back = await rollbackInstalled(dir, "fish");
    assert.ok(back);
    assert.equal(back.meta.version, "1.0.0");
    assert.equal(hasPrevious(dir, "fish"), false);

    const current = await loadInstalledAt(dir, "fish");
    assert.equal(current.meta.version, "1.0.0");
  });
});

test("同组同 basename 三个文件不会互相覆盖（含大小写折叠）", async () => {
  await withTmp(async (dir) => {
    const bytes = zip({
      "states.json": JSON.stringify(
        v2("1.0.0", [
          { scene: "一", animation: "idle/a.webm", pack_key: "a" },
          { scene: "二", animation: "idle/sub/a.webm", pack_key: "b" },
          { scene: "三", animation: "idle/sub2/A.WEBM", pack_key: "c" },
        ]),
      ),
      "idle/a.webm": VIDEO,
      "idle/sub/a.webm": new Uint8Array([5, 5]),
      "idle/sub2/A.WEBM": new Uint8Array([6, 6]),
    });
    const c = await importPack(bytes, dir);
    assert.equal(c.view.actions.length, 3);
    assert.equal(c.files.size, 3);
    assert.equal(new Set([...c.files.values()]).size, 3, "三个动作必须落到不同文件");
  });
});

test("非媒体动作被跳过，并在 warnings 里说明", async () => {
  await withTmp(async (dir) => {
    const bytes = zip({
      "states.json": JSON.stringify(
        v2("1.0.0", [
          { scene: "好", animation: "idle/a.webm", pack_key: "a" },
          { scene: "坏", animation: "idle/a.txt", pack_key: "b" },
        ]),
      ),
      "idle/a.webm": VIDEO,
      "idle/a.txt": strToU8("not media"),
    });
    const c = await importPack(bytes, dir);
    assert.equal(c.view.actions.length, 1);
    assert.ok(c.warnings.some((w) => w.includes("跳过")));
  });
});

test("expectedPackId 不匹配时拒绝（防装错包）", async () => {
  await withTmp(async (dir) => {
    const bytes = zip({
      "states.json": JSON.stringify(
        v2("1.0.0", [{ scene: "游", animation: "idle/a.webm", pack_key: "a" }]),
      ),
      "idle/a.webm": VIDEO,
    });
    await assert.rejects(
      () => importPack(bytes, dir, { expectedPackId: "other" }),
      (e) => e instanceof PackError && e.code === "PACK_ID_MISMATCH",
    );
  });
});

test("pack.zip 落盘，供多端同步上传", async () => {
  await withTmp(async (dir) => {
    const bytes = zip({
      "states.json": JSON.stringify(
        v2("1.0.0", [{ scene: "游", animation: "idle/a.webm", pack_key: "a" }]),
      ),
      "idle/a.webm": VIDEO,
    });
    await importPack(bytes, dir);
    const stored = await readFile(path.join(dir, "fish", "pack.zip"));
    assert.ok(stored.byteLength > 0);
  });
});

test("导出：已安装的 v2 包原样导出，能再次通过校验", async () => {
  await withTmp(async (dir) => {
    const bytes = zip({
      "states.json": JSON.stringify(
        v2("1.0.0", [{ scene: "游", animation: "idle/a.webm", pack_key: "a" }]),
      ),
      "idle/a.webm": VIDEO,
    });
    await importPack(bytes, dir);
    const character = await loadInstalledAt(dir, "fish");
    assert.ok(character);
    const out = await buildExportPack(character);
    assert.equal(out.filename, "fish-1.0.0.petpkg");
    const info = inspectEntries(unzipSync(out.bytes));
    assert.equal(info.meta.packId, "fish");
    assert.equal(info.meta.version, "1.0.0");
    assert.equal(info.appearance.themeId, "glass");
    assert.equal(info.appearance.accentId, "ether");
    assert.equal(info.actions, 1);
  });
});

test("角色定调：非法主题整段忽略，跨主题强调色回退且保留警告", async () => {
  await withTmp(async (dir) => {
    const badTheme = {
      ...v2("1.0.0", [{ scene: "游", animation: "idle/a.webm", pack_key: "a" }]),
      appearance: { themeId: "neon-dream", accentId: "whatever" },
    };
    const ignored = await importPack(
      zip({
        "states.json": JSON.stringify(badTheme),
        "idle/a.webm": VIDEO,
      }),
      dir,
    );
    assert.equal(ignored.meta.appearance, undefined);
    assert.ok(ignored.warnings.some((w) => w.includes("appearance.themeId")));

    const crossAccent = {
      ...v2("1.0.1", [{ scene: "游", animation: "idle/a.webm", pack_key: "a" }]),
      appearance: { themeId: "atelier", accentId: "ember", mode: "light" },
    };
    const fallback = await importPack(
      zip({
        "states.json": JSON.stringify(crossAccent),
        "idle/a.webm": VIDEO,
      }),
      dir,
    );
    assert.deepEqual(fallback.meta.appearance, { themeId: "atelier", accentId: "amber" });
    assert.ok(fallback.warnings.some((w) => w.includes("appearance.accentId")));
    assert.ok(fallback.warnings.some((w) => w.includes("appearance.mode")));
  });
});

test("导出：内置目录没有 id/version 时补成 v2，动作路径保持可读", async () => {
  await withTmp(async (dir) => {
    const builtin = path.join(dir, "dafiyu");
    await mkdir(path.join(builtin, "idle"), { recursive: true });
    await writeFile(
      path.join(builtin, "states.json"),
      JSON.stringify({
        format: "pet-pack-state/1",
        character: "大肥鱼",
        description: "测试",
        states: {
          idle: { label_zh: "待机", actions: [{ scene: "游", animation: "idle/a.webm" }] },
        },
      }),
    );
    await writeFile(path.join(builtin, "idle", "a.webm"), VIDEO);
    const character = await loadPackDir(builtin, "builtin_dafiyu");
    const out = await buildExportPack(character);
    assert.equal(out.filename, "dafiyu-1.0.0.petpkg");
    const files = unzipSync(out.bytes);
    const info = inspectEntries(files);
    assert.equal(info.meta.packId, "dafiyu");
    assert.equal(info.meta.version, "1.0.0");
    assert.equal(info.actions, 1);
    assert.match(new TextDecoder().decode(files["states.json"]), /homeport-pack\/2/);
  });
});

test("导出：丢失原包时按拍平的安装目录反推清单", async () => {
  await withTmp(async (dir) => {
    const bytes = zip({
      "states.json": JSON.stringify(
        v2("2.1.0", [{ scene: "游", animation: "idle/sub/a.webm", pack_key: "a" }]),
      ),
      "idle/sub/a.webm": VIDEO,
    });
    await importPack(bytes, dir);
    await rm(path.join(dir, "fish", "pack.zip"), { force: true });
    const character = await loadInstalledAt(dir, "fish");
    assert.ok(character);
    const out = await buildExportPack(character);
    assert.equal(out.filename, "fish-2.1.0.petpkg");
    const info = inspectEntries(unzipSync(out.bytes));
    assert.equal(info.meta.packId, "fish");
    assert.equal(info.meta.version, "2.1.0");
    assert.equal(info.actions, 1);
  });
});
