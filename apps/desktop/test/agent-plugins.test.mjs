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
      };
    },
    async check() {},
  };
}

function makeDefinitions({ bridgeConnected = true, bridgeError, vettaConnected = true } = {}) {
  const host = new AgentHost({
    sink,
    settings: () => ({ enabled: true, linkedAdapterId: null }),
    now: () => 10,
    sweepMs: 1e9,
  });
  const bridge = makeBridge({
    connected: bridgeConnected,
    ...(bridgeError ? { error: bridgeError } : {}),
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
    copyText: () => {},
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
  const dshAdapter = new DeepSeekHarnessAdapter({
    bridge: makeBridge({ connected: false, approvals: [], sessions: [] }),
    pluginService: makeDshService(),
    openAgent: async () => {},
  });
  const codexAdapter = new CodexAdapter();
  const vettaAdapter = new OpenVettaAdapter({
    pluginService: makeVettaService(),
    copyText: () => {},
  });
  const dsh = dshAdapter.pluginConnection.descriptor;
  const codex = codexAdapter.pluginConnection.descriptor;
  const vetta = vettaAdapter.pluginConnection.descriptor;
  assert.equal(dsh.kind, "observer");
  assert.equal(codex.kind, "observer");
  assert.equal(vetta.kind, "reporter");
  for (const adapter of [dshAdapter, codexAdapter, vettaAdapter]) {
    assert.match(adapter.icon, /^data:image\/svg\+xml;charset=utf-8,/);
  }
  assert.equal(new Set([dshAdapter.icon, codexAdapter.icon, vettaAdapter.icon]).size, 3);
  assert.match(dsh.observePath, /session_projcache/);
  assert.match(codex.observePath, /\.codex\/sessions/);
  assert.equal(vetta.installMode, "prompt");
  assert.ok(vetta.installSteps.length >= 2);
  assert.match(vetta.installPrompt ?? "", /lingwu-plugin-vetta/);
  assert.match(vetta.installPrompt ?? "", /Bsheepcoder\/lingwu-plugin-vetta/);
  assert.equal(vetta.actions.includes("copy-prompt"), true);
  assert.equal(vetta.actions.includes("install"), false);
  assert.equal(vetta.actions.includes("open-folder"), false);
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
        /^data:image\/svg\+xml;charset=utf-8,/.test(entry.icon ?? "") &&
        entry.plugin.descriptor.summary &&
        Array.isArray(entry.plugin.descriptor.actions),
    ),
  );
  assert.equal(new Set(list.map((entry) => entry.icon)).size, list.length);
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
  assert.match(dsh.icon, /^data:image\/svg\+xml;charset=utf-8,/);
  assert.equal(dsh.location, "~/.dsh/storages/session_projcache/sessions");
  assert.equal(dsh.sessions.length, 1);
  assert.equal(dsh.approvals.length, 1);
  assert.equal(dsh.canCancelSessions, true);
  assert.equal(dsh.actionLabels.open, "打开 DeepSeek Harness");

  const codex = list.find((p) => p.id === "codex");
  assert.equal(codex.linked, false);
  assert.equal(codex.available, true);
  assert.match(codex.icon, /^data:image\/svg\+xml;charset=utf-8,/);
  assert.equal(codex.location, "~/.codex/sessions");
  assert.equal(codex.version, undefined);
});

