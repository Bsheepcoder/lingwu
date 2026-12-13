import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CharacterUpdateService,
  compareSemver,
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
