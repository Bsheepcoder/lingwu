import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DiagnosticsLog,
  installProcessErrorHandlers,
  redactText,
} from "../dist/main/diagnostics.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-diagnostics-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("诊断文本与结构化字段都会脱敏令牌、Cookie 和用户目录", async () => {
  await withTmp(async (dir) => {
    const home = "C:\\Users\\alice";
    const log = new DiagnosticsLog({
      directory: path.join(dir, "logs"),
      homeDir: home,
      now: () => Date.UTC(2026, 0, 2, 3, 4, 5),
    });
    log.error(
      "sync-failed",
      new Error("Authorization: Bearer abc.def-123 token=plainsecret in C:\\Users\\alice\\repo"),
      {
        token: "ghp_1234567890abcdef",
        nested: {
          cookie: "sid=topsecret",
          note: "github_pat_abcdefghijklmnop",
        },
      },
    );
    await log.flush();
    const text = await readFile(log.activeFile, "utf8");
    assert.ok(!text.includes("alice"));
    assert.ok(!text.includes("abc.def-123"));
    assert.ok(!text.includes("plainsecret"));
    assert.ok(!text.includes("ghp_1234567890abcdef"));
    assert.ok(!text.includes("topsecret"));
    assert.ok(!text.includes("github_pat_abcdefghijklmnop"));
    assert.match(text, /\[redacted\]/);
    assert.match(text, /\[home\]/);
    assert.equal(redactText("Bearer xyz /home/bob/app", "/home/bob"), "Bearer [redacted] [home]/app");
  });
});

test("日志按 JSONL 落盘，内存保留最近事件且可导出诊断包", async () => {
  await withTmp(async (dir) => {
    const directory = path.join(dir, "logs");
    const log = new DiagnosticsLog({
      directory,
      recentLimit: 2,
      now: () => Date.UTC(2026, 0, 2, 3, 4, 5),
    });
    log.info("app-boot", { version: "0.3.7" });
    log.warn("slow-request", { ms: 1200 }, "请求耗时较长");
    log.error("sync-failed", new Error("boom"));
    await log.flush();

    const lines = (await readFile(log.activeFile, "utf8")).trim().split("\n");
    assert.equal(lines.length, 3);
    const first = JSON.parse(lines[0]);
    assert.equal(first.event, "app-boot");
    assert.equal(first.data.version, "0.3.7");
    const last = JSON.parse(lines[2]);
    assert.equal(last.error.message, "boom");
    assert.equal(log.recent().length, 2);
    assert.deepEqual(
      log.recent().map((entry) => entry.event),
      ["slow-request", "sync-failed"],
    );

    const exported = await log.exportTo(path.join(dir, "bundle"));
    assert.equal(exported.files.length, 1);
    const manifest = JSON.parse(
      await readFile(path.join(exported.directory, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.files.length, 1);
    assert.equal(manifest.recent.length, 2);
    assert.equal(manifest.exportedAt, "2026-01-02T03:04:05.000Z");
  });
});

test("日志按大小轮转并限制总占用", async () => {
  await withTmp(async (dir) => {
    const directory = path.join(dir, "logs");
    let now = Date.UTC(2026, 0, 2, 3, 4, 5);
    const log = new DiagnosticsLog({
      directory,
      now: () => now,
      maxFileBytes: 500,
      maxTotalBytes: 700,
      retentionMs: 7 * 24 * 60 * 60 * 1000,
    });
    for (let index = 0; index < 8; index += 1) {
      now += 1000;
      log.info(`event-${index}`, { pad: "x".repeat(220) });
    }
    await log.flush();
    const files = await log.files();
    assert.ok(files.length >= 2);
    const sizes = await Promise.all(files.map(async (file) => (await stat(file)).size));
    assert.ok(sizes.reduce((sum, size) => sum + size, 0) <= 700);
    assert.ok(sizes.every((size) => size <= 500));
  });
});

test("超过保留期的旧日志会被清理", async () => {
  await withTmp(async (dir) => {
    const directory = path.join(dir, "logs");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(directory, { recursive: true });
    const old = path.join(directory, "events-old.jsonl");
    await writeFile(old, "{\"event\":\"old\"}\n", "utf8");
    const oldDate = new Date("2026-01-01T00:00:00.000Z");
    await utimes(old, oldDate, oldDate);
    const log = new DiagnosticsLog({
      directory,
      now: () => Date.UTC(2026, 0, 10, 0, 0, 0),
      retentionMs: 24 * 60 * 60 * 1000,
    });
    await log.flush();
    assert.deepEqual(await readdir(directory), []);
  });
});

test("日志目录不可写时记录不会反向抛错", async () => {
  await withTmp(async (dir) => {
    const blocked = path.join(dir, "blocked");
    await writeFile(blocked, "not a directory", "utf8");
    const log = new DiagnosticsLog({ directory: blocked });
    const entry = log.error("write-test", new Error("original"));
    assert.equal(entry.event, "write-test");
    await log.flush();
    assert.ok(log.lastWriteError);
    assert.equal(log.recent().length, 1);
  });
});

test("进程异常处理器记录事件，并支持注销", async () => {
  await withTmp(async (dir) => {
    const log = new DiagnosticsLog({ directory: path.join(dir, "logs") });
    const emitter = new EventEmitter();
    const target = {
      on: (event, listener) => emitter.on(event, listener),
      off: (event, listener) => emitter.off(event, listener),
    };
    let fatal = 0;
    const stop = installProcessErrorHandlers(target, log, {
      onUncaughtException: () => {
        fatal += 1;
      },
    });
    emitter.emit("uncaughtException", new Error("fatal"), "uncaughtException");
    emitter.emit("unhandledRejection", "reason", Promise.resolve());
    await log.flush();
    assert.equal(fatal, 1);
    assert.deepEqual(
      log.recent().map((entry) => entry.event),
      ["process-uncaught-exception", "process-unhandled-rejection"],
    );
    const before = log.recent().length;
    stop();
    emitter.emit("unhandledRejection", "ignored", Promise.resolve());
    await log.flush();
    assert.equal(log.recent().length, before);
  });
});
