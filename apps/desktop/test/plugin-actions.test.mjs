import assert from "node:assert/strict";
import { test } from "node:test";

import { createDeepSeekHarnessPlugin } from "../dist/main/agents/plugins/deepseek-harness.js";
import { createOpenVettaPlugin } from "../dist/main/agents/plugins/open-vetta.js";
import {
  dispatchAgentPluginAction,
  isAgentPluginActionId,
} from "../dist/main/agents/plugin-actions.js";

function definition(id, name, plugin) {
  return { id, name, plugin };
}

function makePlugin(overrides = {}) {
  return {
    descriptor: {
      kind: "observer",
      summary: "测试插件",
      actions: ["link", "unlink", "check", "cancel-session"],
    },
    inspect: async () => ({}),
    execute: async () => ({ ok: true, message: "done" }),
    ...overrides,
  };
}

test("统一动作入口按 pluginId 路由到该 Agent 的插件实现", async () => {
  const calls = [];
  const plugin = makePlugin({
    execute: async (action, payload) => {
      calls.push({ action, payload });
      return { ok: true, message: "done" };
    },
  });
  const result = await dispatchAgentPluginAction(
    [definition("deepseek-harness", "DeepSeek Harness", plugin)],
    "deepseek-harness",
    "cancel-session",
    { sessionId: "s1" },
  );
  assert.deepEqual(result, { ok: true, message: "done" });
  assert.deepEqual(calls, [{ action: "cancel-session", payload: { sessionId: "s1" } }]);
});

test("缺失插件、未声明动作与插件抛错都收敛成可展示回执", async () => {
  const missing = await dispatchAgentPluginAction([], "codex", "check");
  assert.equal(missing.ok, false);
  assert.match(missing.message, /未找到插件/);

  let called = false;
  const undeclared = await dispatchAgentPluginAction(
    [
      definition(
        "codex",
        "Codex",
        makePlugin({
          execute: async () => {
            called = true;
            return { ok: true, message: "不应执行" };
          },
        }),
      ),
    ],
    "codex",
    "install",
  );
  assert.equal(undeclared.ok, false);
  assert.match(undeclared.message, /不支持动作/);
  assert.equal(called, false);

  const thrown = await dispatchAgentPluginAction(
    [
      definition(
        "codex",
        "Codex",
        makePlugin({
          execute: async () => {
            throw new Error("网络不可用");
          },
        }),
      ),
    ],
    "codex",
    "check",
  );
  assert.deepEqual(thrown, { ok: false, message: "网络不可用" });
});

test("DeepSeek Harness 的连接插件自己执行会话终止", async () => {
  const calls = [];
  const plugin = createDeepSeekHarnessPlugin({
    bridge: {
      snapshot: () => ({ connected: true, approvals: [], sessions: [] }),
      subscribe: () => () => {},
      cancel: async (sessionId) => {
        calls.push(sessionId);
        return { ok: true, message: "已终止当前回合" };
      },
    },
  });
  const result = await dispatchAgentPluginAction(
    [definition("deepseek-harness", "DeepSeek Harness", plugin)],
    "deepseek-harness",
    "cancel-session",
    { sessionId: "abc" },
  );
  assert.deepEqual(result, { ok: true, message: "已终止当前回合" });
  assert.deepEqual(calls, ["abc"]);
});

test("DeepSeek Harness 连接插件自己执行检查、安装与打开", async () => {
  const calls = [];
  const status = {
    repo: "Bsheepcoder/lingwu-plugin-dsh",
    name: "lingwu-plugin-dsh",
    profile: "desktop",
    profileReady: true,
    installed: false,
    updateAvailable: false,
    enabled: false,
  };
  const plugin = createDeepSeekHarnessPlugin({
    service: {
      async status() {
        return status;
      },
      async check() {
        calls.push("check");
        return { ok: true, message: "检查完成", status };
      },
      async install() {
        calls.push("install");
        return { ok: true, message: "安装完成", status };
      },
    },
    openAgent: async () => {
      calls.push("open");
    },
  });
  const defs = [definition("deepseek-harness", "DeepSeek Harness", plugin)];
  assert.deepEqual(await dispatchAgentPluginAction(defs, "deepseek-harness", "check"), {
    ok: true,
    message: "检查完成",
  });
  assert.deepEqual(await dispatchAgentPluginAction(defs, "deepseek-harness", "install"), {
    ok: true,
    message: "安装完成",
  });
  assert.deepEqual(await dispatchAgentPluginAction(defs, "deepseek-harness", "open"), {
    ok: true,
    message: "已打开 DeepSeek Harness",
  });
  assert.deepEqual(calls, ["check", "install", "open"]);
});

test("open-vetta 连接插件只检查发布信息并复制专属提示词，不下载安装包", async () => {
  const calls = [];
  const service = {
    status() {
      return {
        repo: "Bsheepcoder/lingwu-plugin-vetta",
        connected: false,
        latestVersion: "0.1.1",
        updateAvailable: false,
      };
    },
    async check() {
      calls.push("check");
    },
  };
  let copied = "";
  const plugin = createOpenVettaPlugin({
    service,
    handshake: () => ({ connected: false }),
    copyText: (text) => {
      copied = text;
      calls.push("copy");
    },
  });
  const defs = [definition("open-vetta", "open-vetta", plugin)];
  assert.deepEqual(await dispatchAgentPluginAction(defs, "open-vetta", "check"), {
    ok: true,
    message: "最新插件 v0.1.1",
  });
  const copiedResult = await dispatchAgentPluginAction(defs, "open-vetta", "copy-prompt");
  assert.equal(copiedResult.ok, true);
  assert.match(copiedResult.message, /已复制安装提示词/);
  assert.match(copied, /lingwu-plugin-vetta/);
  assert.match(copied, /https:\/\/github\.com\/Bsheepcoder\/lingwu-plugin-vetta/);
  assert.match(copied, /asset\.sha256/);
  const install = await dispatchAgentPluginAction(defs, "open-vetta", "install");
  assert.equal(install.ok, false);
  assert.match(install.message, /不支持动作/);
  const folder = await dispatchAgentPluginAction(defs, "open-vetta", "open-folder");
  assert.equal(folder.ok, false);
  assert.match(folder.message, /不支持动作/);
  assert.deepEqual(calls, ["check", "copy"]);
});

test("open-vetta 复制失败时返回可展示错误", async () => {
  const plugin = createOpenVettaPlugin({
    handshake: () => ({ connected: false }),
    copyText: () => {
      throw new Error("剪贴板被占用");
    },
  });
  const result = await dispatchAgentPluginAction(
    [definition("open-vetta", "open-vetta", plugin)],
    "open-vetta",
    "copy-prompt",
  );
  assert.deepEqual(result, {
    ok: false,
    message: "复制安装提示词失败：剪贴板被占用",
  });
});

test("链接切换不走通用插件动作，动作 id 有运行时白名单", async () => {
  assert.equal(isAgentPluginActionId("install"), true);
  assert.equal(isAgentPluginActionId("uninstall"), true);
  assert.equal(isAgentPluginActionId("copy-prompt"), true);
  assert.equal(isAgentPluginActionId("drop-table"), false);
  const result = await dispatchAgentPluginAction(
    [definition("codex", "Codex", makePlugin())],
    "codex",
    "link",
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /总控/);
  const uninstall = await dispatchAgentPluginAction(
    [definition("codex", "Codex", makePlugin())],
    "codex",
    "uninstall",
  );
  assert.equal(uninstall.ok, false);
  assert.match(uninstall.message, /总控/);
});
