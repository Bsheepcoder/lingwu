import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  hasPrevious,
  installEntries,
  listInstalled,
  loadInstalledAt,
  recoverCharacterTransactions,
  removeInstalled,
  rollbackInstalled,
  setCharacterStoreDiagnosticsReporter,
} from "../dist/main/character-store.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-char-recovery-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function makeCharacterDir(dir, id, version, marker) {
  await mkdir(dir, { recursive: true });
  const actionId = `idle\u0000游\u00000`;
  const action = {
    id: actionId,
    name: "游",
    group: "idle",
    url: "pet-media://local/stream?path=stale",
    loop: true,
  };
  const view = {
    id,
    name: `${id}-${version}-${marker}`,
    description: "",
    actions: [action],
    groups: ["idle"],
    scenes: [
      {
        key: "idle",
        label: "待机",
        group: "idle",
        required: true,
        actions: [action],
      },
    ],
  };
  await writeFile(path.join(dir, "a.webm"), Buffer.from(`video-${version}-${marker}`));
  await writeFile(
    path.join(dir, "index.json"),
    JSON.stringify({
      view,
      actionFiles: { [actionId]: path.join(dir, "a.webm") },
      meta: {
        id,
        packId: id,
        version,
        source: "imported",
        legacy: false,
      },
      installedAt: 1,
    }),
  );
}

async function markerOf(dir) {
  const raw = JSON.parse(await readFile(path.join(dir, "index.json"), "utf8"));
  return raw.view.name.split("-").at(-1);
}

