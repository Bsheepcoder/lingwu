import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { zipSync } from "fflate";

// github-sync 只用到 safeStorage；单测在纯 Node 里跑，给一个内存实现即可。
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "electron") {
    return {
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value, "utf8"),
        decryptString: (buffer) => {
          if (buffer.subarray(0, 8).toString("utf8") === "corrupt:") {
            throw new Error("模拟令牌密文损坏");
          }
          return buffer.toString("utf8");
        },
      },
    };
  }
  return originalLoad.call(this, request, ...args);
};

const require = createRequire(import.meta.url);
const {
  GitHubSyncDocumentError,
  GitHubSyncService,
} = require("../dist/main/github-sync.js");
const { GitHubError } = require("../dist/main/github.js");
const { snapshotOf } = require("../dist/main/sync-merge.js");

const SETTINGS_FILE = "sync/settings.json";
const INDEX_FILE = "sync/index.json";

function response(json, { status = 200, headers = {} } = {}) {
  const buf = new TextEncoder().encode(JSON.stringify(json ?? {}));
  const headerMap = new Map(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value)]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    url: "https://api.github.com/x",
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        return headerMap.get(key) ?? (key === "content-length" ? String(buf.byteLength) : null);
      },
    },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    json: async () => JSON.parse(new TextDecoder().decode(buf)),
    text: async () => new TextDecoder().decode(buf),
  };
}

function encode(value) {
  return new TextEncoder().encode(value);
}

function packBytes(overrides = {}) {
  const manifest = {
    format: "homeport-pack/2",
    id: "fish",
    version: "2.0.0",
    character: "鱼",
    description: "",
    states: {},
    ...overrides,
  };
  return zipSync({ "states.json": encode(JSON.stringify(manifest)) });
}

