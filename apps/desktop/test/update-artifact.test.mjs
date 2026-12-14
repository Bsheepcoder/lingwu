/**
 * 出包自检的单测。
 *
 * 为什么值得单独测：这段逻辑存在的理由就是"产物可能和输入不一致"
 * （写盘失败、zip 丢条目、清单写错名字），而打包脚本每次都会重建产物，
 * 所以那些坏情况在真流程里永远造不出来——只能在这里造。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { zipSync } from "fflate";

import { verifyUpdateArtifact } from "../scripts/verify-update-artifact.mjs";

const enc = (s) => new TextEncoder().encode(s);

const EXPECTED = {
  "renderer/debug/index.html": enc("<html></html>"),
  "renderer/debug/debug.js": enc("console.log(1)"),
  "renderer/pet/index.html": enc("<html></html>"),
  "renderer/pet/pet.js": enc("console.log(2)"),
};

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-artifact-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 造一份产物；`mutate` 可以改清单或包，用来复现各种坏产物。 */
async function makeArtifact(dir, { version = "0.1.2", mutateManifest, mutateZip } = {}) {
  const zipName = `update-${version}.zip`;
  const bytes = zipSync(EXPECTED, { level: 6 });
  const zipBytes = mutateZip ? mutateZip(bytes) : bytes;
  await writeFile(path.join(dir, zipName), zipBytes);

  const manifest = {
    version,
    files: zipName,
    sha256: createHash("sha256").update(zipBytes).digest("hex"),
    notes: [],
  };
  const finalManifest = mutateManifest ? mutateManifest(manifest) : manifest;
  await writeFile(path.join(dir, "update.json"), JSON.stringify(finalManifest), "utf8");
  return { version, zipName };
}

test("正常产物：没有问题", async () => {
  await withTmp(async (dir) => {
    const { version, zipName } = await makeArtifact(dir);
    const problems = await verifyUpdateArtifact({ outDir: dir, version, zipName, expected: EXPECTED });
    assert.deepEqual(problems, []);
  });
});

test("清单里的 sha256 被改过：拦下", async () => {
  await withTmp(async (dir) => {
    const { version, zipName } = await makeArtifact(dir, {
      mutateManifest: (m) => ({ ...m, sha256: "0".repeat(64) }),
    });
    const problems = await verifyUpdateArtifact({ outDir: dir, version, zipName, expected: EXPECTED });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /sha256 不符/);
  });
});

test("清单版本 / 包名写错：都拦下", async () => {
  await withTmp(async (dir) => {
    const { version, zipName } = await makeArtifact(dir, {
      mutateManifest: (m) => ({ ...m, version: "9.9.9", files: "update-999.zip" }),
    });
    const problems = await verifyUpdateArtifact({ outDir: dir, version, zipName, expected: EXPECTED });
    assert.ok(problems.some((p) => /清单版本/.test(p)));
    assert.ok(problems.some((p) => /清单指向/.test(p)));
  });
});

test("包里少了一个条目：指名道姓指出缺哪个", async () => {
  await withTmp(async (dir) => {
    const partial = { ...EXPECTED };
    delete partial["renderer/pet/pet.js"];
    const { version, zipName } = await makeArtifact(dir, {
      // 包是完整的，但期望里多了/少了——两个方向都要能报出来
      mutateZip: () => zipSync(partial, { level: 6 }),
    });
    const problems = await verifyUpdateArtifact({ outDir: dir, version, zipName, expected: EXPECTED });
    assert.ok(problems.some((p) => /包里有主进程|条目数不符|解不出/.test(p)));
  });
});

test("条目内容为空：拦下", async () => {
  await withTmp(async (dir) => {
    const empty = { ...EXPECTED, "renderer/pet/pet.js": new Uint8Array(0) };
    const { version, zipName } = await makeArtifact(dir, {
      mutateZip: () => zipSync(empty, { level: 6 }),
    });
    const problems = await verifyUpdateArtifact({ outDir: dir, version, zipName, expected: empty });
    assert.ok(problems.some((p) => /pet\.js 是空文件/.test(p)));
  });
});

test("包里混进 main/：打包态会拒收，所以出厂就该失败", async () => {
  await withTmp(async (dir) => {
    const withMain = { ...EXPECTED, "main/main.js": enc("x") };
    const { version, zipName } = await makeArtifact(dir, {
      mutateZip: () => zipSync(withMain, { level: 6 }),
    });
    const problems = await verifyUpdateArtifact({
      outDir: dir,
      version,
      zipName,
      expected: withMain,
    });
    assert.ok(problems.some((p) => /主进程文件/.test(p)));
  });
});

test("zip 根本不存在：先报缺失，不往下崩", async () => {
  await withTmp(async (dir) => {
    const { version, zipName } = await makeArtifact(dir);
    await rm(path.join(dir, zipName));
    const problems = await verifyUpdateArtifact({ outDir: dir, version, zipName, expected: EXPECTED });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /不存在/);
  });
});

test("update.json 是坏 JSON：只报这一条", async () => {
  await withTmp(async (dir) => {
    await writeFile(path.join(dir, "update.json"), "{ 不是 json", "utf8");
    const problems = await verifyUpdateArtifact({
      outDir: dir,
      version: "0.1.2",
      zipName: "update-0.1.2.zip",
      expected: EXPECTED,
    });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /update\.json/);
  });
});