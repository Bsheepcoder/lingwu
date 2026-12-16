import assert from "node:assert/strict";
import { test } from "node:test";

import {
  installIpcGuard,
  ipcChannelOwner,
  isTrustedIpcSender,
  parseContentAnchor,
  parseContentSize,
  parseHitbox,
} from "../dist/main/ipc-guard.js";
import { installPermissionPolicy, isPermissionAllowed } from "../dist/main/security-policy.js";

test("通道归属：pet: 归桌宠页，其余归面板", () => {
  assert.equal(ipcChannelOwner("pet:content-size"), "pet");
  assert.equal(ipcChannelOwner("pet:chat"), "pet");
  assert.equal(ipcChannelOwner("settings:theme"), "panel");
  assert.equal(ipcChannelOwner("debug:status"), "panel");
});

test("来源校验：跨窗口伪造拒绝，缺失发送方拒绝，窗口重建后仍按新身份校验", () => {
  const identity = { panelWebContentsId: 10, petWebContentsId: 20 };
  assert.equal(isTrustedIpcSender("settings:theme", 10, identity), true);
  assert.equal(isTrustedIpcSender("pet:content-size", 20, identity), true);
  // 桌宠页不能调面板通道，反之亦然
  assert.equal(isTrustedIpcSender("settings:theme", 20, identity), false);
  assert.equal(isTrustedIpcSender("pet:content-size", 10, identity), false);
  // 未建立窗口 / 发送方缺失
  assert.equal(isTrustedIpcSender("settings:theme", 10, {}), false);
  assert.equal(isTrustedIpcSender("settings:theme", undefined, identity), false);
  // 窗口重建后 id 变化：旧 id 不再被信任
  assert.equal(isTrustedIpcSender("settings:theme", 10, { panelWebContentsId: 11 }), false);
});

test("内容尺寸：非有限/非正数丢弃，合法值夹进 64–4096", () => {
  assert.deepEqual(parseContentSize({ width: 424, height: 424 }), { width: 424, height: 424 });
  assert.deepEqual(parseContentSize({ width: 1, height: 10000 }), { width: 64, height: 4096 });
  assert.equal(parseContentSize({ width: Number.NaN, height: 300 }), undefined);
  assert.equal(parseContentSize({ width: "300", height: 300 }), undefined);
  assert.equal(parseContentSize({ width: 0, height: 300 }), undefined);
  assert.equal(parseContentSize({ width: -10, height: 300 }), undefined);
  assert.equal(parseContentSize(null), undefined);
  assert.equal(parseContentSize(undefined), undefined);
});

test("命中框：非法值视为清除，坐标夹进 0–8192", () => {
  assert.deepEqual(parseHitbox({ x: 10, y: 20, width: 100, height: 200 }), {
    x: 10,
    y: 20,
    width: 100,
    height: 200,
  });
  assert.equal(parseHitbox(undefined), undefined);
  assert.equal(parseHitbox({ x: 0, y: 0, width: 0, height: 10 }), undefined);
  assert.equal(parseHitbox({ x: Number.POSITIVE_INFINITY, y: 0, width: 10, height: 10 }), undefined);
  assert.deepEqual(parseHitbox({ x: -50, y: 99999, width: 10, height: 10 }), {
    x: 0,
    y: 8192,
    width: 10,
    height: 10,
  });
});

test("锚点参数：只认三个已知值，其余回落 undefined", () => {
  assert.equal(parseContentAnchor("bottom"), "bottom");
  assert.equal(parseContentAnchor("topLeft"), "topLeft");
  assert.equal(parseContentAnchor("center"), "center");
  assert.equal(parseContentAnchor("left"), undefined);
  assert.equal(parseContentAnchor(42), undefined);
});

test("IPC 守卫：非法来源的 handle 抛错、on 静默丢弃；合法来源正常放行", async () => {
  const registered = { handle: new Map(), on: new Map() };
  const ipc = {
    handle(channel, listener) {
      registered.handle.set(channel, listener);
    },
    on(channel, listener) {
      registered.on.set(channel, listener);
    },
  };
  const rejected = [];
  installIpcGuard(ipc, () => ({ panelWebContentsId: 10, petWebContentsId: 20 }), (channel, sender) =>
    rejected.push({ channel, sender }),
  );

  const handled = [];
  ipc.handle("settings:theme", (_e, value) => {
    handled.push(value);
    return "ok";
  });
  const heard = [];
  ipc.on("pet:hide", () => heard.push("hid"));

  assert.equal(registered.handle.get("settings:theme")({ sender: { id: 10 } }, "dark"), "ok");
  assert.deepEqual(handled, ["dark"]);
  assert.throws(
    () => registered.handle.get("settings:theme")({ sender: { id: 20 } }, "dark"),
    /不受信任/,
  );
  assert.throws(() => registered.handle.get("settings:theme")({ sender: {} }, "dark"), /不受信任/);

  registered.on.get("pet:hide")({ sender: { id: 20 } });
  assert.deepEqual(heard, ["hid"]);
  registered.on.get("pet:hide")({ sender: { id: 10 } });
  assert.deepEqual(heard, ["hid"], "跨窗口伪造的 on 事件被忽略");
  assert.equal(rejected.length, 3);
});

test("权限策略：默认拒绝所有 Web 权限，白名单为空", () => {
  assert.equal(isPermissionAllowed("notifications"), false);
  assert.equal(isPermissionAllowed("media"), false);
  assert.equal(isPermissionAllowed("geolocation"), false);
  assert.equal(isPermissionAllowed("clipboard-read"), false);

  let requestHandler;
  let checkHandler;
  const session = {
    setPermissionRequestHandler(handler) {
      requestHandler = handler;
    },
    setPermissionCheckHandler(handler) {
      checkHandler = handler;
    },
  };
  const policy = installPermissionPolicy(session);
  assert.deepEqual(policy.allowed, []);
  const results = [];
  for (const permission of ["notifications", "media", "geolocation", "clipboard-read"]) {
    requestHandler(null, permission, (granted) => results.push([permission, granted]));
    assert.equal(checkHandler(null, permission), false);
  }
  assert.deepEqual(results, [
    ["notifications", false],
    ["media", false],
    ["geolocation", false],
    ["clipboard-read", false],
  ]);
  assert.equal(policy.denied.length, 4);
});
