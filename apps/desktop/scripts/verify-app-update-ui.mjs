/**
 * 应用本体更新标题栏的真实渲染层回归：
 * 用真实 debug/index.html + debug.js，配一个可控 preload 桥，
 * 验证防双击、IPC 返回值合并、安装失败回执、安装器异步报错与 macOS 打开安装包。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const electron = require("electron");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const work = path.join(root, ".verify-app-update-ui");
const PORT = 9422;

const initialStatus = {
  view: "panel",
  state: "offline",
  group: "idle",
  actionFile: undefined,
  actionId: undefined,
  tried: ["idle"],
  character: undefined,
  settings: {
    theme: "dark",
    scale: 50,
    autostart: false,
    showPet: false,
    tray: true,
    previewCollapsed: true,
    updateCheck: true,
    updateBehavior: "download",
    deviceId: "ui-test",
  },
  autostartEffective: false,
  update: {
    phase: "idle",
    version: "0.3.4",
    current: "0.3.4",
    notes: [],
    requiresRestart: false,
    changes: { renderer: 0, characters: 0, main: 0, preload: 0 },
    inboxDir: "",
    stuck: false,
  },
  bubble: undefined,
  log: [],
  characters: [],
  appVersion: "0.3.4",
  effectiveVersion: "0.3.4",
  characterUpdates: { enabled: true, behavior: "download", entries: [] },
  sync: { configured: false, connected: false, syncing: false },
  appUpdate: {
    enabled: true,
    currentVersion: "0.3.4",
    latestVersion: "0.3.5",
    phase: "available",
    canInstall: true,
    releaseUrl: "https://github.com/Bsheepcoder/lingwu/releases/latest",
  },
};

const preload = `
const initial = ${JSON.stringify(initialStatus)};
let status = structuredClone(initial);
let installResult = false;
let installMode = "normal";
const calls = { check: 0, download: 0, install: 0 };
const listeners = [];
const toastListeners = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = () => {
  for (const cb of listeners) cb(structuredClone(status));
};
const bridge = new Proxy({
  getStatus: async () => structuredClone(status),
  onStatus: (cb) => listeners.push(cb),
  onToast: (cb) => toastListeners.push(cb),
  checkAppUpdate: async () => {
    calls.check += 1;
    status = { ...status, appUpdate: { ...status.appUpdate, phase: "not-available" } };
    return structuredClone(status.appUpdate);
  },
  downloadAppUpdate: async () => {
    calls.download += 1;
    await wait(180);
    status = {
      ...status,
      appUpdate: { ...status.appUpdate, phase: "ready", progress: 100, latestVersion: "0.3.5" },
    };
    // 故意不推送状态，验证 UI 会合并 IPC 返回值。
    return structuredClone(status.appUpdate);
  },
  installAppUpdate: async () => {
    calls.install += 1;
    if (installMode === "error-before-resolve") {
      await wait(60);
      status = {
        ...status,
        appUpdate: { ...status.appUpdate, phase: "error", error: "installer spawn failed after quit" },
      };
      emit();
      await wait(140);
      return true;
    }
    await wait(180);
    if (installResult && status.appUpdate.canInstall) {
      status = {
        ...status,
        appUpdate: { ...status.appUpdate, phase: "installing", error: undefined },
      };
    }
    return installResult;
  },
}, {
  get(target, prop) {
    if (prop in target) return target[prop];
    return () => undefined;
  },
});
window.debug = bridge;
window.__uiTest = {
  calls: () => structuredClone(calls),
  setInstallResult: (value) => { installResult = value; },
  setInstallMode: (value) => { installMode = value; },
  pushUpdate: (patch) => {
    status = { ...status, appUpdate: { ...status.appUpdate, ...patch } };
    emit();
  },
};
`;

const main = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.commandLine.appendSwitch("disable-gpu");
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 560,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  await win.loadFile(path.join(${JSON.stringify(root)}, "src", "renderer", "debug", "index.html"));
});
app.on("window-all-closed", () => app.quit());
`;

await rm(work, { recursive: true, force: true });
await mkdir(work, { recursive: true });
await writeFile(path.join(work, "package.json"), JSON.stringify({ name: "lingwu-update-ui-test", main: "main.cjs" }));
await writeFile(path.join(work, "main.cjs"), main, "utf8");
await writeFile(path.join(work, "preload.cjs"), preload, "utf8");

const child = spawn(electron, [work, `--remote-debugging-port=${PORT}`], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (log += data.toString()));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const waiters = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.id || !waiters.has(msg.id)) return;
      const { res, rej } = waiters.get(msg.id);
      waiters.delete(msg.id);
      if (msg.error) rej(new Error(JSON.stringify(msg.error)));
      else res(msg.result);
    };
    ws.onerror = reject;
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          const mid = ++id;
          return new Promise((res, rej) => {
            waiters.set(mid, { res, rej });
            ws.send(JSON.stringify({ id: mid, method, params }));
          });
        },
        close: () => ws.close(),
      });
  });
}

async function pageTarget() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((item) => item.type === "page" && item.url.includes("debug/index.html"));
      if (page) return page;
    } catch {
      /* 还没启动完成 */
    }
    await wait(150);
  }
  throw new Error("面板页没有启动");
}

