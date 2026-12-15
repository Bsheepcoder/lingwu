import assert from "node:assert/strict";
import { test } from "node:test";

import { AgentHost } from "../dist/main/agents/agent-host.js";
import { createAgentHost } from "../dist/main/agents/index.js";
import { CodexAdapter } from "../dist/main/agents/adapters/codex.js";
import { DeepSeekHarnessAdapter } from "../dist/main/agents/adapters/deepseek-harness.js";
import { OpenVettaAdapter } from "../dist/main/agents/adapters/open-vetta.js";
import { createOpenVettaPlugin } from "../dist/main/agents/plugins/open-vetta.js";
import { buildAgentPlugins } from "../dist/main/agents/plugin-view.js";
import { dispatchAgentPluginAction } from "../dist/main/agents/plugin-actions.js";

const sink = { apply() {}, setAgentActive() {}, resetAgent() {} };

function makeBridge(snapshot) {
  return {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    cancel: async () => ({ ok: true, message: "已终止" }),
  };
}

function makeDshService(overrides = {}) {
  const state = {
    repo: "Bsheepcoder/lingwu-plugin-dsh",
    name: "lingwu-plugin-dsh",
    profile: "desktop",
    profileReady: true,
    installed: true,
    installedVersion: "0.1.0",
    latestVersion: "0.1.1",
    updateAvailable: true,
    enabled: true,
    ...overrides,
  };
  return {
    async status() {
      return state;
    },
    async check() {
      return { ok: true, message: "检查完成", status: state };
    },
    async install() {
      return { ok: true, message: "安装完成", status: state };
    },
  };
}

function makeVettaService() {
  let downloadedPath;
  return {
    status(handshake) {
      const installedVersion = handshake.connected ? handshake.installedVersion : undefined;
      return {
        repo: "Bsheepcoder/lingwu-plugin-vetta",
        connected: handshake.connected,
        ...(handshake.boundPort !== undefined ? { boundPort: handshake.boundPort } : {}),
        ...(installedVersion ? { installedVersion } : {}),
        latestVersion: "0.1.1",
        updateAvailable: Boolean(installedVersion && installedVersion !== "0.1.1"),
        ...(downloadedPath ? { downloadedPath } : {}),
      };
    },
    async check() {},
    async download() {
      downloadedPath = "/tmp/lingwu-plugin-vetta-0.1.1.vettapkg";
    },
    folder() {
      return "/tmp/plugin-downloads";
    },
  };
}

function makeDefinitions({ bridgeConnected = true, vettaConnected = true } = {}) {
  const host = new AgentHost({
    sink,
    settings: () => ({ enabled: true, linkedAdapterId: null }),
    now: () => 10,
    sweepMs: 1e9,
  });
  const bridge = makeBridge({
    connected: bridgeConnected,
    approvals: bridgeConnected
      ? [
          {
            id: "a1",
            sessionId: "s1",
            toolName: "bash",
            detail: "npm test",
            askedAt: 10,
          },
        ]
      : [],
    sessions: [],
  });
  host.register(
    new DeepSeekHarnessAdapter({
      bridge,
      pluginService: makeDshService(),
      openAgent: async () => {},
    }),
  );
  host.register(new CodexAdapter());
  const vettaPlugin = createOpenVettaPlugin({
    service: makeVettaService(),
    handshake: () =>
      vettaConnected
        ? {
            connected: true,
            boundPort: 18731,
            installedVersion: "0.1.0",
            hostVersion: "0.3.1",
          }
        : { connected: false },
    openFolder: async () => {},
  });
  host.register(new OpenVettaAdapter({ plugin: vettaPlugin }));
  return host.pluginDefinitions();
}

