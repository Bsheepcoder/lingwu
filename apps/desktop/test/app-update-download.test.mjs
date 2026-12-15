import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AppUpdateService } from "../dist/main/app-update.js";

const require = createRequire(import.meta.url);
const { NsisUpdater } = require("electron-updater/out/NsisUpdater.js");
const updaterRequire = createRequire(require.resolve("electron-updater"));
const { HttpExecutor, configureRequestOptions, configureRequestUrl } = updaterRequire(
  "builder-util-runtime",
);

class NodeHttpExecutor extends HttpExecutor {
  createRequest(options, callback) {
    const transport = options.protocol === "https:" ? require("node:https") : require("node:http");
    return transport.request(options, callback);
  }

  async download(url, destination, options) {
    return await options.cancellationToken.createPromise((resolve, reject, onCancel) => {
      const requestOptions = {
        headers: options.headers || undefined,
        redirect: "manual",
      };
      configureRequestUrl(url, requestOptions);
      configureRequestOptions(requestOptions);
      this.doDownload(
        requestOptions,
        {
          destination,
          options,
          onCancel,
          callback: (error) => {
            if (error == null) resolve(destination);
            else reject(error);
          },
          responseHandler: null,
        },
        0,
      );
    });
  }
}

async function startFeed(version, bytes, corruptChecksum = false) {
  const fileName = `Lingwu-${version}-win-x64.exe`;
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const advertisedSha512 = corruptChecksum ? Buffer.alloc(64).toString("base64") : sha512;
  const requested = [];
  const latest = [
    `version: ${version}`,
    "files:",
    `  - url: ${fileName}`,
    `    sha512: ${advertisedSha512}`,
    `    size: ${bytes.length}`,
    `path: ${fileName}`,
    `sha512: ${advertisedSha512}`,
  ].join("\n");
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requested.push(pathname);
    if (pathname === "/latest.yml" || pathname === "/latest-mac.yml") {
      res.writeHead(200, { "content-type": "text/yaml", "content-length": Buffer.byteLength(latest) });
      res.end(latest);
      return;
    }
    if (pathname === `/${fileName}`) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length });
      res.end(bytes);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}`,
    fileName,
    latest,
    requested,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function makeHarness({ version = "0.3.4", corruptChecksum = false, seedStaleCache = false } = {}) {
  const work = await mkdtemp(path.join(os.tmpdir(), "lingwu-app-update-"));
  const bytes = randomBytes(192 * 1024);
  const feed = await startFeed(version, bytes, corruptChecksum);
  try {
    if (seedStaleCache) {
      const cache = path.join(work, "app-update-test-cache");
      const pending = path.join(cache, "pending");
      await mkdir(pending, { recursive: true });
      await writeFile(path.join(cache, "installer.exe"), Buffer.from("stale-installer"));
      await writeFile(path.join(pending, "current.blockmap"), Buffer.from("stale-blockmap"));
      await writeFile(path.join(pending, `temp-${feed.fileName}`), Buffer.alloc(0));
    }
    const configPath = path.join(work, "app-update.yml");
    await writeFile(
      configPath,
      [
        "provider: generic",
        `url: ${feed.url}`,
        "updaterCacheDirName: app-update-test-cache",
      ].join("\n"),
      "utf8",
    );

    const app = {
      version: "0.3.3",
      name: "LingwuUpdateTest",
      isPackaged: true,
      appUpdateConfigPath: configPath,
      userDataPath: work,
      baseCachePath: work,
      whenReady: async () => {},
      relaunch: () => {},
      quit: () => {},
      onQuit: () => {},
    };
    const updater = new NsisUpdater({ provider: "generic", url: feed.url }, app);
    updater.updateConfigPath = configPath;
    updater.httpExecutor = new NodeHttpExecutor();
    updater.logger = { info() {}, warn() {}, error() {}, debug() {} };

    const seen = [];
    const svc = new AppUpdateService({
      updater,
      currentVersion: "0.3.3",
      releaseUrl: "https://example.invalid/releases/latest",
      canRun: true,
      canInstall: true,
      autoCheckEnabled: () => true,
      onChange: (status) => seen.push(status),
    });
    return { work, feed, updater, svc, bytes, seen };
  } catch (e) {
    await feed.close();
    await rm(work, { recursive: true, force: true });
    throw e;
  }
}

test("真实 NsisUpdater：禁用差分下载时走完整下载并进入 ready，进度不提前到 100", async () => {
  const h = await makeHarness();
  try {
    const checked = await h.svc.check();
    assert.equal(checked.phase, "available", JSON.stringify(checked));
    assert.equal(checked.latestVersion, "0.3.4");

    const downloaded = await h.svc.download();
    assert.equal(downloaded.phase, "ready");
    assert.equal(downloaded.progress, 100);
    assert.equal(h.updater.disableDifferentialDownload, true);

    const progress = h.seen.flatMap((s) => (s.phase === "downloading" ? [s.progress ?? 0] : []));
    assert.ok(progress.length > 0, "应收到下载进度");
    assert.ok(progress.every((p) => p <= 99), `下载阶段不应提前显示 100%：${progress.join(",")}`);
    assert.ok(h.feed.requested.some((url) => /^\/latest(?:-mac)?\.yml$/.test(url)));
    assert.ok(h.feed.requested.includes(`/${h.feed.fileName}`));
    assert.ok(
      h.feed.requested.every((url) => !url.endsWith(".blockmap")),
      `完整下载不应请求 blockmap：${h.feed.requested.join(",")}`,
    );

    const pending = path.join(h.work, "app-update-test-cache", "pending");
    const files = await readdir(pending);
    assert.ok(files.includes(h.feed.fileName), `缺少完整安装包：${files.join(",")}`);
    assert.deepEqual(await readFile(path.join(pending, h.feed.fileName)), h.bytes);
  } finally {
    await h.feed.close();
    await rm(h.work, { recursive: true, force: true });
  }
});

test("真实 NsisUpdater：校验失败进入 error 并清理临时安装包，不会假装 ready", async () => {
  const h = await makeHarness({ corruptChecksum: true });
  try {
    const checked = await h.svc.check();
    assert.equal(checked.phase, "available", JSON.stringify(checked));
    const failed = await h.svc.download();
    assert.equal(failed.phase, "error");
    assert.match(failed.error ?? "", /checksum|sha512|integrity/i);
    assert.equal(h.svc.status().phase, "error");

    const pending = path.join(h.work, "app-update-test-cache", "pending");
    let files = [];
    try {
      files = await readdir(pending);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    assert.ok(
      files.every((name) => !name.endsWith(".exe")),
      `失败后仍残留安装包：${files.join(",")}`,
    );
  } finally {
    await h.feed.close();
    await rm(h.work, { recursive: true, force: true });
  }
});

test("真实 NsisUpdater：故障现场残留旧安装包与 blockmap 时仍完整下载并清理临时文件", async () => {
  const h = await makeHarness({ seedStaleCache: true });
  try {
    const checked = await h.svc.check();
    assert.equal(checked.phase, "available", JSON.stringify(checked));
    const downloaded = await h.svc.download();
    assert.equal(downloaded.phase, "ready", downloaded.error);
    assert.equal(downloaded.progress, 100);
    assert.ok(
      h.feed.requested.every((url) => !url.endsWith(".blockmap")),
      `故障恢复时也不应请求旧 blockmap：${h.feed.requested.join(",")}`,
    );

    const pending = path.join(h.work, "app-update-test-cache", "pending");
    const files = await readdir(pending);
    assert.ok(files.includes(h.feed.fileName), `缺少完整安装包：${files.join(",")}`);
    assert.ok(
      !files.includes(`temp-${h.feed.fileName}`),
      `零字节临时文件未被清理：${files.join(",")}`,
    );
    assert.deepEqual(await readFile(path.join(pending, h.feed.fileName)), h.bytes);
  } finally {
    await h.feed.close();
    await rm(h.work, { recursive: true, force: true });
  }
});

test("真实 NsisUpdater：辅助安装的静默强制重启参数完整", async () => {
  const h = await makeHarness();
  try {
    await h.svc.check();
    await h.svc.download();
    const calls = [];
    h.updater.spawnLog = async (command, args) => {
      calls.push({ command, args });
      return true;
    };
    h.updater.install(true, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args.slice(0, 3), ["--updated", "/S", "--force-run"]);
  } finally {
    await h.feed.close();
    await rm(h.work, { recursive: true, force: true });
  }
});
