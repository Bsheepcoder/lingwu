import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createWorkLedger,
  createWorkTask,
} from "@desktop-pet/core";

import {
  TaskLedgerStore,
  WorkLedgerBlockedError,
  WorkLedgerWriteError,
  workLedgerPath,
} from "../dist/main/work/task-ledger-store.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-work-ledger-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function envelope(ledger, version = 1) {
  return `${JSON.stringify(
    { format: "lingwu-work-ledger", version, ledger },
    null,
    2,
  )}\n`;
}

function addTaskOperation(id, title = "任务") {
  return (doc) =>
    createWorkTask(doc, {
      id,
      ownerRoleId: "role-1",
      title,
      now: 1_800_000_000_000,
    });
}

test("账本文件不存在时为空状态，首次事务原子落盘", async () => {
  await withTmp(async (dir) => {
    const file = workLedgerPath(dir);
    assert.equal(file, path.join(dir, "work", "ledger.json"));
    const issues = [];
    const store = new TaskLedgerStore(file, (issue) => issues.push(issue));
    const empty = await store.read();
    assert.equal(empty.revision, 0);
    assert.deepEqual(empty.tasks, []);
    await assert.rejects(() => readFile(file, "utf8"), { code: "ENOENT" });
    assert.deepEqual(issues, []);

    const result = await store.transact(addTaskOperation("task-1"));
    assert.equal(result.ok, true);
    assert.equal(result.value.id, "task-1");
    assert.equal(store.current().revision, 1);
    const entries = await readdir(path.dirname(file));
    assert.deepEqual(entries, ["ledger.json"]);

    const reloaded = new TaskLedgerStore(file);
    const snapshot = await reloaded.read();
    assert.equal(snapshot.revision, 1);
    assert.equal(snapshot.tasks[0].title, "任务");
    assert.deepEqual(issues, []);
  });
});

test("并发事务在单写队列中串行持久化", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "ledger.json");
    const store = new TaskLedgerStore(file);
    await store.load();
    const first = store.transact(addTaskOperation("task-1", "一"));
    const second = store.transact(addTaskOperation("task-2", "二"));
    const [left, right] = await Promise.all([first, second]);
    assert.equal(left.ok, true);
    assert.equal(right.ok, true);
    const snapshot = await store.read();
    assert.equal(snapshot.revision, 2);
    assert.deepEqual(
      snapshot.tasks.map((task) => task.id).sort(),
      ["task-1", "task-2"],
    );
    const raw = JSON.parse(await readFile(file, "utf8"));
    assert.equal(raw.ledger.revision, 2);
    assert.equal(raw.ledger.tasks.length, 2);
  });
});

test("首次慢加载期间并发读写共用同一加载，不能覆盖已有账本", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "ledger.json");
    let releaseLoad;
    const gate = new Promise((resolve) => {
      releaseLoad = resolve;
    });
    const store = new TaskLedgerStore(file, undefined, {
      async readText(target) {
        await gate;
        return readFile(target, "utf8");
      },
    });
    const seeded = await new TaskLedgerStore(file).transact(
      addTaskOperation("task-1", "已有任务"),
    );
    assert.equal(seeded.ok, true);

    const reading = store.read();
    const writing = store.transact(addTaskOperation("task-2", "新任务"));
    releaseLoad();
    const [snapshot, result] = await Promise.all([reading, writing]);
    assert.equal(result.ok, true);
    assert.deepEqual(
      snapshot.tasks.map((task) => task.id),
      ["task-1"],
    );
    assert.deepEqual(
      store.current().tasks.map((task) => task.id).sort(),
      ["task-1", "task-2"],
    );
    const raw = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(
      raw.ledger.tasks.map((task) => task.id).sort(),
      ["task-1", "task-2"],
    );
  });
});

test("损坏 JSON、未来版本与非法不变量均 fail-closed 且保留原文件", async () => {
  const cases = [
    {
      name: "损坏 JSON",
      text: '{"format":"lingwu-work-ledger","version":1,',
      event: "task-ledger-corrupt",
    },
    {
      name: "未来版本",
      text: envelope(createWorkLedger(), 2),
      event: "task-ledger-unsupported",
    },
    {
      name: "非法账本结构",
      text: `${JSON.stringify({
        format: "lingwu-work-ledger",
        version: 1,
        ledger: { ...createWorkLedger(), tasks: "broken" },
      })}\n`,
      event: "task-ledger-corrupt",
    },
  ];
  for (const item of cases) {
    await withTmp(async (dir) => {
      const file = path.join(dir, "ledger.json");
      await writeFile(file, item.text);
      const issues = [];
      const store = new TaskLedgerStore(file, (issue) => issues.push(issue));
      await store.load();
      assert.equal(store.isBlocked(), true, item.name);
      assert.equal(issues[0].event, item.event, item.name);
      assert.equal(await readFile(file, "utf8"), item.text, item.name);
      await assert.rejects(() => store.read(), WorkLedgerBlockedError);
      await assert.rejects(
        () => store.transact(addTaskOperation("task-1")),
        WorkLedgerBlockedError,
      );
      assert.equal(await readFile(file, "utf8"), item.text, item.name);
    });
  }
});

