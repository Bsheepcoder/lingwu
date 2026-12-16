import assert from "node:assert/strict";
import { test } from "node:test";

import { LifecycleStore } from "../dist/main/lifecycle-store.js";

test("生命周期只保留最近 80 条并清洗文本", () => {
  let now = 1000;
  const store = new LifecycleStore(() => now);
  for (let i = 0; i < 85; i += 1) {
    now += 1;
    store.record({
      stage: "act",
      status: "success",
      title: `事件 ${i}`,
      detail: `  ${"长".repeat(300)}\n换行 `,
    });
  }
  const status = store.status();
  assert.equal(status.events.length, 80);
  assert.equal(status.events[0].title, "事件 84");
  assert.equal(status.events[0].detail?.length, 240);
  assert.equal(status.events[0].detail?.includes("\n"), false);
  assert.equal(status.updatedAt, now);
});

test("模型调用累计 token；过期观察自动隐藏；返回拷贝不可改内部", () => {
  let now = 5000;
  const store = new LifecycleStore(() => now);
  store.recordModelCall(
    {
      operation: "propose",
      ok: true,
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    },
    { id: "role-1", name: "小肥" },
    "model-a",
  );
  store.observe({
    target: "window:1",
    targetName: "编辑器",
    summary: "正在编辑文档",
    observedAt: now,
    expiresAt: now + 100,
    bytes: 2048,
  });
  const first = store.status();
  assert.deepEqual(first.totals, {
    calls: 1,
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
  });
  assert.equal(first.events[0].actorName, "小肥");
  assert.equal(first.events[0].model, "model-a");
  assert.equal(first.observing?.targetName, "编辑器");

  first.events[0].title = "被外部修改";
  first.totals.totalTokens = 1;
  first.observing.summary = "被外部修改";
  const second = store.status();
  assert.equal(second.events[0].title, "模型 · 主动方案");
  assert.equal(second.totals.totalTokens, 120);
  assert.equal(second.observing?.summary, "正在编辑文档");

  now += 101;
  assert.equal(store.status().observing, undefined);
});

test("失败模型调用不累计 token，但保留可解释事件", () => {
  const store = new LifecycleStore(() => 9000);
  store.recordModelCall({
    operation: "chat",
    ok: false,
    error: "模型超时",
  });
  const status = store.status();
  assert.equal(status.totals.calls, 0);
  assert.equal(status.events[0].status, "failed");
  assert.equal(status.events[0].reason, "模型超时");
});

test("观察器可关闭节点或只保留摘要，且不改变原始统计", () => {
  const store = new LifecycleStore(() => 10_000);
  store.record({
    stage: "observe",
    status: "success",
    title: "观察窗口",
    detail: "编辑器里正在写 README",
    reason: "用户刚回来",
  });
  store.record({
    stage: "model",
    status: "success",
    title: "模型提出方案",
    detail: "建议轻轻说一句",
  });
  store.record({
    stage: "decide",
    status: "skipped",
    title: "决定不打扰",
    detail: "体察度阈值未通过",
  });
  store.record({
    stage: "act",
    status: "success",
    title: "显示气泡",
    detail: "早上好",
  });

  const full = store.status({
    observe: { enabled: true, detail: "summary" },
    model: { enabled: false, detail: "full" },
    decide: { enabled: true, detail: "full" },
    act: { enabled: true, detail: "full" },
  });
  assert.equal(full.events.some((event) => event.stage === "model"), false);
  const observe = full.events.find((event) => event.stage === "observe");
  assert.equal(observe.detail, undefined);
  assert.equal(observe.reason, undefined);
  assert.equal(full.events.find((event) => event.stage === "decide").detail, "体察度阈值未通过");
  const modelObserver = full.observers.find((item) => item.stage === "model");
  assert.equal(modelObserver.enabled, false);
  assert.equal(modelObserver.eventCount, 1);
  assert.equal(modelObserver.lastStatus, "success");
  assert.equal(full.observers.find((item) => item.stage === "observe").detail, "summary");
  assert.equal(full.observers.find((item) => item.stage === "act").configTarget, "capabilities");
  assert.equal(full.totals.calls, 0);
});
