import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { zipSync } from "fflate";

import { installEntries, loadInstalledAt } from "../dist/main/character-store.js";
import { APP_VERSION, UpdateService } from "../dist/main/update.js";

const enc = (value) => new TextEncoder().encode(value);
const parts = APP_VERSION.split(".").map(Number);
const NEXT = [parts[0], parts[1], parts[2] + 1].join(".");
const NEXT2 = [parts[0], parts[1], parts[2] + 2].join(".");
const NEXT3 = [parts[0], parts[1], parts[2] + 3].join(".");
const MARKER = ".update-transaction.json";

function required(version) {
  return {
    "renderer/debug/index.html": enc(`<html>${version}</html>`),
    "renderer/debug/debug.js": enc(`window.__PANEL_BOOTED__=true;/*${version}*/`),
    "renderer/pet/index.html": enc(`<html>${version}</html>`),
    "renderer/pet/pet.js": enc(`window.__PET_BOOTED__=true;/*${version}*/`),
  };
}

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-update-recovery-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function service(dir, extra = {}) {
  return new UpdateService({
    inboxDir: path.join(dir, "updates"),
    appliedDir: path.join(dir, "update"),
    packaged: false,
    ...extra,
  });
}

async function drop(dir, version, files) {
  const inbox = path.join(dir, "updates");
  await mkdir(inbox, { recursive: true });
  const name = `update-${version}.zip`;
  const zip = Buffer.from(zipSync(files, { level: 6 }));
  await writeFile(path.join(inbox, name), zip);
  const sha256 = createHash("sha256").update(zip).digest("hex");
  await writeFile(
    path.join(inbox, "update.json"),
    JSON.stringify({ version, notes: [`更新到 ${version}`], files: name, sha256 }),
    "utf8",
  );
}

const updateRoot = (dir) => path.join(dir, "update");
const appliedRoot = (dir) => path.join(updateRoot(dir), "applied");
const previousRoot = (dir) => path.join(updateRoot(dir), "previous");
const stateFile = (dir) => path.join(updateRoot(dir), "state.json");
const journalFile = (dir) => path.join(updateRoot(dir), "transaction.json");

async function readState(dir) {
  return JSON.parse(await readFile(stateFile(dir), "utf8"));
}

async function writeState(dir, state) {
  await writeFile(stateFile(dir), JSON.stringify(state, null, 2));
}

async function readApplied(dir, rel) {
  return readFile(path.join(appliedRoot(dir), rel), "utf8");
}

async function writeRendererDir(root, version, marker) {
  await mkdir(root, { recursive: true });
  for (const [rawName, bytes] of Object.entries(required(version))) {
    const rel = rawName.slice("renderer/".length);
    const out = path.join(root, rel);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, bytes);
  }
  if (marker) {
    await writeFile(path.join(root, MARKER), JSON.stringify(marker, null, 2));
  }
}

async function writeJournal(dir, transaction) {
  await writeFile(journalFile(dir), JSON.stringify(transaction, null, 2));
}

async function setupVersion(dir, version, marker, options = {}) {
  const svc = service(dir, options);
  await svc.init();
  await drop(dir, version, required(marker));
  assert.equal((await svc.check()).phase, "available");
  const result = await svc.apply();
  assert.equal(result.ok, true);
  await svc.confirm();
}

async function setupTwoVersions(dir, options = {}) {
  await setupVersion(dir, NEXT, "v1", options);
  await setupVersion(dir, NEXT2, "v2", options);
}

async function initWithDiagnostics(dir, options = {}) {
  const events = [];
  const svc = service(dir, {
    ...options,
    onDiagnostic: (level, event, data, error) => {
      events.push({ level, event, data, error });
    },
  });
  await svc.init();
  return { svc, events };
}

async function prepareApplyCrash(
  dir,
  phase,
  { characters = [], mainFiles = [] } = {},
) {
  const priorState = await readState(dir);
  const id = `txn-${phase}`;
  const appliedAt = priorState.appliedAt + 1;
  const previousBackup = `.previous-old-${id}`;
  const nextState = {
    version: NEXT3,
    appliedAt,
    previous: {
      version: priorState.version,
      appliedAt: priorState.appliedAt,
    },
    pendingVerify: true,
    verifyAttempts: 0,
    characters: characters.map((item) => item.id),
  };
  const transaction = {
    version: 1,
    id,
    op: "apply",
    startedAt: 1,
    priorState,
    nextState,
    previousBackup,
    characters,
    ...(mainFiles.length > 0 ? { mainFiles } : {}),
    requiresRestart: false,
    hadApplied: true,
    hadPrevious: true,
  };
  const marker = { id, version: NEXT3, appliedAt };
  const stagingRenderer = path.join(updateRoot(dir), "staging", "renderer");
  await writeRendererDir(stagingRenderer, "v3", marker);

  if (phase === "previous-backed-up") {
    await rename(previousRoot(dir), path.join(updateRoot(dir), previousBackup));
  } else if (
    phase === "applied-moved" ||
    phase === "new-installed" ||
    phase === "before-state" ||
    phase === "after-state" ||
    phase === "after-marker-clean"
  ) {
    await rename(previousRoot(dir), path.join(updateRoot(dir), previousBackup));
    await rename(appliedRoot(dir), previousRoot(dir));
  }

  if (
    phase === "new-installed" ||
    phase === "before-state" ||
    phase === "after-state" ||
    phase === "after-marker-clean"
  ) {
    await rename(stagingRenderer, appliedRoot(dir));
  }
  if (phase === "after-state" || phase === "after-marker-clean") {
    await writeState(dir, nextState);
  }
  if (phase === "after-marker-clean") {
    await rm(path.join(appliedRoot(dir), MARKER), { force: true });
  }

  await writeJournal(dir, transaction);
  return { transaction, nextState, priorState, marker, previousBackup };
}

function directCharacterFiles(id, version, byte) {
  return {
    "states.json": enc(
      JSON.stringify({
        format: "homeport-pack/2",
        id,
        version,
        character: id,
        states: {
          idle: {
            label_zh: "待机",
            actions: [{ scene: `游-${version}`, animation: "idle/a.webm", pack_key: "a" }],
          },
        },
      }),
    ),
    "idle/a.webm": new Uint8Array([byte, 1, 2, 3]),
  };
}

function packedCharacterFiles(folder, id, version, byte) {
  return {
    [`characters/${folder}/states.json`]: enc(
      JSON.stringify({
        format: "homeport-pack/2",
        id,
        version,
        character: folder,
        states: {
          idle: {
            label_zh: "待机",
            actions: [{ scene: `游-${version}`, animation: "idle/a.webm", pack_key: "a" }],
          },
        },
      }),
    ),
    [`characters/${folder}/idle/a.webm`]: new Uint8Array([byte, 1, 2, 3]),
  };
}

async function fingerprint(file) {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

test("apply 恢复：换目录前崩溃时保留旧版与 previous，丢弃 staging", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await prepareApplyCrash(dir, "before-swap");

    const { svc, events } = await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.match(
      await readFile(path.join(previousRoot(dir), "debug/debug.js"), "utf8"),
      /v1/,
    );
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(path.join(updateRoot(dir), "staging")), false);
    assert.ok(events.some((item) => item.event === "update-recovery-rolled-back"));
    assert.equal(svc.get().current, NEXT2);
  });
});

