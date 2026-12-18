import assert from "node:assert/strict";
import { test } from "node:test";

import { memorySelectionIsCurrent, selectMemories } from "../dist/main/memory-query.js";

function source(id, overrides = {}) {
  return {
    id,
    roleId: "role-a",
    title: "项目约定",
    summary: "发布前检查数据库迁移。",
    tags: ["发布"],
    memoryPurpose: "chat",
    createdAt: 1_000,
    revision: 1,
    ...overrides,
  };
}

test("记忆检索依据标题、标签和摘要排序，按时效稳定排序", () => {
  const weak = source("weak", { title: "零散记录", tags: [], summary: "发布安排。", createdAt: 4_000 });
  const older = source("older", { title: "项目发布", createdAt: 2_000 });
  const recent = source("recent", { title: "项目发布", createdAt: 3_000 });
  const ignored = source("disabled", { title: "项目发布", memoryPurpose: "collection" });
  const unrelated = source("unrelated", { title: "今天午餐", tags: [], summary: "宫保鸡丁。" });
  const selected = selectMemories([weak, older, ignored, unrelated, recent], "项目发布时要留意什么？");
  assert.deepEqual(selected.references.map((reference) => reference.id), ["recent", "older", "weak"]);
  assert.match(selected.prompt, /数据库迁移/);
  assert.doesNotMatch(selected.prompt, /午餐/);
  assert.deepEqual(selectMemories([weak, unrelated], "今天天气如何？").references, []);
});

test("记忆上下文最多三条和六百字，并只发出处名称和摘要", () => {
  const inputs = Array.from({ length: 6 }, (_, index) => source(`note-${index}`, {
    title: `项目发布 ${"长".repeat(70)}`,
    summary: `发布 HTTPS://internal.example/token data:image/png;base64,SECRETBLOB ${"验收".repeat(120)}`,
    content: "原始附件内容",
    source: { url: "https://private.example" },
  }));
  const selection = selectMemories(inputs, "项目发布");
  assert.equal(selection.references.length, 3);
  assert.ok(selection.prompt.length <= 600);
  assert.doesNotMatch(selection.prompt, /https|SECRETBLOB|原始附件/iu);
  assert.deepEqual(Object.keys(selection.references[0]), ["id", "title"]);
});

test("同名收藏重新授权、移动到别的角色或降低用途都会废止旧引用", () => {
  const note = source("note-1");
  const selected = selectMemories([note], "数据库迁移").sources;
  assert.equal(memorySelectionIsCurrent(selected, [note]), true);
  assert.equal(memorySelectionIsCurrent(selected, []), false);
  assert.equal(memorySelectionIsCurrent(selected, [{ ...note, revision: 3 }]), false);
  assert.equal(memorySelectionIsCurrent(selected, [{ ...note, roleId: "role-b" }]), false);
  assert.equal(memorySelectionIsCurrent(selected, [{ ...note, memoryPurpose: "collection" }]), false);
});
