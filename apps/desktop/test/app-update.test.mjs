import assert from "node:assert/strict";
import { test } from "node:test";

import { AppUpdateService } from "../dist/main/app-update.js";

const RELEASE_URL = "https://github.com/Bsheepcoder/lingwu/releases/latest";

function fakeUpdater() {
  const listeners = new Map();
  return {
    autoDownload: true,
    allowPrerelease: true,
    autoInstallOnAppQuit: true,
    disableDifferentialDownload: false,
    checks: 0,
    downloads: 0,
    installCalls: 0,
    mode: "available",
    installArgs: null,
    installError: null,
    installDispatchError: null,
    downloadImpl: null,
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
      } else if (this.mode === "error") {
        throw new Error("check boom");
      } else {
        this.emit("update-available", { version: "0.2.0" });
      }
    },
    async downloadUpdate() {
      this.downloads += 1;
      if (this.downloadImpl) return this.downloadImpl(this);
      this.emit("download-progress", { percent: 42 });
      this.emit("update-downloaded", { version: "0.2.0" });
    },
    quitAndInstall(silent, force) {
      this.installCalls += 1;
      this.installArgs = [silent, force];
      if (this.installError) throw this.installError;
      if (this.installDispatchError) this.emit("error", this.installDispatchError);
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
    releaseUrl: RELEASE_URL,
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

test("构造时强制关闭自动下载、预发布、退出自动安装与差分下载", () => {
  const { updater } = makeService();
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.disableDifferentialDownload, true);
});

test("检查 → available；下载 → ready；安装走静默强制重启", async () => {
  const m = makeService();
  await m.svc.check();
  assert.equal(m.svc.status().phase, "available");
  assert.equal(m.svc.status().latestVersion, "0.2.0");
  assert.equal(m.noted, 1);

  await m.svc.download();
  assert.equal(m.svc.status().phase, "ready");
  assert.equal(m.svc.status().progress, 100);
  assert.equal(m.noted, 2, "下载完成后应提示用户点击重启安装");

  const ok = await m.svc.install();
  assert.equal(ok, true);
  assert.equal(m.svc.status().phase, "installing");
  assert.deepEqual(m.updater.installArgs, [true, true]);
  assert.equal(m.updater.installCalls, 1);
  assert.equal(m.flushed, 1);
});

test("更新说明随 available 进入状态，并在下载完成事件缺少说明时继续保留", async () => {
  const m = makeService();
  const notes = "## v0.2.0\n\n- 新增更新确认弹窗\n- 修复主动上报插件安装方式";
  m.updater.checkForUpdates = async function checkWithNotes() {
    this.checks += 1;
    this.emit("checking-for-update");
    this.emit("update-available", {
      version: "0.2.0",
      releaseName: "灵坞 v0.2.0",
      releaseNotes: notes,
      releaseDate: new Date("2026-12-15T00:00:00.000Z"),
    });
  };
  await m.svc.check();
  let status = m.svc.status();
  assert.equal(status.releaseName, "灵坞 v0.2.0");
  assert.equal(status.releaseNotes, notes);
  assert.equal(status.releaseDate, "2026-12-15T00:00:00.000Z");

  await m.svc.download();
  status = m.svc.status();
  assert.equal(status.phase, "ready");
  assert.equal(status.releaseName, "灵坞 v0.2.0");
  assert.equal(status.releaseNotes, notes);
  assert.equal(status.releaseDate, "2026-12-15T00:00:00.000Z");
});