test("apply 恢复：旧 previous 仅移到备份后崩溃会还原 previous", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await prepareApplyCrash(dir, "previous-backed-up");

    await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.match(
      await readFile(path.join(previousRoot(dir), "debug/debug.js"), "utf8"),
      /v1/,
    );
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(path.join(updateRoot(dir), ".previous-old-txn-previous-backed-up")), false);
    assert.equal(existsSync(journalFile(dir)), false);
  });
});

test("apply 恢复：旧 applied 移到 previous 后崩溃会同时还原 applied 与 previous", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await prepareApplyCrash(dir, "applied-moved");

    await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.match(
      await readFile(path.join(previousRoot(dir), "debug/debug.js"), "utf8"),
      /v1/,
    );
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(journalFile(dir)), false);
  });
});

test("apply 恢复：新 applied 已换入但 state 未写时整笔回滚", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await prepareApplyCrash(dir, "before-state");

    const { events } = await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal(existsSync(path.join(appliedRoot(dir), MARKER)), false);
    assert.match(
      await readFile(path.join(previousRoot(dir), "debug/debug.js"), "utf8"),
      /v1/,
    );
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(journalFile(dir)), false);
    const broken = await readdir(path.join(updateRoot(dir), "broken"));
    assert.ok(broken.some((name) => name.includes("apply-rollback")));
    assert.ok(events.some((item) => item.event === "update-recovery-rolled-back"));
  });
});

test("apply 恢复：新 applied 与 state 均已落盘时完成提交收尾", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await prepareApplyCrash(dir, "after-state");

    const { svc, events } = await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v3/);
    assert.equal(existsSync(path.join(appliedRoot(dir), MARKER)), false);
    assert.match(
      await readFile(path.join(previousRoot(dir), "debug/debug.js"), "utf8"),
      /v2/,
    );
    assert.equal((await readState(dir)).version, NEXT3);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(
      existsSync(path.join(updateRoot(dir), ".previous-old-txn-after-state")),
      false,
    );
    assert.ok(events.some((item) => item.event === "update-recovery-committed"));
    assert.equal(svc.get().current, NEXT3);
  });
});

test("apply 恢复：已提交后的清理失败不阻断更新，下次启动可重试清理", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const fixture = await prepareApplyCrash(dir, "after-state");
    const backup = path.join(updateRoot(dir), fixture.previousBackup);
    const events = [];
    let failCleanup = true;
    class CleanupFailingUpdateService extends UpdateService {
      async removeCommittedApplyPath(target, options) {
        if (failCleanup && target === backup) throw new Error("EBUSY: 模拟清理占用");
        return super.removeCommittedApplyPath(target, options);
      }
    }
    const opts = {
      inboxDir: path.join(dir, "updates"),
      appliedDir: path.join(dir, "update"),
      packaged: false,
      onDiagnostic: (level, event, data, error) =>
        events.push({ level, event, data, error }),
    };

    const svc = new CleanupFailingUpdateService(opts);
    await svc.init();
    assert.equal(svc.get().blocked, false);
    assert.equal(svc.get().current, NEXT3);
    assert.equal(await svc.rendererRoot("/fallback"), appliedRoot(dir));
    assert.equal(existsSync(journalFile(dir)), true, "清理未完成时保留事务，便于下次重试");
    assert.equal(existsSync(backup), true);
    assert.ok(
      events.some(
        (item) =>
          item.level === "warn" &&
          item.event === "update-recovery-cleanup-failed" &&
          item.data.target === "previous-backup",
      ),
    );
    assert.ok(events.some((item) => item.event === "update-recovery-committed"));

    failCleanup = false;
    const retryEvents = [];
    const retried = new CleanupFailingUpdateService({
      ...opts,
      onDiagnostic: (level, event, data, error) =>
        retryEvents.push({ level, event, data, error }),
    });
    await retried.init();
    assert.equal(retried.get().blocked, false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(backup), false);
    assert.ok(retryEvents.some((item) => item.event === "update-recovery-committed"));
  });
});

test("apply 恢复：state 已提交且 marker 已清理，仅剩 journal 时仍按提交恢复", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await prepareApplyCrash(dir, "after-marker-clean");

    await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v3/);
    assert.equal((await readState(dir)).version, NEXT3);
    assert.equal(existsSync(journalFile(dir)), false);
  });
});

test("apply 恢复：旧提交 marker 清理残留时开启的新事务不得隔离仍有效的 applied", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const priorState = await readState(dir);
    await writeFile(
      path.join(appliedRoot(dir), MARKER),
      JSON.stringify({
        id: "committed-before-next-apply",
        version: priorState.version,
        appliedAt: priorState.appliedAt,
      }),
    );
    await prepareApplyCrash(dir, "before-swap");

    const { svc } = await initWithDiagnostics(dir);

    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(path.join(appliedRoot(dir), MARKER)), false);
    assert.equal(await svc.rendererRoot("/fallback"), appliedRoot(dir));
    assert.equal(svc.get().blocked, false);
  });
});

test("apply 恢复：state 未写时撤销已装角色，既有角色回退、新角色清除", async () => {
  await withTmp(async (dir) => {
    const charactersRoot = path.join(dir, "characters");
    await setupTwoVersions(dir, { charactersRoot });

    await installEntries(directCharacterFiles("fish", "1.0.0", 1), charactersRoot, "hot_fish");
    const oldHash = await fingerprint(path.join(charactersRoot, "hot_fish", "index.json"));
    const baselines = [
      { id: "hot_fish", oldDirExists: true, oldIndexSha256: oldHash },
      { id: "hot_bird", oldDirExists: false },
    ];
    await prepareApplyCrash(dir, "before-state", { characters: baselines });

    await installEntries(directCharacterFiles("fish", "2.0.0", 2), charactersRoot, "hot_fish");
    await installEntries(directCharacterFiles("bird", "1.0.0", 3), charactersRoot, "hot_bird");
    assert.equal((await loadInstalledAt(charactersRoot, "hot_fish"))?.meta.version, "2.0.0");
    assert.equal((await loadInstalledAt(charactersRoot, "hot_bird"))?.meta.version, "1.0.0");

    await initWithDiagnostics(dir, { charactersRoot });

    assert.equal((await loadInstalledAt(charactersRoot, "hot_fish"))?.meta.version, "1.0.0");
    assert.equal(await fingerprint(path.join(charactersRoot, "hot_fish", "index.json")), oldHash);
    assert.equal(existsSync(path.join(charactersRoot, "hot_bird")), false);
    assert.equal(await loadInstalledAt(charactersRoot, "hot_bird"), undefined);
    assert.equal((await readState(dir)).version, NEXT2);
  });
});

test("apply 恢复：首次热更新没有旧 applied，换目录前崩溃时撤销 staging", async () => {
  await withTmp(async (dir) => {
    const svc = service(dir);
    await svc.init();
    const id = "txn-first-before-swap";
    const appliedAt = 1000;
    const marker = { id, version: NEXT, appliedAt };
    const stagingRenderer = path.join(updateRoot(dir), "staging", "renderer");
    await writeRendererDir(stagingRenderer, "v1", marker);
    await writeJournal(dir, {
      version: 1,
      id,
      op: "apply",
      startedAt: 1,
      nextState: {
        version: NEXT,
        appliedAt,
        previous: { version: APP_VERSION, appliedAt: 0 },
        pendingVerify: true,
        verifyAttempts: 0,
        characters: [],
      },
      characters: [],
      requiresRestart: false,
      hadApplied: false,
      hadPrevious: false,
    });

    await initWithDiagnostics(dir);
    assert.equal(existsSync(appliedRoot(dir)), false);
    assert.equal(existsSync(previousRoot(dir)), false);
    assert.equal(existsSync(stateFile(dir)), false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(stagingRenderer), false);
  });
});

