import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { downloadDirectUpdate, pickReleaseAsset } from "../dist/main/app-update-direct.js";

const ASSETS = [
  { name: "Lingwu-0.2.8-win-x64.exe", browser_download_url: "https://example.com/win.exe", size: 100 },
  { name: "Lingwu-0.2.8-mac-arm64.dmg", browser_download_url: "https://example.com/arm64.dmg", size: 100 },
  { name: "Lingwu-0.2.8-mac-x64.dmg", browser_download_url: "https://example.com/x64.dmg", size: 100 },
  { name: "latest-mac.yml", browser_download_url: "https://example.com/latest-mac.yml", size: 10 },
];

test("按平台与架构挑安装包", () => {
  assert.equal(pickReleaseAsset(ASSETS, "darwin", "arm64").name, "Lingwu-0.2.8-mac-arm64.dmg");
  assert.equal(pickReleaseAsset(ASSETS, "darwin", "x64").name, "Lingwu-0.2.8-mac-x64.dmg");
  assert.equal(pickReleaseAsset(ASSETS, "win32", "x64").name, "Lingwu-0.2.8-win-x64.exe");
  assert.equal(pickReleaseAsset(ASSETS, "linux", "x64"), undefined);
});

test("直接下载：写入目标目录、报告进度并返回路径", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("api.github.com")) {
      return new Response(JSON.stringify({ assets: ASSETS }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.byteLength) } });
  };
  const progress = [];
  const file = await downloadDirectUpdate({
    repo: "Bsheepcoder/lingwu",
    version: "0.2.8",
    platform: "darwin",
    arch: "arm64",
    dir,
    fetchImpl,
    onProgress: (p) => progress.push(p),
  });
  assert.equal(path.basename(file), "Lingwu-0.2.8-mac-arm64.dmg");
  assert.deepEqual(new Uint8Array(await readFile(file)), bytes);
  assert.equal(progress.at(-1), 100);
  assert.ok(calls.some((u) => u.includes("/releases/tags/v0.2.8")));
  assert.ok(calls.some((u) => u.endsWith("arm64.dmg")));
});

test("下载不完整时拒绝并清理临时文件", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  const fetchImpl = async (url) => {
    if (String(url).includes("api.github.com")) {
      return new Response(JSON.stringify({ assets: ASSETS }), { status: 200 });
    }
    return new Response(new Uint8Array([1, 2]), { status: 200, headers: { "content-length": "100" } });
  };
  await assert.rejects(
    downloadDirectUpdate({ repo: "x/y", version: "0.2.8", platform: "darwin", arch: "arm64", dir, fetchImpl }),
    /下载不完整/,
  );
});
