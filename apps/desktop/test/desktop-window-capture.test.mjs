import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createDesktopWindowCatalog,
  createDesktopWindowProvider,
  DesktopCaptureError,
} from "../dist/main/desktop-window-capture.js";

function fakeCapturer(sources, over = {}) {
  const calls = [];
  return {
    calls,
    async getSources(options) {
      calls.push(options);
      if (over.error) throw new Error(over.error);
      return sources;
    },
  };
}

function source(id, name, bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47])) {
  return {
    id,
    name,
    thumbnail: {
      isEmpty: () => bytes.length === 0,
      toPNG: () => bytes,
    },
  };
}

test("窗口列表只请求 window，归一化后交给目录", async () => {
  const capturer = fakeCapturer([source("window:1", "邮件"), source("window:2", "Visual Studio Code")]);
  const catalog = createDesktopWindowCatalog(capturer, { now: () => 1_000 });
  assert.deepEqual(await catalog.list(), [
    { id: "window:1", name: "邮件" },
    { id: "window:2", name: "Visual Studio Code" },
  ]);
  assert.deepEqual(capturer.calls[0].types, ["window"]);
  assert.equal(capturer.calls[0].fetchWindowIcons, false);
});

test("捕获只取授权 target 的窗口画面，并保留 PNG 字节", async () => {
  const png = Uint8Array.from([1, 2, 3, 4]);
  const capturer = fakeCapturer([source("window:1", "邮件", png), source("window:2", "其他")]);
  const provider = createDesktopWindowProvider(capturer, { now: () => 5_000 });
  const observation = await provider.observe("window:1");

  assert.equal(observation.target, "window:1");
  assert.equal(observation.observedAt, 5_000);
  assert.equal(observation.expiresAt, 65_000);
  assert.deepEqual([...observation.image], [1, 2, 3, 4]);
  assert.deepEqual(capturer.calls[0].types, ["window"], "不允许退回整屏");
});

test("目标窗口不在列表时直接失败，不换目标、不重试", async () => {
  const capturer = fakeCapturer([source("window:1", "邮件")]);
  const provider = createDesktopWindowProvider(capturer);
  await assert.rejects(() => provider.observe("window:9"), /已关闭|不在可观察列表/);
  assert.equal(capturer.calls.length, 1);
});

test("空画面（常见于未授予屏幕录制权限）明确报错，不返回空白观察", async () => {
  const capturer = fakeCapturer([source("window:1", "邮件", new Uint8Array(0))]);
  const provider = createDesktopWindowProvider(capturer);
  await assert.rejects(() => provider.observe("window:1"), /屏幕录制权限/);
});

test("捕获实现抛出平台错误时原样向上传递", async () => {
  const capturer = fakeCapturer([], { error: "屏幕录制未授权" });
  const provider = createDesktopWindowProvider(capturer);
  await assert.rejects(() => provider.observe("window:1"), /屏幕录制未授权/);
});

test("系统权限拒绝、空画面和目标缺失使用可区分的捕获错误", async () => {
  const denied = createDesktopWindowProvider(
    fakeCapturer([], { error: "Failed to get sources: screen recording permission denied" }),
  );
  await assert.rejects(
    () => denied.observe("window:1"),
    (error) => error instanceof DesktopCaptureError && error.code === "permission",
  );

  const empty = createDesktopWindowProvider(
    fakeCapturer([source("window:1", "邮件", new Uint8Array(0))]),
  );
  await assert.rejects(
    () => empty.observe("window:1"),
    (error) => error instanceof DesktopCaptureError && error.code === "empty",
  );

  const missing = createDesktopWindowProvider(fakeCapturer([]));
  await assert.rejects(
    () => missing.observe("window:1"),
    (error) => error instanceof DesktopCaptureError && error.code === "target_missing",
  );
});

test("整屏目标才请求 screen，且整屏授权能拿到画面", async () => {
  const png = Uint8Array.from([9, 8, 7]);
  const capturer = fakeCapturer([
    source("screen:0:0", "Screen 1", png),
    source("screen:1:0", "Screen 2", png),
  ]);
  const provider = createDesktopWindowProvider(capturer, { now: () => 7_000 });

  const primary = await provider.observe("screen:primary");
  assert.equal(primary.target, "screen:primary");
  assert.equal(primary.summary, "已捕获整屏画面");
  assert.deepEqual([...primary.image], [9, 8, 7]);
  assert.deepEqual(capturer.calls[0].types, ["screen"]);

  const all = await provider.observe("screen:all");
  assert.equal(all.target, "screen:all");
  assert.deepEqual([...all.image], [9, 8, 7]);
  assert.deepEqual(capturer.calls[1].types, ["screen"]);
});

test("整屏没有可捕获屏幕时明确失败，不退回窗口或空白", async () => {
  const capturer = fakeCapturer([]);
  const provider = createDesktopWindowProvider(capturer);
  await assert.rejects(() => provider.observe("screen:primary"), /没有可捕获的屏幕|屏幕录制权限/);
});