test("多版本 releaseNotes 数组合并为可读更新说明", async () => {
  const m = makeService();
  m.updater.checkForUpdates = async function checkWithArrayNotes() {
    this.checks += 1;
    this.emit("checking-for-update");
    this.emit("update-available", {
      version: "0.2.0",
      releaseNotes: [
        { version: "0.2.0", note: "- 新增更新详情" },
        { version: "0.1.9", note: "- 修复同步状态" },
      ],
    });
  };
  await m.svc.check();
  const notes = m.svc.status().releaseNotes ?? "";
  assert.match(notes, /## v0\.2\.0\n- 新增更新详情/);
  assert.match(notes, /## v0\.1\.9\n- 修复同步状态/);
});

test("重新检查时清空上一次版本的更新说明，避免错误或最新状态展示旧内容", async () => {
  const m = makeService();
  m.updater.checkForUpdates = async function checkWithNotes() {
    this.checks += 1;
    this.emit("checking-for-update");
    this.emit("update-available", {
      version: "0.2.0",
      releaseName: "旧版本标题",
      releaseNotes: "旧版本说明",
      releaseDate: "2026-12-14T00:00:00.000Z",
    });
  };
  await m.svc.check();
  m.updater.downloadImpl = async function emitError() {
    this.emit("error", new Error("download failed"));
  };
  await m.svc.download();
  m.updater.checkForUpdates = async function checkLatest() {
    this.checks += 1;
    this.emit("checking-for-update");
    this.emit("update-not-available");
  };
  await m.svc.check();
  const status = m.svc.status();
  assert.equal(status.phase, "not-available");
  assert.equal(status.releaseName, undefined);
  assert.equal(status.releaseNotes, undefined);
  assert.equal(status.releaseDate, undefined);
});

test("检查失败进入 error，重试时允许再次检查", async () => {
  const m = makeService();
  m.updater.mode = "error";
  await m.svc.check();
  assert.equal(m.svc.status().phase, "error");
  assert.match(m.svc.status().error ?? "", /check boom/);

  m.updater.mode = "available";
  await m.svc.check();
  assert.equal(m.svc.status().phase, "available");
  assert.equal(m.updater.checks, 2);
});

test("检查已收到更新后迟到的 Promise reject 不得覆盖 available", async () => {
  const m = makeService();
  m.updater.checkForUpdates = async function emitThenReject() {
    this.checks += 1;
    this.emit("checking-for-update");
    this.emit("update-available", { version: "0.2.0" });
    throw new Error("late check rejection");
  };

  const status = await m.svc.check();
  assert.equal(status.phase, "available");
  assert.equal(status.error, undefined);
});

test("通知回调抛错不影响检查与下载完成状态", async () => {
  const m = makeService({
    notify: () => {
      throw new Error("notification failed");
    },
  });
  await m.svc.check();
  assert.equal(m.svc.status().phase, "available");
  await m.svc.download();
  assert.equal(m.svc.status().phase, "ready");
  assert.equal(m.svc.status().progress, 100);
});

test("下载失败进入 error 并保留原因，之后仍可重试检查", async () => {
  const m = makeService();
  await m.svc.check();
  m.updater.downloadImpl = async function emitError() {
    this.emit("error", new Error("network reset"));
  };
  const status = await m.svc.download();
  assert.equal(status.phase, "error");
  assert.match(status.error ?? "", /network reset/);
  assert.equal(m.updater.downloads, 1);

  m.updater.mode = "not-available";
  await m.svc.check();
  assert.equal(m.svc.status().phase, "not-available");
});

test("canInstall=false（mac 未签名）：检查可用但未下载时 install 不触发", async () => {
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

test("定时检查不会把已下载为 ready 的更新冲回 available", async () => {
  const { svc, updater } = makeService({
    startupDelayMs: 10,
    periodicMs: 1e9,
  });
  await svc.check();
  await svc.download();
  assert.equal(svc.status().phase, "ready");
  assert.equal(updater.checks, 1);

  svc.syncSchedule();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(svc.status().phase, "ready");
  assert.equal(updater.checks, 1, "ready 时定时器不得再次检查并覆盖状态");
  svc.stop();
});

test("check 不得覆盖 available、downloading 或 ready", async () => {
  const m = makeService();
  await m.svc.check();
  assert.equal(m.svc.status().phase, "available");
  await m.svc.check();
  assert.equal(m.updater.checks, 1, "available 时不应重新检查");

  let releaseDownload;
  m.updater.downloadImpl = () =>
    new Promise((resolve) => {
      releaseDownload = resolve;
    });
  const downloading = m.svc.download();
  assert.equal(m.svc.status().phase, "downloading");
  await m.svc.check();
  assert.equal(m.updater.checks, 1, "downloading 时不应重新检查");

  m.updater.emit("update-downloaded", { version: "0.2.0" });
  releaseDownload();
  await downloading;
  assert.equal(m.svc.status().phase, "ready");
  await m.svc.check();
  assert.equal(m.updater.checks, 1, "ready 时不应重新检查");
});

test("ready 后迟到事件不得回退阶段，也不得重复提示或再次下载", async () => {
  const m = makeService();
  await m.svc.check();
  await m.svc.download();
  assert.equal(m.svc.status().phase, "ready");
  assert.equal(m.noted, 2);

  m.updater.emit("download-progress", { percent: 100 });
  m.updater.emit("download-progress", { percent: 10 });
  m.updater.emit("checking-for-update");
  m.updater.emit("update-available", { version: "9.9.9" });
  m.updater.emit("update-not-available");
  m.updater.emit("error", new Error("stale error"));
  m.updater.emit("update-downloaded", { version: "9.9.9" });

  const status = m.svc.status();
  assert.equal(status.phase, "ready");
  assert.equal(status.progress, 100);
  assert.equal(status.latestVersion, "0.2.0");
  assert.equal(status.error, undefined);
  assert.equal(m.noted, 2, "重复的下载完成事件不应再次提示");

  await m.svc.check();
  await m.svc.download();
  assert.equal(m.updater.checks, 1);
  assert.equal(m.updater.downloads, 1);
  assert.equal(m.svc.status().phase, "ready");
});

test("下载进度只升不降且停在 99%，完成后才到 ready 100%", async () => {
  const m = makeService();
  await m.svc.check();
  const before = m.seen.length;
  m.updater.downloadImpl = async function emitProgress() {
    for (const percent of [40, 10, 100, -5, 150, "bad"]) {
      this.emit("download-progress", { percent });
    }
    this.emit("update-downloaded", { version: "0.2.0" });
  };

  await m.svc.download();
  const states = m.seen.slice(before);
  const downloading = states.filter((s) => s.phase === "downloading");
  const progress = downloading.map((s) => s.progress);
  assert.deepEqual(progress, [0, 40, 40, 99, 99, 99]);
  assert.ok(progress.every((p) => typeof p === "number" && p < 100));
  assert.equal(states.at(-1)?.phase, "ready");
  assert.equal(states.at(-1)?.progress, 100);
});

test("downloadUpdate 返回但未收到 update-downloaded 时进入 error 而非卡死", async () => {
  const m = makeService();
  await m.svc.check();
  m.updater.downloadImpl = async function emitHalfway() {
    this.emit("download-progress", { percent: 30 });
  };

  const status = await m.svc.download();
  assert.equal(status.phase, "error");
  assert.match(status.error ?? "", /未收到可安装更新/);
  assert.equal(status.progress, 30);
});

test("已收到 update-downloaded 后 downloadUpdate 再 reject，不得丢失 ready", async () => {
  const m = makeService();
  await m.svc.check();
  m.updater.downloadImpl = async function finishThenReject() {
    this.emit("download-progress", { percent: 100 });
    this.emit("update-downloaded", { version: "0.2.0" });
    throw new Error("late reject");
  };

  const status = await m.svc.download();
  assert.equal(status.phase, "ready");
  assert.equal(status.progress, 100);
  assert.equal(status.error, undefined);
});

test("下载进行中重复调用 download 只启动一次", async () => {
  const m = makeService();
  await m.svc.check();
  let releaseDownload;
  m.updater.downloadImpl = () =>
    new Promise((resolve) => {
      releaseDownload = resolve;
    });

  const first = m.svc.download();
  const second = await m.svc.download();
  assert.equal(second.phase, "downloading");
  assert.equal(m.updater.downloads, 1);

  m.updater.emit("update-downloaded", { version: "0.2.0" });
  releaseDownload();
  await first;
  assert.equal(m.svc.status().phase, "ready");
});

test("下载已进入 error 后迟到的 Promise reject 不重复写入错误", async () => {
  const m = makeService();
  await m.svc.check();
  m.updater.downloadImpl = async function emitErrorThenReject() {
    this.emit("error", new Error("first failure"));
    throw new Error("late rejection");
  };
  const before = m.seen.length;
  const status = await m.svc.download();
  const transitions = m.seen.slice(before).filter((s) => s.phase === "error");
  assert.equal(status.phase, "error");
  assert.match(status.error ?? "", /first failure/);
  assert.equal(transitions.length, 1);
});

test("install 在收尾前锁定 installing，并发双击只触发一次安装", async () => {
  const updater = fakeUpdater();
  let markFlushStarted;
  let releaseFlush;
  let flushes = 0;
  const flushStarted = new Promise((resolve) => {
    markFlushStarted = resolve;
  });
  const svc = new AppUpdateService({
    updater,
    currentVersion: "0.1.0",
    releaseUrl: RELEASE_URL,
    canRun: true,
    canInstall: true,
    autoCheckEnabled: () => true,
    onBeforeInstall: () => {
      flushes += 1;
      markFlushStarted();
      return new Promise((resolve) => {
        releaseFlush = resolve;
      });
    },
  });
  await svc.check();
  await svc.download();

  const first = svc.install();
  await flushStarted;
  assert.equal(svc.status().phase, "installing");
  assert.equal(updater.installCalls, 0, "收尾完成前不应启动安装器");

  assert.equal(await svc.install(), false);
  assert.equal(updater.installCalls, 0);

  releaseFlush();
  assert.equal(await first, true);
  assert.equal(flushes, 1);
  assert.equal(updater.installCalls, 1);
  assert.deepEqual(updater.installArgs, [true, true]);

  updater.emit("download-progress", { percent: 10 });
  updater.emit("checking-for-update");
  updater.emit("update-available", { version: "9.9.9" });
  updater.emit("update-not-available");
  assert.equal(svc.status().phase, "installing");
  assert.equal(svc.status().error, undefined);
});

test("收尾期间收到 error 后不得继续启动安装器", async () => {
  const updater = fakeUpdater();
  let rejectFlush;
  let markFlushStarted;
  const flushStarted = new Promise((resolve) => {
    markFlushStarted = resolve;
  });
  const svc = new AppUpdateService({
    updater,
    currentVersion: "0.1.0",
    releaseUrl: RELEASE_URL,
    canRun: true,
    canInstall: true,
    autoCheckEnabled: () => true,
    onBeforeInstall: () => {
      markFlushStarted();
      return new Promise((_, reject) => {
        rejectFlush = reject;
      });
    },
  });
  await svc.check();
  await svc.download();

  const installing = svc.install();
  await flushStarted;
  updater.emit("error", new Error("flush interrupted"));
  rejectFlush(new Error("flush rejected"));

  assert.equal(await installing, false);
  assert.equal(updater.installCalls, 0, "状态已经是 error 时不能继续启动安装器");
  assert.equal(svc.status().phase, "error");
  assert.match(svc.status().error ?? "", /flush interrupted/);
});

test("安装器异步报错时从 installing 返回 error，可重新尝试", async () => {
  const m = makeService();
  await m.svc.check();
  await m.svc.download();
  assert.equal(await m.svc.install(), true);
  assert.equal(m.svc.status().phase, "installing");

  m.updater.emit("error", new Error("installer spawn failed"));
  assert.equal(m.svc.status().phase, "error");
  assert.match(m.svc.status().error ?? "", /installer spawn failed/);

  m.updater.mode = "available";
  await m.svc.check();
  assert.equal(m.svc.status().phase, "available");
});

test("quitAndInstall 同步抛错时从 installing 返回 error 并允许重试", async () => {
  const m = makeService();
  await m.svc.check();
  await m.svc.download();
  m.updater.installError = new Error("cannot spawn installer");

  const ok = await m.svc.install();
  assert.equal(ok, false);
  assert.equal(m.svc.status().phase, "error");
  assert.match(m.svc.status().error ?? "", /cannot spawn installer/);
  assert.equal(m.updater.installCalls, 1);
  assert.equal(m.flushed, 1);

  m.updater.installError = null;
  m.updater.mode = "available";
  await m.svc.check();
  assert.equal(m.svc.status().phase, "available");
});

test("quitAndInstall 内部同步 dispatchError 时返回失败并解除安装态", async () => {
  const m = makeService();
  await m.svc.check();
  await m.svc.download();
  m.updater.installDispatchError = new Error("No update filepath provided");

  const ok = await m.svc.install();
  assert.equal(ok, false);
  assert.equal(m.svc.status().phase, "error");
  assert.match(m.svc.status().error ?? "", /No update filepath provided/);
  assert.equal(m.updater.installCalls, 1);

  m.updater.installDispatchError = null;
  m.updater.mode = "available";
  await m.svc.check();
  assert.equal(m.svc.status().phase, "available");
});

test("canInstall=false：直接下载安装包，进度停在 99%，ready 后可打开", async () => {
  const updater = fakeUpdater();
  let opened = null;
  let downloaded = null;
  const progressSeen = [];
  const svc = new AppUpdateService({
    updater,
    currentVersion: "0.1.0",
    releaseUrl: RELEASE_URL,
    canRun: true,
    canInstall: false,
    autoCheckEnabled: () => true,
    onChange: (s) => {
      if (s.phase === "downloading" || s.phase === "ready") {
        progressSeen.push({ phase: s.phase, progress: s.progress });
      }
    },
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
  await svc.check();
  const status = await svc.download();
  assert.equal(status.phase, "ready");
  assert.equal(status.progress, 100);
  assert.equal(status.downloadedPath, "/tmp/Lingwu-0.2.0-mac-arm64.dmg");
  assert.equal(downloaded, "/tmp/Lingwu-0.2.0-mac-arm64.dmg");
  assert.deepEqual(
    progressSeen.filter((s) => s.phase === "downloading").map((s) => s.progress),
    [0, 50, 99],
  );
  assert.deepEqual(
    progressSeen.filter((s) => s.phase === "ready").map((s) => s.progress),
    [100],
  );

  const ok = await svc.install();
  assert.equal(ok, true);
  assert.equal(opened, "/tmp/Lingwu-0.2.0-mac-arm64.dmg");
  assert.equal(updater.installArgs, null);
});