let cdp;
try {
  const page = await pageTarget();
  cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");
  const evalJs = async (expression) => {
    const result = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async (expression, timeout = 5000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await evalJs(expression)) return;
      await wait(50);
    }
    throw new Error(`等待超时：${expression}`);
  };
  const ui = () =>
    evalJs(`(() => {
      const button = document.getElementById("tb-update");
      const toast = document.getElementById("toast");
      return {
        label: document.getElementById("tb-update-label")?.textContent,
        disabled: button?.disabled,
        calls: window.__uiTest.calls(),
        toast: toast?.hidden ? "" : toast?.textContent,
      };
    })()`);

  await waitFor("window.__PANEL_BOOTED__ === true");
  let state = await ui();
  assert.equal(state.label, "更新 v0.3.5");
  assert.equal(state.disabled, false);

  await evalJs(`(() => {
    const button = document.getElementById("tb-update");
    button.click();
    button.click();
  })()`);
  state = await ui();
  assert.equal(state.calls.download, 1, "快速双击只能发起一次下载");
  assert.equal(state.label, "准备下载");
  assert.equal(state.disabled, true);

  await waitFor(`document.getElementById("tb-update-label")?.textContent === "重启安装"`);
  state = await ui();
  assert.equal(state.calls.download, 1);
  assert.equal(state.disabled, false, "下载完成必须依据 IPC 返回值切到可重启");

  await evalJs(`window.__uiTest.setInstallResult(false)`);
  await evalJs(`document.getElementById("tb-update").click()`);
  await waitFor(`document.getElementById("toast")?.textContent.includes("安装器没有启动")`);
  state = await ui();
  assert.equal(state.calls.install, 1);
  assert.equal(state.label, "重启安装");
  assert.equal(state.disabled, false, "安装失败后必须解除锁并允许重试");

  await evalJs(`window.__uiTest.setInstallResult(true)`);
  await evalJs(`document.getElementById("tb-update").click(); document.getElementById("tb-update").click()`);
  state = await ui();
  assert.equal(state.calls.install, 2, "快速双击只能发起一次安装");
  assert.equal(state.disabled, true);
  await wait(240);
  state = await ui();
  assert.equal(state.calls.install, 2);
  assert.equal(state.label, "安装中");
  assert.equal(state.disabled, true);

  await evalJs(`window.__uiTest.pushUpdate({ phase: "error", error: "installer spawn failed" })`);
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "重试"`);
  state = await ui();
  assert.equal(state.disabled, false, "安装器异步报错后必须解除锁");
  assert.match(state.toast, /installer spawn failed/);

  await evalJs(
    `window.__uiTest.pushUpdate({ phase: "ready", canInstall: false, error: undefined, latestVersion: "0.3.5" })`,
  );
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "打开安装包"`);
  await evalJs(`document.getElementById("tb-update").click()`);
  await wait(260);
  state = await ui();
  assert.equal(state.calls.install, 3, "打开安装包应触发一次");
  assert.equal(state.label, "打开安装包", "macOS 打开安装包后应用不退出，不能锁死在安装中");
  assert.equal(state.disabled, false);

  await evalJs(`window.__uiTest.setInstallMode("error-before-resolve")`);
  await evalJs(
    `window.__uiTest.pushUpdate({ phase: "ready", canInstall: true, error: undefined, latestVersion: "0.3.5" })`,
  );
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "重启安装"`);
  await evalJs(`document.getElementById("tb-update").click()`);
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "重试"`);
  await wait(280);
  state = await ui();
  assert.equal(state.calls.install, 4, "错误先推、安装 Promise 后返回时仍只触发一次");
  assert.equal(state.label, "重试", "迟到的安装成功回执不得把错误状态改回安装中");
  assert.equal(state.disabled, false, "错误后的操作锁必须保持解除");
  assert.match(state.toast, /installer spawn failed after quit/);

  console.log("[verify-app-update-ui] 通过");
} catch (e) {
  console.error(`[verify-app-update-ui] 失败：${String(e)}\n${log.slice(-4000)}`);
  process.exitCode = 1;
} finally {
  cdp?.close();
  child.kill("SIGKILL");
  await wait(300);
  await rm(work, { recursive: true, force: true });
}
