import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AgentPluginStore } from "../dist/main/agents/plugin-store.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-plugin-store-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("安装账本默认空，安装/卸载会落盘并跨实例恢复", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "installed.json");
    const store = new AgentPluginStore(file, () => 1000);
    await store.load();
    assert.deepEqual(store.all(), []);
    assert.equal(store.isInstalled("codex"), false);

    const record = await store.install("codex", { version: "1.2.3" });
    assert.deepEqual(record, { id: "codex", installedAt: 1000, version: "1.2.3" });
    assert.equal(store.isInstalled("codex"), true);

    const again = new AgentPluginStore(file);
    await again.load();
    assert.deepEqual(again.get("codex"), record);

    await again.uninstall("codex");
    assert.equal(again.isInstalled("codex"), false);
    const raw = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(raw.plugins, {});
  });
});

test("损坏账本与非法 id 安全处理", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "installed.json");
    await writeFile(file, "{ broken", "utf8");
    const store = new AgentPluginStore(file);
    await store.load();
    assert.deepEqual(store.all(), []);

    await assert.rejects(store.install("../escape"), /非法/);
    assert.equal(store.isInstalled("../escape"), false);
  });
});
