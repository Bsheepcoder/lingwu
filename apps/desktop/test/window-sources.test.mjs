import assert from "node:assert/strict";
import { test } from "node:test";

import { WindowCatalog } from "../dist/main/window-sources.js";

function lister(sources) {
  const calls = [];
  return {
    calls,
    async list() {
      calls.push(Date.now());
      if (sources instanceof Error) throw sources;
      return sources;
    },
  };
}

test("窗口目录归一化：过滤空标题与重复 id，按标题排序", async () => {
  const source = lister([
    { id: "window:2", name: "  Visual Studio Code  " },
    { id: "window:1", name: "邮件" },
    { id: "window:2", name: "重复窗口" },
    { id: "window:3", name: "   " },
    { id: "", name: "没有 id" },
  ]);
  const catalog = new WindowCatalog({ lister: source, now: () => 1_000 });
  assert.deepEqual(await catalog.list(), [
    { id: "window:1", name: "邮件" },
    { id: "window:2", name: "Visual Studio Code" },
  ]);
  assert.equal(source.calls.length, 1);
});

test("缓存期内不重复请求；过期后重新取列表", async () => {
  const source = lister([{ id: "window:1", name: "邮件" }]);
  let now = 1_000;
  const catalog = new WindowCatalog({ lister: source, now: () => now, ttlMs: 2_000 });
  await catalog.list();
  await catalog.list();
  assert.equal(source.calls.length, 1);

  now += 2_001;
  await catalog.list();
  assert.equal(source.calls.length, 2);
});

test("并发 list 只发一次请求", async () => {
  let calls = 0;
  const catalog = new WindowCatalog({
    lister: {
      async list() {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return [{ id: "window:1", name: "邮件" }];
      },
    },
    now: () => 1_000,
  });
  const [a, b] = await Promise.all([catalog.list(), catalog.list()]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
});

test("target 有效性按目录判断；失败向上抛而不是当作失效", async () => {
  const source = lister([{ id: "window:1", name: "邮件" }]);
  const catalog = new WindowCatalog({ lister: source, now: () => 1_000 });
  assert.equal(await catalog.isValid("window:1"), true);
  assert.equal(source.calls.length, 1);
  assert.equal(await catalog.isValid("window:9"), false);
  assert.equal(source.calls.length, 2, "有效性判断必须取最新列表，不走缓存");

  const broken = new WindowCatalog({
    lister: { async list() { throw new Error("权限被拒绝"); } },
    now: () => 1_000,
  });
  await assert.rejects(() => broken.isValid("window:1"), /权限被拒绝/);
});

test("列表失败不污染缓存；失效后可主动清缓存重取", async () => {
  let fail = false;
  let calls = 0;
  const catalog = new WindowCatalog({
    lister: {
      async list() {
        calls += 1;
        if (fail) throw new Error("网关不可用");
        return [{ id: "window:1", name: "邮件" }];
      },
    },
    now: () => 1_000,
    ttlMs: 0,
  });
  assert.equal((await catalog.list()).length, 1);
  catalog.invalidateCache();
  fail = true;
  await assert.rejects(() => catalog.list(), /网关不可用/);

  fail = false;
  catalog.invalidateCache();
  assert.equal((await catalog.list()).length, 1);
  assert.equal(calls, 3);
});
