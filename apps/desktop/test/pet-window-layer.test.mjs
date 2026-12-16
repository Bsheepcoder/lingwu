import assert from "node:assert/strict";
import { test } from "node:test";

import { petWindowLayer } from "../dist/main/pet-window.js";

test("桌宠平时使用 screen-saver 置顶层级，压在全屏应用之上", () => {
  assert.deepEqual(petWindowLayer(false, "darwin"), {
    alwaysOnTop: true,
    level: "screen-saver",
  });
  assert.deepEqual(petWindowLayer(false, "win32"), {
    alwaysOnTop: true,
    level: "screen-saver",
  });
});

test("打开桌面对话框时让出输入法候选窗：macOS 降到 floating，Windows 取消置顶", () => {
  assert.deepEqual(petWindowLayer(true, "darwin"), {
    alwaysOnTop: true,
    level: "floating",
  });
  assert.deepEqual(petWindowLayer(true, "win32"), { alwaysOnTop: false });
});