test("每个插件只展示自己解析到的会话与证据来源", async () => {
  const list = await buildAgentPlugins({
    agents: agents({
      sessions: [
        {
          key: "deepseek-harness:s1",
          adapterId: "deepseek-harness",
          label: "niop-atsp-doc",
          cwd: "D:\\Code\\niop\\niop-atsp-doc",
          state: "working",
          confidence: "observed",
          updatedAt: 30,
          evidence: "工具 x1",
          evidenceKind: "plugin",
          evidenceSource: "dsh-plugin",
          active: true,
        },
        {
          key: "codex:c1",
          adapterId: "codex",
          label: "desktop-pet-hub",
          state: "thinking",
          confidence: "observed",
          updatedAt: 20,
          evidence: "推理中",
          evidenceKind: "jsonl",
          evidenceSource: "codex-session",
          active: true,
        },
        {
          key: "open-vetta:v1",
          adapterId: "open-vetta",
          label: "vetta-demo",
          state: "thinking",
          confidence: "inferred",
          updatedAt: 10,
          evidence: "生成实现方案",
          evidenceKind: "plugin",
          evidenceSource: "open-vetta",
          active: false,
        },
      ],
    }),
    definitions: makeDefinitions(),
    isPluginInstalled: () => true,
  });
  const byId = Object.fromEntries(list.map((plugin) => [plugin.id, plugin]));
  assert.deepEqual(byId["deepseek-harness"].sessions.map((s) => s.key), [
    "deepseek-harness:s1",
  ]);
  assert.deepEqual(byId.codex.sessions.map((s) => s.key), ["codex:c1"]);
  assert.deepEqual(byId["open-vetta"].sessions.map((s) => s.key), ["open-vetta:v1"]);
  assert.equal(byId.codex.sessions[0].evidenceKind, "jsonl");
  assert.equal(byId.codex.sessions[0].evidenceSource, "codex-session");
  assert.equal(byId["deepseek-harness"].sessions[0].evidenceSource, "dsh-plugin");
  assert.equal(byId["open-vetta"].sessions[0].evidenceSource, "open-vetta");
});

test("open-vetta 无本机安装记录也能链接，握手后才视为已安装并显示版本", async () => {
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
    isPluginInstalled: () => false,
  });
  const vetta = list.find((p) => p.id === "open-vetta");
  assert.equal(vetta.kind, "reporter");
  assert.equal(vetta.linked, true);
  assert.equal(vetta.installed, true);
  assert.equal(vetta.connected, true);
  assert.equal(vetta.running, true);
  assert.equal(vetta.install.type, "prompt");
  assert.match(vetta.install.prompt, /lingwu-plugin-vetta/);
  assert.ok(vetta.install.steps.length >= 2);
  assert.equal(vetta.version, "0.1.0");
  assert.equal(vetta.latestVersion, "0.1.1");
  assert.equal(vetta.updateAvailable, true);
  assert.equal(vetta.sessions.length, 1);
  assert.deepEqual(vetta.actions, [
    "link",
    "unlink",
    "copy-prompt",
    "check",
  ]);
  assert.equal(vetta.actionLabels["copy-prompt"], "复制安装提示词");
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
    assert.equal(p.approvals, undefined);
    assert.equal(p.canCancelSessions, undefined);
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

test("单个插件检查超时不阻塞其他插件，迟到审批和操作不会污染新视图", async () => {
  const definitions = makeDefinitions();
  const plugin = definitions[0].plugin;
  const inspect = plugin.inspect;
  let finish;
  plugin.inspect = () => new Promise((resolve) => { finish = resolve; });
  const input = { agents: agents(), definitions, isPluginInstalled: () => true, inspectTimeoutMs: 10 };
  const [slow, codex] = await buildAgentPlugins(input);
  assert.match(slow.status, /插件检查超时/);
  assert.match(slow.error, /插件检查超时/);
  assert.equal(slow.linked, true);
  assert.equal(slow.connected, false);
  assert.equal(slow.sessions[0].key, "deepseek-harness:s1");
  assert.equal(slow.approvals, undefined);
  assert.equal(slow.canCancelSessions, undefined);
  assert.deepEqual(slow.actions, []);
  assert.ok(codex.actions.includes("link"));
  plugin.inspect = inspect;
  const [recovered] = await buildAgentPlugins(input);
  finish({ connected: true, approvals: [{ id: "late" }], canCancelSessions: true });
  await Promise.resolve();
  assert.equal(slow.approvals, undefined);
  assert.equal(recovered.approvals[0].id, "a1");
  assert.equal(recovered.canCancelSessions, true);
});

test("断开链接或插件检查失败时不沿用审批与操作", async () => {
  const definitions = makeDefinitions();
  const input = { definitions, isPluginInstalled: () => true };
  const [unlinked] = await buildAgentPlugins({ ...input, agents: agents({ linkedAdapterId: null }) });
  assert.equal(unlinked.approvals, undefined);
  assert.equal(unlinked.canCancelSessions, undefined);
  definitions[0].plugin.inspect = () => { throw new Error("检查失败"); };
  const [failed] = await buildAgentPlugins({ ...input, agents: agents() });
  assert.equal(failed.status, "检查失败");
  assert.equal(failed.connected, false);
  assert.equal(failed.approvals, undefined);
  assert.deepEqual(failed.actions, []);
});