function agents(overrides = {}) {
  return {
    enabled: true,
    linkedAdapterId: "deepseek-harness",
    focusKey: "deepseek-harness:s1",
    adapters: [
      {
        id: "deepseek-harness",
        displayName: "DeepSeek Harness",
        enabled: true,
        available: true,
        running: true,
        detail: "只读观察",
      },
      {
        id: "codex",
        displayName: "Codex",
        enabled: false,
        available: true,
        running: false,
        detail: "只读观察 · 等待会话",
      },
      {
        id: "open-vetta",
        displayName: "open-vetta",
        enabled: false,
        available: true,
        running: false,
        detail: "等待 lingwu-plugin-vetta 插件连接",
      },
    ],
    sessions: [
      {
        key: "deepseek-harness:s1",
        adapterId: "deepseek-harness",
        label: "demo",
        state: "working",
        confidence: "observed",
        updatedAt: 10,
        active: true,
      },
      {
        key: "open-vetta:v1",
        adapterId: "open-vetta",
        label: "vetta-demo",
        state: "thinking",
        confidence: "observed",
        updatedAt: 20,
        active: true,
      },
    ],
    plugins: [],
    ...overrides,
  };
}

test("每个 Agent 自己声明唯一的连接插件与动作", () => {
  const dsh = new DeepSeekHarnessAdapter({
    bridge: makeBridge({ connected: false, approvals: [], sessions: [] }),
    pluginService: makeDshService(),
    openAgent: async () => {},
  }).pluginConnection.descriptor;
  const codex = new CodexAdapter().pluginConnection.descriptor;
  const vetta = new OpenVettaAdapter({
    pluginService: makeVettaService(),
    openFolder: async () => {},
  }).pluginConnection.descriptor;
  assert.equal(dsh.kind, "observer");
  assert.equal(codex.kind, "observer");
  assert.equal(vetta.kind, "reporter");
  assert.match(dsh.observePath, /session_projcache/);
  assert.match(codex.observePath, /\.codex\/sessions/);
  assert.ok(vetta.installSteps.length >= 2);
  assert.equal(vetta.actions.includes("open-folder"), true);
  assert.equal(dsh.capabilities.includes("approvals"), true);
  assert.deepEqual(codex.actions, ["link", "unlink", "uninstall"]);
});

test("编排层把各适配器持有的连接插件汇总成统一目录", () => {
  const list = makeDefinitions();
  assert.deepEqual(
    list.map((p) => p.id),
    ["deepseek-harness", "codex", "open-vetta"],
  );
  assert.ok(
    list.every(
      (entry) =>
        entry.name &&
        entry.plugin.descriptor.summary &&
        Array.isArray(entry.plugin.descriptor.actions),
    ),
  );
});

test("观察者插件详情携带自己的会话、位置与桥接能力", async () => {
  const list = await buildAgentPlugins({
    agents: agents(),
    definitions: makeDefinitions(),
    isPluginInstalled: () => true,
  });
  const dsh = list.find((p) => p.id === "deepseek-harness");
  assert.equal(dsh.kind, "observer");
  assert.equal(dsh.linked, true);
  assert.equal(dsh.location, "~/.dsh/storages/session_projcache/sessions");
  assert.equal(dsh.sessions.length, 1);
  assert.equal(dsh.approvals.length, 1);
  assert.equal(dsh.canCancelSessions, true);
  assert.equal(dsh.actionLabels.open, "打开 DeepSeek Harness");

  const codex = list.find((p) => p.id === "codex");
  assert.equal(codex.linked, false);
  assert.equal(codex.available, true);
  assert.equal(codex.location, "~/.codex/sessions");
  assert.equal(codex.version, undefined);
});

test("open-vetta 使用自己的桥接插件、版本与会话", async () => {
  const list = await buildAgentPlugins({
    agents: agents({
      linkedAdapterId: "open-vetta",
      adapters: agents().adapters.map((a) => ({
        ...a,
        enabled: a.id === "open-vetta",
        running: a.id === "open-vetta",
      })),
    }),
    definitions: makeDefinitions(),
    isPluginInstalled: () => true,
  });
  const vetta = list.find((p) => p.id === "open-vetta");
  assert.equal(vetta.kind, "reporter");
  assert.equal(vetta.linked, true);
  assert.equal(vetta.running, true);
  assert.equal(vetta.install.type, "bridge");
  assert.ok(vetta.install.steps.length >= 2);
  assert.equal(vetta.version, "0.1.0");
  assert.equal(vetta.latestVersion, "0.1.1");
  assert.equal(vetta.updateAvailable, true);
  assert.equal(vetta.sessions.length, 1);
  assert.deepEqual(vetta.actions, [
    "link",
    "unlink",
    "uninstall",
    "check",
    "install",
    "open-folder",
  ]);
  assert.equal(vetta.actionLabels.install, "下载安装包");
});