test("apply 恢复：首次热更新新 applied 已换入但 state 未写时撤销新版本", async () => {
  await withTmp(async (dir) => {
    const svc = service(dir);
    await svc.init();
    const id = "txn-first-before-state";
    const appliedAt = 2000;
    const marker = { id, version: NEXT, appliedAt };
    const stagingRenderer = path.join(updateRoot(dir), "staging", "renderer");
    await writeRendererDir(stagingRenderer, "v1", marker);
    await rename(stagingRenderer, appliedRoot(dir));
    await writeJournal(dir, {
      version: 1,
      id,
      op: "apply",
      startedAt: 1,
      nextState: {
        version: NEXT,
        appliedAt,
        previous: { version: APP_VERSION, appliedAt: 0 },
        pendingVerify: true,
        verifyAttempts: 0,
        characters: [],
      },
      characters: [],
      requiresRestart: false,
      hadApplied: false,
      hadPrevious: false,
    });

    const { svc: recovered } = await initWithDiagnostics(dir);
    assert.equal(existsSync(appliedRoot(dir)), false);
    assert.equal(existsSync(previousRoot(dir)), false);
    assert.equal(existsSync(stateFile(dir)), false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(await recovered.rendererRoot("/fallback"), "/fallback");
  });
});

test("apply 恢复：首次热更新 state 已落盘时完成提交，不要求存在 previous", async () => {
  await withTmp(async (dir) => {
    const svc = service(dir);
    await svc.init();
    const id = "txn-first-committed";
    const appliedAt = 3000;
    const marker = { id, version: NEXT, appliedAt };
    const stagingRenderer = path.join(updateRoot(dir), "staging", "renderer");
    await writeRendererDir(stagingRenderer, "v1", marker);
    await rename(stagingRenderer, appliedRoot(dir));
    const nextState = {
      version: NEXT,
      appliedAt,
      previous: { version: APP_VERSION, appliedAt: 0 },
      pendingVerify: true,
      verifyAttempts: 0,
      characters: [],
    };
    await writeState(dir, nextState);
    await writeJournal(dir, {
      version: 1,
      id,
      op: "apply",
      startedAt: 1,
      nextState,
      characters: [],
      requiresRestart: false,
      hadApplied: false,
      hadPrevious: false,
    });

    const { svc: recovered } = await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
    assert.equal(existsSync(path.join(appliedRoot(dir), MARKER)), false);
    assert.equal(existsSync(previousRoot(dir)), false);
    assert.equal((await readState(dir)).version, NEXT);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(recovered.get().current, NEXT);
  });
});

test("apply 恢复：新 applied 只有半份但 marker 匹配时仍按未提交回滚", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await prepareApplyCrash(dir, "before-state");
    await rm(path.join(appliedRoot(dir), "pet", "pet.js"));

    await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.match(
      await readFile(path.join(previousRoot(dir), "debug/debug.js"), "utf8"),
      /v1/,
    );
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(journalFile(dir)), false);
  });
});

test("apply 恢复：旧 previous 只有半份时隔离取证，不把它留在回退位", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await prepareApplyCrash(dir, "before-swap");
    await rm(path.join(previousRoot(dir), "pet", "pet.js"));

    const { events } = await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(previousRoot(dir)), false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.ok(events.some((item) => item.event === "update-recovery-previous-incomplete"));
    const broken = await readdir(path.join(updateRoot(dir), "broken"));
    assert.ok(broken.some((name) => name.includes("previous-incomplete")));
  });
});

test("apply 恢复：备份的 previous 只有半份时不覆盖 previous，改为隔离", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const fixture = await prepareApplyCrash(dir, "applied-moved");
    const backup = path.join(updateRoot(dir), fixture.previousBackup);
    await rm(path.join(backup, "pet", "pet.js"));

    const { events } = await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(backup), false);
    assert.equal(existsSync(previousRoot(dir)), false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.ok(events.some((item) => item.event === "update-recovery-previous-incomplete"));
  });
});

test("apply 恢复：角色安装失败时撤销已换渲染层并清理事务", async () => {
  await withTmp(async (dir) => {
    const charactersRoot = path.join(dir, "characters");
    await setupTwoVersions(dir, { charactersRoot });
    const svc = service(dir, { charactersRoot });
    await svc.init();
    await drop(dir, NEXT3, {
      ...required("bad"),
      "characters/bad/character.json": enc("{ broken json"),
    });
    assert.equal((await svc.check()).phase, "available");

    const result = await svc.apply();
    assert.equal(result.ok, false);
    assert.equal(result.phase, "error");
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.match(
      await readFile(path.join(previousRoot(dir), "debug/debug.js"), "utf8"),
      /v1/,
    );
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(path.join(updateRoot(dir), "staging")), false);
  });
});

test("rollback 恢复：日志已写但目录未移动时取消回退并保持当前版本", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const priorState = await readState(dir);
    await writeJournal(dir, {
      version: 1,
      id: "txn-rollback",
      op: "rollback",
      startedAt: 1,
      priorState,
      targetState: {
        version: priorState.previous.version,
        appliedAt: priorState.previous.appliedAt,
      },
      brokenStamp: "rollback-stamp",
    });

    const { events } = await initWithDiagnostics(dir);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.match(
      await readFile(path.join(previousRoot(dir), "debug/debug.js"), "utf8"),
      /v1/,
    );
    assert.equal(existsSync(journalFile(dir)), false);
    assert.ok(events.some((item) => item.event === "update-recovery-cleaned"));
  });
});

test("rollback 恢复：当前 applied 已移到 broken 后补齐上一版与状态", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const priorState = await readState(dir);
    const stamp = "rollback-stamp";
    const brokenApplied = path.join(updateRoot(dir), "broken", stamp, "applied");
    await mkdir(path.dirname(brokenApplied), { recursive: true });
    await rename(appliedRoot(dir), brokenApplied);
    await writeJournal(dir, {
      version: 1,
      id: "txn-rollback",
      op: "rollback",
      startedAt: 1,
      priorState,
      targetState: {
        version: priorState.previous.version,
        appliedAt: priorState.previous.appliedAt,
      },
      brokenStamp: stamp,
    });

    const { events } = await initWithDiagnostics(dir);
    assert.equal((await readState(dir)).version, NEXT);
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
    assert.equal(existsSync(previousRoot(dir)), false);
    assert.match(
      await readFile(path.join(brokenApplied, "debug/debug.js"), "utf8"),
      /v2/,
    );
    assert.equal(existsSync(journalFile(dir)), false);
    assert.ok(events.some((item) => item.event === "update-recovery-committed"));
  });
});

