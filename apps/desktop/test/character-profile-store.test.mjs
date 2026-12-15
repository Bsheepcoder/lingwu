import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { CharacterProfileStore } from "../dist/main/character-profile-store.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-character-profile-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("同一角色包并发取得身份也只有一个 id，首次自动关联一份默认性格", async () => {
  await withTmp(async (dir) => {
    const store = new CharacterProfileStore(path.join(dir, "character-profiles.json"));
    const [a, b] = await Promise.all([store.ensure("pack-a"), store.ensure("pack-a")]);
    assert.equal(a.id, b.id);
    assert.equal(a.packageId, "pack-a");
    const persona = store.getPersona(a.personaId);
    assert.equal(persona.profile.presetId, "ENFP");

    const other = await store.ensure("pack-b");
    assert.notEqual(other.id, a.id);
    assert.notEqual(other.personaId, a.personaId);
    assert.equal(store.listPersonas().length, 2);
  });
});

test("性格档案可新增多份、重命名、切换预设与调整单轴，重启后恢复", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "character-profiles.json");
    const store = new CharacterProfileStore(file);
    const character = await store.ensure("pack-a");
    const original = store.getPersona(character.personaId);

    const second = await store.createPersona("ISTJ", "稳当搭子");
    assert.equal(second.name, "稳当搭子");
    assert.equal(second.profile.presetId, "ISTJ");
    assert.equal(store.listPersonas().length, 2);

    const renamed = await store.renamePersona(second.id, "计划通");
    assert.equal(renamed.name, "计划通");
    const presetChanged = await store.setPersonaPreset(second.id, "ISFJ");
    assert.equal(presetChanged.profile.presetId, "ISFJ");
    const changed = await store.updatePersonaTraits(second.id, { approach: 0.1 });
    assert.equal(changed.profile.presetId, "custom");
    assert.equal(changed.profile.traits.approach, 0.1);
    assert.equal(changed.profile.traits.consideration, 0.8);

    const reopened = new CharacterProfileStore(file);
    await reopened.load();
    const restored = reopened.getPersona(second.id);
    assert.equal(restored.name, "计划通");
    assert.equal(restored.profile.presetId, "custom");
    assert.equal(restored.profile.traits.approach, 0.1);
    assert.equal(reopened.get("pack-a").personaId, original.id);
  });
});

test("一个角色包同时只绑定一份性格，性格可复用并随时切换或解绑", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "character-profiles.json");
    const store = new CharacterProfileStore(file);
    const first = await store.ensure("pack-a");
    const secondPack = await store.ensure("pack-b");
    const shared = await store.createPersona("ENTP", "机灵鬼");

    await store.bindPersona("pack-a", shared.id);
    await store.bindPersona("pack-b", shared.id);
    assert.equal(store.get("pack-a").personaId, shared.id);
    assert.equal(store.get("pack-b").personaId, shared.id);
    assert.equal(store.getPersona(shared.id).profile.presetId, "ENTP");

    await store.bindPersona("pack-a", first.personaId);
    assert.equal(store.get("pack-a").personaId, first.personaId);
    assert.equal(store.get("pack-b").personaId, shared.id);

    await store.bindPersona("pack-b", null);
    assert.equal(store.get("pack-b").personaId, undefined);
    assert.equal(store.get("pack-b").id, secondPack.id);

    const reopened = new CharacterProfileStore(file);
    await reopened.load();
    assert.equal(reopened.get("pack-a").personaId, first.personaId);
    assert.equal(reopened.get("pack-b").personaId, undefined);
  });
});

test("删除性格档案会清理角色包上的引用，不删除角色包身份", async () => {
  await withTmp(async (dir) => {
    const store = new CharacterProfileStore(path.join(dir, "character-profiles.json"));
    const character = await store.ensure("pack-a");
    const extra = await store.createPersona("INFP", "内省搭子");
    await store.bindPersona("pack-a", extra.id);
    const roleId = store.get("pack-a").id;

    await store.deletePersona(extra.id);
    assert.equal(store.getPersona(extra.id), undefined);
    assert.equal(store.get("pack-a").personaId, undefined);
    assert.equal(store.get("pack-a").id, roleId);
    assert.equal(store.getPersona(character.personaId).id, character.personaId);
  });
});

test("旧版内嵌性格迁移为独立档案，保留四轴数值并使用稳定 id", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "character-profiles.json");
    await writeFile(
      file,
      JSON.stringify({
        format: "lingwu-character-profiles",
        version: 1,
        characters: [
          {
            id: "old-role",
            packageId: "pack-a",
            createdAt: 1,
            persona: {
              presetId: "curious",
              presetVersion: 1,
              traits: { approach: 0.72, curiosity: 0.95, consideration: 0.5, spontaneity: 0.68 },
            },
          },
        ],
      }),
      "utf8",
    );
    const store = new CharacterProfileStore(file);
    await store.load();
    const character = store.get("pack-a");
    assert.equal(character.id, "old-role");
    assert.equal(character.personaId, "legacy-persona-old-role");
    const persona = store.getPersona(character.personaId);
    assert.equal(persona.profile.presetId, "custom");
    assert.equal(persona.profile.traits.curiosity, 0.95);

    const reopened = new CharacterProfileStore(file);
    await reopened.load();
    assert.equal(reopened.get("pack-a").personaId, "legacy-persona-old-role");
    assert.equal(reopened.listPersonas().length, 1);
  });
});

test("文件损坏先备份，不静默覆盖原内容", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "character-profiles.json");
    await writeFile(file, "{ broken", "utf8");
    const issues = [];
    const store = new CharacterProfileStore(file, (issue) => issues.push(issue));
    await store.load();
    assert.equal(store.get("pack-a"), undefined);
    const backup = (await readdir(dir)).find((name) =>
      name.startsWith("character-profiles.json.corrupt."),
    );
    assert.ok(backup);
    assert.equal(await readFile(path.join(dir, backup), "utf8"), "{ broken");
    assert.equal(issues[0]?.event, "character-profile-corrupt");
  });
});
