import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { JsonSnapshotWatcher } from "../dist/main/agents/transports/json-snapshot-watcher.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("快照变化时回调；坏 JSON 被跳过不崩", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-watch-"));
  try {
    const seen = [];
    const w = new JsonSnapshotWatcher({
      dir,
      match: (n) => n.endsWith(".json"),
      parse: (t) => {
        try {
          return JSON.parse(t);
        } catch {
          return undefined;
        }
      },
      onSnapshot: (v, name, mtimeMs) => seen.push({ v, name, mtimeMs }),
      debounceMs: 40,
      pollMs: 60,
    });

    await writeFile(path.join(dir, "a.json"), JSON.stringify({ n: 1 }), "utf8");
    await w.start();
    await wait(200);
    assert.ok(seen.some((s) => s.name === "a.json" && s.v.n === 1), "首次应看到 a.json");

    // 坏文件不应抛错、不产生快照
    const before = seen.length;
    await writeFile(path.join(dir, "bad.json"), "{ not json", "utf8");
    await wait(150);
    assert.equal(seen.filter((s) => s.name === "bad.json").length, 0);
    assert.ok(seen.length >= before);

    // 再次写入应触发新的快照（内容不同）
    await writeFile(path.join(dir, "a.json"), JSON.stringify({ n: 2 }), "utf8");
    await wait(250);
    assert.ok(seen.some((s) => s.name === "a.json" && s.v.n === 2), "改写后应看到新内容");

    await w.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