test("rollback 恢复：上一版已换入但 state 尚未写时补齐回退状态", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const priorState = await readState(dir);
    const stamp = "rollback-stamp";
    const brokenApplied = path.join(updateRoot(dir), "broken", stamp, "applied");
    await mkdir(path.dirname(brokenApplied), { recursive: true });
    await rename(appliedRoot(dir), brokenApplied);
    await rename(previousRoot(dir), appliedRoot(dir));
    await writeJournal(dir, {
      version: 1,
      id: "txn-rollback",
      op: "rollback",
      startedAt: 1,
      priorState,
      targetState: {
        version: priorState.previous.version,
        appliedAt: priorState.previous.appliedAt,
      },
      brokenStamp: stamp,
    });

    await initWithDiagnostics(dir);
    assert.equal((await readState(dir)).version, NEXT);
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
    assert.equal(existsSync(journalFile(dir)), false);
  });
});

test("rollback 恢复：回退状态与上一版已就绪但 journal 未清理时补齐收尾", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const priorState = await readState(dir);
    const targetState = {
      version: priorState.previous.version,
      appliedAt: priorState.previous.appliedAt,
    };
    const stamp = "rollback-stamp";
    const brokenApplied = path.join(updateRoot(dir), "broken", stamp, "applied");
    await mkdir(path.dirname(brokenApplied), { recursive: true });
    await rename(appliedRoot(dir), brokenApplied);
    await rename(previousRoot(dir), appliedRoot(dir));
    await writeState(dir, targetState);
    await writeJournal(dir, {
      version: 1,
      id: "txn-rollback",
      op: "rollback",
      startedAt: 1,
      priorState,
      targetState,
      brokenStamp: stamp,
    });

    const { events } = await initWithDiagnostics(dir);
    assert.equal((await readState(dir)).version, NEXT);
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.ok(events.some((item) => item.event === "update-recovery-committed"));
  });
});

test("rollback 恢复：上一版缺失时还原回退前版本、保留 prior state 并记录失败", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const priorState = await readState(dir);
    const stamp = "rollback-stamp";
    const brokenApplied = path.join(updateRoot(dir), "broken", stamp, "applied");
    await mkdir(path.dirname(brokenApplied), { recursive: true });
    await rename(appliedRoot(dir), brokenApplied);
    await rm(previousRoot(dir), { recursive: true, force: true });
    await writeJournal(dir, {
      version: 1,
      id: "txn-rollback",
      op: "rollback",
      startedAt: 1,
      priorState,
      targetState: {
        version: priorState.previous.version,
        appliedAt: priorState.previous.appliedAt,
      },
      brokenStamp: stamp,
    });

    const { events } = await initWithDiagnostics(dir);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.ok(events.some((item) => item.event === "update-recovery-rollback-target-missing"));
    assert.ok(events.some((item) => item.event === "update-recovery-rolled-back"));
  });
});

test("rollback 恢复：上一版只有半份时还原回退前版本并隔离半成品", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const priorState = await readState(dir);
    const stamp = "rollback-half-previous";
    const brokenApplied = path.join(updateRoot(dir), "broken", stamp, "applied");
    await mkdir(path.dirname(brokenApplied), { recursive: true });
    await rename(appliedRoot(dir), brokenApplied);
    await rm(path.join(previousRoot(dir), "pet", "pet.js"));
    await writeJournal(dir, {
      version: 1,
      id: "txn-rollback",
      op: "rollback",
      startedAt: 1,
      priorState,
      targetState: {
        version: priorState.previous.version,
        appliedAt: priorState.previous.appliedAt,
      },
      brokenStamp: stamp,
    });

    const { events } = await initWithDiagnostics(dir);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal(existsSync(previousRoot(dir)), false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.ok(events.some((item) => item.event === "update-recovery-rollback-target-missing"));
    const broken = await readdir(path.join(updateRoot(dir), "broken"));
    assert.ok(broken.some((name) => name.includes("rollback-previous-incomplete")));
  });
});

test("rollback 恢复：回退到安装版本（无 previous 目录）时补完状态清理", async () => {
  await withTmp(async (dir) => {
    await setupVersion(dir, NEXT, "v1");
    const priorState = await readState(dir);
    const stamp = "rollback-install";
    const brokenApplied = path.join(updateRoot(dir), "broken", stamp, "applied");
    await mkdir(path.dirname(brokenApplied), { recursive: true });
    await rename(appliedRoot(dir), brokenApplied);
    await writeJournal(dir, {
      version: 1,
      id: "txn-rollback-install",
      op: "rollback",
      startedAt: 1,
      priorState,
      brokenStamp: stamp,
    });

    const { svc } = await initWithDiagnostics(dir);
    assert.equal(existsSync(stateFile(dir)), false);
    assert.equal(existsSync(appliedRoot(dir)), false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(svc.get().current, APP_VERSION);
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");
  });
});

test("损坏的事务日志 fail-closed：保留证据并阻止继续应用更新", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await writeFile(journalFile(dir), "{ not json");
    await mkdir(path.join(updateRoot(dir), "staging"), { recursive: true });
    await writeFile(path.join(updateRoot(dir), "staging", "evidence.txt"), "keep");

    const { svc, events } = await initWithDiagnostics(dir);
    assert.equal(existsSync(journalFile(dir)), true);
    assert.equal(
      existsSync(path.join(updateRoot(dir), "staging", "evidence.txt")),
      true,
    );
    assert.ok(events.some((item) => item.event === "update-recovery-failed" && item.level === "error"));
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");

    await drop(dir, NEXT3, required("v3"));
    await svc.check();
    const result = await svc.apply();
    assert.equal(result.ok, false);
    assert.match(result.message, /上次更新事务尚未恢复/);
    assert.equal(existsSync(journalFile(dir)), true);
  });
});

test("恢复失败会阻断 applied；修复日志后恢复成功会解除阻断", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const fixture = await prepareApplyCrash(dir, "before-swap");
    await writeFile(journalFile(dir), "{ not json");

    const svc = service(dir);
    await svc.init();
    assert.equal(existsSync(journalFile(dir)), true);
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");

    await writeFile(journalFile(dir), JSON.stringify(fixture.transaction, null, 2));
    await svc.init();
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal((await svc.rendererRoot("/fallback")).endsWith("applied"), true);
  });
});

test("安装包版本高于旧热更新版本时，归档 applied/previous/state 并回落安装版本", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const staleState = {
      version: "0.0.1",
      appliedAt: 100,
      previous: { version: "0.0.0", appliedAt: 90 },
      characters: ["hot_fish"],
    };
    await writeState(dir, staleState);
    await writeFile(path.join(updateRoot(dir), "version.json"), JSON.stringify(staleState));
    await mkdir(path.join(updateRoot(dir), "staging"), { recursive: true });
    await writeFile(path.join(updateRoot(dir), "staging", "old.txt"), "old");

    const { svc, events } = await initWithDiagnostics(dir);
    assert.equal(existsSync(appliedRoot(dir)), false);
    assert.equal(existsSync(previousRoot(dir)), false);
    assert.equal(existsSync(stateFile(dir)), false);
    assert.equal(existsSync(path.join(updateRoot(dir), "version.json")), false);
    assert.equal(existsSync(path.join(updateRoot(dir), "staging")), false);
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");
    assert.equal(svc.get().current, APP_VERSION);
    assert.deepEqual(svc.updatedCharacters(), []);

    const event = events.find((item) => item.event === "update-stale-hot-state-discarded");
    assert.ok(event);
    assert.equal(event.data.staleVersion, "0.0.1");
    assert.equal(event.data.appVersion, APP_VERSION);
    assert.match(event.data.archive, /stale-hot-state/);
    assert.ok(existsSync(path.join(event.data.archive, "applied", "debug/debug.js")));
    assert.ok(existsSync(path.join(event.data.archive, "previous", "debug/debug.js")));
    assert.ok(existsSync(path.join(event.data.archive, "state.json")));
  });
});

