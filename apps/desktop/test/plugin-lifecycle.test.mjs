import assert from "node:assert/strict";
import { test } from "node:test";

import { AgentPluginLifecycle } from "../dist/main/agents/plugin-lifecycle.js";

function makeStore(initial = []) {
  const ids = new Set(initial);
  const calls = [];
  return {
    calls,
    isInstalled: (id) => ids.has(id),
    ids: () => [...ids],
    async load() {
      calls.push("load");
    },
    async install(id) {
      calls.push(`install:${id}`);
      ids.add(id);
      return { id, installedAt: 1 };
    },
    async uninstall(id) {
      calls.push(`store-uninstall:${id}`);
      ids.delete(id);
    },
  };
}

function setup(overrides = {}) {
  const events = [];
  let linked = overrides.linked ?? null;
  let enabled = overrides.enabled ?? true;
  let applyError;
  let prepareResult = overrides.prepareResult ?? { ok: true, message: "准备完成" };
  let uninstallResult = overrides.uninstallResult ?? { ok: true, message: "清理完成" };
  const store = overrides.store ?? makeStore();
  const plugin = {
    descriptor: {
      kind: "observer",
      summary: "测试插件",
      actions: ["link", "unlink", "uninstall"],
      ...(overrides.prompt
        ? {
            installMode: "prompt",
            installPrompt: "请安装测试插件",
            installSteps: ["复制提示词", "交给 Agent 安装"],
          }
        : {}),
    },
    inspect: async () => ({}),
    prepare: overrides.noPrepare
      ? undefined
      : async () => {
          events.push("prepare");
          if (overrides.prepareThrows) throw new Error("下载失败");
          return prepareResult;
        },
    execute: async () => ({ ok: true, message: "done" }),
    uninstall: overrides.noUninstall
      ? undefined
      : async () => {
          events.push("plugin-uninstall");
          return uninstallResult;
        },
  };
  const lifecycle = new AgentPluginLifecycle({
    definitions: () => [{ id: "codex", name: "Codex", plugin }],
    store,
    linkedId: () => linked,
    enabled: () => enabled,
    setLink: (id) => {
      events.push(`link:${id}`);
      linked = id;
    },
    apply: async () => {
      events.push("apply");
      if (applyError) throw applyError;
    },
  });
  return {
    lifecycle,
    store,
    events,
    setEnabled: (on) => {
      enabled = on;
    },
    setApplyError: (error) => {
      applyError = error;
    },
    setPrepareResult: (result) => {
      prepareResult = result;
    },
    setUninstallResult: (result) => {
      uninstallResult = result;
    },
    linked: () => linked,
  };
}

test("首次连接按需 prepare → 记录安装 → 链接并启动", async () => {
  const ctx = setup();
  const result = await ctx.lifecycle.connect("codex");
  assert.deepEqual(result, { ok: true, message: "已安装并启用 Codex 接入" });
  assert.deepEqual(ctx.events, ["prepare", "link:codex", "apply"]);
  assert.deepEqual(ctx.store.calls, ["install:codex"]);
  assert.equal(ctx.store.isInstalled("codex"), true);
  assert.equal(ctx.linked(), "codex");
});

test("已安装插件再次连接会复核准备态，但不重复写账本", async () => {
  const ctx = setup({ store: makeStore(["codex"]) });
  const result = await ctx.lifecycle.connect("codex");
  assert.equal(result.ok, true);
  assert.deepEqual(ctx.events, ["prepare", "link:codex", "apply"]);
  assert.deepEqual(ctx.store.calls, []);
});

test("安装失败或抛错时不写账本也不改链接", async () => {
  const denied = setup({ prepareResult: { ok: false, message: "安装包校验失败" } });
  assert.deepEqual(await denied.lifecycle.connect("codex"), {
    ok: false,
    message: "安装包校验失败",
  });
  assert.equal(denied.store.isInstalled("codex"), false);
  assert.equal(denied.linked(), null);
  assert.deepEqual(denied.events, ["prepare"]);

  const thrown = setup({ prepareThrows: true });
  const result = await thrown.lifecycle.connect("codex");
  assert.equal(result.ok, false);
  assert.match(result.message, /下载失败/);
  assert.equal(thrown.store.isInstalled("codex"), false);
  assert.equal(thrown.linked(), null);
});

test("启动失败会恢复旧链接并回滚刚安装的插件", async () => {
  const ctx = setup();
  ctx.setApplyError(new Error("端口占用"));
  const result = await ctx.lifecycle.connect("codex");
  assert.equal(result.ok, false);
  assert.match(result.message, /端口占用/);
  assert.equal(ctx.linked(), null);
  assert.equal(ctx.store.isInstalled("codex"), false);
  assert.deepEqual(ctx.events, [
    "prepare",
    "link:codex",
    "apply",
    "link:null",
    "apply",
    "plugin-uninstall",
  ]);
  assert.deepEqual(ctx.store.calls, ["install:codex", "store-uninstall:codex"]);
});

