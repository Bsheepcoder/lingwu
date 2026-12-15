import assert from "node:assert/strict";
import { test } from "node:test";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CharacterUpdateService,
  compareSemver,
  fetchBytes,
  fetchJson,
  parseRegistry,
  parseUpdateManifest,
  sha256Hex,
  UpdateError,
} from "../dist/main/remote-update.js";

function response(bytes, type = "application/json") {
  const buf = Uint8Array.from(bytes);
  return {
    ok: true,
    status: 200,
    url: "https://example.test/x",
    headers: {
      get: (name) => (name.toLowerCase() === "content-length" ? String(buf.byteLength) : null),
    },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    json: async () => JSON.parse(new TextDecoder().decode(buf)),
    text: async () => new TextDecoder().decode(buf),
  };
}

const json = (obj) => response(new TextEncoder().encode(JSON.stringify(obj)), "application/json");

function manifest(version, sha256, extra = {}) {
  return {
    schema: "homeport-update/1",
    id: "fish",
    version,
    notes: ["修好尾巴"],
    asset: { url: "https://example.test/fish.petpkg", sha256, size: 3 },
    ...extra,
  };
}

function summary(version = "1.0.0") {
  return {
    id: "fish",
    name: "鱼",
    groups: ["idle"],
    sceneCount: 1,
    actions: 1,
    builtin: false,
    active: true,
    portrait: undefined,
    canRollback: false,
    meta: {
      id: "fish",
      packId: "fish",
      version,
      source: "imported",
      updateUrl: "https://example.test/fish.json",
      legacy: false,
    },
  };
}

function settings(behavior = "notify") {
  return {
    theme: "auto",
    scale: 50,
    autostart: false,
    showPet: true,
    updateCheck: true,
    updateBehavior: behavior,
    deviceId: "d1",
  };
}

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-update-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("semver：正式版、预发布、多段", () => {
  assert.equal(compareSemver("1.0.0", "1.0.0"), 0);
  assert.ok(compareSemver("1.0.1", "1.0.0") > 0);
  assert.ok(compareSemver("10.0.0", "9.9.9") > 0);
  assert.ok(compareSemver("1.0.0-beta.1", "1.0.0") < 0);
  assert.ok(compareSemver("1.0.0-beta.2", "1.0.0-beta.1") > 0);
  assert.ok(compareSemver("1.0.0-beta.1", "1.0.0-alpha.9") > 0);
});

test("清单校验：拒绝 http、坏 sha、缺 id", () => {
  const sha = "a".repeat(64);
  assert.throws(
    () => parseUpdateManifest(manifest("1.0.0", sha, { asset: { url: "http://x/y", sha256: sha } })),
    (e) => e instanceof UpdateError && e.code === "BAD_URL",
  );
  assert.throws(
    () => parseUpdateManifest(manifest("1.0.0", "not-a-hash")),
    (e) => e instanceof UpdateError && e.code === "BAD_MANIFEST",
  );
  assert.throws(
    () => parseUpdateManifest({ ...manifest("1.0.0", sha), id: "" }),
    (e) => e instanceof UpdateError && e.code === "BAD_MANIFEST",
  );
});

test("registry：解析角色 → 清单地址", () => {
  const map = parseRegistry({
    characters: {
      fish: "https://example.test/fish.json",
      cat: { manifest: "https://example.test/cat.json" },
      bad: "http://example.test/bad.json",
    },
  });
  assert.equal(map.get("fish"), "https://example.test/fish.json");
  assert.equal(map.get("cat"), "https://example.test/cat.json");
  assert.equal(map.has("bad"), false);
});

test("check：发现新版本进入 available（notify 模式）", async () => {
  await withTmp(async (dir) => {
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) return json(manifest("1.1.0", "b".repeat(64)));
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("notify"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl,
    });
    const s = await svc.check();
    assert.equal(s.entries.length, 1);
    assert.equal(s.entries[0].phase, "available");
    assert.equal(s.entries[0].version, "1.1.0");
  });
});

test("重定向到非 HTTPS 会被拒绝，清单与包体一视同仁", async () => {
  const downgraded = (body) => ({
    ...response(new TextEncoder().encode(JSON.stringify(body ?? {}))),
    url: "http://mirror.example.test/x",
  });

  await assert.rejects(
    fetchJson("https://example.test/fish.json", async () => downgraded({ ok: true })),
    (e) => e instanceof UpdateError && e.code === "BAD_URL",
  );
  await assert.rejects(
    fetchBytes("https://example.test/fish.petpkg", async () => downgraded({})),
    (e) => e instanceof UpdateError && e.code === "BAD_URL",
  );
});

