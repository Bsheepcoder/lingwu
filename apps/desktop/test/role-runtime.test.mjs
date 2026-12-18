import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { CharacterProfileStore } from "../dist/main/character-profile-store.js";
import { ChatService } from "../dist/main/chat-service.js";
import { CompanionRuntime } from "../dist/main/companion-runtime.js";
import { InitiativeService } from "../dist/main/initiative-service.js";
import { SettingsStore } from "../dist/main/settings.js";
import { RoleRuntime } from "../dist/main/role-runtime.js";

function body(id) {
  return { view: { id, name: id }, meta: { id } };
}

test("运行时联动：真实档案和设置的 A → B → A 取消旧对话与主动动作，重启恢复选中实例", async context => {
  const dir = await mkdtemp(path.join(tmpdir(), "lumi-companion-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const settings = new SettingsStore(path.join(dir, "settings.json"));
  await settings.load();
  const profiles = new CharacterProfileStore(path.join(dir, "profiles.json"), undefined, () => roles.profilesCommitted());
  const roles = new RoleRuntime({
    settings, profiles, load: async id => body(id), present: () => {},
    onChanging: () => companion.interrupt(),
    onChanged: stamp => companion.roleChanged(stamp),
  });
  const actor = () => {
    const active = roles.current();
    return { characterId: active.role.id, personaId: active.persona.id, persona: active.persona.profile };
  };
  let resolveChat;
  let resolveProposal;
  const displayed = [];
  const chat = new ChatService({
    model: { chat: () => new Promise(resolve => { resolveChat = resolve; }) },
    onReply: reply => displayed.push(reply),
  });
  const initiatives = new InitiativeService({
    presence: { presentInitiative: input => { displayed.push(input); return "shown"; } },
    getActor: actor,
    proposalSource: { propose: () => new Promise(resolve => { resolveProposal = resolve; }) },
  });
  const companion = new CompanionRuntime({
    roles, chats: [chat], initiatives, preferences: () => ({ proactive: true }),
    invalidateObservation() {}, onChanged() {},
  });
  await roles.activatePackage(body("fish"));
  const first = roles.current();
  const second = await profiles.createCharacter("fish");
  const request = chat.send("你好", actor());
  const pending = companion.trigger("return");
  await roles.activate(second.id);
  await roles.activate(first.role.id);
  resolveChat({ ok: true, text: "旧回复" });
  resolveProposal({ ok: true, proposal: { schema: 1, action: "bubble.say", params: { text: "旧问候" } } });
  await pending;
  assert.equal((await request).code, "cancelled");
  assert.equal(companion.status().last, undefined);
  assert.deepEqual(displayed, []);
  assert.deepEqual(chat.snapshot(actor(), true).messages, []);
  assert.throws(() => roles.requireCurrent(first.stamp), /切换/);
  const paused = companion.trigger("return");
  companion.pause(true);
  companion.pause(false);
  resolveProposal({ ok: true, proposal: { schema: 1, action: "bubble.say", params: { text: "暂停前" } } });
  await paused;
  assert.deepEqual(displayed, []);
  await roles.activate(second.id);
  companion.stop();
  await settings.flush();
  const restoredSettings = new SettingsStore(path.join(dir, "settings.json"));
  const restoredProfiles = new CharacterProfileStore(path.join(dir, "profiles.json"));
  await Promise.all([restoredSettings.load(), restoredProfiles.load()]);
  const restored = new RoleRuntime({
    settings: restoredSettings, profiles: restoredProfiles, load: async id => body(id), present() {}, onChanged() {},
  });
  await restored.restore(async () => undefined);
  assert.equal(restored.current().role.id, second.id);
  await restoredSettings.flush();
});

async function setup(context, load = async id => body(id), isHotAsset) {
  const dir = await mkdtemp(path.join(tmpdir(), "lumi-runtime-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const changed = [];
  const shown = [];
  const selection = {};
  const profiles = new CharacterProfileStore(path.join(dir, "profiles.json"), undefined, () => runtime.profilesCommitted());
  const runtime = new RoleRuntime({
    profiles, load, isHotAsset,
    settings: {
      all: () => ({ ...selection }),
      async commitRoleSelection(characterId, activeRoleId) {
        if (selection.fail) throw new Error("disk full");
        Object.assign(selection, { characterId, activeRoleId, roleSelectionVersion: 1 });
      },
    },
    present: character => shown.push(character.view.id),
    onChanged: stamp => changed.push(stamp),
  });
  await profiles.load();
  return { runtime, profiles, changed, shown, selection };
}

test("同包多个实例：切回原实例也拒绝旧请求，资源刷新保留会话代次", async context => {
  const { runtime, profiles, selection, changed } = await setup(context);
  await runtime.activatePackage(body("fish"));
  const first = runtime.current();
  const second = await profiles.createCharacter("fish");
  await runtime.activate(second.id);
  await runtime.activate(first.role.id);
  assert.equal(runtime.isCurrent(first.stamp), false);
  assert.equal(runtime.isCurrent(undefined), false);
  assert.equal(selection.activeRoleId, first.role.id);
  const active = runtime.current();
  assert.equal(typeof active.stamp.runtimeNonce, "string");
  assert.equal(runtime.isCurrent({ ...active.stamp }), true);
  assert.equal(runtime.isCurrent({ ...active.stamp, runtimeNonce: "wrong-runtime" }), false);
  const { runtimeNonce: _runtimeNonce, ...withoutNonce } = active.stamp;
  assert.equal(runtime.isCurrent(withoutNonce), false);
  await runtime.refresh(body("fish"));
  assert.equal(runtime.isCurrent(active.stamp), true);
  assert.equal(runtime.current().stamp.runtimeNonce, active.stamp.runtimeNonce);
  assert.ok(runtime.current().assetRevision > active.assetRevision);
  assert.equal(changed.length, 3);
});

test("同一角色在进程重启后即使代次重复也拒绝旧 RoleStamp", async context => {
  const { runtime, profiles, selection } = await setup(context);
  await runtime.activatePackage(body("fish"));
  const original = runtime.current();
  const restarted = new RoleRuntime({
    profiles,
    settings: {
      all: () => ({ ...selection }),
      async commitRoleSelection(characterId, activeRoleId) {
        Object.assign(selection, { characterId, activeRoleId, roleSelectionVersion: 1 });
      },
    },
    load: async id => body(id),
    present() {},
    onChanged() {},
  });
  await restarted.restore(async () => undefined);
  const next = restarted.current();
  assert.equal(next.role.id, original.role.id);
  assert.equal(next.stamp.roleId, original.stamp.roleId);
  assert.equal(next.stamp.activationEpoch, original.stamp.activationEpoch);
  assert.equal(next.stamp.profileRevision, original.stamp.profileRevision);
  assert.notEqual(next.stamp.runtimeNonce, original.stamp.runtimeNonce);
  assert.equal(restarted.isCurrent(original.stamp), false);
  assert.equal(restarted.isCurrent(next.stamp), true);
});

test("共享身份原地修改作废旧上下文，其他实例独立编辑不会影响当前角色", async context => {
  const { runtime, profiles } = await setup(context);
  await runtime.activatePackage(body("fish"));
  const before = runtime.current();
  const other = await profiles.createCharacter("fish");
  await profiles.updateIdentityProfile(other.identityId, { name: "其他" });
  assert.equal(runtime.isCurrent(before.stamp), true);
  await profiles.bindIdentityToCharacter(other.id, before.identity.id);
  await profiles.updateIdentityForRole(other.id, { name: "新的身份" });
  assert.equal(runtime.current().identity.name, "新的身份");
  assert.equal(runtime.isCurrent(before.stamp), false);
  assert.notEqual(before.identity.name, "新的身份");
  assert.ok(Object.isFrozen(runtime.current().persona.profile.traits));
});

test("准备较慢的旧选择不得覆盖新选择；写入失败不换人或画面", async context => {
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const { runtime, profiles, selection, shown } = await setup(context, id => id === "slow" ? delayed : Promise.resolve(body(id)));
  const slow = await profiles.createCharacter("slow");
  const fast = await profiles.createCharacter("fast");
  const old = runtime.activate(slow.id);
  await runtime.activate(fast.id);
  release(body("slow"));
  await assert.rejects(old, /选择已变更/);
  selection.fail = true;
  await assert.rejects(runtime.activate(slow.id), /disk full/);
  assert.equal(runtime.current().role.id, fast.id);
  assert.deepEqual(shown, ["fast"]);
  assert.equal(runtime.isCurrent(runtime.current().stamp), true);
});

test("隐式默认改绑到已有实例的包仍是本人，删除改选接替者，保留最后一个", async context => {
  const { runtime, profiles, selection } = await setup(context);
  const original = await profiles.ensure("old");
  const other = await profiles.ensure("new");
  selection.characterId = "old";
  await runtime.restore(async () => undefined);
  assert.equal(selection.activeRoleId, original.id);
  await runtime.bindPackage(original.id, "new");
  assert.equal(runtime.current().role.id, original.id);
  assert.equal(runtime.current().installationId, "new");
  await runtime.remove(original.id);
  assert.equal(runtime.current().role.id, other.id);
  assert.equal(selection.activeRoleId, other.id);
  assert.equal(profiles.getCharacterById(original.id), undefined);
  await assert.rejects(runtime.remove(other.id), /至少保留/);
});

test("内置包热更与重新启动不更换数字人，后台刷新不能切到别的包", async context => {
  const { runtime, profiles, selection } = await setup(context, undefined, id => id === "hot_fish");
  const original = await profiles.ensure("builtin_fish");
  await runtime.activate(original.id);
  await runtime.refresh(body("hot_fish"));
  assert.equal(selection.characterId, "hot_fish");
  assert.equal(await runtime.refresh(body("elsewhere")), false);
  await runtime.restore(async () => undefined);
  assert.equal(runtime.current().role.id, original.id);
  assert.equal(runtime.current().installationId, "hot_fish");
  assert.equal(profiles.listCharacters().length, 1);
  await runtime.activatePackage(body("other"));
  await runtime.activatePackage(body("hot_fish"));
  assert.equal(runtime.current().role.id, original.id);
  assert.equal(profiles.listCharacters("hot_fish").length, 0);
  await profiles.createCharacter("builtin_fish");
  await runtime.activatePackage(body("other"));
  await assert.rejects(runtime.activatePackage(body("hot_fish")), /多个数字人/);
  await runtime.activate(original.id);
  assert.equal(runtime.current().installationId, "hot_fish");
});

test("旧设置首次以包内生效实例为准；迁移成功后即使包镜像落后也不换人", async context => {
  const { runtime, profiles, selection } = await setup(context);
  const unrelated = await profiles.ensure("pack-a");
  const original = await profiles.ensure("pack-b");
  await profiles.createCharacter("pack-b");
  Object.assign(selection, { characterId: "pack-b", activeRoleId: unrelated.id });
  await runtime.restore(async () => undefined);
  assert.equal(runtime.current().role.id, original.id);
  assert.equal(selection.roleSelectionVersion, 1);
  assert.equal(selection.activeRoleId, original.id);
  selection.characterId = "pack-a";
  await runtime.restore(async () => undefined);
  assert.equal(runtime.current().role.id, original.id);
  assert.equal(selection.characterId, "pack-b");
});

test("旧设置的显式包内实例优先于默认，即使字段未变也标记迁移完成", async context => {
  const { runtime, profiles, selection } = await setup(context);
  await profiles.ensure("fish");
  const selected = await profiles.createCharacter("fish");
  Object.assign(selection, { characterId: "fish", activeRoleId: selected.id });
  await runtime.restore(async () => undefined);
  assert.equal(runtime.current().role.id, selected.id);
  assert.equal(selection.roleSelectionVersion, 1);
});

test("迁移时原有热更包默认实例优先于陈旧的内置选择，热更文件缺失只回退画面", async context => {
  let installed = true;
  const load = async id => id === "hot_fish" && !installed ? undefined : body(id);
  const { runtime, profiles, selection } = await setup(context, load, id => id === "hot_fish");
  const builtin = await profiles.ensure("builtin_fish");
  const hot = await profiles.ensure("hot_fish");
  Object.assign(selection, { characterId: "hot_fish", activeRoleId: builtin.id });
  await runtime.restore(async () => undefined);
  assert.equal(runtime.current().role.id, hot.id);
  installed = false;
  await runtime.restore(async () => undefined);
  assert.equal(runtime.current().role.id, hot.id);
  assert.equal(runtime.current().installationId, "builtin_fish");
  assert.equal(profiles.listCharacters().length, 2);
});

test("已迁移的实例丢失时只显示可用素材，不能激活回退角色", async context => {
  const { runtime, profiles, selection, shown, changed } = await setup(context, async () => undefined);
  await profiles.ensure("other");
  Object.assign(selection, { characterId: "missing", activeRoleId: "missing-role", roleSelectionVersion: 1 });
  await runtime.restore(async () => body("other"));
  assert.equal(runtime.current(), undefined);
  assert.deepEqual(shown, ["other"]);
  assert.deepEqual(changed, []);
  assert.equal(selection.activeRoleId, "missing-role");
});

test("未经确认的同名 hot_ 包不覆盖内置资源，也不继承原数字人", async context => {
  const { runtime, profiles, selection } = await setup(context);
  const original = await profiles.ensure("builtin_fish");
  await runtime.activate(original.id);
  assert.equal(await runtime.refresh(body("hot_fish")), false);
  selection.characterId = "hot_fish";
  await runtime.restore(async () => undefined);
  assert.equal(runtime.current().installationId, "builtin_fish");
  await runtime.activatePackage(body("hot_fish"));
  assert.notEqual(runtime.current().role.id, original.id);
  assert.equal(runtime.current().role.packageId, "hot_fish");
});

test("导入开始后另选实例，旧导入完成只安装；非当前包更新也不抢焦点", async context => {
  const { runtime, profiles, shown } = await setup(context);
  const completeOld = runtime.beginImport();
  await runtime.activatePackage(body("fish"));
  const selected = runtime.current();
  await completeOld(body("slow"));
  await runtime.beginImport()({ ...body("other"), updated: true });
  assert.deepEqual(shown, ["fish"]);
  assert.equal(profiles.listCharacters().length, 1);
  await runtime.beginImport()({ ...body("fish"), updated: true });
  assert.equal(runtime.isCurrent(selected.stamp), true);
  assert.deepEqual(shown, ["fish", "fish"]);
  await runtime.beginImport()(body("new"));
  assert.equal(runtime.current().installationId, "new");
});
