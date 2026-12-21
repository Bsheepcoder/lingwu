import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import atomicFile from "../dist/main/atomic-file.js";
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

test("模型目标和主动许可随授权持久化，旧授权和一次性授权不扩大用途", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const { store } = setup(file);
    const legacy = await store.issue({ characterId: "role-1", actionId: "window.observe", target: "win-1" });
    const options = { characterId: "role-1", actionId: "window.observe", modelTarget: "model-a", allowProactive: true };
    const standing = await store.issue({ ...options, target: "win-2" });
    const once = await store.issue({ ...options, target: "win-3", usage: "once" });
    const reopened = setup(file).store;
    await reopened.load();
    assert.equal(reopened.get(legacy.id).modelTarget, undefined);
    assert.notEqual(reopened.get(legacy.id).allowProactive, true);
    assert.equal(reopened.get(standing.id).modelTarget, "model-a");
    assert.equal(reopened.get(standing.id).allowProactive, true);
    assert.equal(reopened.get(once.id).modelTarget, "model-a");
    assert.notEqual(reopened.get(once.id).allowProactive, true);
  });
});

test("读取未知授权状态不会把它当可用，也不影响其他有效授权", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const { store } = setup(file);
    const grant = await store.issue({ characterId: "role-1", actionId: "window.observe", target: "win-1" });
    const doc = JSON.parse(await readFile(file, "utf8"));
    doc.authorizations.push({ ...grant, id: "unknown", status: "disabled", target: "win-2" });
    await writeFile(file, JSON.stringify(doc));
    const reopened = setup(file).store;
    await reopened.load();
    assert.deepEqual(reopened.get(grant.id), grant);
    assert.notEqual(reopened.get("unknown")?.status, "available");
    assert.equal((await reopened.consume({ ...grant, id: "unknown" })).ok, false);
  });
});

test("排队期间上下文失效，不签发或消耗一次性授权，也不误替换现有授权", async (context) => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const { store } = setup(file);
    const options = { characterId: "role-1", actionId: "window.observe", target: "win-42", usage: "once" };
    const grant = await store.issue(options);
    let current = true;
    const isCurrent = () => current;
    const write = atomicFile.writeFileAtomic;
    context.mock.method(atomicFile, "writeFileAtomic", async (target, data) => {
      current = false;
      return write(target, data);
    }, { times: 1 });
    const previous = store.issue({ ...options, target: "win-99" });
    const consumption = store.consume({ ...grant, isCurrent });
    const replacement = store.issue({ ...options, isCurrent });
    await previous;
    assert.equal((await consumption).ok, false);
    await assert.rejects(replacement, /上下文/);
    assert.deepEqual(store.get(grant.id), grant);
    const reopened = setup(file).store;
    await reopened.load();
    assert.deepEqual(reopened.get(grant.id), grant);
    assert.equal(reopened.list().length, 2);
  });
});