test("清单请求遇到 503 会退避重试，404 不重试", async () => {
  let calls = 0;
  const sleeps = [];
  const result = await fetchJson(
    "https://example.test/fish.json",
    async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          status: 503,
          url: "https://example.test/fish.json",
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
          json: async () => ({}),
          text: async () => "",
        };
      }
      return json({ ok: true });
    },
    { timeoutMs: 1000, maxBytes: 1024, attempts: 3, retryBaseMs: 12 },
    async (ms) => {
      sleeps.push(ms);
    },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [12]);

  let notFoundCalls = 0;
  await assert.rejects(
    fetchJson(
      "https://example.test/fish.json",
      async () => {
        notFoundCalls += 1;
        return {
          ok: false,
          status: 404,
          url: "https://example.test/fish.json",
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
          json: async () => ({}),
          text: async () => "",
        };
      },
      { timeoutMs: 1000, maxBytes: 1024, attempts: 3, retryBaseMs: 12 },
      async () => {},
    ),
    (e) => e instanceof UpdateError && e.code === "HTTP_404",
  );
  assert.equal(notFoundCalls, 1);
});

test("下载遇到瞬态网络错误会重试，成功后照常校验 sha256", async () => {
  await withTmp(async (dir) => {
    const bytes = new Uint8Array([4, 5, 6]);
    const sha = sha256Hex(bytes);
    let downloads = 0;
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) return json(manifest("1.1.0", sha, { notes: [] }));
      if (url.endsWith("fish.petpkg")) {
        downloads += 1;
        if (downloads === 1) throw new Error("connection reset");
        return response(bytes, "application/octet-stream");
      }
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("download"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl,
      sleep: async () => {},
    });
    const s = await svc.check();
    assert.equal(s.entries[0].phase, "ready");
    assert.equal(downloads, 2);
  });
});

test("download + apply：校验 sha256 后走 install", async () => {
  await withTmp(async (dir) => {
    const bytes = new Uint8Array([7, 8, 9]);
    const sha = sha256Hex(bytes);
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) return json(manifest("1.1.0", sha, { notes: [] }));
      if (url.endsWith("fish.petpkg")) return response(bytes, "application/octet-stream");
      throw new Error(`unexpected ${url}`);
    };
    let installed = 0;
    let applied = 0;
    const svc = new CharacterUpdateService({
      settings: () => settings("download"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async (b, expected, target) => {
        installed += 1;
        assert.equal(expected, "fish");
        assert.equal(target, "fish");
        assert.deepEqual([...b], [7, 8, 9]);
        return {
          view: { id: "fish", name: "鱼", description: "", actions: [], groups: [], scenes: [] },
          files: new Map(),
          dir: path.join(dir, "fish"),
          portrait: undefined,
          meta: { id: "fish", packId: "fish", version: "1.1.0", source: "remote", legacy: false },
          warnings: [],
          updated: true,
          previousVersion: "1.0.0",
        };
      },
      onApplied: () => {
        applied += 1;
      },
      fetchImpl,
    });
    const s = await svc.check();
    assert.equal(s.entries[0].phase, "ready");
    const r = await svc.apply("fish");
    assert.equal(r.ok, true);
    assert.equal(r.code, "UPDATED");
    assert.equal(installed, 1);
    assert.equal(applied, 1);
  });
});

test("下载校验失败时不安装，并标成 error", async () => {
  await withTmp(async (dir) => {
    const bytes = new Uint8Array([1, 1, 1]);
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) return json(manifest("1.1.0", "c".repeat(64)));
      if (url.endsWith("fish.petpkg")) return response(bytes, "application/octet-stream");
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("download"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl,
    });
    const s = await svc.check();
    assert.equal(s.entries[0].phase, "error");
    assert.match(String(s.entries[0].error), /校验失败/);
  });
});

test("每个角色自己的本机通道覆盖包内 update.url", async () => {
  await withTmp(async (dir) => {
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(url);
      if (url === "https://example.test/fish-override.json") {
        return json(manifest("1.2.0", "d".repeat(64)));
      }
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => ({
        ...settings("notify"),
        characterUpdateSources: { fish: "https://example.test/fish-override.json" },
      }),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl,
    });
    const s = await svc.check();
    assert.deepEqual(seen, ["https://example.test/fish-override.json"]);
    assert.equal(s.entries[0].sourceUrl, "https://example.test/fish-override.json");
    assert.equal(s.entries[0].version, "1.2.0");
  });
});