test("写入失败时内存不提前发布，回读旧版本可继续重试", async () => {
  await withTmp(async (dir) => {
    let failNext = false;
    const issues = [];
    const file = path.join(dir, "ledger.json");
    const store = new TaskLedgerStore(
      file,
      (issue) => issues.push(issue),
      {
        async writeText(target, data) {
          if (failNext) {
            failNext = false;
            throw new Error("disk full");
          }
          await writeFile(target, data);
        },
      },
    );
    await store.transact(addTaskOperation("task-1"));
    failNext = true;
    await assert.rejects(
      () => store.transact(addTaskOperation("task-2")),
      (error) =>
        error instanceof WorkLedgerWriteError && error.persisted === false,
    );
    assert.equal(store.current().revision, 1);
    assert.deepEqual(
      store.current().tasks.map((task) => task.id),
      ["task-1"],
    );
    assert.equal(issues.at(-1).event, "task-ledger-write-failed");
    assert.equal(issues.at(-1).persisted, false);
    const raw = JSON.parse(await readFile(file, "utf8"));
    assert.equal(raw.ledger.tasks.length, 1);

    const retry = await store.transact(addTaskOperation("task-2"));
    assert.equal(retry.ok, true);
    assert.deepEqual(
      store.current().tasks.map((task) => task.id).sort(),
      ["task-1", "task-2"],
    );
  });
});

test("写入调用报错但回读确认新版本已落盘时显式标记 persisted", async () => {
  await withTmp(async (dir) => {
    let throwAfterWrite = false;
    const file = path.join(dir, "ledger.json");
    const store = new TaskLedgerStore(file, undefined, {
      async writeText(target, data) {
        await writeFile(target, data);
        if (throwAfterWrite) {
          throwAfterWrite = false;
          throw new Error("rename ack lost");
        }
      },
    });
    await store.transact(addTaskOperation("task-1"));
    throwAfterWrite = true;
    await assert.rejects(
      () => store.transact(addTaskOperation("task-2")),
      (error) =>
        error instanceof WorkLedgerWriteError && error.persisted === true,
    );
    assert.equal(store.current().revision, 2);
    assert.equal(store.current().tasks.length, 2);
    const fresh = await new TaskLedgerStore(file).read();
    assert.equal(fresh.revision, 2);
  });
});

test("写入失败且磁盘内容无法核对时停止一切后续事务", async () => {
  await withTmp(async (dir) => {
    let corruptOnWrite = false;
    const issues = [];
    const file = path.join(dir, "ledger.json");
    const store = new TaskLedgerStore(
      file,
      (issue) => issues.push(issue),
      {
        async writeText(target, data) {
          if (corruptOnWrite) {
            corruptOnWrite = false;
            await writeFile(target, "{partial");
            throw new Error("power loss");
          }
          await writeFile(target, data);
        },
      },
    );
    await store.transact(addTaskOperation("task-1"));
    corruptOnWrite = true;
    await assert.rejects(
      () => store.transact(addTaskOperation("task-2")),
      WorkLedgerBlockedError,
    );
    assert.equal(store.isBlocked(), true);
    assert.equal(issues.at(-1).event, "task-ledger-write-uncertain");
    await assert.rejects(
      () => store.transact(addTaskOperation("task-3")),
      WorkLedgerBlockedError,
    );
    assert.equal(await readFile(file, "utf8"), "{partial");
  });
});

test("非法变更在落盘前被拦截并阻断后续写入", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "ledger.json");
    const store = new TaskLedgerStore(file);
    const result = await store
      .transact((doc) => ({
        ok: true,
        doc: { ...doc, schema: 99, revision: doc.revision + 1 },
        value: "invalid",
        changed: true,
      }))
      .catch((error) => error);
    assert.ok(result instanceof WorkLedgerBlockedError);
    assert.equal(store.isBlocked(), true);
    await assert.rejects(() => readFile(file, "utf8"), { code: "ENOENT" });
  });
});
