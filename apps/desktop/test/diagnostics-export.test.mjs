import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { strFromU8, unzipSync } from "fflate";

import { DiagnosticsLog } from "../dist/main/diagnostics.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-diagnostics-export-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("诊断 ZIP 会再次清洗历史日志，manifest 不含用户目录与设备身份", async () => {
  await withTmp(async (dir) => {
    const directory = path.join(dir, "logs");
    const home = "C:\\Users\\alice";
    const log = new DiagnosticsLog({
      directory,
      homeDir: home,
      now: () => Date.UTC(2026, 11, 15, 8, 30, 0),
    });
    log.error(
      "sync-failed",
      new Error("Authorization: Bearer abc.def-123 at C:\\Users\\alice\\repo"),
      { token: "ghp_1234567890abcdef", nested: { cookie: "sid=topsecret" } },
    );
    await log.flush();
    await writeFile(
      path.join(directory, "events-legacy.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-12-14T00:00:00.000Z",
        level: "error",
        event: "legacy",
        data: {
          token: "legacy_secret",
          note: "token=plain-secret from C:\\Users\\alice\\workspace",
        },
      })}\nraw token=loose-secret access_token=query-secret Authorization: Bearer loose-bearer C:\\\\Users\\\\alice\\\\secret\n`,
      "utf8",
    );

    const target = path.join(dir, "bundle", "lingwu-diagnostics.zip");
    const result = await log.exportZip(target, {
      appVersion: "0.3.7",
      effectiveVersion: "0.3.7",
      packaged: false,
      platform: "win32",
      arch: "x64",
      electron: "34.5.8",
      node: "22.12.0",
    });

    assert.equal(result.path, target);
    assert.equal(result.files.length, 2);
    assert.ok(result.bytes > 0);
    assert.equal(result.entries, 3);
    assert.deepEqual(await readdir(path.dirname(target)), ["lingwu-diagnostics.zip"]);

    const archive = unzipSync(new Uint8Array(await readFile(target)));
    assert.deepEqual(Object.keys(archive).sort(), [
      "events-legacy.jsonl",
      "events.jsonl",
      "manifest.json",
    ]);
    for (const bytes of Object.values(archive)) {
      const text = strFromU8(bytes);
      for (const secret of [
        "alice",
        "abc.def-123",
        "ghp_1234567890abcdef",
        "topsecret",
        "legacy_secret",
        "plain-secret",
        "loose-secret",
        "query-secret",
        "loose-bearer",
      ]) {
        assert.ok(!text.includes(secret), `诊断包不得包含敏感内容：${secret}`);
      }
    }

    const manifest = JSON.parse(strFromU8(archive["manifest.json"]));
    assert.equal(manifest.schema, "lingwu-diagnostics/1");
    assert.equal(manifest.exportedAt, "2026-12-15T08:30:00.000Z");
    assert.deepEqual(manifest.app, {
      version: "0.3.7",
      effectiveVersion: "0.3.7",
      packaged: false,
    });
    assert.deepEqual(manifest.runtime, {
      platform: "win32",
      arch: "x64",
      electron: "34.5.8",
      node: "22.12.0",
    });
    assert.equal(manifest.entryCount, 3);
    assert.deepEqual(
      manifest.files.map((file) => file.name).sort(),
      ["events-legacy.jsonl", "events.jsonl"],
    );
    assert.deepEqual(
      Object.keys(manifest).sort(),
      ["app", "entryCount", "exportedAt", "files", "runtime", "schema"],
    );

    const structuredLine = strFromU8(archive["events-legacy.jsonl"]).split("\n")[0];
    const structured = JSON.parse(structuredLine);
    assert.equal(structured.data.token, "[redacted]");
    assert.match(structured.data.note, /\[redacted\]/);
  });
});

test("诊断 ZIP 导出失败时不留下临时文件", async () => {
  await withTmp(async (dir) => {
    const log = new DiagnosticsLog({ directory: path.join(dir, "logs") });
    log.info("boot");
    const target = path.join(dir, "occupied");
    await mkdir(target);
    await assert.rejects(async () => {
      await log.exportZip(target);
    });
    const leftovers = (await readdir(dir)).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, []);
    assert.ok((await readdir(target)).length === 0);
  });
});

test("远端故障快照脱敏后随诊断 ZIP 导出", async () => {
  await withTmp(async (dir) => {
    const directory = path.join(dir, "logs");
    const log = new DiagnosticsLog({
      directory,
      homeDir: "C:\\Users\\alice",
      now: () => Date.UTC(2026, 11, 15, 8, 30, 0),
    });
    const snapshot = new TextEncoder().encode(
      JSON.stringify({
        error: "bad sync",
        token: "ghp_1234567890abcdef",
        note: "Authorization: Bearer abc.def-123 at C:\\Users\\alice\\repo",
      }),
    );
    const evidence = await log.captureSnapshot("github-sync", "settings.json", snapshot);
    assert.equal(path.basename(evidence).endsWith("settings.json.jsonl"), true);
    const target = path.join(dir, "bundle", "lingwu-diagnostics.zip");
    const result = await log.exportZip(target);
    assert.ok(result.files.includes(path.basename(evidence)));
    const archive = unzipSync(new Uint8Array(await readFile(target)));
    const text = strFromU8(archive[path.basename(evidence)]);
    for (const secret of ["alice", "abc.def-123", "ghp_1234567890abcdef"]) {
      assert.ok(!text.includes(secret), `故障快照不得包含敏感内容：${secret}`);
    }
    const entry = JSON.parse(text.trim());
    assert.equal(entry.event, "evidence-snapshot");
    assert.match(entry.data.content, /\[redacted\]/);
  });
});
