import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { AuthorizationStore } from "../dist/main/authorization-store.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-auth-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function setup(file, start = 1_000) {
  let now = start;
  const issues = [];
  const store = new AuthorizationStore(file, (issue) => issues.push(issue), { now: () => now });
  return {
    store,
    issues,
    setNow: (value) => {
      now = value;
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

test("签发后落盘，重启可读；目标与角色原样保留", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const auth = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-42",
      ttlMs: 60_000,
    });
    assert.equal(auth.status, "available");
    assert.equal(auth.revision, 1);
    assert.equal(auth.target, "win-42");

    const reopened = setup(file);
    await reopened.store.load();
    const loaded = reopened.store.get(auth.id);
    assert.equal(loaded.status, "available");
    assert.equal(loaded.characterId, "role-1");
    assert.equal(loaded.target, "win-42");
  });
});

test("并发消耗只成功一次，成功返回前已经落盘", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const auth = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-42",
      usage: "once",
    });

    const input = { id: auth.id, characterId: "role-1", actionId: "window.observe", revision: auth.revision };
    const [first, second] = await Promise.all([env.store.consume(input), env.store.consume(input)]);
    assert.equal([first.ok, second.ok].filter(Boolean).length, 1);
    const failed = first.ok ? second : first;
    assert.ok(failed.reason === "mismatch" || failed.reason === "unavailable", "旧 revision 或已消耗都不能再成功");

    const persisted = JSON.parse(await readFile(file, "utf8"));
    assert.equal(persisted.authorizations[0].status, "consumed");
    assert.equal(persisted.authorizations[0].revision, 2);

    const reopened = setup(file);
    await reopened.store.load();
    assert.equal(reopened.store.get(auth.id).status, "consumed");
  });
});

test("角色、动作或 revision 不匹配时不消耗", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const auth = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-42",
    });

    assert.equal(
      (await env.store.consume({ id: auth.id, characterId: "role-2", actionId: "window.observe" })).reason,
      "mismatch",
    );
    assert.equal(
      (await env.store.consume({ id: auth.id, characterId: "role-1", actionId: "bubble.say" })).reason,
      "mismatch",
    );
    assert.equal(
      (await env.store.consume({ id: auth.id, characterId: "role-1", actionId: "window.observe", revision: 99 })).reason,
      "mismatch",
    );
    assert.equal(env.store.get(auth.id).status, "available");
  });
});

test("同一角色/动作/目标重复授予会替换旧机会，不叠加", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const first = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-42",
    });
    const second = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-42",
    });

    assert.equal(env.store.get(first.id).status, "expired");
    assert.equal(env.store.get(second.id).status, "available");
    assert.equal(
      env.store.list("role-1").filter((item) => item.status === "available").length,
      1,
    );
  });
});

test("撤销后不可再用，重复撤销保持 revoked", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const auth = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-42",
    });

    const revoked = await env.store.revoke(auth.id);
    assert.equal(revoked.status, "revoked");
    assert.equal(revoked.revision, 2);
    assert.equal(
      (await env.store.consume({ id: auth.id, characterId: "role-1", actionId: "window.observe" })).reason,
      "unavailable",
    );

    const again = await env.store.revoke(auth.id);
    assert.equal(again.status, "revoked");
    assert.equal(again.revision, 2, "已撤销的授权不重复递增版本");
  });
});

test("过期授权读取时就显示 expired；消耗返回 expired", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const auth = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-42",
      ttlMs: 1_000,
    });

    env.advance(1_001);
    assert.equal(env.store.get(auth.id).status, "expired");
    assert.equal(
      (await env.store.consume({ id: auth.id, characterId: "role-1", actionId: "window.observe" })).reason,
      "expired",
    );
  });
});

test("目标窗口失效只作废该角色在该窗口上的可用授权", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const sameTarget = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-42",
    });
    const otherTarget = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-99",
    });
    const otherRole = await env.store.issue({
      characterId: "role-2",
      actionId: "window.observe",
      target: "win-42",
    });

    const invalidated = await env.store.invalidateTarget("role-1", "win-42");
    assert.equal(invalidated, 1);
    assert.equal(env.store.get(sameTarget.id).status, "expired");
    assert.equal(env.store.get(otherTarget.id).status, "available");
    assert.equal(env.store.get(otherRole.id).status, "available");
  });
});

test("损坏的授权文件先备份再清空，不拖垮启动", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    await writeFile(file, "{ not json");
    const env = setup(file);
    await env.store.load();
    assert.deepEqual(env.store.list(), []);
    assert.ok(env.issues.some((issue) => issue.event === "authorization-corrupt"));
    assert.ok(env.issues.some((issue) => issue.backupPath));
  });
});

test("持续授权：issue 默认持久可用，consume 只记录最近使用、不消耗", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const auth = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "screen:primary",
      scope: "screen",
    });
    assert.equal(auth.usage, "standing");
    assert.equal(auth.scope, "screen");
    assert.equal(env.store.standing("role-1")?.id, auth.id);

    const input = { id: auth.id, characterId: "role-1", actionId: "window.observe", revision: auth.revision };
    const first = await env.store.consume(input);
    assert.equal(first.ok, true);
    assert.equal(first.authorization.status, "available");
    assert.equal(first.authorization.lastUsedAt, 1_000);

    const second = await env.store.consume({
      ...input,
      revision: first.authorization.revision,
    });
    assert.equal(second.ok, true, "持续授权可反复使用");
    assert.equal(env.store.get(auth.id).status, "available");

    // 重启后仍可解析出 usage/scope。
    const reopened = setup(file);
    await reopened.store.load();
    const loaded = reopened.store.get(auth.id);
    assert.equal(loaded.usage, "standing");
    assert.equal(loaded.scope, "screen");
  });
});

test("持续授权可续期，撤销后立即失效且不能再使用", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const auth = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "win-42",
      ttlMs: 60_000,
    });
    env.advance(30_000);
    const extended = await env.store.extend(auth.id, 120_000);
    assert.equal(extended.expiresAt, 31_000 + 120_000);
    assert.equal(extended.revision, auth.revision + 1);

    await env.store.revoke(auth.id);
    assert.equal(env.store.get(auth.id).status, "revoked");
    assert.equal(env.store.standing("role-1"), undefined);
  });
});