import assert from "node:assert/strict";
import { test } from "node:test";

import { AppUpdateService } from "../dist/main/app-update.js";

function fakeUpdater() {
  const listeners = new Map();
  return {
    autoDownload: true,
    allowPrerelease: true,
    autoInstallOnAppQuit: true,
    checks: 0,
    mode: "available",
    installArgs: null,
    on(event, cb) {
      listeners.set(event, [...(listeners.get(event) ?? []), cb]);
    },
    emit(event, ...args) {
      for (const cb of listeners.get(event) ?? []) cb(...args);
    },
    async checkForUpdates() {
      this.checks += 1;
      this.emit("checking-for-update");
      if (this.mode === "not-available") {
        this.emit("update-not-available");
      } else {
        this.emit("update-available", { version: "0.2.0" });
      }
    },
    async downloadUpdate() {
      this.emit("download-progress", { percent: 42 });
      this.emit("update-downloaded", { version: "0.2.0" });
    },
    quitAndInstall(silent, force) {
      this.installArgs = [silent, force];
    },
  };
}

function makeService(over = {}) {
  const updater = fakeUpdater();
  const seen = [];
  let noted = 0;
  let flushed = 0;
  const svc = new AppUpdateService({
    updater,
    currentVersion: "0.1.0",
    releaseUrl: "https://github.com/Bsheepcoder/lingwu/releases/latest",
    canRun: true,
    canInstall: true,
    autoCheckEnabled: () => true,
    onChange: (s) => seen.push(s),
    notify: () => {
      noted += 1;
    },
    onBeforeInstall: async () => {
      flushed += 1;
    },
    ...over,
  });
  return {
    svc,
    updater,
    seen,
    get noted() {
      return noted;
    },
    get flushed() {
      return flushed;
    },
  };
}

test("构造时强制关闭自动下载/预发布/退出自动安装", () => {
  const { updater } = makeService();
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
});

test("检查 → available；下载 → downloading(progress) → ready；安装调用 quitAndInstall", async () => {
  const m = makeService();
  await m.svc.check();
  assert.equal(m.svc.status().phase, "available");
  assert.equal(m.svc.status().latestVersion, "0.2.0");
  assert.equal(m.noted, 1);

  await m.svc.download();
  assert.equal(m.svc.status().phase, "ready");
  assert.equal(m.svc.status().progress, 100);

  const ok = await m.svc.install();
  assert.equal(ok, true);
  assert.deepEqual(m.updater.installArgs, [false, true]);
  assert.equal(m.flushed, 1);
});

test("错误事件 → phase=error，带原因", async () => {
  const { svc, updater } = makeService();
  await svc.check();
  updater.emit("error", new Error("boom"));
  assert.equal(svc.status().phase, "error");
  assert.match(svc.status().error ?? "", /boom/);
});

test("canInstall=false（mac 未签名）：检查可用但 install 不触发", async () => {
  const { svc, updater } = makeService({ canInstall: false });
  await svc.check();
  assert.equal(svc.status().phase, "available");
  assert.equal(svc.status().canInstall, false);
  const ok = await svc.install();
  assert.equal(ok, false);
  assert.equal(updater.installArgs, null);
});

test("canRun=false（dev 态）：check 不调用 updater", async () => {
  const { svc, updater } = makeService({ canRun: false });
  await svc.check();
  assert.equal(updater.checks, 0);
  assert.equal(svc.status().phase, "idle");
});

test("checkIfStale：节流窗口内不重复查，过期后补查 not-available", async () => {
  let now = 10_000;
  const { svc, updater } = makeService({
    staleAfterMs: 1_000,
    now: () => now,
  });
  updater.mode = "not-available";

  await svc.check();
  assert.equal(updater.checks, 1);
  assert.equal(svc.status().phase, "not-available");

  now += 500;
  await svc.checkIfStale();
  assert.equal(updater.checks, 1, "节流窗口内不应重复检查");

  now += 501;
  await svc.checkIfStale();
  assert.equal(updater.checks, 2, "过期后聚焦应重新检查");
});

test("checkIfStale：不覆盖可下载或等待安装的更新状态", async () => {
  let now = 10_000;
  const { svc, updater } = makeService({
    staleAfterMs: 1_000,
    now: () => now,
  });

  await svc.check();
  assert.equal(svc.status().phase, "available");
  now += 10_000;
  await svc.checkIfStale();
  assert.equal(updater.checks, 1, "available 时不应重新检查");

  await svc.download();
  assert.equal(svc.status().phase, "ready");
  now += 10_000;
  await svc.checkIfStale();
  assert.equal(updater.checks, 1, "ready 时不应重新检查");
});

test("自动检查关闭时不排期；打开后才检查", async () => {
  let enabled = false;
  const { svc, updater } = makeService({
    autoCheckEnabled: () => enabled,
    startupDelayMs: 10,
    periodicMs: 1e9,
  });
  svc.syncSchedule();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(updater.checks, 0, "关闭时不应检查");
  enabled = true;
  svc.syncSchedule();
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(updater.checks >= 1, "打开后应检查一次");
  svc.stop();
});

test("canInstall=false：直接下载安装包，不调用 updater.downloadUpdate，ready 后可打开", async () => {
  const { svc, updater } = makeService({ canInstall: false, directDownloader: undefined });
  await svc.check();
  assert.equal(svc.status().phase, "available");

  let progressSeen = [];
  let opened = null;
  let downloaded = null;
  const svc2 = new AppUpdateService({
    updater,
    currentVersion: "0.1.0",
    releaseUrl: "https://github.com/Bsheepcoder/lingwu/releases/latest",
    canRun: true,
    canInstall: false,
    autoCheckEnabled: () => true,
    directDownloader: async (version, onProgress) => {
      assert.equal(version, "0.2.0");
      onProgress(50);
      onProgress(100);
      return "/tmp/Lingwu-0.2.0-mac-arm64.dmg";
    },
    openDownloaded: async (file) => {
      opened = file;
    },
    onDirectDownloaded: (file) => {
      downloaded = file;
    },
  });
  await svc2.check();
  const status = await svc2.download();
  assert.equal(status.phase, "ready");
  assert.equal(status.progress, 100);
  assert.equal(status.downloadedPath, "/tmp/Lingwu-0.2.0-mac-arm64.dmg");
  assert.equal(downloaded, "/tmp/Lingwu-0.2.0-mac-arm64.dmg");

  const ok = await svc2.install();
  assert.equal(ok, true);
  assert.equal(opened, "/tmp/Lingwu-0.2.0-mac-arm64.dmg");
  assert.equal(updater.installArgs, null);
});