test("checkOne 只检查目标角色，其他角色不联网", async () => {
  await withTmp(async (dir) => {
    const seen = [];
    const fish = summary("1.0.0");
    const cat = {
      ...summary("1.0.0"),
      id: "cat",
      name: "猫",
      meta: {
        ...summary().meta,
        id: "cat",
        packId: "cat",
        updateUrl: "https://example.test/cat.json",
      },
    };
    const fetchImpl = async (url) => {
      seen.push(url);
      if (url.endsWith("fish.json")) return json(manifest("1.1.0", "e".repeat(64)));
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("notify"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [fish, cat],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl,
    });
    const s = await svc.checkOne("fish");
    assert.deepEqual(seen, ["https://example.test/fish.json"]);
    assert.equal(s.entries.length, 1);
    assert.equal(s.entries[0].id, "fish");
  });
});

test("checkOne：存在同包多张角色卡时优先精确匹配目标安装 id", async () => {
  await withTmp(async (dir) => {
    const seen = [];
    const builtin = summary("1.0.0");
    builtin.id = "builtin_fish";
    builtin.meta = {
      ...builtin.meta,
      id: "builtin_fish",
      updateUrl: "https://example.test/builtin.json",
    };
    const hot = summary("1.0.0");
    hot.id = "hot_fish";
    hot.meta = {
      ...hot.meta,
      id: "hot_fish",
      updateUrl: "https://example.test/hot.json",
    };
    const fetchImpl = async (url) => {
      seen.push(url);
      if (url === "https://example.test/hot.json") {
        return json(manifest("1.1.0", "f".repeat(64)));
      }
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("notify"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [builtin, hot],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl,
    });

    const status = await svc.checkOne("hot_fish");

    assert.deepEqual(seen, ["https://example.test/hot.json"]);
    assert.equal(status.entries.length, 1);
    assert.equal(status.entries[0].id, "hot_fish");
  });
});

test("checkOne：没有 id/version 的旧角色直接给出 error，而不是静默跳过", async () => {
  await withTmp(async (dir) => {
    const legacy = {
      ...summary("1.0.0"),
      meta: {
        ...summary().meta,
        packId: undefined,
        legacy: true,
        updateUrl: undefined,
      },
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("notify"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [legacy],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl: async () => {
        throw new Error("不应联网");
      },
    });
    const s = await svc.checkOne("fish");
    assert.equal(s.entries.length, 1);
    assert.equal(s.entries[0].phase, "error");
    assert.match(String(s.entries[0].error), /没有 id\/version/);
  });
});

test("check：重新检查会清掉旧待更新与缓存，旧 apply 返回 NO_PENDING", async () => {
  await withTmp(async (dir) => {
    const bytes = new Uint8Array([7, 8, 9]);
    const sha = sha256Hex(bytes);
    let installedVersion = "1.0.0";
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) return json(manifest("1.1.0", sha, { notes: [] }));
      if (url.endsWith("fish.petpkg")) return response(bytes, "application/octet-stream");
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("download"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary(installedVersion)],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl,
    });

    const first = await svc.check();
    assert.equal(first.entries[0].phase, "ready");
    const cache = path.join(dir, "fish-1.1.0.petpkg");
    await access(cache);

    installedVersion = "1.1.0";
    const second = await svc.check();
    assert.equal(second.entries.length, 0);
    await assert.rejects(() => access(cache), { code: "ENOENT" });
    const applied = await svc.apply("fish");
    assert.equal(applied.ok, false);
    assert.equal(applied.code, "NO_PENDING");
  });
});

test("invalidatePending：按安装 id、包 id、热更别名与大小写命中并清理缓存", async () => {
  for (const query of ["builtin_fish", "fish", "hot_fish", "BUILTIN_FISH"]) {
    await withTmp(async (dir) => {
      const bytes = new Uint8Array([4, 5, 6]);
      const sha = sha256Hex(bytes);
      const builtinSummary = summary("1.0.0");
      builtinSummary.id = "builtin_fish";
      builtinSummary.meta = { ...builtinSummary.meta, id: "builtin_fish", packId: "fish" };
      const fetchImpl = async (url) => {
        if (url.endsWith("fish.json")) return json(manifest("1.1.0", sha, { notes: [] }));
        if (url.endsWith("fish.petpkg")) return response(bytes, "application/octet-stream");
        throw new Error(`unexpected ${url}`);
      };
      const svc = new CharacterUpdateService({
        settings: () => settings("download"),
        appVersion: "0.2.0",
        cacheDir: dir,
        installed: async () => [builtinSummary],
        install: async () => {
          throw new Error("不应安装");
        },
        fetchImpl,
      });

      const checked = await svc.check();
      assert.equal(checked.entries[0].id, "builtin_fish");
      const cache = path.join(dir, "builtin_fish-1.1.0.petpkg");
      await access(cache);

      const cleared = await svc.invalidatePending(query);
      assert.equal(cleared.entries.length, 0, `${query} 应清除匹配条目`);
      await assert.rejects(() => access(cache), { code: "ENOENT" });
      const applied = await svc.apply("builtin_fish");
      assert.equal(applied.code, "NO_PENDING");
    });
  }
});

