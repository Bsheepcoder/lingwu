import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { SettingsStore, normalizeAgents } from "../dist/main/settings.js";

test("normalizeAgents：缺省链接 deepseek-harness", () => {
  const a = normalizeAgents(undefined);
  assert.equal(a.enabled, true);
  assert.equal(a.linkedAdapterId, "deepseek-harness");
  assert.equal(a.adapters?.["deepseek-harness"]?.enabled, true);
});

test("normalizeAgents：旧多选恰好一个开启 → 迁移为该适配器", () => {
  const a = normalizeAgents({ enabled: true, adapters: { "deepseek-harness": { enabled: false }, "open-vetta": { enabled: true } } });
  assert.equal(a.linkedAdapterId, "open-vetta");
  assert.equal(a.adapters?.["open-vetta"]?.enabled, true);
  assert.equal(a.adapters?.["deepseek-harness"]?.enabled, false);
});

test("normalizeAgents：旧多选多个开启 → 按固定优先级取第一个", () => {
  const a = normalizeAgents({ enabled: true, adapters: { zeta: { enabled: true }, "open-vetta": { enabled: true }, "deepseek-harness": { enabled: true } } });
  assert.equal(a.linkedAdapterId, "deepseek-harness");
  const b = normalizeAgents({ enabled: true, adapters: { zeta: { enabled: true }, "open-vetta": { enabled: true } } });
  assert.equal(b.linkedAdapterId, "open-vetta");
  // 镜像里只有一项 true
  assert.equal(Object.values(b.adapters ?? {}).filter((x) => x.enabled).length, 1);
});

test("normalizeAgents：旧多选全部关闭 → 未链接", () => {
  const a = normalizeAgents({ enabled: true, adapters: { "deepseek-harness": { enabled: false } } });
  assert.equal(a.linkedAdapterId, null);
});

test("SettingsStore.setAgentLink 互斥并写兼容镜像", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-link-"));
  try {
    const file = path.join(dir, "settings.json");
    const s = new SettingsStore(file);
    await s.load();
    let all = s.setAgentLink("open-vetta");
    assert.equal(all.agents?.linkedAdapterId, "open-vetta");
    assert.equal(all.agents?.adapters?.["open-vetta"]?.enabled, true);
    assert.equal(all.agents?.adapters?.["deepseek-harness"]?.enabled, false);
    all = s.setAgentLink(null);
    assert.equal(all.agents?.linkedAdapterId, null);
    // 兼容旧 API
    all = s.setAgentAdapterEnabled("deepseek-harness", true);
    assert.equal(all.agents?.linkedAdapterId, "deepseek-harness");
    all = s.setAgentAdapterEnabled("deepseek-harness", false);
    assert.equal(all.agents?.linkedAdapterId, null);
    await s.flush();
    const saved = JSON.parse(await (await import("node:fs/promises")).readFile(file, "utf8"));
    assert.equal(saved.agents.linkedAdapterId, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createAgentHost 保留 settings 中的 linkedAdapterId（不被归一化丢失）", async () => {
  const { createAgentHost } = await import("../dist/main/agents/index.js");
  const adapter = {
    id: "open-vetta",
    displayName: "open-vetta",
    async probe() { return { available: true }; },
    async start() {},
    async stop() {},
    status() { return { id: "open-vetta", displayName: "open-vetta", available: true, running: false, sessions: [] }; },
  };
  const host = createAgentHost({
    host: { apply() {}, setAgentActive() {} },
    settings: () => ({ agents: { enabled: true, linkedAdapterId: "open-vetta", adapters: {} } }),
    openVetta: adapter,
  });
  const status = host.status();
  assert.equal(status.linkedAdapterId, "open-vetta");
  assert.equal(status.adapters.find((a) => a.id === "open-vetta")?.enabled, true);
  assert.equal(status.adapters.find((a) => a.id === "deepseek-harness")?.enabled, false);
});