test("更高版本归档旧热更新时，解除此前恢复失败留下的 fail-closed 阻断", async () => {
  await withTmp(async (dir) => {
    await mkdir(updateRoot(dir), { recursive: true });
    await writeRendererDir(appliedRoot(dir), "v1");
    await writeRendererDir(previousRoot(dir), "v0");
    await writeState(dir, {
      version: "0.0.1",
      appliedAt: 1,
      previous: { version: "0.0.0", appliedAt: 0 },
    });
    await writeFile(journalFile(dir), "{ not json");
    await mkdir(path.join(updateRoot(dir), "staging"), { recursive: true });
    await writeFile(path.join(updateRoot(dir), "staging", "old.txt"), "old");

    const { svc, events } = await initWithDiagnostics(dir);
    const event = events.find((item) => item.event === "update-stale-hot-state-discarded");
    assert.ok(event);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(path.join(event.data.archive, "transaction.json")), true);
    assert.equal(existsSync(path.join(event.data.archive, "applied")), true);
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");

    // 阻断标记必须在归档成功后解除，不能永久拒绝后续有效的 applied。
    await writeRendererDir(appliedRoot(dir), "probe");
    assert.equal(await svc.rendererRoot("/fallback"), appliedRoot(dir));
  });
});

test("runFlow 串行化整段更新流程，流程内可重入且外部调用按顺序排队", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const svc = service(dir);
    await svc.init();
    await drop(dir, NEXT3, required("v3"));
    assert.equal((await svc.check()).phase, "available");

    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let releaseFlow;
    const gate = new Promise((resolve) => {
      releaseFlow = resolve;
    });
    const order = [];

    const flow = svc.runFlow(async () => {
      signalStarted();
      await gate;
      order.push("flow-apply");
      const applied = await svc.apply();
      order.push("flow-confirm");
      await svc.confirm();
      order.push("flow-end");
      return applied;
    });
    await started;
    assert.equal(svc.isBusy(), true);

    const queuedCheck = svc.check().then((state) => {
      order.push("external-check");
      return state;
    });
    const queuedApply = svc.apply().then((result) => {
      order.push("external-apply");
      return result;
    });
    const queuedRollback = svc.rollback("排队回滚").then((root) => {
      order.push("external-rollback");
      return root;
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(order, []);
    releaseFlow();

    const [flowResult, checked, externalApply, back] = await Promise.all([
      flow,
      queuedCheck,
      queuedApply,
      queuedRollback,
    ]);
    assert.equal(flowResult.ok, true);
    assert.deepEqual(order, [
      "flow-apply",
      "flow-confirm",
      "flow-end",
      "external-check",
      "external-apply",
      "external-rollback",
    ]);
    assert.equal(checked.phase, "idle");
    assert.equal(externalApply.ok, false);
    assert.match(externalApply.message, /没有可应用的更新/);
    assert.ok(back?.endsWith("applied"));
    assert.equal(svc.needsVerification(), false);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal(svc.isBusy(), false);
  });
});

test("watch 在 runFlow 期间跳过投递箱补查", async () => {
  await withTmp(async (dir) => {
    const svc = service(dir);
    await svc.init();
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let releaseFlow;
    const gate = new Promise((resolve) => {
      releaseFlow = resolve;
    });
    const flow = svc.runFlow(async () => {
      signalStarted();
      await gate;
      return "ok";
    });
    await started;

    let changes = 0;
    const stop = svc.watch(() => {
      changes += 1;
    });
    try {
      await drop(dir, NEXT, required("v1"));
      await new Promise((resolve) => setTimeout(resolve, 750));
      assert.equal(svc.isBusy(), true);
      assert.equal(changes, 0);
    } finally {
      releaseFlow();
      await flow;
      stop();
    }
  });
});

test("并发 apply+apply 串行：第二次看到包已被消费", async () => {
  await withTmp(async (dir) => {
    await setupVersion(dir, NEXT, "v1");
    const svc = service(dir);
    await svc.init();
    await drop(dir, NEXT2, required("v2"));
    await svc.check();

    const [first, second] = await Promise.all([svc.apply(), svc.apply()]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, false);
    assert.match(second.message, /没有可应用的更新/);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
  });
});

test("并发 apply+rollback 串行：回滚在应用完成后再执行", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const svc = service(dir);
    await svc.init();
    await drop(dir, NEXT3, required("v3"));
    await svc.check();

    const applying = svc.apply();
    const rollingBack = svc.rollback("并发回滚");
    const [applied, back] = await Promise.all([applying, rollingBack]);
    assert.equal(applied.ok, true);
    assert.ok(back?.endsWith("applied"));
    assert.equal((await readState(dir)).version, NEXT2);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal(existsSync(journalFile(dir)), false);
  });
});

test("并发 apply+check 串行：check 不会提前清掉待应用包", async () => {
  await withTmp(async (dir) => {
    await setupVersion(dir, NEXT, "v1");
    const svc = service(dir);
    await svc.init();
    await drop(dir, NEXT2, required("v2"));
    await svc.check();

    const applying = svc.apply();
    const checking = svc.check();
    const [applied, checked] = await Promise.all([applying, checking]);
    assert.equal(applied.ok, true);
    assert.equal(checked.phase, "idle");
    assert.equal((await readState(dir)).version, NEXT2);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
  });
});

