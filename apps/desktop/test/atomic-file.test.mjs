import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { writeFileAtomic } from "../dist/main/atomic-file.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-atomic-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("原子写入：创建目录、落在目标路径、权限收紧", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "nested", "settings.json");
    await writeFileAtomic(file, '{"theme":"dark"}');

    assert.equal(await readFile(file, "utf8"), '{"theme":"dark"}');
    const info = await stat(file);
    assert.equal(info.isFile(), true);
    // POSIX 下临时文件以 0o600 创建；Windows 不保证权限位，跳过该断言。
    if (process.platform !== "win32") assert.equal(info.mode & 0o777, 0o600);
  });
});

test("原子写入：覆盖后只留一份目标文件，没有临时残留", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "state.json");
    await writeFileAtomic(file, "v1");
    await writeFileAtomic(file, "v2");

    assert.equal(await readFile(file, "utf8"), "v2");
    const entries = await readdir(dir);
    assert.deepEqual(entries, ["state.json"]);
  });
});

test("原子写入：中文与二进制都按原样落盘", async () => {
  await withTmp(async (dir) => {
    const text = path.join(dir, "notes.txt");
    await writeFileAtomic(text, "灵坞 · 大肥鱼\n");
    assert.equal(await readFile(text, "utf8"), "灵坞 · 大肥鱼\n");

    const bin = path.join(dir, "blob.bin");
    const bytes = Uint8Array.from([0, 1, 2, 250, 255]);
    await writeFileAtomic(bin, bytes);
    assert.deepEqual(new Uint8Array(await readFile(bin)), bytes);
  });
});

test("原子写入：失败时不破坏已有文件，也不留临时文件", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "keep.json");
    await writeFileAtomic(file, "original");

    // 把父目录变成一个文件：mkdir 会失败，写入在打开临时文件之前就终止。
    const blocker = path.join(dir, "not-a-dir");
    await writeFile(blocker, "x");
    await assert.rejects(() => writeFileAtomic(path.join(blocker, "child.json"), "new"));

    assert.equal(await readFile(file, "utf8"), "original");
    assert.deepEqual((await readdir(dir)).sort(), ["keep.json", "not-a-dir"]);
  });
});
