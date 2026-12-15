import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.join(here, "..");
const repoRoot = path.join(appRoot, "..", "..");

test("发布版本号在 package.json、APP_VERSION 与 lockfile 中一致", async () => {
  const pkg = JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(path.join(repoRoot, "package-lock.json"), "utf8"));
  const updateSource = await readFile(path.join(appRoot, "src", "main", "update.ts"), "utf8");
  const match = updateSource.match(/export const APP_VERSION = "([^"]+)"/);
  assert.ok(match, "update.ts 中找不到 APP_VERSION");
  assert.equal(match[1], pkg.version, "APP_VERSION 必须与 apps/desktop/package.json 一致");
  assert.equal(lock.packages["apps/desktop"]?.version, pkg.version, "lockfile 版本必须同步");
});