test("invalidatePending：下载途中失效后不再写回缓存或恢复条目", async () => {
  await withTmp(async (dir) => {
    const bytes = new Uint8Array([7, 8, 9]);
    const sha = sha256Hex(bytes);
    let releaseDownload;
    let markDownloadStarted;
    const downloadStarted = new Promise((resolve) => {
      markDownloadStarted = resolve;
    });
    const downloadGate = new Promise((resolve) => {
      releaseDownload = resolve;
    });
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) return json(manifest("1.1.0", sha, { notes: [] }));
      if (url.endsWith("fish.petpkg")) {
        markDownloadStarted();
        await downloadGate;
        return response(bytes, "application/octet-stream");
      }
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("download"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl,
    });

    const checking = svc.check();
    await downloadStarted;
    await svc.invalidatePending("fish");
    releaseDownload();
    const status = await checking;

    assert.equal(status.entries.length, 0);
    await assert.rejects(() => access(path.join(dir, "fish-1.1.0.petpkg")), { code: "ENOENT" });
    assert.equal((await svc.apply("fish")).code, "NO_PENDING");
  });
});

test("invalidatePending：安装途中失效后，迟到的 apply 不会恢复条目或缓存", async () => {
  await withTmp(async (dir) => {
    const bytes = new Uint8Array([7, 8, 9]);
    const sha = sha256Hex(bytes);
    let releaseInstall;
    let markInstallStarted;
    const installStarted = new Promise((resolve) => {
      markInstallStarted = resolve;
    });
    const installGate = new Promise((resolve) => {
      releaseInstall = resolve;
    });
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) return json(manifest("1.1.0", sha, { notes: [] }));
      if (url.endsWith("fish.petpkg")) return response(bytes, "application/octet-stream");
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("notify"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async () => {
        markInstallStarted();
        await installGate;
        return {
          view: { id: "fish", name: "鱼", description: "", actions: [], groups: [], scenes: [] },
          files: new Map(),
          dir: path.join(dir, "fish"),
          portrait: undefined,
          meta: { id: "fish", packId: "fish", version: "1.1.0", source: "remote", legacy: false },
          warnings: [],
          updated: true,
          previousVersion: "1.0.0",
        };
      },
      fetchImpl,
    });
    await svc.check();

    const applying = svc.apply("fish");
    await installStarted;
    await svc.invalidatePending("fish");
    releaseInstall();
    const result = await applying;

    assert.equal(result.ok, true);
    assert.equal(result.code, "UPDATED");
    assert.equal(svc.status().entries.length, 0);
    await assert.rejects(() => access(path.join(dir, "fish-1.1.0.petpkg")), { code: "ENOENT" });
    assert.equal((await svc.apply("fish")).code, "NO_PENDING");
  });
});

