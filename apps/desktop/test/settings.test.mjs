import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import atomicFile from "../dist/main/atomic-file.js";
import {
  BASE_EDGE,
  DEFAULT_PERMISSIONS,
  SCALE_DEFAULT,
  SettingsStore,
  isPatternPref,
  isSkinPref,
  isThemePref,
  normalizePermissions,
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
    assert.equal(all.skin, "jade");
    assert.equal(all.pattern, "none");
    assert.equal(all.scale, SCALE_DEFAULT);
    assert.equal(all.autostart, false);
    assert.equal(all.showPet, true);
    assert.equal(all.previewCollapsed, false);
    assert.equal(all.followRoleAppearance, false);
    assert.equal(all.updateCheck, true);
    assert.equal(all.updateBehavior, "download");
    assert.equal(all.proactive, true);
    assert.deepEqual(all.permissions, DEFAULT_PERMISSIONS);
    assert.equal(all.permissions.screenObservation, true);
    assert.ok(all.deviceId, "首次加载应生成本机设备 id");
    assert.equal(s.edge(), BASE_EDGE);
  });
});

test("权限项缺省开启，只有明确关闭才保留，并能落盘读回", async () => {
  assert.deepEqual(normalizePermissions(undefined), { screenObservation: true });
  assert.deepEqual(normalizePermissions({ screenObservation: "no" }), {
    screenObservation: true,
  });
  assert.deepEqual(normalizePermissions({ screenObservation: false }), {
    screenObservation: false,
  });

  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    await writeFile(file, JSON.stringify({ permissions: { screenObservation: false } }), "utf8");
    const store = new SettingsStore(file);
    const loaded = await store.load();
    assert.equal(loaded.permissions.screenObservation, false);
    assert.equal(loaded.proactive, true);

    store.setScreenObservation(true);
    store.setProactive(false);
    assert.equal(await store.flush(), true);
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.equal(saved.permissions.screenObservation, true);
    assert.equal(saved.proactive, false);
    assert.equal((await new SettingsStore(file).load()).permissions.screenObservation, true);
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

test("损坏的设置先留存备份，再生成新文件，绝不静默覆盖原件", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    const broken = "{ 这不是 json";
    await writeFile(file, broken, "utf8");
    const issues = [];
    const s = new SettingsStore(file, (issue) => issues.push(issue));
    const all = await s.load();
    assert.equal(all.theme, "auto");
    assert.ok(all.deviceId);

    const backupName = (await readdir(dir)).find((name) => name.startsWith("settings.corrupt."));
    assert.ok(backupName, "应保留一个损坏文件备份");
    const backupPath = path.join(dir, backupName);
    assert.equal(await readFile(backupPath, "utf8"), broken);
    assert.ok(issues.some((issue) => issue.event === "settings-corrupt" && issue.backupPath === backupPath));

    assert.equal(await s.flush(), true);
    const rewritten = JSON.parse(await readFile(file, "utf8"));
    assert.ok(rewritten.deviceId);
    assert.equal(await readFile(backupPath, "utf8"), broken);
  });
});

test("读取失败时不把原路径当空文件覆盖，并上报可观察错误", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    await mkdir(file);
    const marker = path.join(file, "keep.txt");
    await writeFile(marker, "keep", "utf8");
    const issues = [];
    const writeStates = [];
    const s = new SettingsStore(
      file,
      (issue) => issues.push(issue),
      (state) => writeStates.push(state),
    );
    const all = await s.load();
    assert.equal(all.theme, "auto");
    assert.ok(issues.some((issue) => issue.event === "settings-read-failed"));
    assert.equal(writeStates.at(-1)?.ok, false);
    assert.ok(s.getWriteError() instanceof Error);

    s.setTheme("dark");
    assert.equal(await s.flush(), false);
    assert.equal(await readFile(marker, "utf8"), "keep");
    assert.equal((await readdir(file)).includes("settings.json"), false);
    assert.ok(issues.some((issue) => issue.event === "settings-backup-failed"));
    assert.equal(writeStates.at(-1)?.ok, false);
    assert.ok(s.getWriteError() instanceof Error);
  });
});

test("原子写会串行落盘且不留下临时文件", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    const s = new SettingsStore(file);
    await s.load();
    s.setTheme("light");
    const first = s.flush();
    s.setTheme("dark");
    const second = s.flush();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    const raw = JSON.parse(await readFile(file, "utf8"));
    assert.equal(raw.theme, "dark");
    assert.deepEqual(await readdir(dir), ["settings.json"]);
    assert.equal(s.getWriteError(), undefined);
  });
});

