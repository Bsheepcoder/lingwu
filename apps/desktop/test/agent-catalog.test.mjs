import assert from "node:assert/strict";
import { test } from "node:test";

import {
  agentPlatformForNode,
  buildAgentLocalFacts,
  buildHostAgentCatalogSnapshot,
  builtinAgentCatalogEntries,
  recommendHostAgents,
} from "../dist/main/work/agent-catalog.js";

const NOW = Date.parse("2026-12-18T05:00:00Z");

function plugin(overrides = {}) {
  return {
    id: "codex",
    name: "Codex",
    kind: "observer",
    summary: "只读观察",
    install: { type: "local" },
    installed: false,
    connected: false,
    linked: false,
    available: true,
    running: false,
    status: "未连接",
    sessions: [],
    actions: ["link", "unlink"],
    ...overrides,
  };
}

function status(overrides = {}) {
  return {
    enabled: true,
    linkedAdapterId: null,
    adapters: [
      {
        id: "codex",
        displayName: "Codex",
        enabled: false,
        available: true,
        running: false,
        detail: "只读观察",
      },
    ],
    sessions: [],
    plugins: [],
    ...overrides,
  };
}

test("内置目录包含有来源的已核验产品，费用全部保持未知", () => {
  const entries = builtinAgentCatalogEntries(NOW);
  assert.ok(entries.length >= 5);
  assert.deepEqual(
    entries.map((entry) => entry.id),
    ["deepseek-harness", "codex", "open-vetta", "claude-code", "gemini-cli"],
  );
  for (const entry of entries) {
    assert.ok(entry.source.label);
    assert.match(entry.source.url ?? "", /^https:\/\//);
    assert.equal(entry.checkedAt, Date.parse("2026-12-18T00:00:00Z"));
    assert.equal(entry.cost.kind, "unknown");
    assert.equal(entry.dataPolicy.kind, "provider-dependent");
    assert.ok(entry.capabilities.some((capability) => capability.id === "coding"));
    assert.ok(entry.limitations.length > 0);
  }
});

test("本机事实只叠加插件状态，不把目录可用或观察位置当成产品已安装", () => {
  const entries = builtinAgentCatalogEntries(NOW);
  const facts = buildAgentLocalFacts({
    entries,
    status: status({
      linkedAdapterId: "codex",
      adapters: [
        {
          id: "codex",
          displayName: "Codex",
          enabled: true,
          available: true,
          running: true,
          detail: "只读观察",
        },
      ],
    }),
    plugins: [
      plugin({ installed: true, linked: true, connected: true, running: true }),
    ],
    now: NOW,
  });
  const codex = facts.find((fact) => fact.catalogId === "codex");
  assert.equal(codex.connectorSupported, true);
  assert.equal(codex.connectorInstalled, true);
  assert.equal(codex.linked, true);
  assert.equal(codex.connected, true);
  assert.equal(codex.productInstalled, "unknown");
  assert.equal(codex.observedAt, NOW);

  const other = facts.find((fact) => fact.catalogId === "claude-code");
  assert.deepEqual(
    {
      connectorSupported: other.connectorSupported,
      linked: other.linked,
      connected: other.connected,
      productInstalled: other.productInstalled,
    },
    {
      connectorSupported: false,
      linked: false,
      connected: false,
      productInstalled: "unknown",
    },
  );
});

test("总闸关闭、未链接或残留插件状态都不能伪装成已连接", () => {
  const entries = builtinAgentCatalogEntries(NOW);
  const stalePlugin = plugin({
    installed: true,
    connected: true,
    linked: true,
    running: true,
  });
  const disabled = buildAgentLocalFacts({
    entries,
    status: status({ enabled: false, linkedAdapterId: "codex" }),
    plugins: [stalePlugin],
    now: NOW,
  }).find((fact) => fact.catalogId === "codex");
  assert.equal(disabled.linked, false);
  assert.equal(disabled.connected, false);

  const unlinked = buildAgentLocalFacts({
    entries,
    status: status({ enabled: true, linkedAdapterId: null }),
    plugins: [stalePlugin],
    now: NOW,
  }).find((fact) => fact.catalogId === "codex");
  assert.equal(unlinked.linked, false);
  assert.equal(unlinked.connected, false);
});

test("插件观察时间不会被目录快照改写为当前时间", () => {
  const entries = builtinAgentCatalogEntries(NOW);
  const observedAt = NOW - 30_000;
  const pluginFact = buildAgentLocalFacts({
    entries,
    status: status({ linkedAdapterId: "codex", adapters: [] }),
    plugins: [plugin({ linked: true, connected: true })],
    now: NOW,
    pluginsObservedAt: observedAt,
  }).find((fact) => fact.catalogId === "codex");
  const snapshot = buildHostAgentCatalogSnapshot({
    now: NOW,
    platform: "macos",
    status: status({ linkedAdapterId: "codex", adapters: [] }),
    plugins: [plugin({ linked: true, connected: true })],
    pluginsObservedAt: observedAt,
  });
  assert.equal(pluginFact.observedAt, observedAt);
  assert.equal(
    snapshot.items.find((item) => item.entry.id === "codex").local.observedAt,
    observedAt,
  );
});

test("目录快照按当前平台返回，选择更偏向已连接的 Agent", () => {
  const snapshot = buildHostAgentCatalogSnapshot({
    now: NOW,
    platform: "macos",
    status: status({
      linkedAdapterId: "codex",
      adapters: [
        {
          id: "codex",
          displayName: "Codex",
          enabled: true,
          available: true,
          running: true,
          detail: "只读观察",
        },
      ],
    }),
    plugins: [
      plugin({ installed: true, linked: true, connected: true, running: true }),
    ],
  });
  assert.equal(snapshot.platform, "macos");
  assert.equal(snapshot.items.length, 5);
  assert.equal(snapshot.items.every((item) => item.stale === false), true);
  const result = recommendHostAgents({
    request: {
      task: "排查构建错误",
      requiredCapabilities: ["coding"],
      dataScope: "unspecified",
      handoff: "manual-handoff",
    },
    now: NOW,
    platform: "macos",
    status: status({
      linkedAdapterId: "codex",
      adapters: [
        {
          id: "codex",
          displayName: "Codex",
          enabled: true,
          available: true,
          running: true,
          detail: "只读观察",
        },
      ],
    }),
    plugins: [
      plugin({ installed: true, linked: true, connected: true, running: true }),
    ],
  });
  assert.equal(result.candidates[0].item.entry.id, "codex");
  assert.equal(result.candidates[0].level, "manual-handoff");
  assert.equal(
    result.candidates.some((candidate) => candidate.taskBrief.includes("已提交")),
    false,
  );
});

test("仅本机和预算未知时不硬推候选，并明确说明原因", () => {
  const localOnly = recommendHostAgents({
    request: {
      task: "只在本机分析日志",
      requiredCapabilities: ["coding"],
      dataScope: "local-only",
      handoff: "manual-handoff",
    },
    now: NOW,
    platform: "macos",
    status: status(),
    plugins: [],
  });
  assert.equal(localOnly.candidates.length, 0);
  assert.match(localOnly.missingRequirements.join(" "), /仅本机/);

  const budgeted = recommendHostAgents({
    request: {
      task: "修复构建错误",
      requiredCapabilities: ["coding"],
      dataScope: "external-allowed",
      handoff: "manual-handoff",
      budget: { max: 20, currency: "CNY", unit: "次任务" },
    },
    now: NOW,
    platform: "macos",
    status: status(),
    plugins: [],
  });
  assert.equal(budgeted.candidates.length, 0);
  assert.match(budgeted.missingRequirements.join(" "), /费用未知/);
});

test("平台映射覆盖桌面端，目录不宣称自动执行", () => {
  assert.equal(agentPlatformForNode("darwin"), "macos");
  assert.equal(agentPlatformForNode("win32"), "windows");
  assert.equal(agentPlatformForNode("linux"), "linux");
  const result = recommendHostAgents({
    request: {
      task: "修复测试",
      requiredCapabilities: ["coding"],
      dataScope: "unspecified",
      handoff: "automatic",
    },
    now: NOW,
    platform: "windows",
    status: status(),
    plugins: [],
  });
  assert.equal(result.candidates.length, 0);
  assert.match(result.missingRequirements.join(" "), /执行器/);
});
