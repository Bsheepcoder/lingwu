import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

// github-sync 只用到 safeStorage；单测在纯 Node 里跑，给一个内存实现即可。
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "electron") {
    return {
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value, "utf8"),
        decryptString: (buffer) => buffer.toString("utf8"),
      },
    };
  }
  return originalLoad.call(this, request, ...args);
};

const require = createRequire(import.meta.url);
const { GitHubSyncService } = require("../dist/main/github-sync.js");
const { snapshotOf } = require("../dist/main/sync-merge.js");

const SETTINGS_FILE = "sync/settings.json";
const INDEX_FILE = "sync/index.json";

function encode(value) {
  return new TextEncoder().encode(value);
}

function settings(overrides = {}) {
  return {
    theme: "light",
    scale: 50,
    autostart: false,
    showPet: true,
    characterId: "fish",
    deviceId: "d1",
    updateCheck: true,
    updateBehavior: "download",
    ...overrides,
  };
}

function config(overrides = {}) {
  return {
    enabled: true,
    syncSettings: true,
    syncCharacters: true,
    owner: "o",
    repo: "r",
    branch: "main",
    ...overrides,
  };
}

function service(dir, overrides = {}) {
  let current = overrides.settings ?? settings();
  return {
    svc: new GitHubSyncService({
      clientId: "client",
      fetchImpl: async () => {
        throw new Error("不应联网");
      },
      stateFile: path.join(dir, "sync-state.json"),
      tokenFile: path.join(dir, "token.bin"),
      charactersRoot: dir,
      getSettings: () => current,
      applySettings: (patch) => {
        current = { ...current, ...patch };
      },
      applyCharacterId: async () => true,
      setSyncConfig: () => undefined,
      listInstalled: async () => [],
      importPack: async () => {
        throw new Error("不应导入");
      },
      buildExport: async () => ({ bytes: new Uint8Array() }),
      ...overrides.options,
    }),
    getSettings: () => current,
  };
}

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-sync-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("syncSettings：远端文档与合并结果一致时不发空提交", async () => {
  await withTmp(async (dir) => {
    const local = settings();
    const remoteDoc = {
      schema: 1,
      fields: {
        theme: { value: "light", at: 1000, by: "d1" },
        scale: { value: 50, at: 1000, by: "d1" },
        autostart: { value: false, at: 1000, by: "d1" },
        showPet: { value: true, at: 1000, by: "d1" },
        characterId: { value: "fish", at: 1000, by: "d1" },
      },
    };
    const bytes = encode(JSON.stringify(remoteDoc, null, 2));
    let puts = 0;
    const client = {
      async getFile(owner, repo, file) {
        assert.equal(file, SETTINGS_FILE);
        return { bytes, sha: "sha-1" };
      },
      async putFile() {
        puts += 1;
      },
    };
    const { svc } = service(dir, { settings: local });
    svc.state.lastSynced = snapshotOf(local);
    const deferred = await svc.syncSettings(client, config());
    assert.equal(deferred, undefined);
    assert.equal(puts, 0);
  });
});

test("syncPacks：本地版本更高时不因远端旧 index 降级，缺原包会重建上传", async () => {
  await withTmp(async (dir) => {
    const index = { schema: 1, characters: { fish: { versions: ["1.0.0"] } } };
    const indexBytes = encode(JSON.stringify(index, null, 2));
    const uploads = [];
    let builds = 0;
    let downloads = 0;
    const client = {
      async getFile(owner, repo, file) {
        if (file !== INDEX_FILE) return undefined;
        return { bytes: indexBytes, sha: "index-sha" };
      },
      async getReleaseByTag(owner, repo, tag) {
        assert.equal(tag, "pack-fish-v2.0.0");
        return { id: 1, uploadUrl: "https://uploads.test/1", assets: [] };
      },
      async createRelease() {
        throw new Error("不应创建 release");
      },
      async uploadAsset(url, name, bytes) {
        uploads.push({ name, size: bytes.byteLength });
      },
      async putFile(owner, repo, file, bytes) {
        assert.equal(file, INDEX_FILE);
        assert.match(new TextDecoder().decode(bytes), /2\.0\.0/);
      },
      async downloadAsset() {
        downloads += 1;
        throw new Error("不应下载旧版本");
      },
    };
    const installed = [
      {
        id: "fish",
        name: "鱼",
        groups: [],
        sceneCount: 0,
        actions: 0,
        builtin: false,
        active: false,
        portrait: undefined,
        canRollback: false,
        meta: {
          id: "fish",
          packId: "fish",
          version: "2.0.0",
          source: "imported",
          legacy: false,
        },
      },
      {
        id: "old",
        name: "旧角色",
        groups: [],
        sceneCount: 0,
        actions: 0,
        builtin: false,
        active: false,
        portrait: undefined,
        canRollback: false,
        meta: { id: "old", source: "imported", legacy: true },
      },
    ];
    const { svc } = service(dir, {
      options: {
        listInstalled: async () => installed,
        buildExport: async () => {
          builds += 1;
          return { bytes: new Uint8Array([1, 2, 3]) };
        },
      },
    });
    const r = await svc.syncPacks(client, config());
    assert.equal(builds, 1);
    assert.deepEqual(uploads, [{ name: "fish-2.0.0.petpkg", size: 3 }]);
    assert.equal(downloads, 0);
    assert.equal(r.uploaded, 1);
    assert.equal(r.downloaded, 0);
    assert.ok(r.notes.some((note) => note.includes("重建")));
    assert.ok(r.notes.some((note) => note.includes("旧格式")));
  });
});

test("disconnect：清空同步时间与基线，并落盘", async () => {
  await withTmp(async (dir) => {
    let cleared = false;
    const { svc } = service(dir, {
      options: {
        setSyncConfig: (value) => {
          cleared = value === undefined;
        },
      },
    });
    svc.state.user = "tester";
    svc.state.lastSyncAt = 123;
    svc.state.lastSynced = snapshotOf(settings());
    await svc.disconnect();
    assert.equal(svc.state.user, undefined);
    assert.equal(svc.state.lastSyncAt, undefined);
    assert.equal(svc.state.lastSynced, undefined);
    assert.equal(cleared, true);
    const saved = JSON.parse(await readFile(path.join(dir, "sync-state.json"), "utf8"));
    assert.equal(saved.lastSyncAt, undefined);
    assert.equal(saved.lastSynced, undefined);
  });
});

test("syncNow：总开关关闭时不发起任何网络请求", async () => {
  await withTmp(async (dir) => {
    let fetches = 0;
    const { svc } = service(dir, {
      settings: settings({ sync: config({ enabled: false }) }),
      options: {
        fetchImpl: async () => {
          fetches += 1;
          throw new Error("不应联网");
        },
      },
    });
    const s = await svc.syncNow();
    assert.equal(fetches, 0);
    assert.equal(s.summary, "多设备同步已关闭");
    assert.equal(s.syncing, false);
  });
});
