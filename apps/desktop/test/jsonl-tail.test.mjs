import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { JsonlTail } from "../dist/main/agents/transports/jsonl-tail.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("等待条件超时");
    await wait(20);
  }
}

async function withDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-jsonl-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function tailFor(dir, events) {
  return new JsonlTail({
    dir,
    match: (name) => name.endsWith(".jsonl"),
    parse: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    },
    onEvent: (value) => events.push(value),
    pollMs: 60,
  });
}

test("首次扫描跳过历史，只跟新写入", async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, "a.jsonl");
    await writeFile(file, '{"old":1}\n');
    const events = [];
    const tail = tailFor(dir, events);
    await tail.start();
    try {
      await wait(150);
      assert.deepEqual(events, [], "历史内容不应重新灌入");

      await appendFile(file, '{"new":2}\n');
      await waitFor(() => events.length === 1);
      assert.deepEqual(events, [{ new: 2 }]);
    } finally {
      await tail.stop();
    }
  });
});

test("半行会缓存，补齐后只产出一条", async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, "b.jsonl");
    await writeFile(file, "");
    const events = [];
    const tail = tailFor(dir, events);
    await tail.start();
    try {
      await appendFile(file, '{"id":1,"half":"');
      await wait(200);
      assert.deepEqual(events, [], "不完整的一行不能当事件");

      await appendFile(file, 'x"}\n');
      await waitFor(() => events.length === 1);
      assert.deepEqual(events, [{ id: 1, half: "x" }]);
    } finally {
      await tail.stop();
    }
  });
});

test("文件被截断重写时从头读，不会停在旧偏移", async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, "c.jsonl");
    await writeFile(file, "");
    const events = [];
    const tail = tailFor(dir, events);
    await tail.start();
    try {
      await appendFile(file, '{"n":1}\n{"n":2}\n');
      await waitFor(() => events.length === 2);
      assert.equal(events.length, 2);

      await writeFile(file, '{"n":3}\n');
      await waitFor(() => events.length === 3);
      assert.deepEqual(events.at(-1), { n: 3 });
    } finally {
      await tail.stop();
    }
  });
});

test("坏行被跳过，不阻塞后续行", async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, "d.jsonl");
    await writeFile(file, "");
    const events = [];
    const tail = tailFor(dir, events);
    await tail.start();
    try {
      await appendFile(file, 'not-json\n{"ok":true}\n');
      await waitFor(() => events.length === 1);
      assert.deepEqual(events, [{ ok: true }]);
    } finally {
      await tail.stop();
    }
  });
});
