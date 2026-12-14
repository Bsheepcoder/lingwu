import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { PluginVettaService, parsePluginRelease } from "../dist/main/agents/plugin-vetta.js";

const PKG = new TextEncoder().encode("fake-vettapkg-bytes");
const SHA = createHash("sha256").update(PKG).digest("hex");

function manifest(version = "0.1.0") {
  return {
    schema: "lingwu-plugin-release/1",
    id: "lingwu-plugin-vetta",
    version,
    pluginApiVersion: "^2.0.0",
    notes: ["自动连接灵坞，无需配对"],
    asset: {
      name: `lingwu-plugin-vetta-${version}.vettapkg`,
      url: `https://example.com/lingwu-plugin-vetta-${version}.vettapkg`,
      size: PKG.byteLength,
      sha256: SHA,
    },
  };
}

function fetchFixture(body, pkg = PKG) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("latest.json")) {
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response(pkg, { status: 200 });
  };
  return { fetchImpl, calls };
}

test("parsePluginRelease：schema/id/version/asset 校验", () => {
  assert.equal(parsePluginRelease(manifest()).version, "0.1.0");
  assert.throws(() => parsePluginRelease({ ...manifest(), schema: "x" }), /schema/);
  assert.throws(() => parsePluginRelease({ ...manifest(), id: "other" }), /id/);
  assert.throws(() => parsePluginRelease({ ...manifest(), asset: { ...manifest().asset, url: "http://x" } }), /HTTPS/);
  assert.throws(() => parsePluginRelease({ ...manifest(), asset: { ...manifest().asset, sha256: "x" } }), /sha256/);
});

test("check + download：校验 size/sha256 并落盘；状态不臆测未连接版本", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-plugin-"));
  try {
    const { fetchImpl, calls } = fetchFixture(manifest());
    const svc = new PluginVettaService({ fetchImpl, downloadDir: dir, now: () => 123 });
    const before = svc.status({ connected: false });
    assert.equal(before.connected, false);
    assert.equal(before.installedVersion, undefined);
    assert.equal(before.updateAvailable, false);

    await svc.check();
    let st = svc.status({ connected: false, latestVersion: undefined });
    assert.equal(st.latestVersion, "0.1.0");
    assert.equal(st.updateAvailable, false);
    assert.equal(st.checkedAt, 123);

    await svc.download();
    st = svc.status({ connected: false });
    assert.ok(st.downloadedPath);
    assert.deepEqual(new Uint8Array(await readFile(st.downloadedPath)), PKG);
    assert.ok(calls.some((u) => u.endsWith("latest.json")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("已连接旧版本 → updateAvailable；同版本不提示", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-plugin-"));
  try {
    const { fetchImpl } = fetchFixture(manifest("0.2.0"));
    const svc = new PluginVettaService({ fetchImpl, downloadDir: dir });
    await svc.check();
    assert.equal(svc.status({ connected: true, installedVersion: "0.1.0" }).updateAvailable, true);
    assert.equal(svc.status({ connected: true, installedVersion: "0.2.0" }).updateAvailable, false);
    assert.equal(svc.status({ connected: false, installedVersion: "0.1.0" }).installedVersion, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sha256 不匹配时拒绝下载并记录错误", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-plugin-"));
  try {
    const bad = new Uint8Array(PKG.byteLength).fill(7);
    const { fetchImpl } = fetchFixture(manifest(), bad);
    const svc = new PluginVettaService({ fetchImpl, downloadDir: dir });
    await svc.check();
    await svc.download();
    const st = svc.status({ connected: false });
    assert.equal(st.downloadedPath, undefined);
    assert.match(st.error, /sha256/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