function digestOf(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function settings(overrides = {}) {
  return {
    theme: "light",
    skin: "jade",
    pattern: "none",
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

function installedPack(overrides = {}) {
  const baseMeta = {
    id: "fish",
    packId: "fish",
    version: "2.0.0",
    source: "imported",
    legacy: false,
  };
  return {
    id: "fish",
    name: "鱼",
    groups: [],
    sceneCount: 0,
    actions: 0,
    builtin: false,
    active: false,
    portrait: undefined,
    canRollback: false,
    meta: baseMeta,
    ...overrides,
    meta: { ...baseMeta, ...(overrides.meta ?? {}) },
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

function within(promise, ms = 1000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("等待超时")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

test("syncSettings：远端文档与合并结果一致时不发空提交", async () => {
  await withTmp(async (dir) => {
    const local = settings();
    const remoteDoc = {
      schema: 1,
      fields: {
        theme: { value: "light", at: 1000, by: "d1" },
        skin: { value: "jade", at: 1000, by: "d1" },
        pattern: { value: "none", at: 1000, by: "d1" },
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

test("test：分支不存在时自动创建，摘要里说明已建分支", async () => {
  await withTmp(async (dir) => {
    const calls = [];
    let savedConfig;
    const { svc } = service(dir, {
      options: {
        fetchImpl: async (url, init) => {
          calls.push({ url, method: init.method });
          if (url.endsWith("/user")) return response({ login: "tester" });
          if (url.endsWith("/repos/o/r")) {
            return response({ default_branch: "main", permissions: { push: true } });
          }
          if (url.includes("/branches/sync")) return response({}, { status: 404 });
          if (url.includes("/git/ref/heads/main")) return response({ object: { sha: "abc" } });
          if (url.endsWith("/git/refs")) return response({ ref: "refs/heads/sync" });
          throw new Error(`unexpected ${url}`);
        },
        setSyncConfig: (value) => {
          savedConfig = value;
        },
      },
    });
    svc.pending = {
      deviceCode: "old-device",
      userCode: "OLD-CODE",
      verificationUri: "https://github.com/login/device",
      expiresIn: 900,
      interval: 5,
    };
    const s = await svc.test({ repoUrl: "https://github.com/o/r", branch: "sync", token: "tok" });
    assert.equal(s.error, undefined);
    assert.equal(s.connected, true);
    assert.match(s.summary, /已创建分支/);
    assert.equal(savedConfig.branch, "sync");
    assert.equal(svc.pending, undefined);
    assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith("/git/refs")));
  });
});

test("test：状态落盘失败时回滚令牌、配置与内存连接，修复后可重试", async () => {
  await withTmp(async (dir) => {
    const tokenFile = path.join(dir, "token.bin");
    const stateFile = path.join(dir, "sync-state.json");
    await writeFile(tokenFile, encode("old-token"));
    const local = settings({
      sync: config({ owner: "o", repo: "r", branch: "main" }),
    });
    const configWrites = [];
    const events = [];
    const fetchImpl = async (url, init) => {
      const auth = init?.headers?.Authorization ?? "";
      if (url.endsWith("/user")) {
        return response({ login: auth.includes("old-token") ? "old-user" : "new-user" });
      }
      if (url.endsWith("/repos/o2/r2")) {
        return response({ default_branch: "main", permissions: { push: true } });
      }
      if (url.includes("/repos/o2/r2/branches/main")) {
        return response({ name: "main" });
      }
      throw new Error(`unexpected ${url}`);
    };
    const { svc } = service(dir, {
      settings: local,
      options: {
        fetchImpl,
        setSyncConfig: (value) => {
          configWrites.push(value);
          local.sync = value;
        },
        onPersistenceError: (event) => events.push(event),
      },
    });
    await svc.init();
    const oldClient = svc.client;
    svc.pending = {
      deviceCode: "old-device",
      userCode: "OLD-CODE",
      verificationUri: "https://github.com/login/device",
      expiresIn: 900,
      interval: 5,
    };
    svc.cache = {
      ...svc.cache,
      pending: {
        userCode: "OLD-CODE",
        verificationUri: "https://github.com/login/device",
        expiresIn: 900,
      },
    };
    await mkdir(stateFile);

    const failed = await svc.test({
      repoUrl: "https://github.com/o2/r2",
      branch: "main",
      token: "new-token",
    });

    assert.match(failed.error ?? "", /保存本机同步状态失败/);
    assert.equal(failed.connected, true);
    assert.equal(failed.user, "old-user");
    assert.equal(failed.configured, true);
    assert.equal(failed.summary, undefined);
    assert.equal(failed.pending?.userCode, "OLD-CODE");
    assert.equal(svc.client, oldClient);
    assert.equal(svc.pending?.deviceCode, "old-device");
    assert.equal(local.sync.owner, "o");
    assert.equal(local.sync.repo, "r");
    assert.equal(await readFile(tokenFile, "utf8"), "old-token");
    assert.ok(events.some((event) => event.kind === "state"));

    await rm(stateFile, { recursive: true, force: true });
    const retried = await svc.test({
      repoUrl: "https://github.com/o2/r2",
      branch: "main",
      token: "new-token",
    });
    assert.equal(retried.error, undefined);
    assert.equal(retried.connected, true);
    assert.equal(retried.user, "new-user");
    assert.equal(local.sync.owner, "o2");
    assert.equal(retried.pending, undefined);
    assert.equal(svc.pending, undefined);
    assert.equal(await readFile(tokenFile, "utf8"), "new-token");
    assert.ok(configWrites.length >= 2);
  });
});

test("syncNow：分支被删掉时先重建再写入", async () => {
  await withTmp(async (dir) => {
    const calls = [];
    const { svc } = service(dir, { settings: settings({ sync: config() }) });
    svc.client = {
      async ensureBranch(owner, repo, branch) {
        calls.push(`ensure:${owner}/${repo}@${branch}`);
        return true;
      },
      async getFile(owner, repo, file) {
        calls.push(`get:${file}`);
        return undefined;
      },
      async putFile(owner, repo, file) {
        calls.push(`put:${file}`);
      },
      async getReleaseByTag() {
        return undefined;
      },
      async createRelease() {
        throw new Error("不应创建 release");
      },
    };
    const s = await svc.syncNow();
    assert.equal(s.error, undefined);
    assert.equal(calls[0], "ensure:o/r@main");
    assert.ok(calls.includes(`put:${SETTINGS_FILE}`));
    assert.match(s.summary, /已创建分支 main/);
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

test("syncNow：远端 settings 损坏时中止同步、保留证据且不覆盖云端", async () => {
  await withTmp(async (dir) => {
    const corrupt = encode('{"schema":1,"fields":');
    let applied = 0;
    let puts = 0;
    const { svc } = service(dir, {
      settings: settings({ sync: config({ syncCharacters: false }) }),
      options: {
        applySettings: () => {
          applied += 1;
        },
      },
    });
    svc.client = {
      async ensureBranch() {
        return false;
      },
      async getFile(owner, repo, file) {
        assert.equal(file, SETTINGS_FILE);
        return { bytes: corrupt, sha: "remote-bad-sha" };
      },
      async putFile() {
        puts += 1;
        throw new Error("损坏文档不应触发写回");
      },
    };

    const status = await svc.syncNow();

    assert.equal(status.syncing, false);
    assert.match(status.error ?? "", /sync\/settings\.json.*损坏/);
    assert.equal(applied, 0);
    assert.equal(puts, 0);
    const failure = svc.getLastFailure();
    assert.equal(failure.file, SETTINGS_FILE);
    assert.equal(failure.remoteSha, "remote-bad-sha");
    assert.equal(failure.byteLength, corrupt.byteLength);
    assert.match(failure.contentSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(svc.getFailureSnapshot(), corrupt);
  });
});

test("syncNow：远端 index 损坏或条目非法时不静默清空、不写入", async () => {
  await withTmp(async (dir) => {
    for (const corrupt of [
      encode('{"schema":1,"characters":'),
      encode(JSON.stringify({ schema: 1, characters: { fish: { versions: "2.0.0" } } })),
    ]) {
      const local = settings({ sync: config({ syncSettings: false }) });
      let uploads = 0;
      let puts = 0;
      const { svc } = service(dir, {
        settings: local,
        options: {
          listInstalled: async () => [installedPack()],
          buildExport: async () => ({ bytes: new Uint8Array([1, 2, 3]) }),
        },
      });
      svc.client = {
        async ensureBranch() {
          return false;
        },
        async getFile(owner, repo, file) {
          assert.equal(file, INDEX_FILE);
          return { bytes: corrupt, sha: "remote-index-sha" };
        },
        async uploadAsset() {
          uploads += 1;
        },
        async putFile() {
          puts += 1;
        },
      };

      const status = await svc.syncNow();

      assert.equal(status.syncing, false);
      assert.match(status.error ?? "", /sync\/index\.json.*损坏/);
      assert.equal(uploads, 0);
      assert.equal(puts, 0);
      const failure = svc.getLastFailure();
      assert.equal(failure.file, INDEX_FILE);
      assert.equal(failure.remoteSha, "remote-index-sha");
      assert.deepEqual(svc.getFailureSnapshot(), corrupt);
    }
  });
});

test("parseIndex：发现非法条目时抛损坏错误，而不是静默丢弃", async () => {
  await withTmp(async (dir) => {
    const broken = encode(
      JSON.stringify({
        schema: 1,
        characters: { fish: { versions: ["2.0.0"] }, bad: { versions: "2.0.0" } },
      }),
    );
    const { svc } = service(dir);
    const client = {
      async getFile() {
        return { bytes: broken, sha: "idx" };
      },
    };
    await assert.rejects(
      () => svc.syncPacks(client, config()),
      (error) =>
        error instanceof GitHubSyncDocumentError &&
        error.file === INDEX_FILE &&
        /versions/.test(error.reason),
    );
  });
});

test("disconnect：中止并等待在途同步，旧任务不能复活状态或继续落盘", async () => {
  await withTmp(async (dir) => {
    let applied = 0;
    let imports = 0;
    let readsAfterAbort = 0;
    let configCalls = [];
    let releaseEnsure;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const blocked = new Promise((resolve) => {
      releaseEnsure = resolve;
    });
    let seenSignal;
    const local = settings({ sync: config() });
    const { svc } = service(dir, {
      settings: local,
      options: {
        applySettings: () => {
          applied += 1;
        },
        importPack: async () => {
          imports += 1;
          throw new Error("不应导入");
        },
        setSyncConfig: (value) => {
          configCalls.push(value);
          local.sync = value;
        },
      },
    });
    svc.cache = { ...svc.cache, connected: true };
    svc.state.user = "tester";
    svc.state.lastSyncAt = 123;
    svc.state.lastSynced = snapshotOf(local);
    svc.client = {
      async ensureBranch(owner, repo, branch, defaultBranch, bootstrap, signal) {
        seenSignal = signal;
        markStarted();
        await blocked;
        return false;
      },
      async getFile() {
        readsAfterAbort += 1;
        throw new Error("取消后不应继续读远端");
      },
      async putFile() {
        readsAfterAbort += 1;
        throw new Error("取消后不应继续写远端");
      },
    };

    const running = svc.syncNow();
    await started;
    assert.equal(seenSignal.aborted, false);
    let disconnectSettled = false;
    const disconnecting = svc.disconnect().then((status) => {
      disconnectSettled = true;
      return status;
    });
    assert.equal(seenSignal.aborted, true);
    assert.equal(svc.getStatus().connected, false);
    assert.equal(svc.getStatus().syncing, false);
    await Promise.resolve();
    assert.equal(disconnectSettled, false, "disconnect 应等待在途任务退出");
    releaseEnsure();
    const [runStatus, disconnected] = await Promise.all([running, disconnecting]);

    assert.equal(readsAfterAbort, 0);
    assert.equal(applied, 0);
    assert.equal(imports, 0);
    assert.equal(runStatus.connected, false);
    assert.equal(runStatus.syncing, false);
    assert.equal(runStatus.error, undefined);
    assert.equal(disconnected.connected, false);
    assert.equal(disconnected.configured, false);
    assert.equal(configCalls.at(-1), undefined);
    assert.equal(svc.state.user, undefined);
    assert.equal(svc.state.lastSyncAt, undefined);
    assert.equal(svc.state.lastSynced, undefined);
  });
});

test("disconnect：角色包下载途中取消后不继续安装", async () => {
  await withTmp(async (dir) => {
    let imports = 0;
    let releaseDownload;
    let markStarted;
    let seenSignal;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const blocked = new Promise((resolve) => {
      releaseDownload = resolve;
    });
    const index = encode(
      JSON.stringify({ schema: 1, characters: { fish: { versions: ["2.0.0"] } } }),
    );
    const local = settings({ sync: config({ syncSettings: false }) });
    const { svc } = service(dir, {
      settings: local,
      options: {
        listInstalled: async () => [],
        importPack: async () => {
          imports += 1;
          throw new Error("取消后不应安装");
        },
        setSyncConfig: (value) => {
          local.sync = value;
        },
      },
    });
    svc.client = {
      async ensureBranch() {
        return false;
      },
      async getFile(owner, repo, file) {
        assert.equal(file, INDEX_FILE);
        return { bytes: index, sha: "idx" };
      },
      async getReleaseByTag() {
        return {
          id: 1,
          uploadUrl: "https://uploads.test/1",
          assets: [{ id: 9, name: "fish-2.0.0.petpkg" }],
        };
      },
      async downloadAsset(owner, repo, assetId, signal) {
        seenSignal = signal;
        markStarted();
        await blocked;
        return new Uint8Array([1, 2, 3]);
      },
    };

    const running = svc.syncNow();
    await started;
    const disconnecting = svc.disconnect();
    assert.equal(seenSignal.aborted, true);
    releaseDownload();
    await Promise.all([running, disconnecting]);

    assert.equal(imports, 0);
    assert.equal(svc.getStatus().connected, false);
    assert.equal(svc.getStatus().syncing, false);
  });
});

test("syncPacks：Release 资产已存在但索引缺失时补写索引", async () => {
  await withTmp(async (dir) => {
    let currentIndex = encode(JSON.stringify({ schema: 1, characters: {} }));
    let uploads = 0;
    const puts = [];
    const client = {
      async getFile(owner, repo, file) {
        assert.equal(file, INDEX_FILE);
        return { bytes: currentIndex, sha: `idx-${puts.length}` };
      },
      async getReleaseByTag(owner, repo, tag) {
        assert.equal(tag, "pack-fish-v2.0.0");
        return {
          id: 1,
          uploadUrl: "https://uploads.test/1",
          assets: [{ id: 9, name: "fish-2.0.0.petpkg" }],
        };
      },
      async createRelease() {
        throw new Error("不应创建 release");
      },
      async uploadAsset() {
        uploads += 1;
      },
      async putFile(owner, repo, file, bytes) {
        assert.equal(file, INDEX_FILE);
        currentIndex = bytes;
        puts.push(new TextDecoder().decode(bytes));
      },
      async downloadAsset() {
        throw new Error("本地已有该版本，不应下载");
      },
    };
    const { svc } = service(dir, {
      options: {
        listInstalled: async () => [installedPack()],
        buildExport: async () => ({ bytes: new Uint8Array([1, 2, 3]) }),
      },
    });

    const result = await svc.syncPacks(client, config());

    assert.equal(result.uploaded, 0);
    assert.equal(result.downloaded, 0);
    assert.equal(uploads, 0);
    assert.equal(puts.length, 1);
    assert.match(puts[0], /"2\.0\.0"/);
  });
});

test("syncPacks：资产上传成功但索引写入失败后，下一轮可自愈", async () => {
  await withTmp(async (dir) => {
    let assetExists = false;
    let failIndexWrite = true;
    let currentIndex = encode(JSON.stringify({ schema: 1, characters: {} }));
    let uploads = 0;
    const client = {
      async getFile(owner, repo, file) {
        assert.equal(file, INDEX_FILE);
        return { bytes: currentIndex, sha: `idx-${uploads}` };
      },
      async getReleaseByTag(owner, repo, tag) {
        assert.equal(tag, "pack-fish-v2.0.0");
        return {
          id: 1,
          uploadUrl: "https://uploads.test/1",
          assets: assetExists ? [{ id: 9, name: "fish-2.0.0.petpkg" }] : [],
        };
      },
      async uploadAsset() {
        uploads += 1;
        assetExists = true;
      },
      async putFile(owner, repo, file, bytes) {
        assert.equal(file, INDEX_FILE);
        if (failIndexWrite) {
          failIndexWrite = false;
          throw new Error("模拟索引写入失败");
        }
        currentIndex = bytes;
      },
      async downloadAsset() {
        throw new Error("不应下载");
      },
    };
    const { svc } = service(dir, {
      options: {
        listInstalled: async () => [installedPack()],
        buildExport: async () => ({ bytes: new Uint8Array([1, 2, 3]) }),
      },
    });

    await assert.rejects(() => svc.syncPacks(client, config()), /模拟索引写入失败/);
    assert.equal(uploads, 1);
    assert.match(new TextDecoder().decode(currentIndex), /"characters":\{\}/);

    const repaired = await svc.syncPacks(client, config());
    assert.equal(repaired.uploaded, 0);
    assert.equal(uploads, 1, "已有资产不应重复上传");
    assert.match(new TextDecoder().decode(currentIndex), /"2\.0\.0"/);
  });
});

test("syncSettings：Contents 冲突时重新拉取并合并，不覆盖并发写入", async () => {
  await withTmp(async (dir) => {
    const remote = {
      schema: 1,
      fields: {
        theme: { value: "dark", at: 2000, by: "other-device" },
        characterId: { value: "cat", at: 2000, by: "other-device" },
      },
    };
    const remoteBytes = encode(JSON.stringify(remote, null, 2));
    let gets = 0;
    let puts = 0;
    const client = {
      async getFile() {
        gets += 1;
        return gets === 1 ? undefined : { bytes: remoteBytes, sha: "fresh-sha" };
      },
      async putFile(owner, repo, file, bytes, message, branch, sha) {
        puts += 1;
        if (puts === 1) throw new GitHubError("GitHub 409：sha mismatch", 409);
        assert.equal(sha, "fresh-sha");
        const written = JSON.parse(new TextDecoder().decode(bytes));
        assert.equal(written.fields.theme.value, "dark");
        assert.equal(written.fields.scale.value, 50);
        assert.equal(written.fields.characterId.value, "cat");
      },
    };
    const { svc, getSettings } = service(dir);

    const deferred = await svc.syncSettings(client, config());

    assert.equal(gets, 2);
    assert.equal(puts, 2);
    assert.equal(deferred, "cat");
    assert.equal(getSettings().theme, "dark");
    assert.equal(getSettings().characterId, "fish", "角色切换应等角色包落盘后再执行");
  });
});

test("syncSettings：皮肤与纹理随设置同步并应用到本机", async () => {
  await withTmp(async (dir) => {
    const remote = {
      schema: 1,
      fields: {
        skin: { value: "dusk", at: 2000, by: "other-device" },
        pattern: { value: "waves", at: 2000, by: "other-device" },
      },
    };
    const remoteBytes = encode(JSON.stringify(remote, null, 2));
    const client = {
      async getFile() {
        return { bytes: remoteBytes, sha: "remote-sha" };
      },
      async putFile() {},
    };
    const { svc, getSettings } = service(dir);

    await svc.syncSettings(client, config());

    assert.equal(getSettings().skin, "dusk");
    assert.equal(getSettings().pattern, "waves");
  });
});

test("syncSettings：远端皮肤或纹理非法时拒绝并保留本机外观", async () => {
  await withTmp(async (dir) => {
    for (const field of [
      { name: "skin", value: "neon" },
      { name: "pattern", value: "stars" },
    ]) {
      const remote = {
        schema: 1,
        fields: {
          [field.name]: { value: field.value, at: 2000, by: "other-device" },
        },
      };
      const client = {
        async getFile() {
          return { bytes: encode(JSON.stringify(remote)), sha: "remote-sha" };
        },
        async putFile() {
          throw new Error("非法远端设置不应写回");
        },
      };
      const { svc, getSettings } = service(dir);
      await assert.rejects(
        () => svc.syncSettings(client, config()),
        new RegExp(`${field.name} 值不合法`),
      );
      assert.equal(getSettings().skin, "jade");
      assert.equal(getSettings().pattern, "none");
    }
  });
});

test("syncNow：瞬态失败自动重试，展示重试摘要并最终成功", async () => {
  await withTmp(async (dir) => {
    const events = [];
    const changes = [];
    const sleeps = [];
    const calls = [];
    const emptyIndex = JSON.stringify({ schema: 1, characters: {} });
    let branchCalls = 0;
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.endsWith("/user")) return response({ login: "octo" });
      if (url.includes("/branches/main")) {
        branchCalls += 1;
        return branchCalls === 1
          ? response({ message: "temporarily unavailable" }, { status: 503 })
          : response({ name: "main" });
      }
      if (url.includes("/contents/sync/index.json")) {
        return response({
          content: Buffer.from(emptyIndex).toString("base64"),
          sha: "idx",
        });
      }
      throw new Error(`unexpected ${url}`);
    };
    const { svc } = service(dir, {
      settings: settings({ sync: config({ syncSettings: false }) }),
      options: {
        fetchImpl,
        retry: {
          attempts: 3,
          baseDelayMs: 20,
          maxDelayMs: 100,
          sleep: async (ms) => sleeps.push(ms),
        },
        onRequestEvent: (event) => {
          events.push(event);
          throw new Error("诊断回调故障不应影响同步");
        },
        onChange: (status) => changes.push({ ...status }),
      },
    });

    await svc.setToken("ghp_1234567890abcdef");
    changes.length = 0;
    const status = await svc.syncNow();

    assert.equal(status.syncing, false);
    assert.equal(status.connected, true);
    assert.equal(status.error, undefined);
    assert.match(status.summary ?? "", /已跳过设置 · 角色已同步/);
    assert.equal(branchCalls, 2);
    assert.deepEqual(sleeps, [20]);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "retry");
    assert.equal(events[0].status, 503);
    assert.ok(changes.some((item) => item.syncing && /重试/.test(item.summary ?? "")));
    assert.ok(
      changes.some((item) => !item.syncing && /角色已同步/.test(item.summary ?? "")),
    );
  });
});

test("disconnect：在 Retry-After 等待期间立即取消同步且不再发请求", async () => {
  await withTmp(async (dir) => {
    const events = [];
    const sleeps = [];
    let branchCalls = 0;
    let markSleeping;
    const sleeping = new Promise((resolve) => {
      markSleeping = resolve;
    });
    const fetchImpl = async (url) => {
      if (url.endsWith("/user")) return response({ login: "octo" });
      if (url.includes("/branches/main")) {
        branchCalls += 1;
        return response(
          { message: "slow down" },
          { status: 429, headers: { "Retry-After": "60" } },
        );
      }
      throw new Error(`unexpected ${url}`);
    };
    const { svc } = service(dir, {
      settings: settings({ sync: config() }),
      options: {
        fetchImpl,
        retry: {
          attempts: 3,
          maxDelayMs: 120_000,
          sleep: (ms) => {
            sleeps.push(ms);
            markSleeping();
            return new Promise(() => {});
          },
        },
        onRequestEvent: (event) => events.push(event),
      },
    });

    await svc.setToken("ghp_1234567890abcdef");
    const running = svc.syncNow();
    await sleeping;
    assert.deepEqual(sleeps, [60_000]);

    const disconnected = await within(svc.disconnect());
    const runStatus = await within(running);

    assert.equal(branchCalls, 1);
    assert.deepEqual(
      events.map((event) => event.kind),
      ["retry"],
    );
    assert.equal(disconnected.connected, false);
    assert.equal(disconnected.syncing, false);
    assert.equal(disconnected.error, undefined);
    assert.equal(runStatus.connected, false);
    assert.equal(runStatus.syncing, false);
    assert.equal(runStatus.error, undefined);
    assert.equal(runStatus.summary, undefined);
  });
});

test("syncNow：重试耗尽后错误包含尝试次数并清理重试摘要", async () => {
  await withTmp(async (dir) => {
    const events = [];
    const sleeps = [];
    let branchCalls = 0;
    const fetchImpl = async (url) => {
      if (url.endsWith("/user")) return response({ login: "octo" });
      if (url.includes("/branches/main")) {
        branchCalls += 1;
        return response({ message: "downstream unavailable" }, { status: 503 });
      }
      throw new Error(`unexpected ${url}`);
    };
    const { svc } = service(dir, {
      settings: settings({ sync: config() }),
      options: {
        fetchImpl,
        retry: {
          attempts: 2,
          baseDelayMs: 15,
          maxDelayMs: 30,
          sleep: async (ms) => sleeps.push(ms),
        },
        onRequestEvent: (event) => events.push(event),
      },
    });

    await svc.setToken("ghp_1234567890abcdef");
    const status = await svc.syncNow();

    assert.equal(branchCalls, 2);
    assert.deepEqual(sleeps, [15]);
    assert.equal(status.syncing, false);
    assert.equal(status.connected, true);
    assert.equal(status.summary, undefined);
    assert.match(status.error ?? "", /GitHub 503/);
    assert.match(status.error ?? "", /downstream unavailable/);
    assert.match(status.error ?? "", /已尝试 2 次/);
    assert.deepEqual(
      events.map((event) => event.kind),
      ["retry", "failed"],
    );
    assert.equal(events[1].attempt, 2);
    assert.equal(events[1].willRetry, false);
    assert.match(events[1].message, /已尝试 2 次/);
  });
});

test("syncPacks：下载角色包后先校验摘要、大小和版本，再交给导入管线", async () => {
  await withTmp(async (dir) => {
    const bytes = packBytes({ version: "2.0.0" });
    const index = encode(
      JSON.stringify({ schema: 1, characters: { fish: { versions: ["2.0.0"] } } }),
    );
    const imports = [];
    const client = {
      async getFile(owner, repo, file) {
        assert.equal(file, INDEX_FILE);
        return { bytes: index, sha: "idx" };
      },
      async getReleaseByTag(owner, repo, tag) {
        assert.equal(tag, "pack-fish-v2.0.0");
        return {
          id: 1,
          uploadUrl: "https://uploads.test/1",
          assets: [
            {
              id: 9,
              name: "fish-2.0.0.petpkg",
              digest: digestOf(bytes),
              size: bytes.byteLength,
            },
          ],
        };
      },
      async downloadAsset(owner, repo, assetId) {
        assert.equal(assetId, 9);
        return bytes;
      },
    };
    const { svc } = service(dir, {
      settings: settings({ sync: config({ syncSettings: false }) }),
      options: {
        listInstalled: async () => [],
        importPack: async (received, opts) => {
          imports.push({ received, opts });
          return {};
        },
      },
    });

    const result = await svc.syncPacks(client, config());

    assert.equal(result.downloaded, 1);
    assert.equal(imports.length, 1);
    assert.deepEqual(imports[0].received, bytes);
    assert.deepEqual(imports[0].opts, {
      expectedPackId: "fish",
      targetId: "fish",
      source: "sync",
    });
  });
});

test("syncPacks：下载包版本、摘要或大小与索引不一致时拒绝导入", async () => {
  const scenarios = [
    { name: "版本", expected: /版本不一致/, patch: (good) => ({ bytes: packBytes({ version: "1.9.0" }) }) },
    {
      name: "摘要",
      expected: /摘要不匹配/,
      patch: () => ({ digest: `sha256:${"0".repeat(64)}` }),
    },
    { name: "大小", expected: /大小不一致/, patch: (good) => ({ size: good.byteLength + 1 }) },
  ];
  for (const scenario of scenarios) {
    await withTmp(async (dir) => {
      const good = packBytes({ version: "2.0.0" });
      const override = scenario.patch(good);
      const bytes = override.bytes ?? good;
      const digest = override.digest ?? digestOf(bytes);
      const size = override.size ?? bytes.byteLength;
      const index = encode(
        JSON.stringify({ schema: 1, characters: { fish: { versions: ["2.0.0"] } } }),
      );
      let imports = 0;
      const client = {
        async getFile() {
          return { bytes: index, sha: "idx" };
        },
        async getReleaseByTag() {
          return {
            id: 1,
            uploadUrl: "https://uploads.test/1",
            assets: [{ id: 9, name: "fish-2.0.0.petpkg", digest, size }],
          };
        },
        async downloadAsset() {
          return bytes;
        },
      };
      const { svc } = service(dir, {
        settings: settings({ sync: config({ syncSettings: false }) }),
        options: {
          listInstalled: async () => [],
          importPack: async () => {
            imports += 1;
            return {};
          },
        },
      });

      await assert.rejects(
        () => svc.syncPacks(client, config()),
        scenario.expected,
        `${scenario.name}不一致必须拒绝`,
      );
      assert.equal(imports, 0, `${scenario.name}不一致时不能调用 importPack`);
    });
  }
});

test("init：已保存令牌无效时保持未连接，并阻止后续同步启动", async () => {
  await withTmp(async (dir) => {
    await writeFile(path.join(dir, "token.bin"), encode("invalid-token"));
    let fetches = 0;
    const { svc } = service(dir, {
      settings: settings({ sync: config() }),
      options: {
        fetchImpl: async (url) => {
          fetches += 1;
          if (url.endsWith("/user")) return response({ message: "Bad credentials" }, { status: 401 });
          throw new Error(`unexpected ${url}`);
        },
      },
    });

    await svc.init();

    assert.equal(svc.getStatus().connected, false);
    assert.match(svc.getStatus().error ?? "", /401|Token|credentials/);
    assert.equal(svc.client, undefined);
    const before = fetches;
    const status = await svc.syncNow();
    assert.equal(fetches, before, "未连接的实例不应发起同步请求");
    assert.equal(status.connected, false);
    assert.match(status.error ?? "", /尚未连接 GitHub/);
  });
});

test("init：令牌文件缺失时不会残留旧的已连接客户端", async () => {
  await withTmp(async (dir) => {
    const { svc } = service(dir, {
      options: {
        fetchImpl: async () => {
          throw new Error("没有令牌时不应联网");
        },
      },
    });
    svc.client = { stale: true };
    svc.cache = { ...svc.cache, connected: true, summary: "旧连接" };

    await svc.init();

    assert.equal(svc.client, undefined);
    assert.equal(svc.getStatus().connected, false);
  });
});

test("disconnect：中止 init 的令牌验证，旧结果不能复活连接", async () => {
  await withTmp(async (dir) => {
    await writeFile(path.join(dir, "token.bin"), encode("ghp_stored"));
    let releaseUser;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise((resolve) => {
      releaseUser = resolve;
    });
    const { svc } = service(dir, {
      options: {
        fetchImpl: async (url) => {
          if (!url.endsWith("/user")) throw new Error(`unexpected ${url}`);
          markStarted();
          await gate;
          return response({ login: "late-init" });
        },
      },
    });

    const initializing = svc.init();
    await started;
    await within(svc.disconnect());
    releaseUser();
    await within(initializing);

    assert.equal(svc.getStatus().connected, false);
    assert.equal(svc.getStatus().user, undefined);
    assert.equal(svc.client, undefined);
    await assert.rejects(() => readFile(path.join(dir, "token.bin")), { code: "ENOENT" });
  });
});

test("disconnect：中止在途 poll，迟到的设备令牌不会保存或置为已连接", async () => {
  await withTmp(async (dir) => {
    let releasePoll;
    let markPollStarted;
    const pollStarted = new Promise((resolve) => {
      markPollStarted = resolve;
    });
    const pollGate = new Promise((resolve) => {
      releasePoll = resolve;
    });
    const configCalls = [];
    const { svc } = service(dir, {
      options: {
        fetchImpl: async (url) => {
          if (url.includes("/login/device/code")) {
            return response({
              device_code: "dev",
              user_code: "ABCD-1234",
              verification_uri: "https://github.com/login/device",
              expires_in: 900,
              interval: 5,
            });
          }
          if (url.includes("/login/oauth/access_token")) {
            markPollStarted();
            await pollGate;
            return response({ access_token: "ghp_late" });
          }
          if (url.endsWith("/user")) return response({ login: "late-poll" });
          throw new Error(`unexpected ${url}`);
        },
        setSyncConfig: (value) => configCalls.push(value),
      },
    });
    await svc.connect();
    assert.ok(svc.getStatus().pending);

    const polling = svc.poll();
    await pollStarted;
    const disconnected = await within(svc.disconnect());
    releasePoll();
    const pollStatus = await within(polling);

    assert.equal(disconnected.connected, false);
    assert.equal(disconnected.configured, false);
    assert.equal(pollStatus.connected, false);
    assert.equal(pollStatus.pending, undefined);
    assert.equal(pollStatus.error, undefined);
    assert.equal(configCalls.at(-1), undefined);
    await assert.rejects(() => readFile(path.join(dir, "token.bin")), { code: "ENOENT" });
  });
});

test("disconnect：中止在途 test，迟到验证不会保存配置或令牌", async () => {
  await withTmp(async (dir) => {
    let releaseUser;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise((resolve) => {
      releaseUser = resolve;
    });
    const urls = [];
    const configCalls = [];
    const { svc } = service(dir, {
      options: {
        fetchImpl: async (url) => {
          urls.push(url);
          if (url.endsWith("/user")) {
            markStarted();
            await gate;
            return response({ login: "late-test" });
          }
          throw new Error(`unexpected ${url}`);
        },
        setSyncConfig: (value) => configCalls.push(value),
      },
    });

    const testing = svc.test({
      repoUrl: "https://github.com/o/r",
      branch: "main",
      token: "ghp_typed",
    });
    await started;
    await within(svc.disconnect());
    releaseUser();
    const status = await within(testing);

    assert.deepEqual(urls, ["https://api.github.com/user"]);
    assert.equal(status.connected, false);
    assert.equal(status.summary, undefined);
    assert.equal(configCalls.at(-1), undefined);
    await assert.rejects(() => readFile(path.join(dir, "token.bin")), { code: "ENOENT" });
  });
});

test("disconnect：中止在途 setToken，迟到用户信息不会写入令牌或状态", async () => {
  await withTmp(async (dir) => {
    let releaseUser;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise((resolve) => {
      releaseUser = resolve;
    });
    const { svc } = service(dir, {
      options: {
        fetchImpl: async (url) => {
          if (!url.endsWith("/user")) throw new Error(`unexpected ${url}`);
          markStarted();
          await gate;
          return response({ login: "late-token" });
        },
      },
    });

    const setting = svc.setToken("ghp_late");
    await started;
    await within(svc.disconnect());
    releaseUser();
    const status = await within(setting);

    assert.equal(status.connected, false);
    assert.equal(status.user, undefined);
    assert.equal(svc.state.user, undefined);
    await assert.rejects(() => readFile(path.join(dir, "token.bin")), { code: "ENOENT" });
  });
});

test("setToken：新任务会取消旧任务，迟到结果不能覆盖新连接", async () => {
  await withTmp(async (dir) => {
    let calls = 0;
    let releaseOld;
    let markOldStarted;
    const oldStarted = new Promise((resolve) => {
      markOldStarted = resolve;
    });
    const oldGate = new Promise((resolve) => {
      releaseOld = resolve;
    });
    const { svc } = service(dir, {
      options: {
        fetchImpl: async (url) => {
          if (!url.endsWith("/user")) throw new Error(`unexpected ${url}`);
          calls += 1;
          if (calls === 1) {
            markOldStarted();
            await oldGate;
            return response({ login: "old-user" });
          }
          return response({ login: "new-user" });
        },
      },
    });

    const oldTask = svc.setToken("ghp_old");
    await oldStarted;
    const newer = await svc.setToken("ghp_new");
    assert.equal(newer.user, "new-user");
    releaseOld();
    const oldStatus = await oldTask;

    assert.equal(oldStatus.user, "new-user");
    assert.equal(svc.getStatus().connected, true);
    assert.equal(svc.getStatus().user, "new-user");
    assert.equal(await readFile(path.join(dir, "token.bin"), "utf8"), "ghp_new");
  });
});

test("令牌损坏：init 保留密文证据，写入新令牌后仍可恢复并再次留证", async () => {
  await withTmp(async (dir) => {
    const tokenFile = path.join(dir, "token.bin");
    const corrupt = encode("corrupt:first-token");
    await writeFile(tokenFile, corrupt);
    const events = [];
    const { svc } = service(dir, {
      settings: settings({ sync: config() }),
      options: {
        fetchImpl: async (url) => {
          if (url.endsWith("/user")) return response({ login: "recovered-user" });
          throw new Error(`unexpected ${url}`);
        },
        onPersistenceError: (event) => events.push(event),
      },
    });

    await svc.init();
    assert.equal(svc.getStatus().connected, false);
    assert.match(svc.getStatus().error ?? "", /无法解密/);
    const brokenName = (await readdir(dir)).find((name) => name.startsWith("token.bin.broken-"));
    assert.ok(brokenName);
    assert.ok(Buffer.from(corrupt).equals(await readFile(path.join(dir, brokenName))));
    assert.ok(events.some((event) => event.kind === "token" && event.evidencePath));

    const recovered = await svc.setToken("ghp_recovered");
    assert.equal(recovered.connected, true);
    assert.equal(recovered.error, undefined);
    assert.equal(recovered.user, "recovered-user");
    assert.equal(await readFile(tokenFile, "utf8"), "ghp_recovered");
    assert.ok(Buffer.from(corrupt).equals(await readFile(path.join(dir, brokenName))));
    assert.ok(events.some((event) => event.recovered === true));

    await writeFile(tokenFile, encode("corrupt:second-token"));
    const second = await svc.setToken("ghp_second");
    assert.equal(second.connected, true);
    const brokenNames = (await readdir(dir)).filter((name) =>
      name.startsWith("token.bin.broken-"),
    );
    assert.equal(brokenNames.length, 2, "恢复后再次损坏应生成新的证据文件");
    assert.ok(events.filter((event) => event.recovered === true).length >= 2);
  });
});

test("状态文件损坏：保留原始证据后允许写出新状态", async () => {
  await withTmp(async (dir) => {
    const stateFile = path.join(dir, "sync-state.json");
    const corrupt = encode('{"lastSyncAt":');
    await writeFile(stateFile, corrupt);
    const events = [];
    const { svc } = service(dir, {
      options: {
        fetchImpl: async (url) => {
          if (url.endsWith("/user")) return response({ login: "tester" });
          throw new Error(`unexpected ${url}`);
        },
        onPersistenceError: (event) => events.push(event),
      },
    });

    await svc.init();
    assert.match(svc.getStatus().error ?? "", /状态文件无法读取.*保留证据/);
    const brokenName = (await readdir(dir)).find((name) =>
      name.startsWith("sync-state.json.broken-"),
    );
    assert.ok(brokenName);
    assert.ok(Buffer.from(corrupt).equals(await readFile(path.join(dir, brokenName))));
    assert.ok(events.some((event) => event.kind === "state" && event.evidencePath));

    const status = await svc.setToken("ghp_good");
    assert.equal(status.error, undefined);
    assert.equal(status.user, "tester");
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(saved.user, "tester");
    assert.ok(Buffer.from(corrupt).equals(await readFile(path.join(dir, brokenName))));
  });
});

test("状态写入失败：上报持久化错误且修复路径后可重试成功", async () => {
  await withTmp(async (dir) => {
    const stateFile = path.join(dir, "sync-state.json");
    const events = [];
    const { svc } = service(dir, {
      options: {
        fetchImpl: async (url) => {
          if (url.endsWith("/user")) return response({ login: "tester" });
          throw new Error(`unexpected ${url}`);
        },
        onPersistenceError: (event) => events.push(event),
      },
    });
    await svc.init();
    await mkdir(stateFile);

    const failed = await svc.setToken("ghp_first");
    assert.match(failed.error ?? "", /保存本机同步状态失败/);
    assert.ok(events.some((event) => event.kind === "state" && /保存本机同步状态失败/.test(event.message)));

    await rm(stateFile, { recursive: true, force: true });
    const retried = await svc.setToken("ghp_second");
    assert.equal(retried.error, undefined);
    assert.equal(retried.user, "tester");
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).user, "tester");
  });
});

test("状态文件备份失败后不永久锁死，修复路径后允许重试写入", async () => {
  await withTmp(async (dir) => {
    const stateFile = path.join(dir, "sync-state.json");
    await mkdir(stateFile);
    const events = [];
    const { svc } = service(dir, {
      options: {
        fetchImpl: async (url) => {
          if (url.endsWith("/user")) return response({ login: "tester" });
          throw new Error(`unexpected ${url}`);
        },
        onPersistenceError: (event) => events.push(event),
      },
    });
    await svc.init();
    assert.ok(events.some((event) => event.kind === "state" && !event.evidencePath));

    await rm(stateFile, { recursive: true, force: true });
    const status = await svc.setToken("ghp_retry");
    assert.equal(status.error, undefined);
    assert.equal(status.user, "tester");
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).user, "tester");
  });
});