test("桥接发现或鉴权异常会在插件详情中显示具体错误", async () => {
  const list = await buildAgentPlugins({
    agents: agents(),
    definitions: makeDefinitions({
      bridgeConnected: false,
      bridgeError: "桥接鉴权失败（HTTP 401），请重启 DeepSeek Harness 以刷新令牌",
    }),
    isPluginInstalled: () => true,
  });
  const dsh = list.find((p) => p.id === "deepseek-harness");
  assert.match(dsh.error, /桥接鉴权失败（HTTP 401）/);
  assert.match(dsh.status, /桥接异常/);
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
    icon: adapter.icon,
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
  assert.equal(codex.icon, adapter.icon);
  assert.equal(codex.icon, new CodexAdapter().icon);
  assert.equal(codex.actionLabels.check, "刷新自定义状态");

  const result = await dispatchAgentPluginAction([definition], "codex", "check");
  assert.deepEqual(result, { ok: true, message: "custom:check" });
});

test("视图丢弃非法图标地址，由面板回退到通用图标", async () => {
  const adapter = new CodexAdapter();
  const icon = {
    invalidUrl: "https://example.com/tracker.svg",
    invalidType: 42,
  };
  for (const value of Object.values(icon)) {
    const definition = {
      id: adapter.id,
      name: adapter.displayName,
      icon: value,
      plugin: adapter.pluginConnection,
    };
    const list = await buildAgentPlugins({
      agents: agents(),
      definitions: [definition],
      isPluginInstalled: () => true,
    });
    assert.equal(list[0].icon, undefined);
  }
});

test("prompt 插件握手成功但未显式返回 installed 时仍视为已安装", async () => {
  const plugin = {
    descriptor: {
      kind: "reporter",
      summary: "自定义提示词插件",
      installMode: "prompt",
      installPrompt: "请安装",
      installSteps: ["复制"],
      actions: ["link", "unlink", "copy-prompt"],
    },
    inspect: async () => ({ status: "已连接", connected: true }),
    execute: async () => ({ ok: true, message: "ok" }),
  };
  const adapter = new OpenVettaAdapter({ plugin });
  const list = await buildAgentPlugins({
    agents: agents({
      linkedAdapterId: "open-vetta",
      adapters: agents().adapters.map((a) => ({
        ...a,
        enabled: a.id === "open-vetta",
        running: a.id === "open-vetta",
      })),
    }),
    definitions: [{ id: adapter.id, name: adapter.displayName, plugin }],
    isPluginInstalled: () => false,
  });
  assert.equal(list[0].installed, true);
  assert.equal(list[0].connected, true);
  assert.equal(list[0].install.type, "prompt");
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
    definitions: makeDefinitions({ vettaConnected: false }),
    isPluginInstalled: () => false,
  });
  for (const plugin of list) {
    assert.equal(plugin.installed, false);
    assert.equal(plugin.connected, false);
    assert.equal(plugin.linked, false);
    if (plugin.kind === "reporter") assert.match(plugin.status, /提示词/);
    else assert.match(plugin.status, /尚未安装/);
  }
});

test("open-vetta 未握手时保留发布检查错误，不伪报已安装或已连接", async () => {
  const plugin = createOpenVettaPlugin({
    service: {
      status: () => ({
        repo: "Bsheepcoder/lingwu-plugin-vetta",
        connected: false,
        updateAvailable: false,
        error: "检查插件更新失败：HTTP 503",
      }),
      check: async () => {},
    },
    handshake: () => ({ connected: false }),
    copyText: () => {},
  });
  const adapter = new OpenVettaAdapter({ plugin });
  const list = await buildAgentPlugins({
    agents: agents({
      linkedAdapterId: "open-vetta",
      adapters: agents().adapters.map((a) => ({
        ...a,
        enabled: a.id === "open-vetta",
        running: a.id === "open-vetta",
      })),
      sessions: [],
    }),
    definitions: [{ id: adapter.id, name: adapter.displayName, plugin }],
    isPluginInstalled: () => false,
  });
  assert.equal(list[0].linked, true);
  assert.equal(list[0].installed, false);
  assert.equal(list[0].connected, false);
  assert.match(list[0].status, /等待 Agent 安装/);
  assert.match(list[0].error ?? "", /HTTP 503/);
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
