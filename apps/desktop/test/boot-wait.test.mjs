/**
 * 等启动哨兵的回归测试。
 *
 * 守的是那个真出过的事故：坏渲染层让 `executeJavaScript` 永不 resolve，
 * 调用方的 while 循环卡在 await 上，deadline 再也检查不到——
 * 表现是「点更新后没反应」，实际是主进程停在等面板，回滚永远不发生。
 *
 * 所以这里只测一件事：**探测挂住时，函数必须仍然按时返回 false。**
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { capturePngWithTimeout, waitForFlag } from "../dist/main/boot-wait.js";

const never = () => new Promise(() => {});
const instant = (value) => () => Promise.resolve(value);

function target(execute) {
  return {
    isDestroyed: () => false,
    webContents: { executeJavaScript: execute, capturePage: never },
  };
}

test("哨兵立刻为真：马上返回，不等满超时", async () => {
  const started = Date.now();
  const ok = await waitForFlag(target(instant(true)), "true", 5000);
  assert.equal(ok, true);
  // 不该真的等 5 秒
  assert.ok(Date.now() - started < 500, `耗时 ${Date.now() - started}ms`);
});

test("探测永远不返回：按时返回 false，不卡死", async () => {
  const started = Date.now();
  const ok = await waitForFlag(target(never), "true", 700, 200);
  const elapsed = Date.now() - started;

  assert.equal(ok, false);
  // 总超时 700ms；留 600ms 余量给调度抖动
  assert.ok(elapsed < 1400, `应该在 700ms 左右返回，实际 ${elapsed}ms`);
});

test("探测抛错：继续重试，到点返回 false", async () => {
  let calls = 0;
  const throwing = () => {
    calls += 1;
    return Promise.reject(new Error("context destroyed"));
  };
  const ok = await waitForFlag(target(throwing), "true", 500, 100);
  assert.equal(ok, false);
  assert.ok(calls > 1, "应该重试了不止一次");
});

test("先失败后成功：能等到", async () => {
  let calls = 0;
  const flaky = () => {
    calls += 1;
    return calls < 3 ? Promise.reject(new Error("导航中")) : Promise.resolve(true);
  };
  const ok = await waitForFlag(target(flaky), "true", 3000, 200);
  assert.equal(ok, true);
  assert.equal(calls, 3);
});

test("窗口不存在或已销毁：视为已就绪（不阻塞启动）", async () => {
  assert.equal(await waitForFlag(undefined, "true", 100), true);
  assert.equal(
    await waitForFlag({ isDestroyed: () => true, webContents: { executeJavaScript: instant(true) } }, "true", 100),
    true,
  );
});

test("截图挂住：按时返回 undefined，不拖垮报告", async () => {
  const started = Date.now();
  const png = await capturePngWithTimeout(target(instant(true)), 300);
  const elapsed = Date.now() - started;

  assert.equal(png, undefined);
  assert.ok(elapsed < 1000, `应该在 300ms 左右返回，实际 ${elapsed}ms`);
});

test("截图正常：返回字节", async () => {
  const ok = {
    isDestroyed: () => false,
    webContents: {
      executeJavaScript: instant(true),
      capturePage: async () => ({ toPNG: () => Buffer.from([1, 2, 3]) }),
    },
  };
  const png = await capturePngWithTimeout(ok, 1000);
  assert.deepEqual([...png], [1, 2, 3]);
});