test("devDistRoot：apply 更新 main/preload 并在提交后清理 staging 备份", async () => {
  await withTmp(async (dir) => {
    const dist = path.join(dir, "dist");
    await mkdir(path.join(dist, "main", "nested"), { recursive: true });
    await mkdir(path.join(dist, "preload"), { recursive: true });
    await writeFile(path.join(dist, "main", "a.js"), "old-main-a");
    await writeFile(path.join(dist, "main", "nested", "mod.js"), "old-mod");
    await writeFile(path.join(dist, "main", "keep.js"), "keep");
    await writeFile(path.join(dist, "preload", "p.js"), "old-preload");

    const svc = service(dir, { devDistRoot: dist });
    await svc.init();
    await drop(dir, NEXT, {
      ...required("v1"),
      "main/a.js": enc("new-main-a"),
      "main/nested/mod.js": enc("new-mod"),
      "main/new.js": enc("new-main"),
      "preload/p.js": enc("new-preload"),
      "preload/new.js": enc("new-preload-file"),
    });
    assert.equal((await svc.check()).phase, "available");
    const result = await svc.apply();
    assert.equal(result.ok, true);
    assert.equal(result.phase, "needs-restart");

    assert.equal(await readFile(path.join(dist, "main", "a.js"), "utf8"), "new-main-a");
    assert.equal(
      await readFile(path.join(dist, "main", "nested", "mod.js"), "utf8"),
      "new-mod",
    );
    assert.equal(await readFile(path.join(dist, "main", "keep.js"), "utf8"), "keep");
    assert.equal(await readFile(path.join(dist, "main", "new.js"), "utf8"), "new-main");
    assert.equal(await readFile(path.join(dist, "preload", "p.js"), "utf8"), "new-preload");
    assert.equal(
      await readFile(path.join(dist, "preload", "new.js"), "utf8"),
      "new-preload-file",
    );
    assert.equal(existsSync(path.join(updateRoot(dir), "staging")), false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal((await readState(dir)).version, NEXT);
    assert.equal(svc.get().blocked, false);
  });
});

test("devDistRoot：main 写入失败时补偿旧文件并撤销渲染层", async () => {
  await withTmp(async (dir) => {
    await setupVersion(dir, NEXT, "v1");
    const dist = path.join(dir, "dist");
    await mkdir(path.join(dist, "main"), { recursive: true });
    await mkdir(path.join(dist, "preload"), { recursive: true });
    await writeFile(path.join(dist, "main", "a.js"), "old-main-a");
    await writeFile(path.join(dist, "main", "zz-blocked"), "blocker");
    await writeFile(path.join(dist, "preload", "p.js"), "old-preload");

    const svc = service(dir, { devDistRoot: dist });
    await svc.init();
    await drop(dir, NEXT2, {
      ...required("v2"),
      "main/a.js": enc("new-main-a"),
      "main/zz-blocked/b.js": enc("new-blocked"),
      "preload/p.js": enc("new-preload"),
    });
    await svc.check();
    const result = await svc.apply();
    assert.equal(result.ok, false);
    assert.equal(result.phase, "error");
    assert.match(result.message, /更新失败/);

    assert.equal(await readFile(path.join(dist, "main", "a.js"), "utf8"), "old-main-a");
    assert.equal(await readFile(path.join(dist, "main", "zz-blocked"), "utf8"), "blocker");
    assert.equal(await readFile(path.join(dist, "preload", "p.js"), "utf8"), "old-preload");
    assert.equal(existsSync(path.join(dist, "main", "zz-blocked", "b.js")), false);
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
    assert.equal((await readState(dir)).version, NEXT);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(path.join(updateRoot(dir), "staging")), false);
    const broken = await readdir(path.join(updateRoot(dir), "broken"));
    assert.ok(broken.some((name) => name.includes("apply-rollback")));
    assert.ok(broken.some((name) => name.includes("apply-aborted-staging")));
  });
});

test("devDistRoot 崩溃恢复：state 未提交时还原旧 main/preload 并清掉新文件", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const dist = path.join(dir, "dist");
    await mkdir(path.join(dist, "main"), { recursive: true });
    await mkdir(path.join(dist, "preload"), { recursive: true });
    await writeFile(path.join(dist, "main", "a.js"), "old-main-a");
    await writeFile(path.join(dist, "preload", "p.js"), "old-preload");

    const staging = path.join(updateRoot(dir), "staging");
    await mkdir(path.join(staging, ".main-backup", "main"), { recursive: true });
    await mkdir(path.join(staging, ".main-backup", "preload"), { recursive: true });
    await mkdir(path.join(staging, "main"), { recursive: true });
    await writeFile(path.join(staging, ".main-backup", "main", "a.js"), "old-main-a");
    await writeFile(path.join(staging, ".main-backup", "preload", "p.js"), "old-preload");
    await writeFile(path.join(staging, "main", "a.js"), "new-main-a");
    await writeFile(path.join(staging, "main", "new.js"), "new-main");

    const mainFiles = [
      { bucket: "main", rel: "a.js", existed: true },
      { bucket: "main", rel: "new.js", existed: false },
      { bucket: "preload", rel: "p.js", existed: true },
    ];
    await prepareApplyCrash(dir, "before-state", { mainFiles });
    await writeFile(path.join(dist, "main", "a.js"), "new-main-a");
    await writeFile(path.join(dist, "main", "new.js"), "new-main");
    await writeFile(path.join(dist, "preload", "p.js"), "new-preload");

    await initWithDiagnostics(dir, { devDistRoot: dist });
    assert.equal(await readFile(path.join(dist, "main", "a.js"), "utf8"), "old-main-a");
    assert.equal(existsSync(path.join(dist, "main", "new.js")), false);
    assert.equal(await readFile(path.join(dist, "preload", "p.js"), "utf8"), "old-preload");
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(staging), false);
  });
});

test("devDistRoot 崩溃恢复：state 已提交时保留新 main/preload 并清理备份", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const dist = path.join(dir, "dist");
    await mkdir(path.join(dist, "main"), { recursive: true });
    await mkdir(path.join(dist, "preload"), { recursive: true });
    await writeFile(path.join(dist, "main", "a.js"), "old-main-a");
    await writeFile(path.join(dist, "preload", "p.js"), "old-preload");

    const staging = path.join(updateRoot(dir), "staging");
    await mkdir(path.join(staging, ".main-backup", "main"), { recursive: true });
    await mkdir(path.join(staging, ".main-backup", "preload"), { recursive: true });
    await writeFile(path.join(staging, ".main-backup", "main", "a.js"), "old-main-a");
    await writeFile(path.join(staging, ".main-backup", "preload", "p.js"), "old-preload");
    const mainFiles = [
      { bucket: "main", rel: "a.js", existed: true },
      { bucket: "preload", rel: "p.js", existed: true },
    ];
    await prepareApplyCrash(dir, "after-state", { mainFiles });
    await writeFile(path.join(dist, "main", "a.js"), "new-main-a");
    await writeFile(path.join(dist, "preload", "p.js"), "new-preload");

    await initWithDiagnostics(dir, { devDistRoot: dist });
    assert.equal(await readFile(path.join(dist, "main", "a.js"), "utf8"), "new-main-a");
    assert.equal(await readFile(path.join(dist, "preload", "p.js"), "utf8"), "new-preload");
    assert.equal((await readState(dir)).version, NEXT3);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(staging), false);
  });
});

test("init 恢复失败不清理 broken/staging、不改写 state 或自增 pendingVerify", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const initial = await readState(dir);
    await writeState(dir, {
      ...initial,
      pendingVerify: true,
      verifyAttempts: 1,
    });
    const stateBefore = await readFile(stateFile(dir), "utf8");
    await writeFile(journalFile(dir), "{ not json");

    const staging = path.join(updateRoot(dir), "staging");
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, "evidence.txt"), "keep");
    const brokenRoot = path.join(updateRoot(dir), "broken");
    for (let i = 0; i < 5; i += 1) {
      await mkdir(path.join(brokenRoot, `evidence-${i}`), { recursive: true });
    }

    const { svc, events } = await initWithDiagnostics(dir);
    assert.equal(existsSync(journalFile(dir)), true);
    assert.equal(await readFile(journalFile(dir), "utf8"), "{ not json");
    assert.equal(await readFile(path.join(staging, "evidence.txt"), "utf8"), "keep");
    assert.deepEqual(
      (await readdir(brokenRoot)).sort(),
      ["evidence-0", "evidence-1", "evidence-2", "evidence-3", "evidence-4"],
    );
    assert.equal(await readFile(stateFile(dir), "utf8"), stateBefore);
    assert.equal((await readState(dir)).verifyAttempts, 1);
    assert.equal(svc.needsVerification(), false);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");
    assert.equal(svc.get().current, APP_VERSION);
    assert.equal(svc.get().blocked, true);
    assert.equal(svc.get().phase, "error");
    assert.match(svc.get().error, /更新事务恢复失败/);
    assert.ok(events.some((item) => item.event === "update-recovery-failed"));
  });
});

