/**
 * 应用本体更新标题栏与更新说明弹窗的真实渲染层回归：
 * 用真实 debug/index.html + debug.js，配一个可控 preload 桥，
 * 验证更新说明展示、取消/键盘/遮罩关闭、下载与重启双重确认、防双击、
 * 安装失败回执、安装器异步报错、macOS 打开安装包与纯文本渲染边界。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { removeTestDir, stopTestProcess } from "./test-cleanup.mjs";

const require = createRequire(import.meta.url);
const electron = require("electron");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const RELEASE_NOTES = "## v0.3.6 更新内容\n\n### 软件更新\n\n- 点击更新先查看更新内容\n- 确认后才开始下载\n\n使用 `Lingwu` 完成安装。";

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
    version: "0.3.6",
    current: "0.3.6",
    notes: [],
    requiresRestart: false,
    changes: { renderer: 0, characters: 0, main: 0, preload: 0 },
    inboxDir: "",
    stuck: false,
  },
  bubble: undefined,
  log: [],
  characters: [],
  appVersion: "0.3.6",
  effectiveVersion: "0.3.6",
  characterUpdates: { enabled: true, behavior: "download", entries: [] },
  sync: { configured: false, connected: false, syncing: false },
  appUpdate: {
    enabled: true,
    currentVersion: "0.3.5",
    latestVersion: "0.3.6",
    phase: "available",
    canInstall: true,
    releaseUrl: "https://github.com/Bsheepcoder/lingwu/releases/latest",
    releaseName: "灵坞 v0.3.6",
    releaseDate: "2026-12-15T00:00:00.000Z",
    releaseNotes: RELEASE_NOTES,
  },
};

const preload = `
const initial = ${JSON.stringify(initialStatus)};
let status = structuredClone(initial);
let installResult = false;
let installMode = "normal";
const calls = { check: 0, download: 0, install: 0, openRelease: 0 };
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
  openAppRelease: () => { calls.openRelease += 1; },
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
      appUpdate: { ...status.appUpdate, phase: "ready", progress: 100, latestVersion: "0.3.6" },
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
app.setPath("userData", path.join(__dirname, "userdata"));
app.commandLine.appendSwitch("disable-gpu");
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 640,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  await win.loadFile(path.join(${JSON.stringify(root)}, "src", "renderer", "debug", "index.html"));
});
app.on("window-all-closed", () => app.quit());
`;

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const work = await mkdtemp(path.join(os.tmpdir(), "lingwu-app-update-ui-"));
const PORT = await freePort();
await mkdir(path.join(work, "userdata"), { recursive: true });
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
    ws.onclose = () => {
      for (const { rej } of waiters.values()) rej(new Error("CDP 连接已关闭"));
      waiters.clear();
    };
    ws.onerror = reject;
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          const mid = ++id;
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              waiters.delete(mid);
              rej(new Error(`CDP 超时：${method}`));
            }, 15000);
            waiters.set(mid, {
              res: (value) => {
                clearTimeout(timer);
                res(value);
              },
              rej: (error) => {
                clearTimeout(timer);
                rej(error);
              },
            });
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
      const layer = document.getElementById("app-update-layer");
      const notes = document.getElementById("app-update-notes");
      return {
        label: document.getElementById("tb-update-label")?.textContent,
        disabled: button?.disabled,
        expanded: button?.getAttribute("aria-expanded"),
        calls: window.__uiTest.calls(),
        toast: toast?.hidden ? "" : toast?.textContent,
        dialogHidden: layer?.hidden,
        title: document.getElementById("app-update-title")?.textContent,
        summary: document.getElementById("app-update-summary")?.textContent,
        meta: document.getElementById("app-update-meta")?.textContent,
        notesText: notes?.textContent ?? "",
        notesHtmlElements: notes?.querySelectorAll("*").length ?? 0,
        notesImages: notes?.querySelectorAll("img").length ?? 0,
        confirmLabel: document.getElementById("app-update-confirm")?.textContent,
        confirmDisabled: document.getElementById("app-update-confirm")?.disabled,
        activeId: document.activeElement?.id,
        inertCount: document.querySelectorAll("[inert]").length,
        xss: window.__xss,
      };
    })()`);
  const openDialog = async () => {
    await evalJs(`document.getElementById("tb-update").click()`);
    await waitFor(`document.getElementById("app-update-layer").hidden === false`);
  };
  const confirmDialog = async (times = 1) => {
    await evalJs(`(() => {
      const button = document.getElementById("app-update-confirm");
      for (let i = 0; i < ${times}; i += 1) button.click();
    })()`);
  };

  await waitFor("window.__PANEL_BOOTED__ === true");
  let state = await ui();
  assert.equal(state.label, "更新 v0.3.6");
  assert.equal(state.disabled, false);
  assert.equal(state.dialogHidden, true);
  assert.equal(state.expanded, "false");

  // 首次点击只打开更新说明，不下载；默认焦点落在“稍后”。
  await openDialog();
  state = await ui();
  assert.equal(state.calls.download, 0, "打开更新说明时不得直接开始下载");
  assert.equal(state.title, "发现新版本 v0.3.6");
  assert.match(state.summary, /确认后会开始下载更新/);
  assert.match(state.meta, /当前版本 v0\.3\.5/);
  assert.match(state.meta, /灵坞 v0\.3\.6/);
  assert.match(state.notesText, /点击更新先查看更新内容/);
  assert.match(state.notesText, /确认后才开始下载/);
  assert.equal(state.notesHtmlElements > 0, true, "更新说明应按 Markdown 结构渲染");
  assert.equal(state.confirmLabel, "下载更新");
  assert.equal(state.activeId, "app-update-cancel");
  assert.equal(state.inertCount, 3, "弹窗打开时背景应设为 inert");
  assert.equal(state.expanded, "true");

  // Tab 焦点循环限制在弹窗内；Escape 只取消，不触发 IPC，并把焦点还给标题栏。
  await evalJs(`(() => {
    document.getElementById("app-update-confirm").focus();
    document.getElementById("app-update-confirm").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })
    );
  })()`);
  state = await ui();
  assert.equal(state.activeId, "app-update-close", "Tab 到末尾应循环回第一个控件");
  await evalJs(`document.getElementById("app-update-close").dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
  )`);
  await waitFor(`document.getElementById("app-update-layer").hidden === true`);
  state = await ui();
  assert.equal(state.calls.download, 0);
  assert.equal(state.activeId, "tb-update", "Escape 取消后焦点应回到触发按钮");
  assert.equal(state.inertCount, 0);
  assert.equal(state.expanded, "false");

  // 关闭按钮、取消按钮、遮罩点击都不触发更新。
  await openDialog();
  await evalJs(`document.getElementById("app-update-close").click()`);
  await waitFor(`document.getElementById("app-update-layer").hidden === true`);
  await openDialog();
  await evalJs(`document.getElementById("app-update-cancel").click()`);
  await waitFor(`document.getElementById("app-update-layer").hidden === true`);
  await openDialog();
  await evalJs(`document.getElementById("app-update-layer").click()`);
  await waitFor(`document.getElementById("app-update-layer").hidden === true`);
  state = await ui();
  assert.equal(state.calls.download, 0);
  assert.equal(state.label, "更新 v0.3.6");

  // 确认下载：双击只触发一次；弹窗立即关闭，标题栏显示下载进度。
  await openDialog();
  await confirmDialog(2);
  state = await ui();
  assert.equal(state.calls.download, 1, "快速双击只能发起一次下载");
  assert.equal(state.label, "准备下载");
  assert.equal(state.disabled, true);
  assert.equal(state.dialogHidden, true);
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "重启安装"`);

  // 下载完成后的安装也先展示说明并确认；取消不安装。
  await openDialog();
  state = await ui();
  assert.equal(state.calls.install, 0);
  assert.equal(state.title, "重启并安装 v0.3.6");
  assert.match(state.summary, /灵坞将退出并自动完成安装/);
  assert.match(state.notesText, /点击更新先查看更新内容/);
  assert.equal(state.confirmLabel, "重启并安装");
  assert.equal(state.activeId, "app-update-cancel");
  await evalJs(`document.getElementById("app-update-cancel").click()`);
  await waitFor(`document.getElementById("app-update-layer").hidden === true`);
  state = await ui();
  assert.equal(state.calls.install, 0);
  assert.equal(state.label, "重启安装");
  assert.equal(state.disabled, false);

  await evalJs(`window.__uiTest.setInstallResult(false)`);
  await openDialog();
  await confirmDialog();
  await waitFor(`document.getElementById("toast")?.textContent.includes("安装器没有启动")`);
  state = await ui();
  assert.equal(state.calls.install, 1);
  assert.equal(state.label, "重启安装");
  assert.equal(state.disabled, false, "安装失败后必须解除锁并允许重试");

  await evalJs(`window.__uiTest.setInstallResult(true)`);
  await openDialog();
  await confirmDialog(2);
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

  // macOS 未签名：也先看说明再确认打开安装包，打开后应用不退出也不锁死。
  await evalJs(
    `window.__uiTest.pushUpdate({ phase: "ready", canInstall: false, error: undefined, latestVersion: "0.3.6" })`,
  );
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "打开安装包"`);
  await openDialog();
  state = await ui();
  assert.equal(state.title, "打开 v0.3.6 安装包");
  assert.equal(state.confirmLabel, "打开安装包");
  assert.match(state.summary, /确认后会打开安装包/);
  await confirmDialog();
  await wait(260);
  state = await ui();
  assert.equal(state.calls.install, 3, "打开安装包应触发一次");
  assert.equal(state.label, "打开安装包", "macOS 打开安装包后应用不退出，不能锁死在安装中");
  assert.equal(state.disabled, false);

  // 错误先推、安装 Promise 后返回：迟到的成功回执不得覆盖错误。
  await evalJs(`window.__uiTest.setInstallMode("error-before-resolve")`);
  await evalJs(
    `window.__uiTest.pushUpdate({ phase: "ready", canInstall: true, error: undefined, latestVersion: "0.3.6" })`,
  );
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "重启安装"`);
  await openDialog();
  await confirmDialog();
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "重试"`);
  await wait(280);
  state = await ui();
  assert.equal(state.calls.install, 4, "错误先推、安装 Promise 后返回时仍只触发一次");
  assert.equal(state.label, "重试", "迟到的安装成功回执不得把错误状态改回安装中");
  assert.equal(state.disabled, false, "错误后的操作锁必须保持解除");
  assert.match(state.toast, /installer spawn failed after quit/);

  // 无更新说明时的兜底与发布页入口。
  await evalJs(
    `window.__uiTest.pushUpdate({
      phase: "available",
      latestVersion: "0.3.6",
      canInstall: true,
      error: undefined,
      releaseName: undefined,
      releaseDate: undefined,
      releaseNotes: undefined,
    })`,
  );
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "更新 v0.3.6"`);
  await openDialog();
  state = await ui();
  assert.match(state.notesText, /未附带详细更新说明/);
  const openCount = state.calls.openRelease;
  await evalJs(`document.getElementById("app-update-release").click()`);
  state = await ui();
  assert.equal(state.calls.openRelease, openCount + 1);
  assert.equal(state.dialogHidden, false, "查看发布页不应丢掉当前确认弹窗");
  await evalJs(`document.getElementById("app-update-cancel").click()`);
  await waitFor(`document.getElementById("app-update-layer").hidden === true`);

  // 说明里的 HTML 必须按纯文本显示，不能注入节点或执行事件。
  await evalJs(`window.__uiTest.pushUpdate({
    phase: "available",
    latestVersion: "0.3.6",
    canInstall: true,
    error: undefined,
    releaseNotes: "- 正常更新说明\\n- <img src=x onerror=\\"window.__xss=1\\">",
  })`);
  await waitFor(`document.getElementById("tb-update-label")?.textContent === "更新 v0.3.6"`);
  await openDialog();
  state = await ui();
  assert.equal(state.notesImages, 0, "更新说明里的 HTML 不得生成 img 节点");
  assert.equal(state.xss, undefined, "更新说明里的脚本事件不得执行");
  assert.match(state.notesText, /<img/);
  await evalJs(`document.getElementById("app-update-cancel").click()`);
  await waitFor(`document.getElementById("app-update-layer").hidden === true`);

  // 弹窗打开期间状态被外部推进时自动收起，避免展示过期操作。
  await openDialog();
  const callsBefore = (await ui()).calls;
  await evalJs(`window.__uiTest.pushUpdate({ phase: "not-available", error: undefined })`);
  await waitFor(`document.getElementById("app-update-layer").hidden === true`);
  state = await ui();
  assert.deepEqual(state.calls, callsBefore);
  assert.equal(state.inertCount, 0);

  console.log("[verify-app-update-ui] 通过");
} catch (e) {
  console.error(`[verify-app-update-ui] 失败：${String(e)}\n${log.slice(-4000)}`);
  process.exitCode = 1;
} finally {
  cdp?.close();
  await stopTestProcess(child);
  await removeTestDir(work);
}