test("切换写盘失败不会发布，随后保存位置与重启都保留旧实例", async (context) => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    const issues = [];
    const store = new SettingsStore(file, (issue) => issues.push(issue));
    await store.load();
    await store.commitRoleSelection("pack-a", "role-a");
    await store.flush();
    const originalWrite = atomicFile.writeFileAtomic;
    let rejectNext = true;
    context.mock.method(atomicFile, "writeFileAtomic", async (target, data) => {
      if (target === file && rejectNext) {
        rejectNext = false;
        assert.equal(JSON.parse(data).activeRoleId, "role-b");
        throw new Error("模拟切换失败");
      }
      return originalWrite(target, data);
    });
    await assert.rejects(store.commitRoleSelection("pack-b", "role-b"), /模拟切换失败/);
    assert.equal(store.all().characterId, "pack-a");
    assert.equal(store.all().activeRoleId, "role-a");
    assert.equal(issues.at(-1).event, "settings-write-failed");
    store.setPosition({ x: 45, y: 78 });
    assert.equal(await store.flush(), true);
    const saved = await new SettingsStore(file).load();
    assert.equal(saved.characterId, "pack-a");
    assert.equal(saved.activeRoleId, "role-a");
    assert.deepEqual(saved.position, { x: 45, y: 78 });
  });
});

test("切换提交期间位置可继续更新，排队的普通写入沿用刚提交的实例", async (context) => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    await writeFile(file, JSON.stringify({ deviceId: "test", characterId: "pack-a" }));
    const store = new SettingsStore(file);
    await store.load();
    assert.equal(store.all().roleSelectionVersion, undefined);
    await store.flush();
    assert.equal(JSON.parse(await readFile(file, "utf8")).roleSelectionVersion, undefined);
    const originalWrite = atomicFile.writeFileAtomic;
    const writes = [];
    let positionSaved;
    context.mock.method(atomicFile, "writeFileAtomic", async (target, data) => {
      if (target === file) {
        const payload = JSON.parse(data);
        writes.push([payload.characterId, payload.activeRoleId]);
        if (writes.length === 1) {
          assert.equal(store.all().characterId, "pack-a");
          assert.equal(store.all().activeRoleId, undefined);
          store.setPosition({ x: 90, y: 72 });
          positionSaved = store.flush();
        }
      }
      return originalWrite(target, data);
    });
    await store.commitRoleSelection("pack-b", "role-b");
    assert.equal(await positionSaved, true);
    assert.deepEqual(writes, [["pack-b", "role-b"], ["pack-b", "role-b"]]);
    assert.deepEqual(store.all().position, { x: 90, y: 72 });
    const saved = await new SettingsStore(file).load();
    assert.equal(saved.activeRoleId, "role-b");
    assert.equal(saved.roleSelectionVersion, 1);
    assert.equal(saved.characterId, "pack-b");
    assert.deepEqual(saved.position, { x: 90, y: 72 });
  });
});

test("写盘失败会保留错误并通过 flush 返回失败", async () => {
  await withTmp(async (dir) => {
    const blocker = path.join(dir, "not-a-directory");
    await writeFile(blocker, "x", "utf8");
    const file = path.join(blocker, "settings.json");
    const issues = [];
    const s = new SettingsStore(file, (issue) => issues.push(issue));
    await s.load();
    s.setTheme("dark");
    assert.equal(await s.flush(), false);
    assert.ok(s.getWriteError() instanceof Error);
    assert.ok(issues.some((issue) => issue.event === "settings-write-failed"));
  });
});

test("写盘状态会通知成功与失败，恢复后重试会落盘当前内存值", async () => {
  await withTmp(async (dir) => {
    const blocker = path.join(dir, "not-a-directory");
    await writeFile(blocker, "x", "utf8");
    const file = path.join(blocker, "settings.json");
    const states = [];
    const s = new SettingsStore(file, undefined, (state) => states.push(state));
    await s.load();
    s.setTheme("dark");
    assert.equal(await s.flush(), false);
    assert.equal(states.at(-1).ok, false);
    assert.ok(states.at(-1).error instanceof Error);
    assert.equal(s.all().theme, "dark");

    await rm(blocker, { force: true });
    await mkdir(blocker, { recursive: true });
    assert.equal(await s.flush(), true);
    assert.equal(states.at(-1).ok, true);
    assert.equal(s.getWriteError(), undefined);
    assert.equal(JSON.parse(await readFile(file, "utf8")).theme, "dark");
  });
});

