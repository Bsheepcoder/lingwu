import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  generatePairingCode,
  isPairingCode,
  pairingCodeMatches,
  writeBridgeFile,
  removeBridgeFile,
  INGEST_PORTS,
} from "../dist/main/agents/pairing.js";

test("配对码格式固定 lw_ + 32 位 base64url，且每次不同", () => {
  const a = generatePairingCode();
  const b = generatePairingCode();
  assert.match(a, /^lw_[A-Za-z0-9_-]{32}$/);
  assert.equal(isPairingCode(a), true);
  assert.notEqual(a, b);
  assert.equal(isPairingCode("lw_short"), false);
  assert.equal(isPairingCode(undefined), false);
});

test("常量时间比较", () => {
  const code = generatePairingCode();
  assert.equal(pairingCodeMatches(code, code), true);
  assert.equal(pairingCodeMatches(code, code.slice(0, -1) + (code.endsWith("A") ? "B" : "A")), false);
  assert.equal(pairingCodeMatches(code, undefined), false);
  assert.equal(pairingCodeMatches(code, code + "x"), false);
});

test("bridge.json 原子写入并可删除", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingwu-pairing-"));
  const file = path.join(dir, "bridge.json");
  await writeBridgeFile(file, {
    schema: "lingwu-ingest/1",
    port: 18731,
    token: generatePairingCode(),
    pid: 123,
    appVersion: "0.2.6",
    updatedAt: 1,
  });
  const parsed = JSON.parse(await readFile(file, "utf8"));
  assert.equal(parsed.schema, "lingwu-ingest/1");
  assert.equal(parsed.port, 18731);
  if (process.platform !== "win32") {
    const st = await stat(file);
    assert.equal(st.mode & 0o777, 0o600);
  }
  await removeBridgeFile(file);
  await assert.rejects(readFile(file, "utf8"));
});

test("固定端口段 18731–18740", () => {
  assert.deepEqual([...INGEST_PORTS], [18731, 18732, 18733, 18734, 18735, 18736, 18737, 18738, 18739, 18740]);
});
