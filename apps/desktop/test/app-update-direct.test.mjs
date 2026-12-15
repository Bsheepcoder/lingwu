import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { downloadDirectUpdate, pickReleaseAsset } from "../dist/main/app-update-direct.js";

const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const sha256 = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

const ASSETS = [
  {
    name: "Lingwu-0.2.8-win-x64.exe",
    browser_download_url: "https://example.com/win.exe",
    size: bytes.byteLength,
    digest: sha256(bytes),
  },
  {
    name: "Lingwu-0.2.8-mac-arm64.dmg",
    browser_download_url: "https://example.com/arm64.dmg",
    size: bytes.byteLength,
    digest: sha256(bytes),
  },
  {
    name: "Lingwu-0.2.8-mac-x64.dmg",
    browser_download_url: "https://example.com/x64.dmg",
    size: bytes.byteLength,
    digest: sha256(bytes),
  },
  { name: "latest-mac.yml", browser_download_url: "https://example.com/latest-mac.yml", size: 10 },
];

test("按平台与架构挑安装包，不跨架构兜底", () => {
  assert.equal(pickReleaseAsset(ASSETS, "darwin", "arm64").name, "Lingwu-0.2.8-mac-arm64.dmg");
  assert.equal(pickReleaseAsset(ASSETS, "darwin", "x64").name, "Lingwu-0.2.8-mac-x64.dmg");
  assert.equal(pickReleaseAsset(ASSETS, "win32", "x64").name, "Lingwu-0.2.8-win-x64.exe");
  assert.equal(pickReleaseAsset(ASSETS, "darwin", "ia32"), undefined);
  assert.equal(pickReleaseAsset(ASSETS, "win32", "arm64"), undefined);
  assert.equal(pickReleaseAsset(ASSETS, "linux", "x64"), undefined);
});

test("直接下载：写入目标目录、报告进度并返回路径", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("api.github.com")) {
      return new Response(JSON.stringify({ assets: ASSETS }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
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

test("直接下载：非流式响应也校验摘要", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  const fetchImpl = async (url) => {
    if (String(url).includes("api.github.com")) {
      return new Response(JSON.stringify({ assets: ASSETS }), { status: 200 });
    }
    const response = new Response(bytes, {
      status: 200,
      headers: { "content-length": String(bytes.byteLength) },
    });
    Object.defineProperty(response, "body", { value: null });
    return response;
  };
  const file = await downloadDirectUpdate({
    repo: "x/y",
    version: "0.2.8",
    platform: "darwin",
    arch: "arm64",
    dir,
    fetchImpl,
  });
  assert.deepEqual(new Uint8Array(await readFile(file)), bytes);
});

test("摘要不匹配时拒绝下载并清理临时文件", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  const assets = [{ ...ASSETS[1], digest: `sha256:${"0".repeat(64)}` }];
  const fetchImpl = async (url) => {
    if (String(url).includes("api.github.com")) {
      return new Response(JSON.stringify({ assets }), { status: 200 });
    }
    return new Response(bytes, { status: 200 });
  };
  await assert.rejects(
    downloadDirectUpdate({ repo: "x/y", version: "0.2.8", platform: "darwin", arch: "arm64", dir, fetchImpl }),
    /sha256 校验失败/,
  );
  const file = path.join(dir, "Lingwu-0.2.8-mac-arm64.dmg");
  await assert.rejects(access(file));
  await assert.rejects(access(`${file}.download`));
});

test("摘要格式非法时在下载前拒绝", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  const calls = [];
  const assets = [{ ...ASSETS[1], digest: "md5:invalid" }];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ assets }), { status: 200 });
  };
  await assert.rejects(
    downloadDirectUpdate({ repo: "x/y", version: "0.2.8", platform: "darwin", arch: "arm64", dir, fetchImpl }),
    /摘要格式不合法/,
  );
  assert.equal(calls.length, 1);
});

test("拒绝包含目录遍历的安装包文件名", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        assets: [{ ...ASSETS[1], name: "../Lingwu-0.2.8-mac-arm64.dmg" }],
      }),
      { status: 200 },
    );
  await assert.rejects(
    downloadDirectUpdate({ repo: "x/y", version: "0.2.8", platform: "darwin", arch: "arm64", dir, fetchImpl }),
    /文件名不合法/,
  );
});

test("指定版本获取失败时不回退下载最新版本", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return new Response("not found", { status: 404 });
  };
  await assert.rejects(
    downloadDirectUpdate({ repo: "x/y", version: "0.2.8", platform: "darwin", arch: "arm64", dir, fetchImpl }),
    /HTTP 404/,
  );
  assert.deepEqual(calls, ["https://api.github.com/repos/x/y/releases/tags/v0.2.8"]);
});

test("下载不完整时拒绝并清理临时文件", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  let downloads = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes("api.github.com")) {
      return new Response(JSON.stringify({ assets: ASSETS }), { status: 200 });
    }
    downloads += 1;
    return new Response(new Uint8Array([1, 2]), { status: 200, headers: { "content-length": "100" } });
  };
  await assert.rejects(
    downloadDirectUpdate({
      repo: "x/y",
      version: "0.2.8",
      platform: "darwin",
      arch: "arm64",
      dir,
      fetchImpl,
      sleep: async () => {},
    }),
    /下载不完整/,
  );
  assert.equal(downloads, 3);
});

test("直接下载遇到 503 与网络断流会重试，404 不重试", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  let releaseCalls = 0;
  let downloadCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes("api.github.com")) {
      releaseCalls += 1;
      if (releaseCalls === 1) return new Response("busy", { status: 503 });
      return new Response(JSON.stringify({ assets: ASSETS }), { status: 200 });
    }
    downloadCalls += 1;
    if (downloadCalls === 1) throw new TypeError("socket reset");
    return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.byteLength) } });
  };
  const file = await downloadDirectUpdate({
    repo: "x/y",
    version: "0.2.8",
    platform: "darwin",
    arch: "arm64",
    dir,
    fetchImpl,
    sleep: async () => {},
  });
  assert.equal(releaseCalls, 2);
  assert.equal(downloadCalls, 2);
  assert.deepEqual(new Uint8Array(await readFile(file)), bytes);

  let notFoundCalls = 0;
  await assert.rejects(
    downloadDirectUpdate({
      repo: "x/y",
      version: "0.2.8",
      platform: "darwin",
      arch: "arm64",
      dir,
      fetchImpl: async () => {
        notFoundCalls += 1;
        return new Response("not found", { status: 404 });
      },
      sleep: async () => {},
    }),
    /HTTP 404/,
  );
  assert.equal(notFoundCalls, 1);
});

test("本地落盘失败不当成网络错误重试", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-update-"));
  try {
    const dest = path.join(dir, "Lingwu-0.2.8-mac-arm64.dmg");
    await mkdir(dest, { recursive: true });
    let downloads = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("api.github.com")) {
        return new Response(JSON.stringify({ assets: ASSETS }), { status: 200 });
      }
      downloads += 1;
      return new Response(bytes, {
        status: 200,
        headers: { "content-length": String(bytes.byteLength) },
      });
    };
    await assert.rejects(
      downloadDirectUpdate({
        repo: "x/y",
        version: "0.2.8",
        platform: "darwin",
        arch: "arm64",
        dir,
        fetchImpl,
        sleep: async () => {},
      }),
      /保存安装包失败/,
    );
    assert.equal(downloads, 1);
    await assert.rejects(access(`${dest}.download`));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