test("损坏 state.json + 完整 applied 时 fail-closed 并保留现场", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const corruptState = "{broken state";
    await writeFile(stateFile(dir), corruptState);
    const legacyFile = path.join(updateRoot(dir), "version.json");
    const legacy = JSON.stringify({ version: NEXT3, appliedAt: 123 });
    await writeFile(legacyFile, legacy);
    const staging = path.join(updateRoot(dir), "staging");
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, "evidence.txt"), "keep");

    const { svc, events } = await initWithDiagnostics(dir);
    assert.equal(await readFile(stateFile(dir), "utf8"), corruptState);
    assert.equal(await readFile(legacyFile, "utf8"), legacy);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal(await readFile(path.join(staging, "evidence.txt"), "utf8"), "keep");
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");
    assert.equal(svc.get().current, APP_VERSION);
    assert.equal(svc.get().blocked, true);
    assert.equal(svc.get().phase, "error");
    assert.match(svc.get().error, /更新状态文件损坏/);
    assert.ok(
      events.some(
        (item) =>
          item.event === "update-state-unreadable" && item.level === "warn",
      ),
    );
    assert.equal(
      events.some((item) => item.event === "update-stale-hot-state-discarded"),
      false,
    );

    await drop(dir, NEXT3, required("v3"));
    const checked = await svc.check();
    assert.equal(checked.phase, "error");
    assert.equal(checked.blocked, true);
    const result = await svc.apply();
    assert.equal(result.ok, false);
    assert.match(result.message, /更新状态文件损坏/);
    assert.equal(await readFile(stateFile(dir), "utf8"), corruptState);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
  });
});

test("旧版 version.json 仍可正常迁移为 state.json", async () => {
  await withTmp(async (dir) => {
    await setupVersion(dir, NEXT, "v1");
    await rm(stateFile(dir));
    const legacyFile = path.join(updateRoot(dir), "version.json");
    await writeFile(legacyFile, JSON.stringify({ version: NEXT, appliedAt: 456 }));

    const { svc } = await initWithDiagnostics(dir);
    assert.equal(existsSync(stateFile(dir)), true);
    assert.equal(existsSync(legacyFile), false);
    assert.equal((await readState(dir)).version, NEXT);
    assert.equal((await readState(dir)).appliedAt, 456);
    assert.equal(svc.get().current, NEXT);
    assert.equal(svc.get().blocked, false);
    assert.equal(await svc.rendererRoot("/fallback"), appliedRoot(dir));
  });
});

test("角色库事务恢复失败会阻断 init/apply 并保留更新现场", async () => {
  await withTmp(async (dir) => {
    const charactersRoot = path.join(dir, "characters");
    await setupTwoVersions(dir, { charactersRoot });
    const initial = await readState(dir);
    await writeState(dir, {
      ...initial,
      pendingVerify: true,
      verifyAttempts: 0,
    });
    const stateBefore = await readFile(stateFile(dir), "utf8");

    const transactionDir = path.join(charactersRoot, ".transactions");
    await mkdir(transactionDir, { recursive: true });
    const badJournal = path.join(transactionDir, "fish.json");
    await writeFile(badJournal, "{ not json");
    const staging = path.join(updateRoot(dir), "staging");
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, "evidence.txt"), "keep");
    const brokenRoot = path.join(updateRoot(dir), "broken");
    for (let i = 0; i < 4; i += 1) {
      await mkdir(path.join(brokenRoot, `evidence-${i}`), { recursive: true });
    }

    const { svc, events } = await initWithDiagnostics(dir, { charactersRoot });
    assert.equal(existsSync(badJournal), true);
    assert.equal(await readFile(path.join(staging, "evidence.txt"), "utf8"), "keep");
    assert.equal((await readdir(brokenRoot)).length, 4);
    assert.equal(await readFile(stateFile(dir), "utf8"), stateBefore);
    assert.equal(svc.needsVerification(), false);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");
    assert.equal(svc.get().current, APP_VERSION);
    assert.equal(svc.get().blocked, true);
    assert.match(svc.get().error, /角色库事务恢复失败/);
    const failedEvent = events.find(
      (item) => item.event === "update-character-recovery-failed",
    );
    assert.ok(failedEvent);
    assert.deepEqual(failedEvent.data.failed, ["fish"]);

    const checked = await svc.check();
    assert.equal(checked.phase, "error");
    assert.equal(checked.blocked, true);
    const applyResult = await svc.apply();
    assert.equal(applyResult.ok, false);
    assert.match(applyResult.message, /角色库事务尚未恢复/);
    assert.equal(await readFile(stateFile(dir), "utf8"), stateBefore);

    await rm(badJournal);
    await svc.init();
    assert.equal(svc.get().blocked, false);
    assert.equal(svc.get().current, NEXT2);
    assert.equal(await svc.rendererRoot("/fallback"), appliedRoot(dir));
  });
});

test("热更角色目录 ID 按大小写归一，Fish/fish 冲突在检查阶段整包拒绝", async () => {
  await withTmp(async (dir) => {
    const charactersRoot = path.join(dir, "characters");
    const svc = service(dir, { charactersRoot });
    await svc.init();
    await drop(dir, NEXT, {
      ...required("v1"),
      ...packedCharacterFiles("Fish", "pack-fish-upper", "1.0.0", 1),
      ...packedCharacterFiles("fish", "pack-fish-lower", "1.0.0", 2),
    });
    const checked = await svc.check();
    assert.equal(checked.phase, "error");
    assert.match(checked.error, /重复的角色目录：hot_fish/);
    const result = await svc.apply();
    assert.equal(result.ok, false);
    assert.match(result.message, /没有可应用的更新/);
    assert.equal(existsSync(path.join(charactersRoot, "hot_fish")), false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(existsSync(path.join(updateRoot(dir), "staging")), false);
  });
});

test("apply 恢复：新 applied 的 marker 缺失时按未提交版本丢弃并恢复上一版", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    await prepareApplyCrash(dir, "new-installed");
    await rm(path.join(appliedRoot(dir), MARKER));

    const { svc, events } = await initWithDiagnostics(dir);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.match(
      await readFile(path.join(previousRoot(dir), "debug/debug.js"), "utf8"),
      /v1/,
    );
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(existsSync(journalFile(dir)), false);
    const broken = await readdir(path.join(updateRoot(dir), "broken"));
    assert.ok(broken.some((name) => name.includes("apply-rollback")));
    assert.equal(svc.get().current, NEXT2);
    assert.ok(events.some((item) => item.event === "update-recovery-rolled-back"));
  });
});

test("apply 恢复：首次热更新 marker 缺失的新 applied 也会被隔离", async () => {
  await withTmp(async (dir) => {
    const svc = service(dir);
    await svc.init();
    const id = "txn-first-missing-marker";
    const appliedAt = 2100;
    const marker = { id, version: NEXT, appliedAt };
    const stagingRenderer = path.join(updateRoot(dir), "staging", "renderer");
    await writeRendererDir(stagingRenderer, "v1", marker);
    await rename(stagingRenderer, appliedRoot(dir));
    await rm(path.join(appliedRoot(dir), MARKER));
    await writeJournal(dir, {
      version: 1,
      id,
      op: "apply",
      startedAt: 1,
      nextState: {
        version: NEXT,
        appliedAt,
        previous: { version: APP_VERSION, appliedAt: 0 },
        pendingVerify: true,
        verifyAttempts: 0,
        characters: [],
      },
      characters: [],
      requiresRestart: false,
      hadApplied: false,
      hadPrevious: false,
    });

    const { svc: recovered } = await initWithDiagnostics(dir);
    assert.equal(existsSync(appliedRoot(dir)), false);
    assert.equal(existsSync(previousRoot(dir)), false);
    assert.equal(existsSync(stateFile(dir)), false);
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(await recovered.rendererRoot("/fallback"), "/fallback");
    const broken = await readdir(path.join(updateRoot(dir), "broken"));
    assert.ok(broken.some((name) => name.includes("apply-rollback")));
  });
});