test("不认识的值被忽略，不会把宠物缩成 0", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    await writeFile(
      file,
      JSON.stringify({
        theme: "sepia",
        skin: "neon",
        pattern: "stars",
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
    assert.equal(all.skin, "jade");
    assert.equal(all.pattern, "none");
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
    s.setSkin("tide");
    s.setPattern("waves");
    s.setScale(100);
    s.setAutostart(true);
    s.setShowPet(false);
    s.setPreviewCollapsed(true);
    s.setPosition({ x: 120, y: 340 });
    await s.commitRoleSelection("builtin_dafiyu", undefined);
    await s.flush();

    const raw = JSON.parse(await readFile(file, "utf8"));
    assert.equal(raw.theme, "light");
    assert.equal(raw.skin, "tide");
    assert.equal(raw.pattern, "waves");
    assert.equal(raw.scale, 100);
    assert.equal(raw.autostart, true);
    assert.equal(raw.showPet, false);
    assert.equal(raw.previewCollapsed, true);
    assert.deepEqual(raw.position, { x: 120, y: 340 });
    assert.equal(raw.characterId, "builtin_dafiyu");

    const again = new SettingsStore(file);
    const all = await again.load();
    assert.equal(all.theme, "light");
    assert.equal(all.skin, "tide");
    assert.equal(all.pattern, "waves");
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

test("跟随角色定调是本机开关，落盘后能读回", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    const store = new SettingsStore(file);
    await store.load();
    assert.equal(store.all().followRoleAppearance, false);
    store.setFollowRoleAppearance(true);
    assert.equal(await store.flush(), true);
    assert.equal(JSON.parse(await readFile(file, "utf8")).followRoleAppearance, true);
    const reopened = new SettingsStore(file);
    assert.equal((await reopened.load()).followRoleAppearance, true);
  });
});

test("皮肤与纹理只收白名单值", () => {
  assert.equal(isSkinPref("jade"), true);
  assert.equal(isSkinPref("dusk"), true);
  assert.equal(isSkinPref("blossom"), true);
  assert.equal(isSkinPref("tide"), true);
  assert.equal(isSkinPref("violet"), true);
  assert.equal(isSkinPref("silver"), true);
  assert.equal(isSkinPref("neon"), false);
  assert.equal(isSkinPref(undefined), false);
  assert.equal(isPatternPref("none"), true);
  assert.equal(isPatternPref("dots"), true);
  assert.equal(isPatternPref("grid"), true);
  assert.equal(isPatternPref("waves"), true);
  assert.equal(isPatternPref("diagonal"), true);
  assert.equal(isPatternPref("aurora"), true);
  assert.equal(isPatternPref("stars"), false);
  assert.equal(isPatternPref(null), false);
});

test("生命周期观察器偏好按节点落盘并读回", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    const store = new SettingsStore(file);
    await store.load();
    store.setLifecycleObserver("observe", { enabled: false });
    store.setLifecycleObserver("model", { detail: "summary" });
    store.setLifecycleObserver("act", { enabled: "bad", detail: "unknown" });
    await store.flush();

    const reopened = new SettingsStore(file);
    const all = await reopened.load();
    assert.equal(all.lifecycleObservers?.observe?.enabled, false);
    assert.equal(all.lifecycleObservers?.observe?.detail, "full");
    assert.equal(all.lifecycleObservers?.model?.enabled, true);
    assert.equal(all.lifecycleObservers?.model?.detail, "summary");
    assert.equal(all.lifecycleObservers?.act?.enabled, true);
    assert.equal(all.lifecycleObservers?.act?.detail, "full");
  });
});

test("定时主动观察间隔：落盘、夹紧到 0–60 分钟，重启后保留", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "settings.json");
    const s = new SettingsStore(file);
    await s.load();
    assert.equal(s.all().proactiveIntervalMin, 0, "默认不定时");

    s.setProactiveIntervalMin(15);
    assert.equal(s.all().proactiveIntervalMin, 15);
    s.setProactiveIntervalMin(999);
    assert.equal(s.all().proactiveIntervalMin, 60);
    s.setProactiveIntervalMin(-5);
    assert.equal(s.all().proactiveIntervalMin, 0);
    s.setProactiveIntervalMin(15);
    assert.equal(await s.flush(), true);

    const reopened = new SettingsStore(file);
    const loaded = await reopened.load();
    assert.equal(loaded.proactiveIntervalMin, 15);
  });
});