test("总闸关闭与未知插件不能触发安装", async () => {
  const ctx = setup({ enabled: false });
  assert.equal((await ctx.lifecycle.connect("codex")).ok, false);
  assert.equal((await ctx.lifecycle.connect("missing")).ok, false);
  assert.deepEqual(ctx.events, []);
});

test("卸载先断开并停止适配器，再清理插件和安装账本", async () => {
  const ctx = setup({ store: makeStore(["codex"]), linked: "codex" });
  const result = await ctx.lifecycle.uninstall("codex");
  assert.deepEqual(result, { ok: true, message: "已卸载 Codex 插件" });
  assert.deepEqual(ctx.events, ["link:null", "apply", "plugin-uninstall"]);
  assert.deepEqual(ctx.store.calls, ["store-uninstall:codex"]);
  assert.equal(ctx.store.isInstalled("codex"), false);
  assert.equal(ctx.linked(), null);
});

test("插件清理失败时保留安装账本便于重试", async () => {
  const ctx = setup({
    store: makeStore(["codex"]),
    linked: "codex",
    uninstallResult: { ok: false, message: "文件被占用" },
  });
  const result = await ctx.lifecycle.uninstall("codex");
  assert.deepEqual(result, { ok: false, message: "文件被占用" });
  assert.equal(ctx.store.isInstalled("codex"), true);
  assert.equal(ctx.linked(), null);
});

test("启动时清掉没有安装记录的悬空链接", async () => {
  const ctx = setup({ linked: "codex" });
  await ctx.lifecycle.init();
  assert.equal(ctx.linked(), null);
  assert.deepEqual(ctx.events, ["link:null", "apply"]);

  const installed = setup({ linked: "codex", store: makeStore(["codex"]) });
  await installed.lifecycle.init();
  assert.equal(installed.linked(), "codex");
  assert.deepEqual(installed.events, []);

  const removed = setup({ linked: "removed-plugin", store: makeStore(["removed-plugin"]) });
  await removed.lifecycle.init();
  assert.equal(removed.linked(), null);
});

test("prompt 插件连接不 prepare、不写本机账本，直接启动接收端", async () => {
  const ctx = setup({ prompt: true });
  const result = await ctx.lifecycle.connect("codex");
  assert.deepEqual(result, { ok: true, message: "已启用 Codex 接入，等待 Agent 侧插件连接" });
  assert.deepEqual(ctx.events, ["link:codex", "apply"]);
  assert.deepEqual(ctx.store.calls, []);
  assert.equal(ctx.store.isInstalled("codex"), false);
  assert.equal(ctx.lifecycle.isInstalled("codex"), false);
  assert.deepEqual(ctx.lifecycle.installedIds(), []);
  assert.equal(ctx.linked(), "codex");
});

test("prompt 插件启动失败时恢复旧链接，但不回滚本机安装", async () => {
  const ctx = setup({ prompt: true });
  ctx.setApplyError(new Error("端口占用"));
  const result = await ctx.lifecycle.connect("codex");
  assert.equal(result.ok, false);
  assert.match(result.message, /端口占用/);
  assert.equal(ctx.linked(), null);
  assert.deepEqual(ctx.events, ["link:codex", "apply", "link:null", "apply"]);
  assert.deepEqual(ctx.store.calls, []);
});

test("prompt 插件启动保留链接并清理旧版本误写的本机安装记录", async () => {
  const ctx = setup({
    prompt: true,
    linked: "codex",
    store: makeStore(["codex"]),
  });
  await ctx.lifecycle.init();
  assert.equal(ctx.linked(), "codex");
  assert.deepEqual(ctx.events, []);
  assert.deepEqual(ctx.store.calls, ["load", "store-uninstall:codex"]);
});

test("prompt 插件断开后可提示到对应 Agent 卸载，不调用本机插件清理", async () => {
  const ctx = setup({ prompt: true, linked: "codex" });
  const result = await ctx.lifecycle.uninstall("codex");
  assert.deepEqual(result, {
    ok: true,
    message: "已断开 Codex；Agent 侧插件请在对应 Agent 中卸载",
  });
  assert.deepEqual(ctx.events, ["link:null", "apply"]);
  assert.deepEqual(ctx.store.calls, []);

  const unlinked = setup({ prompt: true });
  const denied = await unlinked.lifecycle.uninstall("codex");
  assert.equal(denied.ok, false);
  assert.match(denied.message, /由对应 Agent 维护/);
});