test("总闸关闭时不下发链接/断开动作", async () => {
  const list = await buildAgentPlugins({
    agents: agents({ enabled: false }),
    definitions: makeDefinitions(),
    isPluginInstalled: () => true,
  });
  for (const p of list) {
    assert.equal(p.actions.includes("link"), false);
    assert.equal(p.actions.includes("unlink"), false);
  }
});

test("桥接未连接时不暴露审批与终止能力", async () => {
  const list = await buildAgentPlugins({
    agents: agents(),
    definitions: makeDefinitions({ bridgeConnected: false }),
    isPluginInstalled: () => true,
  });
  const dsh = list.find((p) => p.id === "deepseek-harness");
  assert.equal(dsh.approvals, undefined);
  assert.equal(dsh.canCancelSessions, undefined);
});

test("替换连接插件只改实现：视图与动作自动跟随，无需改编排层或面板", async () => {
  const replacement = {
    descriptor: {
      kind: "observer",
      summary: "替换后的 Codex 连接方式",
      observePath: "~/custom-codex",
      actions: ["link", "unlink", "check"],
      actionLabels: { check: "刷新自定义状态" },
    },
    inspect: async () => ({ status: "来自替换插件", version: "9.9.9" }),
    execute: async (action) => ({ ok: true, message: `custom:${action}` }),
  };
  const adapter = new CodexAdapter({ plugin: replacement });
  const definition = {
    id: adapter.id,
    name: adapter.displayName,
    plugin: adapter.pluginConnection,
  };
  const list = await buildAgentPlugins({
    agents: agents({
      adapters: agents().adapters.map((a) =>
        a.id === "codex" ? { ...a, available: true, running: true } : a,
      ),
    }),
    definitions: [definition],
    isPluginInstalled: () => true,
  });
  const codex = list.find((p) => p.id === "codex");
  assert.equal(codex.summary, "替换后的 Codex 连接方式");
  assert.equal(codex.location, "~/custom-codex");
  assert.equal(codex.status, "来自替换插件");
  assert.equal(codex.version, "9.9.9");
  assert.equal(codex.actionLabels.check, "刷新自定义状态");

  const result = await dispatchAgentPluginAction([definition], "codex", "check");
  assert.deepEqual(result, { ok: true, message: "custom:check" });
});

test("默认未安装：视图如实标记并阻止把运行态当成已连接", async () => {
  const list = await buildAgentPlugins({
    agents: agents({
      linkedAdapterId: null,
      adapters: agents().adapters.map((a) => ({
        ...a,
        enabled: false,
        running: false,
      })),
      sessions: [],
    }),
    definitions: makeDefinitions(),
    isPluginInstalled: () => false,
  });
  for (const plugin of list) {
    assert.equal(plugin.installed, false);
    assert.equal(plugin.connected, false);
    assert.equal(plugin.linked, false);
    assert.match(plugin.status, /尚未安装/);
  }
});

test("装配层按 Agent id 替换连接插件，统一目录与动作分发自动跟随", async () => {
  const replacements = {
    "deepseek-harness": makeReplacementPlugin("dsh"),
    codex: makeReplacementPlugin("codex"),
    "open-vetta": makeReplacementPlugin("vetta"),
  };
  const host = createAgentHost({
    host: sink,
    settings: () => ({
      agents: { enabled: true, linkedAdapterId: "codex", adapters: {} },
    }),
    plugins: replacements,
  });
  const definitions = host.pluginDefinitions();
  for (const [id, plugin] of Object.entries(replacements)) {
    assert.equal(definitions.find((entry) => entry.id === id)?.plugin, plugin);
  }
  assert.deepEqual(
    await dispatchAgentPluginAction(definitions, "codex", "check"),
    { ok: true, message: "codex:check" },
  );
});

function makeReplacementPlugin(label) {
  return {
    descriptor: {
      kind: "observer",
      summary: `${label} 替换插件`,
      actions: ["link", "unlink", "check"],
    },
    inspect: async () => ({ status: `${label} 已就绪` }),
    execute: async (action) => ({ ok: true, message: `${label}:${action}` }),
  };
}