test("apply 恢复：角色事务扫描失败（__scan__）会阻断回滚并可修复后重试", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const charactersRoot = path.join(dir, "characters");
    await mkdir(charactersRoot, { recursive: true });
    const transactionPath = path.join(charactersRoot, ".transactions");
    await mkdir(transactionPath, { recursive: true });
    const { svc, events } = await initWithDiagnostics(dir, { charactersRoot });
    await prepareApplyCrash(dir, "before-state", {
      characters: [{ id: "hot_fish", oldDirExists: false }],
    });
    await drop(dir, NEXT3, required("v3"));
    await svc.check();
    await rm(transactionPath, { recursive: true, force: true });
    await writeFile(transactionPath, "not a directory");

    const result = await svc.apply();
    assert.equal(result.ok, false);
    assert.match(result.message, /上次更新事务尚未恢复/);
    assert.match(result.message, /角色库事务恢复失败/);
    assert.match(result.message, /__scan__/);
    assert.equal(existsSync(journalFile(dir)), true);
    assert.match(await readApplied(dir, "debug/debug.js"), /v3/);
    assert.equal((await readState(dir)).version, NEXT2);
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");
    assert.equal(svc.get().blocked, true);
    assert.ok(
      events.some(
        (item) => item.event === "update-recovery-failed" && item.level === "error",
      ),
    );

    await rm(transactionPath, { force: true });
    await mkdir(transactionPath, { recursive: true });
    await svc.init();
    assert.equal(existsSync(journalFile(dir)), false);
    assert.equal(svc.get().blocked, false);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
    assert.equal((await readState(dir)).version, NEXT2);
  });
});

test("apply 恢复：其他角色事务恢复失败也会阻断回滚，ID 比较忽略大小写", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const charactersRoot = path.join(dir, "characters");
    const transactionPath = path.join(charactersRoot, ".transactions");
    await mkdir(transactionPath, { recursive: true });
    const { svc, events } = await initWithDiagnostics(dir, { charactersRoot });
    await prepareApplyCrash(dir, "before-state", {
      characters: [{ id: "hot_fish", oldDirExists: false }],
    });
    await drop(dir, NEXT3, required("v3"));
    await svc.check();
    await writeFile(path.join(transactionPath, "Hot_Fish.json"), "{ not json");

    const result = await svc.apply();
    assert.equal(result.ok, false);
    assert.match(result.message, /角色库事务恢复失败/);
    assert.match(result.message, /Hot_Fish/);
    assert.equal(existsSync(journalFile(dir)), true);
    assert.equal(
      existsSync(path.join(transactionPath, "Hot_Fish.json")),
      true,
    );
    assert.match(await readApplied(dir, "debug/debug.js"), /v3/);
    assert.equal(await svc.rendererRoot("/fallback"), "/fallback");
    assert.equal(svc.get().blocked, true);
    assert.ok(events.some((item) => item.event === "update-recovery-failed"));
  });
});

test("安装包升级归档旧热更新时隔离历次 hot_ 角色并通知宿主，不动用户角色", async () => {
  await withTmp(async (dir) => {
    await setupTwoVersions(dir);
    const charactersRoot = path.join(dir, "characters");
    await installEntries(
      directCharacterFiles("keep", "1.0.0", 1),
      charactersRoot,
      "char_keep",
    );
    await installEntries(
      directCharacterFiles("fish", "1.0.0", 2),
      charactersRoot,
      "hot_fish",
    );
    await installEntries(
      directCharacterFiles("bird", "1.0.0", 3),
      charactersRoot,
      "hot_bird",
    );
    await writeState(dir, {
      version: "0.0.1",
      appliedAt: 100,
      characters: ["hot_fish"],
      hotCharacters: ["hot_fish", "hot_bird"],
    });
    const notified = [];

    const { events } = await initWithDiagnostics(dir, {
      charactersRoot,
      onStaleHotCharacters: (ids) => {
        notified.push(ids);
      },
    });

    assert.equal(await loadInstalledAt(charactersRoot, "hot_fish"), undefined);
    assert.equal(await loadInstalledAt(charactersRoot, "hot_bird"), undefined);
    assert.equal(
      (await loadInstalledAt(charactersRoot, "char_keep"))?.meta.version,
      "1.0.0",
    );
    assert.deepEqual(notified, [["hot_fish", "hot_bird"]]);
    const event = events.find((item) => item.event === "update-stale-hot-state-discarded");
    assert.deepEqual(event?.data.hotCharacters, ["hot_fish", "hot_bird"]);
  });
});

test("rollback 同时恢复上一版的角色、主进程与 preload 文件", async () => {
  await withTmp(async (dir) => {
    const charactersRoot = path.join(dir, "characters");
    const dist = path.join(dir, "dist");
    await mkdir(path.join(dist, "main"), { recursive: true });
    await mkdir(path.join(dist, "preload"), { recursive: true });
    await writeFile(path.join(dist, "main", "a.js"), "main-0");
    await writeFile(path.join(dist, "preload", "p.js"), "preload-0");

    const svc = service(dir, { charactersRoot, devDistRoot: dist });
    await svc.init();
    await drop(dir, NEXT, {
      ...required("v1"),
      ...packedCharacterFiles("fish", "fish-pack", "1.0.0", 1),
      "main/a.js": enc("main-1"),
      "preload/p.js": enc("preload-1"),
    });
    assert.equal((await svc.check()).phase, "available");
    assert.equal((await svc.apply()).ok, true);
    await svc.confirm();

    await drop(dir, NEXT2, {
      ...required("v2"),
      ...packedCharacterFiles("fish", "fish-pack", "2.0.0", 2),
      "main/a.js": enc("main-2"),
      "main/new.js": enc("new-2"),
      "preload/p.js": enc("preload-2"),
    });
    assert.equal((await svc.check()).phase, "available");
    assert.equal((await svc.apply()).ok, true);
    await svc.confirm();
    assert.equal((await loadInstalledAt(charactersRoot, "hot_fish"))?.meta.version, "2.0.0");

    const result = await svc.rollbackWithResult("手动回退到上一版");

    assert.equal(result.ok, true);
    assert.equal(result.version, NEXT);
    assert.equal(result.restoredMain, true);
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
    assert.equal((await loadInstalledAt(charactersRoot, "hot_fish"))?.meta.version, "1.0.0");
    assert.equal(await readFile(path.join(dist, "main", "a.js"), "utf8"), "main-1");
    assert.equal(await readFile(path.join(dist, "preload", "p.js"), "utf8"), "preload-1");
    assert.equal(existsSync(path.join(dist, "main", "new.js")), false);
    assert.equal((await readState(dir)).version, NEXT);
    assert.equal((await readState(dir)).previous, undefined);
    assert.equal(existsSync(path.join(updateRoot(dir), "rollback")), false);
    assert.equal(existsSync(journalFile(dir)), false);
  });
});