test("apply：安装期间出现新待更新时，旧任务完成后不能删掉新条目", async () => {
  await withTmp(async (dir) => {
    const bytesOne = new Uint8Array([1, 1, 1]);
    const bytesTwo = new Uint8Array([2, 2, 2]);
    const hashes = {
      "1.1.0": sha256Hex(bytesOne),
      "1.2.0": sha256Hex(bytesTwo),
    };
    let remoteVersion = "1.1.0";
    let releaseFirstInstall;
    let markFirstInstallStarted;
    const firstInstallStarted = new Promise((resolve) => {
      markFirstInstallStarted = resolve;
    });
    const firstInstallGate = new Promise((resolve) => {
      releaseFirstInstall = resolve;
    });
    let installs = 0;
    const imported = (version) => ({
      view: { id: "fish", name: "鱼", description: "", actions: [], groups: [], scenes: [] },
      files: new Map(),
      dir: path.join(dir, "fish"),
      portrait: undefined,
      meta: { id: "fish", packId: "fish", version, source: "remote", legacy: false },
      warnings: [],
      updated: true,
      previousVersion: "1.0.0",
    });
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) {
        return json(
          manifest(remoteVersion, hashes[remoteVersion], {
            notes: [],
            asset: {
              url: `https://example.test/${remoteVersion}.petpkg`,
              sha256: hashes[remoteVersion],
              size: 3,
            },
          }),
        );
      }
      if (url.endsWith("1.1.0.petpkg")) return response(bytesOne, "application/octet-stream");
      if (url.endsWith("1.2.0.petpkg")) return response(bytesTwo, "application/octet-stream");
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("notify"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async (_bytes, _id, _target) => {
        installs += 1;
        if (installs === 1) {
          markFirstInstallStarted();
          await firstInstallGate;
          return imported("1.1.0");
        }
        return imported(remoteVersion);
      },
      fetchImpl,
    });
    await svc.check();

    const firstApply = svc.apply("fish");
    await firstInstallStarted;
    remoteVersion = "1.2.0";
    const secondCheck = await svc.check();
    assert.equal(secondCheck.entries[0].version, "1.2.0");
    assert.equal(secondCheck.entries[0].phase, "available");

    releaseFirstInstall();
    const firstResult = await firstApply;
    assert.equal(firstResult.code, "UPDATED");
    const afterFirst = svc.status();
    assert.equal(afterFirst.entries.length, 1);
    assert.equal(afterFirst.entries[0].version, "1.2.0");
    assert.equal(afterFirst.entries[0].phase, "available");

    const secondResult = await svc.apply("fish");
    assert.equal(secondResult.code, "UPDATED");
    assert.equal(secondResult.message, "已更新到 1.2.0");
    assert.equal(installs, 2);
  });
});

test("apply：缓存包被篡改时返回 BAD_HASH，清掉坏缓存后重试可重新下载安装", async () => {
  await withTmp(async (dir) => {
    const bytes = new Uint8Array([7, 8, 9]);
    const sha = sha256Hex(bytes);
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) return json(manifest("1.1.0", sha, { notes: [] }));
      if (url.endsWith("fish.petpkg")) return response(bytes, "application/octet-stream");
      throw new Error(`unexpected ${url}`);
    };
    let installs = 0;
    const svc = new CharacterUpdateService({
      settings: () => settings("notify"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async () => {
        installs += 1;
        return {
          view: { id: "fish", name: "鱼", description: "", actions: [], groups: [], scenes: [] },
          files: new Map(),
          dir: path.join(dir, "fish"),
          portrait: undefined,
          meta: { id: "fish", packId: "fish", version: "1.1.0", source: "remote", legacy: false },
          warnings: [],
          updated: true,
          previousVersion: "1.0.0",
        };
      },
      fetchImpl,
    });
    await svc.check();
    const cache = path.join(dir, "fish-1.1.0.petpkg");
    await writeFile(cache, new Uint8Array([9, 9, 9]));

    const failed = await svc.apply("fish");
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "BAD_HASH");
    assert.equal(installs, 0);
    await assert.rejects(() => access(cache), { code: "ENOENT" });

    const retried = await svc.apply("fish");
    assert.equal(retried.ok, true);
    assert.equal(retried.code, "UPDATED");
    assert.equal(installs, 1);
  });
});

test("invalidatePending：检查清单请求途中失效时，迟到结果不会重新生成条目", async () => {
  await withTmp(async (dir) => {
    const bytes = new Uint8Array([7, 8, 9]);
    const sha = sha256Hex(bytes);
    let releaseManifest;
    let markManifestStarted;
    const manifestStarted = new Promise((resolve) => {
      markManifestStarted = resolve;
    });
    const manifestGate = new Promise((resolve) => {
      releaseManifest = resolve;
    });
    const fetchImpl = async (url) => {
      if (url.endsWith("fish.json")) {
        markManifestStarted();
        await manifestGate;
        return json(manifest("1.1.0", sha, { notes: [] }));
      }
      throw new Error(`unexpected ${url}`);
    };
    const svc = new CharacterUpdateService({
      settings: () => settings("notify"),
      appVersion: "0.2.0",
      cacheDir: dir,
      installed: async () => [summary("1.0.0")],
      install: async () => {
        throw new Error("不应安装");
      },
      fetchImpl,
    });

    const checking = svc.check();
    await manifestStarted;
    await svc.invalidatePending("fish");
    releaseManifest();
    const status = await checking;

    assert.equal(status.entries.length, 0);
    assert.equal((await svc.apply("fish")).code, "NO_PENDING");
    assert.deepEqual(await svc.status().entries, []);
  });
});
