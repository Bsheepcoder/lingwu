import assert from "node:assert/strict";
import { test } from "node:test";

import { PetFeedService } from "../dist/main/pet-feed-service.js";
import { FEED_MAX_DROP_BYTES, FEED_MAX_DROP_ITEMS } from "../dist/shared/feed.js";

const stamp = { roleId: "first", activationEpoch: 1, profileRevision: 0, runtimeNonce: "runtime-1" };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test("粘贴在当前角色上只读一次剪贴板，保存后才返确认", async () => {
  const writing = deferred();
  const inputs = [];
  let feedback = 0;
  const service = new PetFeedService({
    feed: { async addLocal(roleId, input) {
      inputs.push({ roleId, input });
      return writing.promise;
    } },
    isCurrent: role => role === stamp,
    readClipboard: async () => ({ ok: true, kind: "text", text: " https://example.com/notes " }),
    onStart() {},
    onSaved: () => feedback += 1,
  });
  const saving = service.paste(stamp);
  assert.equal(service.isBusy(), true);
  assert.equal((await service.paste(stamp)).ok, false);
  assert.equal(feedback, 0);
  writing.resolve({ ok: true, item: { destination: "treasure" } });
  assert.deepEqual(await saving, { ok: true, saved: 1, message: "收好了，已放进藏宝箱" });
  assert.deepEqual(inputs, [{ roleId: "first", input: { kind: "link", url: "https://example.com/notes" } }]);
  assert.equal(feedback, 1);
  assert.equal(service.isBusy(), false);
});

test("切换实例时保留已保存条目的计数，停止原批次的后续写入", async () => {
  let current = stamp;
  let calls = 0;
  const service = new PetFeedService({
    feed: { async addLocal(roleId) {
      assert.equal(roleId, "first");
      calls += 1;
      current = { ...stamp, roleId: "second" };
      return { ok: true, item: { destination: "notebook" } };
    } },
    isCurrent: role => role === current,
    readClipboard: async () => ({ ok: false }),
    onStart() {},
    onSaved() {},
  });
  const result = await service.drop([{ kind: "text", text: "第一项" }, { kind: "text", text: "剩余项" }], stamp);
  assert.equal(result.ok, false);
  assert.equal(result.saved, 1);
  assert.match(result.message, /切换/);
  assert.equal(calls, 1);
});

test("过期角色不读剪贴板，超过数量或总字节上限时不开始写入", async () => {
  const service = new PetFeedService({
    feed: { addLocal() { throw new Error("超限批次不应开始保存"); } },
    isCurrent: role => role === stamp,
    readClipboard: async () => { throw new Error("过期角色不应读取剪贴板"); },
    onStart() {},
    onSaved() {},
  });
  assert.match((await service.paste({ ...stamp })).message, /切换/);
  assert.match((await service.drop(Array(FEED_MAX_DROP_ITEMS + 1).fill({ kind: "text", text: "多项" }), stamp)).message, /投喂/);
  const chunk = "A".repeat(Math.ceil(FEED_MAX_DROP_BYTES / 4) + 4);
  const inputs = Array(FEED_MAX_DROP_ITEMS).fill({ kind: "file", name: "large.txt", dataBase64: chunk });
  assert.match((await service.drop(inputs, stamp)).message, /附件太大/);
});
