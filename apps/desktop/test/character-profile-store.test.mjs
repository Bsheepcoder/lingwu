import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import atomicFile from "../dist/main/atomic-file.js";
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

test("身份写入期间只可读已提交版本，失败不发布，队列中的下一次编辑不继承草稿", async (context) => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "character-profiles.json");
    const issues = [];
    const published = [];
    const store = new CharacterProfileStore(file, (issue) => issues.push(issue), () => {
      published.push(store.identityForRole(store.get("pack-a").id));
    });
    const role = await store.ensure("pack-a");
    const previous = store.identityForRole(role.id);
    await store.ensure("pack-a");
    await store.bindPackageToCharacter(role.id, "pack-a");
    const observed = [];
    context.mock.method(atomicFile, "writeFileAtomic", async (_file, payload) => {
      assert.equal(JSON.parse(payload).identities[0].name, "未提交的身份");
      await Promise.resolve();
      observed.push(store.identityForRole(role.id), store.listIdentityProfiles()[0]);
      throw new Error("模拟写盘失败");
    }, { times: 1 });
    const rejected = store.updateIdentityForRole(role.id, { name: "未提交的身份" });
    const next = store.updateIdentityProfile(role.identityId, { style: "简短" });
    await assert.rejects(rejected, /模拟写盘失败/);
    const committed = await next;
    assert.deepEqual(observed, [previous, previous]);
    assert.equal(committed.name, previous.name);
    assert.equal(committed.style, "简短");
    assert.deepEqual(published, [previous, committed]);
    assert.deepEqual(issues.map((issue) => issue.event), ["character-profile-write-failed"]);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).identities, [committed]);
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

test("同一个角色包可以创建多个实例，性格从预设复制且互不影响", async () => {
  await withTmp(async (dir) => {
    const store = new CharacterProfileStore(path.join(dir, "character-profiles.json"));
    const first = await store.ensure("pack-a");
    const second = await store.createCharacter("pack-a", { preset: "ISTJ", personaName: "计划通" });
    const third = await store.createCharacter("pack-a", { preset: "ESFP" });

    assert.notEqual(second.id, first.id);
    assert.notEqual(third.id, first.id);
    assert.notEqual(second.personaId, first.personaId);
    assert.equal(store.listCharacters("pack-a").length, 3);
    // 旧 API 仍然取最早创建的默认实例。
    assert.equal(store.get("pack-a").id, first.id);
    assert.equal(store.getPersona(second.personaId).name, "计划通");
    assert.equal(store.getPersona(second.personaId).profile.presetId, "ISTJ");

    await store.updatePersonaTraits(second.personaId, { approach: 0.05 });
    assert.equal(store.getPersona(first.personaId).profile.traits.approach, 0.8);
    assert.equal(store.getPersona(second.personaId).profile.traits.approach, 0.05);
    assert.equal(store.getPersona(second.personaId).profile.presetId, "custom");
  });
});

test("删除实例只影响自己：默认实例由同包下一个接手，其他包不受影响", async () => {
  await withTmp(async (dir) => {
    const store = new CharacterProfileStore(path.join(dir, "character-profiles.json"));
    const first = await store.ensure("pack-a");
    const second = await store.createCharacter("pack-a", { preset: "ISTJ" });
    const other = await store.ensure("pack-b");

    await store.deleteCharacter(first.id);
    assert.equal(store.getCharacterById(first.id), undefined);
    assert.equal(store.get("pack-a").id, second.id, "默认实例应由同包剩余实例接替");
    assert.equal(store.get("pack-b").id, other.id);

    await store.deleteCharacter(second.id);
    assert.equal(store.get("pack-a"), undefined);
    assert.equal(store.listCharacters("pack-a").length, 0);
    assert.equal(store.listCharacters("pack-b").length, 1);
  });
});

test("v2 单实例文件载入后升级为 v4，id 与性格保持不变", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "character-profiles.json");
    await writeFile(
      file,
      JSON.stringify({
        format: "lingwu-character-state",
        version: 2,
        characters: [{ id: "role-old", packageId: "pack-a", createdAt: 100, personaId: "persona-old" }],
        personas: [
          {
            id: "persona-old",
            name: "旧性格",
            profile: {
              presetId: "INTJ",
              presetVersion: 1,
              traits: { approach: 0.1, curiosity: 0.9, consideration: 0.2, spontaneity: 0.4 },
            },
            createdAt: 100,
            updatedAt: 100,
          },
        ],
      }),
    );

    const store = new CharacterProfileStore(file);
    await store.load();
    assert.equal(store.get("pack-a").id, "role-old");
    assert.equal(store.getPersona("persona-old").profile.presetId, "INTJ");

    const persisted = JSON.parse(await readFile(file, "utf8"));
    assert.equal(persisted.version, 4);
    assert.equal(persisted.characters[0].id, "role-old");
    await store.updateIdentity("pack-a", { title: "迁移后的身份" });
    assert.equal(store.identityForRole("role-old").title, "迁移后的身份");
  });
});

