import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  PluginVettaService,
  parsePluginRelease,
  removeLegacyPluginDownloads,
} from "../dist/main/agents/plugin-vetta.js";
import { createOpenVettaPlugin } from "../dist/main/agents/plugins/open-vetta.js";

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
      size: 128,
      sha256: "a".repeat(64),
    },
  };
}

test("parsePluginRelease：schema/id/version/asset 校验", () => {
  assert.equal(parsePluginRelease(manifest()).version, "0.1.0");
  assert.throws(() => parsePluginRelease({ ...manifest(), schema: "x" }), /schema/);
  assert.throws(() => parsePluginRelease({ ...manifest(), id: "other" }), /id/);
  assert.throws(
    () => parsePluginRelease({ ...manifest(), asset: { ...manifest().asset, url: "http://x" } }),
    /HTTPS/,
  );
  assert.throws(
    () => parsePluginRelease({ ...manifest(), asset: { ...manifest().asset, sha256: "x" } }),
    /sha256/,
  );
});

test("check：只拉取发布清单，不下载安装包，并如实比较握手版本", async () => {
  const calls = [];
  const svc = new PluginVettaService({
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify(manifest("0.2.0")), { status: 200 });
    },
    now: () => 123,
  });
  const before = svc.status({ connected: false });
  assert.equal(before.connected, false);
  assert.equal(before.installedVersion, undefined);
  assert.equal(before.updateAvailable, false);

  await svc.check();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].endsWith("latest.json"));

  const connected = svc.status({ connected: true, installedVersion: "0.1.0", boundPort: 18731 });
  assert.equal(connected.latestVersion, "0.2.0");
  assert.equal(connected.installedVersion, "0.1.0");
  assert.equal(connected.updateAvailable, true);
  assert.equal(connected.checkedAt, 123);
  assert.deepEqual(connected.notes, ["自动连接灵坞，无需配对"]);

  const same = svc.status({ connected: true, installedVersion: "0.2.0" });
  assert.equal(same.updateAvailable, false);
  const offline = svc.status({ connected: false, installedVersion: "0.1.0" });
  assert.equal(offline.installedVersion, undefined);
});

test("首选 Release 清单失败时回退 raw main", async () => {
  const calls = [];
  const svc = new PluginVettaService({
    manifestUrl: "https://example.com/primary/latest.json",
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).includes("primary")) return new Response("missing", { status: 404 });
      return new Response(JSON.stringify(manifest("0.3.0")), { status: 200 });
    },
  });
  await svc.check();
  assert.equal(calls.length, 2);
  assert.match(calls[1], /raw\.githubusercontent\.com\/Bsheepcoder\/lingwu-plugin-vetta/);
  assert.equal(svc.status({ connected: false }).latestVersion, "0.3.0");
  assert.equal(svc.status({ connected: false }).error, undefined);
});

test("检查失败记录错误，不伪造最新版本", async () => {
  const svc = new PluginVettaService({
    fetchImpl: async () => new Response("down", { status: 503 }),
    now: () => 456,
  });
  await svc.check();
  const status = svc.status({ connected: false });
  assert.equal(status.latestVersion, undefined);
  assert.equal(status.checkedAt, 456);
  assert.match(status.error ?? "", /检查插件更新失败/);
});

test("上报插件服务不再暴露下载、落盘与目录接口", () => {
  const svc = new PluginVettaService({ fetchImpl: async () => new Response("{}") });
  assert.equal(typeof svc.download, "undefined");
  assert.equal(typeof svc.removeDownload, "undefined");
  assert.equal(typeof svc.folder, "undefined");
});

test("没有发布检查服务时也以真实握手判断安装与连接", async () => {
  const plugin = createOpenVettaPlugin({
    handshake: () => ({
      connected: true,
      installedVersion: "0.4.0",
      boundPort: 18732,
    }),
  });
  const inspected = await plugin.inspect({ available: true, running: true });
  assert.equal(inspected.installed, true);
  assert.equal(inspected.connected, true);
  assert.equal(inspected.version, "0.4.0");
  assert.match(inspected.status, /端口 18732/);
  assert.match(inspected.status, /插件 v0\.4\.0/);
});

test("升级后清理旧版下载目录，但不碰同级的其他插件文件", async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), "lingwu-userdata-"));
  const legacy = path.join(userData, "plugin-downloads", "open-vetta");
  const sibling = path.join(userData, "plugin-downloads", "other");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "old.vettapkg"), "legacy");
  await mkdir(sibling, { recursive: true });
  await writeFile(path.join(sibling, "keep.txt"), "keep");

  await removeLegacyPluginDownloads(userData);

  await assert.rejects(access(legacy));
  assert.equal(await readFile(path.join(sibling, "keep.txt"), "utf8"), "keep");
});