async function writeJournal(root, id, transaction) {
  const dir = path.join(root, ".transactions");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${id}.json`),
    JSON.stringify({ version: 1, id, startedAt: 1, ...transaction }, null, 2),
  );
}

function packFiles(id, version, marker) {
  return {
    "states.json": new TextEncoder().encode(
      JSON.stringify({
        format: "homeport-pack/2",
        id,
        version,
        character: `${id}-${marker}`,
        states: {
          idle: {
            label_zh: "待机",
            actions: [{ scene: `游-${marker}`, animation: "idle/a.webm" }],
          },
        },
      }),
    ),
    "idle/a.webm": new Uint8Array([1, 2, 3, 4]),
  };
}

test("角色安装恢复：换目录前崩溃时丢弃 staging，保留当前版本", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, "fish"), "fish", "1.0.0", "old");
    await makeCharacterDir(path.join(root, ".staging-fish-test"), "fish", "2.0.0", "new");
    await writeJournal(root, "fish", {
      op: "install",
      staging: ".staging-fish-test",
      hadDest: true,
      hadPrevious: false,
    });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "discarded");
    assert.equal(await markerOf(path.join(root, "fish")), "old");
    assert.equal(existsSync(path.join(root, ".staging-fish-test")), false);
    assert.equal(existsSync(path.join(root, ".transactions", "fish.json")), false);
  });
});

test("角色安装恢复：旧版与旧回退备份都归位，不把半切换当提交", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, ".previous", "fish"), "fish", "2.0.0", "current");
    await makeCharacterDir(
      path.join(root, ".previous", ".old-fish-test"),
      "fish",
      "1.0.0",
      "previous",
    );
    await makeCharacterDir(path.join(root, ".staging-fish-test"), "fish", "3.0.0", "new");
    await writeJournal(root, "fish", {
      op: "install",
      staging: ".staging-fish-test",
      oldPreviousBackup: ".old-fish-test",
      hadDest: true,
      hadPrevious: true,
    });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "restored");
    assert.equal(await markerOf(path.join(root, "fish")), "current");
    assert.equal(await markerOf(path.join(root, ".previous", "fish")), "previous");
    assert.equal(existsSync(path.join(root, ".staging-fish-test")), false);
    assert.equal(existsSync(path.join(root, ".transactions", "fish.json")), false);
  });
});

test("角色安装恢复：新目录已完整换入时补齐提交并清掉旧备份", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, "fish"), "fish", "3.0.0", "new");
    await makeCharacterDir(path.join(root, ".previous", "fish"), "fish", "2.0.0", "current");
    await makeCharacterDir(
      path.join(root, ".previous", ".old-fish-test"),
      "fish",
      "1.0.0",
      "previous",
    );
    await writeJournal(root, "fish", {
      op: "install",
      staging: ".staging-fish-test",
      oldPreviousBackup: ".old-fish-test",
      hadDest: true,
      hadPrevious: true,
    });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "committed");
    assert.equal(await markerOf(path.join(root, "fish")), "new");
    assert.equal(await markerOf(path.join(root, ".previous", "fish")), "current");
    assert.equal(existsSync(path.join(root, ".previous", ".old-fish-test")), false);
    assert.equal(existsSync(path.join(root, ".transactions", "fish.json")), false);
  });
});

test("角色安装恢复：只有备份完成移动时还原 previous，不误判新目录已换入", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, "fish"), "fish", "2.0.0", "current");
    await makeCharacterDir(
      path.join(root, ".previous", ".old-fish-test"),
      "fish",
      "1.0.0",
      "previous",
    );
    await makeCharacterDir(path.join(root, ".staging-fish-test"), "fish", "3.0.0", "new");
    await writeJournal(root, "fish", {
      op: "install",
      staging: ".staging-fish-test",
      oldPreviousBackup: ".old-fish-test",
      hadDest: true,
      hadPrevious: true,
    });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "discarded");
    assert.equal(await markerOf(path.join(root, "fish")), "current");
    assert.equal(await markerOf(path.join(root, ".previous", "fish")), "previous");
    assert.equal(existsSync(path.join(root, ".staging-fish-test")), false);
  });
});

test("角色安装恢复：staging 的 index 损坏时不被当成可提交版本", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, ".previous", "fish"), "fish", "1.0.0", "previous");
    await mkdir(path.join(root, ".staging-fish-test"), { recursive: true });
    await writeFile(path.join(root, ".staging-fish-test", "index.json"), "{ bad json");
    await writeJournal(root, "fish", {
      op: "install",
      staging: ".staging-fish-test",
      hadDest: true,
      hadPrevious: false,
    });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "restored");
    assert.equal(await markerOf(path.join(root, "fish")), "previous");
    assert.equal(existsSync(path.join(root, ".staging-fish-test")), false);
  });
});

test("角色安装恢复：previous 只有半份时隔离取证，不把它留在回退位", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, "fish"), "fish", "2.0.0", "current");
    await mkdir(path.join(root, ".previous", "fish"), { recursive: true });
    await writeFile(path.join(root, ".previous", "fish", "index.json"), "{ bad");
    await makeCharacterDir(path.join(root, ".staging-fish-test"), "fish", "3.0.0", "new");
    await writeJournal(root, "fish", {
      op: "install",
      staging: ".staging-fish-test",
      hadDest: true,
      hadPrevious: true,
    });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "discarded");
    assert.equal(await markerOf(path.join(root, "fish")), "current");
    assert.equal(existsSync(path.join(root, ".previous", "fish")), false);
    assert.equal(existsSync(path.join(root, ".staging-fish-test")), false);
    const broken = await readdir(path.join(root, ".broken"));
    assert.ok(broken.some((name) => name.includes("previous-incomplete")));
  });
});

test("角色回退恢复：换入上一版途中崩溃后补完回退", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, ".previous", "fish"), "fish", "1.0.0", "previous");
    await makeCharacterDir(path.join(root, ".trash-fish-test"), "fish", "2.0.0", "current");
    await writeJournal(root, "fish", {
      op: "rollback",
      trash: ".trash-fish-test",
    });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "committed");
    assert.equal(await markerOf(path.join(root, "fish")), "previous");
    assert.equal(existsSync(path.join(root, ".previous", "fish")), false);
    assert.equal(existsSync(path.join(root, ".trash-fish-test")), false);
    const loaded = await loadInstalledAt(root, "fish");
    assert.equal(loaded?.meta.version, "1.0.0");
  });
});

test("角色回退恢复：当前版本与上一版都只剩半份时 fail-closed 保留现场", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await mkdir(path.join(root, ".previous", "fish"), { recursive: true });
    await writeFile(path.join(root, ".previous", "fish", "index.json"), "{ bad");
    await mkdir(path.join(root, ".trash-fish-test"), { recursive: true });
    await writeFile(path.join(root, ".trash-fish-test", "index.json"), "{ bad");
    await writeJournal(root, "fish", {
      op: "rollback",
      trash: ".trash-fish-test",
    });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "failed");
    assert.ok(existsSync(path.join(root, ".transactions", "fish.json")));
    assert.ok(existsSync(path.join(root, ".trash-fish-test")));
    assert.ok(existsSync(path.join(root, ".previous", "fish")));
  });
});

test("角色回退恢复：上一版缺失时还原回退前版本，不留下空角色库", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, ".trash-fish-test"), "fish", "2.0.0", "current");
    await writeJournal(root, "fish", {
      op: "rollback",
      trash: ".trash-fish-test",
    });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "restored");
    assert.equal(await markerOf(path.join(root, "fish")), "current");
    assert.equal(existsSync(path.join(root, ".trash-fish-test")), false);
  });
});

test("角色事务日志损坏时 fail-closed：保留日志与旧 staging 证据并上报诊断", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await mkdir(path.join(root, ".transactions"), { recursive: true });
    await mkdir(path.join(root, ".staging-fish-old"), { recursive: true });
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(path.join(root, ".staging-fish-old"), old, old);
    await writeFile(path.join(root, ".transactions", "fish.json"), "{ not json");

    const events = [];
    setCharacterStoreDiagnosticsReporter((level, event, data, error) => {
      events.push({ level, event, data, error });
    });
    try {
      const results = await recoverCharacterTransactions(root);
      assert.equal(results[0]?.status, "failed");
      assert.ok(existsSync(path.join(root, ".transactions", "fish.json")));
      assert.ok(existsSync(path.join(root, ".staging-fish-old")));
      assert.ok(events.some((item) => item.event === "character-recovery-failed"));
      assert.equal(events.at(-1)?.level, "error");
    } finally {
      setCharacterStoreDiagnosticsReporter(undefined);
    }
  });
});

test("事务目录不是目录时所有入口 fail-closed：不加载、不删除、不清理旧 staging", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, "fish"), "fish", "2.0.0", "current");
    await makeCharacterDir(path.join(root, ".previous", "fish"), "fish", "1.0.0", "previous");
    await makeCharacterDir(path.join(root, ".staging-fish-old"), "fish", "3.0.0", "new");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(path.join(root, ".staging-fish-old"), old, old);
    await writeFile(path.join(root, ".transactions"), "not a directory");

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "failed");
    assert.deepEqual(await listInstalled(root), []);
    assert.equal(await loadInstalledAt(root, "fish"), undefined);
    await assert.rejects(removeInstalled(root, "fish"), (error) => error.code === "RECOVERY_FAILED");
    await assert.rejects(
      rollbackInstalled(root, "fish"),
      (error) => error.code === "RECOVERY_FAILED",
    );
    await assert.rejects(
      installEntries(packFiles("fish", "3.0.0", "retry"), root, "fish"),
      (error) => error.code === "RECOVERY_FAILED",
    );

    assert.equal(await markerOf(path.join(root, "fish")), "current");
    assert.equal(await markerOf(path.join(root, ".previous", "fish")), "previous");
    assert.ok(existsSync(path.join(root, ".staging-fish-old")));
    assert.equal(await readFile(path.join(root, ".transactions"), "utf8"), "not a directory");
    const leftovers = (await readdir(root)).filter((name) => name.startsWith(".staging-fish-"));
    assert.deepEqual(leftovers, [".staging-fish-old"]);
  });
});

test("单个角色恢复失败时列表只隐藏该角色，健康角色仍可加载，现场完整保留", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, "cat"), "cat", "1.0.0", "healthy");
    await mkdir(path.join(root, ".previous", "fish"), { recursive: true });
    await writeFile(path.join(root, ".previous", "fish", "index.json"), "{ bad");
    await mkdir(path.join(root, ".trash-fish-test"), { recursive: true });
    await writeFile(path.join(root, ".trash-fish-test", "index.json"), "{ bad");
    await writeJournal(root, "fish", { op: "rollback", trash: ".trash-fish-test" });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results.find((item) => item.id === "fish")?.status, "failed");
    const list = await listInstalled(root);
    assert.deepEqual(
      list.map((item) => item.id),
      ["cat"],
    );
    assert.equal(await loadInstalledAt(root, "fish"), undefined);
    assert.equal((await loadInstalledAt(root, "cat"))?.view.name, "cat-1.0.0-healthy");
    assert.ok(existsSync(path.join(root, ".transactions", "fish.json")));
    assert.ok(existsSync(path.join(root, ".previous", "fish")));
    assert.ok(existsSync(path.join(root, ".trash-fish-test")));
  });
});

test("非法事务文件名与越界日志路径都按失败处理，不清理旧 staging/目标目录", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, "fish"), "fish", "2.0.0", "current");
    await makeCharacterDir(path.join(root, ".staging-fish-old"), "fish", "3.0.0", "new");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(path.join(root, ".staging-fish-old"), old, old);
    await mkdir(path.join(root, ".transactions"), { recursive: true });
    await writeFile(path.join(root, ".transactions", "bad name.json"), "{}");

    const invalidName = await recoverCharacterTransactions(root);
    assert.ok(invalidName.some((item) => item.status === "failed"));
    assert.ok(existsSync(path.join(root, ".staging-fish-old")));

    await rm(path.join(root, ".transactions", "bad name.json"));
    await writeJournal(root, "fish", {
      op: "install",
      staging: "../fish",
      hadDest: true,
      hadPrevious: false,
    });
    const traversal = await recoverCharacterTransactions(root);
    assert.ok(traversal.some((item) => item.id === "fish" && item.status === "failed"));
    assert.equal(await markerOf(path.join(root, "fish")), "current");
    assert.ok(existsSync(path.join(root, ".staging-fish-old")));
    assert.ok(existsSync(path.join(root, ".transactions", "fish.json")));
  });
});

test("回退恢复遇到损坏的 trash 时隔离取证，不把半份当前版静默删除", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, ".previous", "fish"), "fish", "1.0.0", "previous");
    await mkdir(path.join(root, ".trash-fish-test"), { recursive: true });
    await writeFile(path.join(root, ".trash-fish-test", "index.json"), "{ bad");
    await writeJournal(root, "fish", { op: "rollback", trash: ".trash-fish-test" });

    const results = await recoverCharacterTransactions(root);
    assert.equal(results[0]?.status, "committed");
    assert.equal(await markerOf(path.join(root, "fish")), "previous");
    assert.equal(existsSync(path.join(root, ".trash-fish-test")), false);
    const broken = await readdir(path.join(root, ".broken"));
    assert.ok(broken.some((name) => name.startsWith("fish-rollback-trash-incomplete-")));
  });
});

test("仅大小写不同的角色 ID 被拒绝，加载也不会串到另一角色", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    const installed = await installEntries(
      packFiles("Fish", "1.0.0", "old"),
      root,
      "Fish",
    );
    assert.equal(installed.view.id, "Fish");

    await assert.rejects(
      installEntries(packFiles("fish", "2.0.0", "new"), root, "fish"),
      (error) => error.code === "ID_COLLISION",
    );
    assert.equal(await markerOf(path.join(root, "Fish")), "old");
    assert.equal(await loadInstalledAt(root, "fish"), undefined);
    assert.equal((await loadInstalledAt(root, " Fish "))?.view.id, "Fish");
    assert.equal(
      (await readdir(root)).filter((name) => name.startsWith(".staging-")).length,
      0,
    );
  });
});

test("hasPrevious 不把损坏的半份 .previous 当作可回退版本", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await mkdir(path.join(root, ".previous", "fish"), { recursive: true });
    await writeFile(path.join(root, ".previous", "fish", "index.json"), "{ bad");
    assert.equal(hasPrevious(root, "fish"), false);
    assert.equal(hasPrevious(root, "../fish"), false);
  });
});

test("上一版身份与目标角色不一致时拒绝回退", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, "fish"), "fish", "2.0.0", "current");
    await makeCharacterDir(path.join(root, ".previous", "fish"), "cat", "1.0.0", "wrong");

    assert.equal(hasPrevious(root, "fish"), false);
    assert.equal(await rollbackInstalled(root, "fish"), undefined);
    assert.equal(await markerOf(path.join(root, "fish")), "current");
    assert.equal(await markerOf(path.join(root, ".previous", "fish")), "wrong");
  });
});

test("removeInstalled 只清当前目录，并把删除物留到 .broken 取证", async () => {
  await withTmp(async (dir) => {
    const root = path.join(dir, "characters");
    await makeCharacterDir(path.join(root, "hot_new"), "hot_new", "1.0.0", "new");
    await makeCharacterDir(path.join(root, ".previous", "hot_new"), "hot_new", "0.9.0", "old");

    assert.equal(await removeInstalled(root, "hot_new"), true);
    assert.equal(existsSync(path.join(root, "hot_new")), false);
    assert.equal(existsSync(path.join(root, ".previous", "hot_new")), true);
    const broken = await readdir(path.join(root, ".broken"));
    assert.ok(broken.some((name) => name.startsWith("hot_new-removed-")));
    assert.equal(await removeInstalled(root, "hot_new"), false);
  });
});