test("v3 文件保留同一角色包的多个实例，默认取最早创建的那个", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "character-profiles.json");
    await writeFile(
      file,
      JSON.stringify({
        format: "lingwu-character-state",
        version: 3,
        characters: [
          { id: "role-late", packageId: "pack-a", createdAt: 200, personaId: "persona-b" },
          { id: "role-early", packageId: "pack-a", createdAt: 100, personaId: "persona-a" },
          { id: "role-other", packageId: "pack-b", createdAt: 50, personaId: "persona-a" },
        ],
        personas: [
          {
            id: "persona-a",
            name: "甲",
            profile: {
              presetId: "ENFP",
              presetVersion: 1,
              traits: { approach: 0.8, curiosity: 0.8, consideration: 0.2, spontaneity: 0.8 },
            },
            createdAt: 100,
            updatedAt: 100,
          },
          {
            id: "persona-b",
            name: "乙",
            profile: {
              presetId: "ISTJ",
              presetVersion: 1,
              traits: { approach: 0.2, curiosity: 0.2, consideration: 0.8, spontaneity: 0.2 },
            },
            createdAt: 200,
            updatedAt: 200,
          },
        ],
      }),
    );

    const store = new CharacterProfileStore(file);
    await store.load();
    assert.equal(store.listCharacters("pack-a").length, 2);
    assert.equal(store.get("pack-a").id, "role-early");
    assert.equal(store.get("pack-b").id, "role-other");
  });
});

test("身份配置独立保存，编辑和清空字段不会影响其他数字人", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "character-profiles.json");
    const store = new CharacterProfileStore(file);
    const first = await store.ensure("pack-a");
    const second = await store.createCharacter("pack-a");

    await store.updateIdentity("pack-a", {
      name: "小助手",
      title: "桌面搭子",
      description: "住在右下角的鱼。",
      style: "简短、放松。",
    });
    const firstProfile = store.identityForRole(first.id);
    const secondProfile = store.identityForRole(second.id);
    assert.equal(firstProfile.name, "小助手");
    assert.equal(firstProfile.title, "桌面搭子");
    assert.equal(firstProfile.description, "住在右下角的鱼。");
    assert.equal(firstProfile.style, "简短、放松。");
    assert.notEqual(firstProfile.id, secondProfile.id, "新数字人拥有独立的默认身份");
    assert.match(secondProfile.name, /^新身份/);

    const reopened = new CharacterProfileStore(file);
    await reopened.load();
    assert.equal(reopened.identityForRole(first.id).name, "小助手");

    await reopened.updateIdentity("pack-a", { title: "" });
    assert.equal(reopened.identityForRole(first.id).name, "小助手");
    assert.equal(reopened.identityForRole(first.id).title, undefined);
    assert.equal(reopened.identityForRole(first.id).description, "住在右下角的鱼。");
    assert.match(reopened.identityForRole(second.id).name, /^新身份/);
    assert.equal(reopened.get("pack-a").id, first.id);
  });
});

test("v3 内嵌身份迁移为独立身份配置，绑定关系保持", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "character-profiles.json");
    await writeFile(
      file,
      JSON.stringify({
        format: "lingwu-character-state",
        version: 3,
        characters: [
          {
            id: "role-old",
            packageId: "pack-a",
            createdAt: 100,
            identityName: "老身份",
            identityTitle: "旧标题",
            identityDescription: "旧设定",
            identityStyle: "旧语气",
            identityUpdatedAt: 120,
          },
        ],
        personas: [],
      }),
    );
    const store = new CharacterProfileStore(file);
    await store.load();
    const role = store.getCharacterById("role-old");
    const profile = store.identityForRole("role-old");
    assert.ok(role.identityId);
    assert.equal(profile.name, "老身份");
    assert.equal(profile.title, "旧标题");
    assert.equal(profile.description, "旧设定");
    assert.equal(profile.style, "旧语气");
    const persisted = JSON.parse(await readFile(file, "utf8"));
    assert.equal(persisted.version, 4);
    assert.equal(persisted.identities.length, 1);
  });
});

test("数字人可切换可复用身份，替换角色包保留性格与身份", async () => {
  await withTmp(async (dir) => {
    const store = new CharacterProfileStore(path.join(dir, "character-profiles.json"));
    const first = await store.ensure("pack-a");
    const second = await store.createCharacter("pack-a");
    const shared = await store.createIdentityProfile({ name: "共享身份", style: "简短" });

    await store.bindIdentityToCharacter(first.id, shared.id);
    await store.bindIdentityToCharacter(second.id, shared.id);
    assert.equal(store.identityForRole(first.id).id, shared.id);
    assert.equal(store.identityForRole(second.id).id, shared.id);

    const firstPersona = store.getCharacterById(first.id).personaId;
    await store.bindPackageToCharacter(first.id, "pack-b");
    const switched = store.getCharacterById(first.id);
    assert.equal(switched.packageId, "pack-b");
    assert.equal(switched.personaId, firstPersona);
    assert.equal(switched.identityId, shared.id);

    await store.deleteIdentityProfile(shared.id);
    assert.equal(store.getCharacterById(first.id).identityId, undefined);
    assert.equal(store.getCharacterById(second.id).identityId, undefined);
    assert.ok(store.getCharacterById(first.id), "删除身份只解除关联，不删除数字人");
  });
});
