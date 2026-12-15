import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";

import { isPathAllowed, isPathInside, parseByteRange } from "../dist/main/media-range.js";

test("Range：常规三段与边界", () => {
  assert.deepEqual(parseByteRange("bytes=0-99", 100), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange("bytes=50-", 100), { start: 50, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=0-1000", 100), { start: 0, end: 99 }, "尾部越界要夹到 size-1");
});

test("Range：拒绝越界、反向与不合法写法", () => {
  assert.equal(parseByteRange("bytes=100-200", 100), undefined, "start >= size");
  assert.equal(parseByteRange("bytes=50-10", 100), undefined, "start > end");
  assert.equal(parseByteRange("bytes=-0", 100), undefined, "0 字节后缀没有意义");
  assert.equal(parseByteRange("bytes=-", 100), undefined);
  assert.equal(parseByteRange("bytes=abc-def", 100), undefined);
  assert.equal(parseByteRange("items=0-10", 100), undefined, "只认 bytes");
  assert.equal(parseByteRange("bytes=0-10,20-30", 100), undefined, "多段不支持");
  assert.equal(parseByteRange("bytes=0-", 0), undefined, "空文件没有可读字节");
});

test("路径沙箱：前缀相同的兄弟目录不能混进来", () => {
  assert.equal(isPathInside("/data/characters", "/data/characters/a.webm"), true);
  assert.equal(isPathInside("/data/characters", "/data/characters/nested/a.webm"), true);
  assert.equal(isPathInside("/data/characters", "/data/characters-backup/a.webm"), false);
  assert.equal(isPathInside("/data/characters", "/data/characters/../secret"), false);
  assert.equal(isPathInside("/data/characters", "/etc/passwd"), false);
  assert.equal(isPathInside("/data/characters", "/data/characters"), true, "根本身交给 stat 去拒绝目录");
});

test("路径沙箱：多根白名单只要命中一个即可", () => {
  const roots = ["/data/characters", "/app/resources/characters"];
  assert.equal(isPathAllowed(roots, "/app/resources/characters/fish/a.webm"), true);
  assert.equal(isPathAllowed(roots, "/data/characters/fish/a.webm"), true);
  assert.equal(isPathAllowed(roots, "/app/resources/other/a.webm"), false);
  assert.equal(isPathAllowed([], "/data/characters/a.webm"), false, "空白名单什么都不给读");
});

test("路径沙箱：相对路径先按当前目录解析，不能绕过根", () => {
  const root = path.resolve("/tmp/lingwu-media-root");
  assert.equal(isPathInside(root, path.join(root, "a.webm")), true);
  assert.equal(isPathInside(root, "../a.webm"), false);
});