test("消耗写盘失败不暴露候选状态，也不会污染后续写入", async (context) => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const { store, issues } = setup(file);
    const grant = await store.issue({ characterId: "role-1", actionId: "window.observe", target: "win-42", usage: "once" });
    context.mock.method(atomicFile, "writeFileAtomic", async (_file, data) => {
      assert.equal(JSON.parse(data).authorizations[0].status, "consumed");
      assert.deepEqual(store.get(grant.id), grant);
      throw new Error("授权写入失败");
    }, { times: 1 });
    await assert.rejects(store.consume(grant), /授权写入失败/);
    assert.equal(issues.at(-1).event, "authorization-write-failed");
    assert.deepEqual(store.get(grant.id), grant);
    const retried = await store.consume(grant);
    assert.equal(retried.ok, true);
    assert.equal(retried.authorization.revision, grant.revision + 1);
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

test("重启后窗口编号不恢复授权，换模型后整屏授权只保留本地预览", async () => {
  await withTmp(async dir => {
    const file = path.join(dir, "authorizations.json");
    const { store } = setup(file);
    const common = { characterId: "role", actionId: "window.observe", modelTarget: "first", allowProactive: true };
    const window = await store.issue({ ...common, target: "window:42" });
    const screen = await store.issue({ ...common, scope: "screen", target: "screen:primary" });
    const restored = setup(file).store;
    await restored.reconcileObservations("first", true);
    assert.equal(restored.get(window.id).status, "expired");
    assert.equal(restored.get(screen.id).allowProactive, true);
    await restored.reconcileObservations("second");
    await restored.reconcileObservations("first");
    const changed = restored.get(screen.id);
    assert.equal(changed.modelTarget, undefined);
    assert.equal(changed.allowProactive, undefined);
    assert.equal(changed.status, "available");
    assert.equal(changed.revision, screen.revision + 1);
  });
});

test("停止观察与发证共用写队列，不遗漏正在提交的授权，不撤销其他角色", async () => {
  await withTmp(async (dir) => {
    const store = new AuthorizationStore(path.join(dir, "authorizations.json"));
    const other = await store.issue({ characterId: "other", actionId: "window.observe", target: "win-1" });
    const pending = store.issue({ characterId: "current", actionId: "window.observe", target: "win-1" });
    await store.revokeObservations("current");
    assert.equal(store.get((await pending).id).status, "revoked");
    assert.equal(store.get(other.id).status, "available");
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

test("旧目标校验迟到时，不作废已续期或同目标重新签发的授权", async () => {
  await withTmp(async (dir) => {
    const { store } = setup(path.join(dir, "authorizations.json"));
    const options = { characterId: "role-1", actionId: "window.observe", target: "win-42" };
    const first = await store.issue(options);
    const extended = await store.extend(first.id, 120_000);
    assert.equal(await store.invalidateTarget("role-1", "win-42", first), 0);
    assert.deepEqual(store.get(first.id), extended);
    const replacement = await store.issue(options);
    assert.equal(await store.invalidateTarget("role-1", "win-42", extended), 0);
    assert.deepEqual(store.get(replacement.id), replacement);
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

test("统一屏幕观察只维护当前角色与模型的一份主屏持续授权", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const oldWindow = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "window:1",
      modelTarget: "model-a",
    });
    const oldScreen = await env.store.issue({
      characterId: "role-1",
      actionId: "window.observe",
      target: "screen:primary",
      scope: "screen",
      modelTarget: "model-a",
    });
    const otherRole = await env.store.issue({
      characterId: "role-2",
      actionId: "window.observe",
      target: "window:2",
      modelTarget: "model-b",
    });

    const managed = await env.store.syncManagedScreenObservation({
      characterId: "role-1",
      modelTarget: "model-a",
      enabled: true,
      allowProactive: true,
    });
    assert.ok(managed);
    assert.equal(managed.status, "available");
    assert.equal(managed.characterId, "role-1");
    assert.equal(managed.modelTarget, "model-a");
    assert.equal(managed.target, "screen:primary");
    assert.equal(managed.scope, "screen");
    assert.equal(managed.usage, "standing");
    assert.equal(managed.allowProactive, true);
    assert.equal(env.store.get(oldWindow.id).status, "expired");
    assert.equal(env.store.get(oldScreen.id).status, "expired");
    assert.equal(env.store.get(otherRole.id).status, "expired");
    assert.deepEqual(
      env.store.list().filter((item) => item.status === "available").map((item) => item.id),
      [managed.id],
    );

    const unchanged = await env.store.syncManagedScreenObservation({
      characterId: "role-1",
      modelTarget: "model-a",
      enabled: true,
      allowProactive: true,
    });
    assert.deepEqual(unchanged, managed, "仍有充足有效期时不应刷新 revision");
  });
});

test("统一屏幕观察在到期前六小时续期，并在关闭、换角色或换模型时立即失效", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const input = {
      characterId: "role-1",
      modelTarget: "model-a",
      enabled: true,
      allowProactive: true,
    };
    const first = await env.store.syncManagedScreenObservation(input);
    env.advance(17 * 60 * 60_000);
    assert.deepEqual(await env.store.syncManagedScreenObservation(input), first);
    env.advance(60 * 60_000);
    const renewed = await env.store.syncManagedScreenObservation(input);
    assert.equal(renewed.id, first.id);
    assert.equal(renewed.revision, first.revision + 1);
    assert.equal(renewed.expiresAt, env.store.get(first.id).expiresAt);
    assert.equal(renewed.expiresAt - (first.issuedAt + 18 * 60 * 60_000), 24 * 60 * 60_000);

    const changedModel = await env.store.syncManagedScreenObservation({
      ...input,
      modelTarget: "model-b",
    });
    assert.notEqual(changedModel.id, renewed.id);
    assert.equal(env.store.get(renewed.id).status, "expired");
    assert.equal(changedModel.modelTarget, "model-b");

    assert.equal(
      await env.store.syncManagedScreenObservation({ ...input, modelTarget: "model-b", enabled: false }),
      undefined,
    );
    assert.equal(env.store.get(changedModel.id).status, "expired");
    assert.equal(env.store.list().filter((item) => item.status === "available").length, 0);
  });
});

test("切换角色时先清空过渡授权，再为新角色重建唯一主屏授权", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "authorizations.json");
    const env = setup(file);
    const old = await env.store.syncManagedScreenObservation({
      characterId: "role-1",
      modelTarget: "model-a",
      enabled: true,
      allowProactive: true,
    });
    assert.ok(old);

    const cleared = await env.store.syncManagedScreenObservation({
      modelTarget: "model-a",
      enabled: true,
      allowProactive: true,
    });
    assert.equal(cleared, undefined);
    assert.equal(env.store.get(old.id).status, "expired");
    assert.equal(env.store.list().filter((item) => item.status === "available").length, 0);

    const next = await env.store.syncManagedScreenObservation({
      characterId: "role-2",
      modelTarget: "model-a",
      enabled: true,
      allowProactive: true,
    });
    assert.ok(next);
    assert.notEqual(next.id, old.id);
    assert.equal(next.characterId, "role-2");
    assert.equal(next.target, "screen:primary");
    assert.equal(next.scope, "screen");
    assert.equal(next.usage, "standing");
    assert.equal(env.store.get(old.id).status, "expired");
    assert.deepEqual(
      env.store.list().filter((item) => item.status === "available").map((item) => item.id),
      [next.id],
    );
  });
});
