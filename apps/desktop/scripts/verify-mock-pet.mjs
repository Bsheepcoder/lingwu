/**
 * 桌宠页全功能 mock 自动化回归。
 *
 * 用真实 pet/index.html + pet.js + pet-media 协议，配一份内存中的可控 PetBridge，
 * 不访问网络、不读写用户目录，覆盖：
 *  - 启动接管角色、动作交叉淡化与 hold 期间待播动作
 *  - 会话气泡、主题、缩放、位置感知与悬停菜单翻边
 *  - 悬停意图、按钮提示、打开面板/隐藏桌宠、显式收起
 *  - 拖动阈值、窗口移动回执、交互期间禁止弹菜单、右键菜单
 *  - 播放/暂停、调试边框、运行时异常
 *
 * 运行前需已构建 desktop（npm run build）；由 npm run verify:mock:ui 负责。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CODEX_ICON } from "../dist/shared/agent-icons.js";
import { removeTestDir, stopTestProcess } from "./test-cleanup.mjs";

const require = createRequire(import.meta.url);
const electron = require("electron");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const keepArtifacts = process.argv.includes("--keep");
const mediaProtocolPath = path.join(root, "dist", "main", "media-protocol.js");
const placeholder = path.join(root, "resources", "character-template", "placeholder.webm");
const resourcesRoot = path.join(root, "resources");

function mediaUrl(slot) {
  return `pet-media://local/stream?path=${encodeURIComponent(placeholder)}&kind=video&slot=${slot}`;
}

function actionsOf(group, slotPrefix) {
  const meta = {
    idle: { id: "idle-1", name: "东张西望", loop: true, autoDuration: [6000, 10000] },
    work: { id: "work-1", name: "放大镜", loop: true, autoDuration: [8000, 12000] },
    rest: { id: "rest-1", name: "打盹", loop: true },
    alert: { id: "alert-1", name: "跳跳举手", loop: false },
  }[group];
  return { ...meta, group, url: mediaUrl(`${slotPrefix}-${group}`) };
}

function sceneOf(key, label, group, required, action) {
  return { key, label, group, required, actions: [action] };
}

const idleAction = actionsOf("idle", "main");
const workAction = actionsOf("work", "main");
const restAction = actionsOf("rest", "main");
const alertAction = actionsOf("alert", "main");

const initialCharacter = {
  id: "mock-pet",
  name: "模拟桌宠",
  description: "用于验证桌宠渲染层交互。",
  actions: [idleAction, workAction, restAction, alertAction],
  groups: ["idle", "work", "rest", "alert"],
  scenes: [
    sceneOf("idle", "待机", "idle", true, idleAction),
    sceneOf("working", "工作", "work", true, workAction),
    sceneOf("resting", "休息", "rest", true, restAction),
    sceneOf("feedback", "反馈", "alert", true, alertAction),
  ],
};

const altWork = {
  id: "alt-work-1",
  name: "备选工作",
  group: "work",
  url: mediaUrl("alt-work"),
  loop: true,
};
const altAlert = {
  id: "alt-alert-1",
  name: "备选反馈",
  group: "alert",
  url: mediaUrl("alt-alert"),
  loop: false,
};
const altCharacter = {
  id: "mock-alt",
  name: "无待机桌宠",
  description: "没有 idle 动作时回退到首个动作。",
  actions: [altWork, altAlert],
  groups: ["work", "alert"],
  scenes: [],
};
const initialFeedRole = { roleId: "mock-role-1", activationEpoch: 1, profileRevision: 1, runtimeNonce: "mock-runtime-1" };
const alternateFeedRole = { roleId: "mock-role-2", activationEpoch: 2, profileRevision: 1, runtimeNonce: "mock-runtime-1" };

const preloadSource = `const { contextBridge, ipcRenderer } = require("electron");
const clone = (value) => value === undefined ? undefined : structuredClone(value);
const initialCharacter = ${JSON.stringify(initialCharacter)};
const calls = [];
const runtimeErrors = [];
let commandListener;
let closed = false;
let lastSendInput;

const record = (method, ...args) => {
  calls.push({ method, args: clone(args), at: Date.now() });
};
let mockSendInput;

window.addEventListener("error", (event) => {
  runtimeErrors.push(String(event.error?.stack || event.error?.message || event.message));
});
window.addEventListener("unhandledrejection", (event) => {
  runtimeErrors.push(String(event.reason?.stack || event.reason));
});

const bridge = {
  reportContentSize(size, anchor) { record("reportContentSize", size, anchor); },
  reportVideoHitbox(hitbox) { record("reportVideoHitbox", hitbox); },
  beginWindowMove(anchor) { record("beginWindowMove", anchor); },
  moveWindow() { record("moveWindow"); },
  endWindowMove() { record("endWindowMove"); },
  openMenu() { record("openMenu"); },
  openPanel(view) { record("openPanel", view); },
  hidePet() { record("hidePet"); },
  setComposerOpen(open) { record("setComposerOpen", open); },
  getChat: async () => {
    record("getChat");
    return clone(await ipcRenderer.invoke("mock-get-chat"));
  },
  getFeedRole: async () => clone(await ipcRenderer.invoke("mock-get-feed-role")),
  feedDrop: async (inputs, stamp) => {
    record("feedDrop", stamp);
    return clone(await ipcRenderer.invoke("mock-feed-drop", inputs, stamp));
  },
  feedPaste: async (stamp) => {
    record("feedPaste", stamp);
    return clone(await ipcRenderer.invoke("mock-feed-paste", stamp));
  },
  sendChat: async (input) => {
    lastSendInput = clone(input);
    return clone(await ipcRenderer.invoke("mock-send-chat", input));
  },
  onCommand(cb) {
    if (closed) throw new Error("onCommand cannot be called after close");
    commandListener = cb;
  },
  getCharacter: async () => clone(await ipcRenderer.invoke("mock-get-character")),
};

contextBridge.exposeInMainWorld("pet", bridge);
contextBridge.exposeInMainWorld("__petTest", {
  calls: () => clone(calls),
  clearCalls: () => { calls.length = 0; },
  emit: (command) => {
    if (!commandListener) throw new Error("command listener not registered");
    commandListener(clone(command));
  },
  setInitialCharacter: (character) => {
    ipcRenderer.sendSync("mock-set-initial-character", character === undefined ? null : clone(character));
  },
  setFeedRole: (stamp) => ipcRenderer.sendSync("mock-set-feed-role", stamp),
  holdFeedDrop: () => ipcRenderer.sendSync("mock-hold-feed-drop"),
  feedDropIsHeld: () => ipcRenderer.sendSync("mock-feed-drop-is-held"),
  releaseFeedDrop: () => ipcRenderer.sendSync("mock-release-feed-drop"),
  feedResults: () => clone(ipcRenderer.sendSync("mock-feed-results")),
  hasListener: () => Boolean(commandListener),
  lastSendInput: () => lastSendInput,
  errors: () => clone(runtimeErrors),
});
`;

const mainSource = `const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("node:path");
const media = require(${JSON.stringify(mediaProtocolPath)});
app.setPath("userData", path.join(__dirname, "userdata"));
const initialCharacter = ${JSON.stringify(initialCharacter)};
let mockCharacter = structuredClone(initialCharacter);
let mockRoleStamp = ${JSON.stringify(initialFeedRole)};
let holdNextFeedDrop = false;
let releaseMockFeedDrop;
let mockChatMessages = [];
const mockFeeds = [];
ipcMain.handle("mock-get-character", () => mockCharacter);
ipcMain.handle("mock-get-feed-role", () => mockRoleStamp);
ipcMain.on("mock-set-feed-role", (event, stamp) => {
  mockRoleStamp = structuredClone(stamp);
  mockChatMessages = [];
  event.returnValue = true;
});
ipcMain.on("mock-hold-feed-drop", event => {
  holdNextFeedDrop = true;
  event.returnValue = true;
});
ipcMain.on("mock-feed-drop-is-held", event => {
  event.returnValue = !!releaseMockFeedDrop;
});
ipcMain.on("mock-release-feed-drop", event => {
  releaseMockFeedDrop?.();
  releaseMockFeedDrop = undefined;
  event.returnValue = true;
});
ipcMain.on("mock-feed-results", event => {
  event.returnValue = structuredClone(mockFeeds);
});
function hasFeedRole(stamp) {
  return !!stamp && stamp.roleId === mockRoleStamp?.roleId &&
    stamp.activationEpoch === mockRoleStamp.activationEpoch && stamp.profileRevision === mockRoleStamp.profileRevision &&
    stamp.runtimeNonce === mockRoleStamp.runtimeNonce;
}
ipcMain.handle("mock-feed-drop", async (_event, inputs, stamp) => {
  if (holdNextFeedDrop) {
    holdNextFeedDrop = false;
    await new Promise(resolve => { releaseMockFeedDrop = resolve; });
  }
  if (!hasFeedRole(stamp)) return { ok: false, message: "当前数字人已切换，请重新拖放" };
  if (!Array.isArray(inputs) || inputs.length > 8 || inputs.some(item => Object.hasOwn(item, "path"))) {
    return { ok: false, message: "无效投喂数据" };
  }
  mockFeeds.push(...inputs.map(input => ({ roleId: stamp.roleId, input })));
  return { ok: true, saved: inputs.length, message: "收好了 " + inputs.length + " 项内容" };
});
ipcMain.handle("mock-feed-paste", (_event, stamp) => ({
  ok: false,
  message: hasFeedRole(stamp) ? "剪贴板里没有文字或图片" : "当前数字人已切换，请重新操作",
}));
ipcMain.on("mock-set-initial-character", (event, character) => {
  mockCharacter = character === null ? undefined : structuredClone(character);
  event.returnValue = true;
});

const mockChatView = () => ({
  messages: mockChatMessages.map((item) => ({ ...item })),
  modelReady: true,
  personaName: "模拟性格",
  roleStamp: structuredClone(mockRoleStamp),
  memoryAvailableCount: mockRoleStamp?.roleId === "mock-role-1" ? 1 : 0,
  memoryTarget: "mock-model",
  vision: { ready: true, visionReady: true, authorizationReady: true, authorizationId: "mock-auth-1", targetNames: ["编辑器"] },
});
ipcMain.handle("mock-get-chat", () => mockChatView());
ipcMain.handle("mock-send-chat", (_event, input) => {
  const text = typeof input === "string" ? input : input.text;
  const includeScreen = typeof input === "object" && input.includeScreen === true;
  const recall = typeof input === "object" && input.allowMemory === true && input.memoryTarget === "mock-model" && mockChatView().memoryAvailableCount > 0;
  const at = Date.now();
  mockChatMessages = [
    ...mockChatMessages,
    { id: "user-" + at, role: "user", text, at },
    { id: "reply-" + at, role: "assistant", text: "我在呢。", at: at + 1,
      ...(recall ? { memorySources: [{ id: "feed-mock-1", title: "项目约定" }] } : {}) },
  ];
  return {
    ok: true,
    chat: mockChatView(),
    reply: mockChatMessages[mockChatMessages.length - 1],
    ...(includeScreen ? { includedScreen: true, screenTargetName: "编辑器" } : {}),
  };
});

app.commandLine.appendSwitch("disable-gpu");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
media.registerMediaScheme();
media.allowMediaRoot(${JSON.stringify(resourcesRoot)});

app.whenReady().then(async () => {
  media.handleMediaProtocol();
  const win = new BrowserWindow({
    show: false,
    width: 424,
    height: 424,
    frame: false,
    transparent: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  await win.loadFile(path.join(${JSON.stringify(root)}, "src", "renderer", "pet", "index.html"));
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

const work = await mkdtemp(path.join(os.tmpdir(), "lingwu-mock-pet-"));
const PORT = await freePort();
await mkdir(path.join(work, "userdata"), { recursive: true });
await writeFile(path.join(work, "package.json"), JSON.stringify({ name: "lingwu-mock-pet", main: "main.cjs" }));
await writeFile(path.join(work, "main.cjs"), mainSource, "utf8");
await writeFile(path.join(work, "preload.cjs"), preloadSource, "utf8");

const child = spawn(electron, [work, `--remote-debugging-port=${PORT}`], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (log += data.toString()));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connect(wsUrl, onEvent) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const waiters = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.id) {
        if (msg.method) onEvent?.(msg.method, msg.params);
        return;
      }
      if (!waiters.has(msg.id)) return;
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
      const page = list.find((item) => item.type === "page" && item.url.includes("pet/index.html"));
      if (page) return page;
    } catch {
      /* Electron 还没启动完成 */
    }
    await wait(150);
  }
  throw new Error("桌宠页没有启动");
}

const passed = [];
let cdp;
let failed = false;
const cdpErrors = [];

try {
  const page = await pageTarget();
  cdp = await connect(page.webSocketDebuggerUrl, (method, params) => {
    if (method === "Runtime.exceptionThrown") {
      cdpErrors.push(String(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text));
    }
    if (method === "Runtime.consoleAPICalled" && params.type === "error") {
      const text = (params.args || []).map((arg) => arg.value ?? arg.description ?? "").join(" ");
      cdpErrors.push(`console.error: ${text}`);
    }
    if (method === "Log.entryAdded" && params.entry?.level === "error") {
      cdpErrors.push(`log: ${params.entry.text}`);
    }
  });
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");

  const evalJs = async (expression) => {
    const result = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async (expression, timeout = 6000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try {
        if (await evalJs(expression)) return;
      } catch {
        /* 页面切换媒体源期间可以重试 */
      }
      await wait(40);
    }
    throw new Error(`等待超时：${expression}`);
  };
  const calls = () => evalJs("window.__petTest.calls()");
  const callsOf = async (method) => (await calls()).filter((item) => item.method === method);
  const waitCall = (method, count = 1) =>
    waitFor(
      `window.__petTest.calls().filter((item) => item.method === ${JSON.stringify(method)}).length >= ${count}`,
    );
  const emit = (command) => evalJs(`window.__petTest.emit(${JSON.stringify(command)})`);
  const switchFeedRole = async (stamp) => {
    await evalJs(`window.__petTest.setFeedRole(${JSON.stringify(stamp)})`);
    await emit({ type: "set-feed-role", stamp });
  };
  const step = async (name, fn) => {
    await fn();
    passed.push(name);
    console.log(`[verify-mock-pet] ✓ ${name}`);
  };

  await waitFor("window.__PET_BOOTED__ === true");
  await waitFor(`document.getElementById("stage")?.dataset.empty === "0"`);
  await waitFor(`(() => {
    const v = document.getElementById("a");
    return Boolean(v && v.videoWidth > 0 && v.classList.contains("visible") && !v.paused);
  })()`);
  await waitCall("reportContentSize");

  const metrics = await evalJs(`(() => {
    const v = document.getElementById("a");
    return { width: v.videoWidth, height: v.videoHeight, innerWidth: window.innerWidth, innerHeight: window.innerHeight };
  })()`);
  const ringPad = 52;
  const expectedContentSize = (maxEdge) => {
    const scale = Math.min(1, maxEdge / Math.max(metrics.width, metrics.height));
    return {
      width: Math.round(metrics.width * scale) + ringPad * 2,
      height: Math.round(metrics.height * scale) + ringPad * 2,
    };
  };

  const openRing = async () => {
    await emit({ type: "set-hover", inside: false });
    await emit({ type: "set-hover", inside: true });
    await waitFor(`document.getElementById("pet-ring").dataset.open === "1"`);
  };

  await step("启动接管：角色首帧、几何回执与初始状态", async () => {
    const state = await evalJs(`(() => {
      const a = document.getElementById("a");
      const b = document.getElementById("b");
      return {
        bridge: typeof window.pet.getCharacter,
        listener: window.__petTest.hasListener(),
        stageEmpty: document.getElementById("stage").dataset.empty,
        hintDisplay: getComputedStyle(document.getElementById("hint")).display,
        aVisible: a.classList.contains("visible"),
        bVisible: b.classList.contains("visible"),
        aSrc: a.src,
        aLoop: a.loop,
        aMuted: a.muted,
        aPaused: a.paused,
        bPaused: b.paused,
        outline: document.body.style.outline,
      };
    })()`);
    assert.equal(state.bridge, "function");
    assert.equal(state.listener, true);
    assert.equal(state.stageEmpty, "0");
    assert.equal(state.hintDisplay, "none");
    assert.equal(state.aVisible, true);
    assert.equal(state.bVisible, false);
    assert.match(state.aSrc, /slot=main-idle/);
    assert.equal(state.aLoop, true);
    assert.equal(state.aMuted, true);
    assert.equal(state.aPaused, false);
    assert.equal(state.bPaused, true);

    const latestSize = (await callsOf("reportContentSize")).slice(-1)[0].args[0];
    assert.deepEqual(latestSize, expectedContentSize(320));
    const latestHitbox = (await callsOf("reportVideoHitbox")).slice(-1)[0].args[0];
    assert.ok(latestHitbox.width > 0 && latestHitbox.height > 0, "应上报可命中的动作矩形");
    assert.ok(latestHitbox.x >= ringPad && latestHitbox.y >= ringPad);
  });

  await step("会话气泡：持久展示、自动隐藏与清空", async () => {
    await emit({
      type: "set-bubble",
      bubble: {
        id: "b1",
        state: "working",
        title: "正在处理",
        detail: "任务 A",
        tone: "warning",
        persistent: true,
      },
    });
    await waitFor(`document.getElementById("pet-bubble").dataset.show === "1"`);
    const persistent = await evalJs(`(() => ({
      title: document.getElementById("pet-bubble-title-text").textContent,
      sourceHidden: document.getElementById("pet-bubble-source").hidden,
      iconHidden: document.getElementById("pet-bubble-icon").hidden,
      detail: document.getElementById("pet-bubble-detail").textContent,
      detailHidden: document.getElementById("pet-bubble-detail").hidden,
      tone: document.getElementById("pet-bubble").dataset.tone,
      state: document.getElementById("pet-bubble").dataset.state,
    }))()`);
    assert.equal(persistent.title, "正在处理");
    assert.equal(persistent.sourceHidden, true);
    assert.equal(persistent.iconHidden, true);
    assert.equal(persistent.detail, "任务 A");
    assert.equal(persistent.detailHidden, false);
    assert.equal(persistent.tone, "warning");
    assert.equal(persistent.state, "working");
    await wait(140);
    assert.equal(await evalJs(`document.getElementById("pet-bubble").dataset.show`), "1");

    await emit({
      type: "set-bubble",
      bubble: {
        id: "b2",
        state: "resting",
        title: "休息一下",
        detail: undefined,
        tone: "default",
        autoHideMs: 80,
      },
    });
    await waitFor(`document.getElementById("pet-bubble").dataset.show === "1"`);
    assert.equal(await evalJs(`document.getElementById("pet-bubble-detail").hidden`), true);
    await waitFor(`document.getElementById("pet-bubble").dataset.show === "0"`, 2000);

    await emit({ type: "set-bubble" });
    assert.equal(await evalJs(`document.getElementById("pet-bubble").dataset.show`), "0");
  });

  await step("Agent 气泡：图标与来源清楚标明是哪条接入进度", async () => {
    await emit({
      type: "set-bubble",
      bubble: {
        id: "agent-bubble",
        state: "working",
        title: "正在干活",
        detail: "lumi-app · 工具 exec_command",
        tone: "accent",
        source: "Codex",
        icon: CODEX_ICON,
        persistent: true,
      },
    });
    await waitFor(
      `document.getElementById("pet-bubble").dataset.show === "1" &&
       document.getElementById("pet-bubble-icon").complete &&
       document.getElementById("pet-bubble-icon").naturalWidth > 0`,
    );
    const agentBubble = await evalJs(`(() => {
      const icon = document.getElementById("pet-bubble-icon");
      return {
        source: document.getElementById("pet-bubble-source").textContent,
        sourceHidden: document.getElementById("pet-bubble-source").hidden,
        title: document.getElementById("pet-bubble-title-text").textContent,
        iconHidden: icon.hidden,
        iconAlt: icon.alt,
        iconSrc: icon.src,
        agent: document.getElementById("pet-bubble").dataset.agent,
      };
    })()`);
    assert.equal(agentBubble.source, "Codex");
    assert.equal(agentBubble.sourceHidden, false);
    assert.equal(agentBubble.title, "正在干活");
    assert.equal(agentBubble.iconHidden, false);
    assert.match(agentBubble.iconAlt, /Codex/);
    assert.equal(agentBubble.iconSrc, CODEX_ICON);
    assert.equal(agentBubble.agent, "true");
    await emit({ type: "set-bubble" });
  });

  await step("主题、调试边框与播放控制", async () => {
    await emit({ type: "set-theme", theme: "dark" });
    await waitFor(`!document.documentElement.classList.contains("light")`);
    await emit({ type: "set-theme", theme: "light" });
    await waitFor(`document.documentElement.classList.contains("light")`);
    await emit({ type: "set-theme", theme: "auto" });
    await waitFor(`document.documentElement.classList.contains("light") === matchMedia("(prefers-color-scheme: light)").matches`);

    // 完整外观：桌宠菜单与气泡跟面板同一套 token，不再只分深浅。
    await emit({
      type: "set-appearance",
      appearance: {
        version: 2,
        themeId: "glass",
        mode: "dark",
        accentId: "ether",
        density: "comfortable",
        motion: "standard",
      },
    });
    await waitFor(`document.documentElement.dataset.theme === "glass"`);
    await waitFor(`document.documentElement.dataset.themeRecipe === "spatial"`);
    assert.equal(await evalJs(`getComputedStyle(document.documentElement).getPropertyValue("--primary").trim()`), "#7bdcf1");

    await emit({ type: "set-debug-frame", enabled: true });
    await waitFor(`document.body.style.outline.includes("1px")`);
    await emit({ type: "set-debug-frame", enabled: false });
    await waitFor(`document.body.style.outline === ""`);

    await openRing();
    await emit({ type: "set-playback", playing: false });
    await waitFor(`document.getElementById("a").paused`);
    assert.equal(await evalJs(`document.getElementById("pet-ring").dataset.open`), "0");
    await emit({ type: "set-playback", playing: true });
    await waitFor(`!document.getElementById("a").paused`);
  });

  await step("缩放与位置感知：内容尺寸、贴边标记、收起态", async () => {
    await emit({ type: "set-scale", maxEdge: 10 });
    await waitFor(`(() => {
      const calls = window.__petTest.calls().filter((item) => item.method === "reportContentSize");
      return calls.length > 0 && calls[calls.length - 1].args[0].width === ${expectedContentSize(64).width};
    })()`);
    assert.deepEqual((await callsOf("reportContentSize")).slice(-1)[0].args[0], expectedContentSize(64));

    await emit({ type: "set-scale", maxEdge: 160 });
    await waitFor(`(() => {
      const calls = window.__petTest.calls().filter((item) => item.method === "reportContentSize");
      return calls[calls.length - 1].args[0].width === ${expectedContentSize(160).width};
    })()`);
    await emit({ type: "set-scale", maxEdge: 320 });
    await waitFor(`(() => {
      const calls = window.__petTest.calls().filter((item) => item.method === "reportContentSize");
      return calls[calls.length - 1].args[0].width === ${expectedContentSize(320).width};
    })()`);

    await emit({
      type: "set-placement",
      placement: {
        edges: { horizontal: "right", vertical: "bottom" },
        corner: "br",
        visibleRatio: 1,
        space: { left: 20, right: 180, top: 40, bottom: 60 },
        displayWidth: 1920,
        displayHeight: 1080,
      },
    });
    await waitFor(`document.body.dataset.corner === "br"`);
    const placement = await evalJs(`(() => ({ ...document.body.dataset }))()`);
    assert.equal(placement.edgeHorizontal, "right");
    assert.equal(placement.edgeVertical, "bottom");
    assert.equal(placement.clipped, "0");

    await emit({
      type: "set-placement",
      placement: {
        edges: { horizontal: undefined, vertical: undefined },
        corner: undefined,
        visibleRatio: 0.4,
        space: { left: 220, right: 20, top: 40, bottom: 60 },
        displayWidth: 1920,
        displayHeight: 1080,
      },
    });
    await waitFor(`document.body.dataset.clipped === "1"`);
    const clipped = await evalJs(`(() => ({ ...document.body.dataset }))()`);
    assert.equal(clipped.edgeHorizontal, "");
    assert.equal(clipped.edgeVertical, "");
    assert.equal(clipped.corner, "");

    const before = (await callsOf("reportContentSize")).length;
    await evalJs(`window.dispatchEvent(new Event("resize"))`);
    await waitCall("reportContentSize", before + 1);
  });

  await step("悬停菜单：延迟展开、按钮提示、快捷操作与左右翻边", async () => {
    const beforeOpen = (await callsOf("reportContentSize")).length;
    await emit({ type: "set-hover", inside: true });
    await wait(70);
    assert.equal(await evalJs(`document.getElementById("pet-ring").dataset.open`), "0");
    await waitFor(`document.getElementById("pet-ring").dataset.open === "1"`);
    const opened = await evalJs(`({
      bodyOpen: document.body.classList.contains("ring-open"),
      hidden: document.getElementById("pet-ring").getAttribute("aria-hidden"),
      count: document.querySelectorAll(".ring-btn").length,
      positions: [...document.querySelectorAll(".ring-btn")].map((button) => {
        const rect = button.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }),
      after: window.__petTest.calls().filter((item) => item.method === "reportContentSize").length,
    })`);
    assert.equal(opened.bodyOpen, true);
    assert.equal(opened.hidden, "false");
    assert.equal(opened.count, 6);
    assert.ok(opened.after > beforeOpen, "展开菜单后应重报包含按钮的命中框");
    assert.ok(opened.positions.every((pos) => pos.x < metrics.innerWidth / 2), "右侧空间不足时菜单应翻到左边");

    await evalJs(`document.querySelector('.ring-btn[data-action="panel"]').dispatchEvent(new FocusEvent("focus"))`);
    await waitFor(`document.getElementById("ring-tip").dataset.show === "1"`);
    const tip = await evalJs(`(() => {
      const el = document.getElementById("ring-tip");
      const button = document.querySelector('.ring-btn[data-action="panel"]');
      const rect = el.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      return {
        text: el.textContent,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        buttonRight: buttonRect.right,
        width: window.innerWidth,
        height: window.innerHeight,
      };
    })()`);
    assert.equal(tip.text, "打开面板");
    assert.ok(tip.left >= 0 && tip.top >= 0 && tip.right <= tip.width && tip.bottom <= tip.height);
    assert.ok(tip.left >= tip.buttonRight, "菜单在左排时提示应贴按钮内侧（右侧）");
    await evalJs(`document.querySelector('.ring-btn[data-action="panel"]').dispatchEvent(new FocusEvent("blur"))`);
    await waitFor(`document.getElementById("ring-tip").dataset.show === "0"`);

    await emit({
      type: "set-placement",
      placement: {
        edges: { horizontal: "right", vertical: "bottom" },
        corner: "br",
        visibleRatio: 1,
        space: { left: 20, right: 220, top: 40, bottom: 60 },
        displayWidth: 1920,
        displayHeight: 1080,
      },
    });
    await waitFor(`[...document.querySelectorAll(".ring-btn")].every((button) =>
      button.getBoundingClientRect().left > window.innerWidth / 2
    )`);

    const openMenuCount = (await callsOf("openMenu")).length;
    const menuPrevented = await evalJs(`(() => {
      const button = document.querySelector('.ring-btn[data-action="panel"]');
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
      button.dispatchEvent(event);
      return event.defaultPrevented;
    })()`);
    assert.equal(menuPrevented, true);
    assert.equal((await callsOf("openMenu")).length, openMenuCount);

    for (const [action, expectedMethod, expectedArg] of [
      ["panel", "openPanel", "panel"],
      ["library", "openPanel", "library"],
      ["scenes", "openPanel", "scenes"],
    ]) {
      if (action !== "panel") await openRing();
      await evalJs(`document.querySelector('.ring-btn[data-action="${action}"]').click()`);
      await waitCall(expectedMethod, action === "panel" ? 1 : action === "library" ? 2 : 3);
      assert.equal((await callsOf(expectedMethod)).slice(-1)[0].args[0], expectedArg);
      assert.equal(await evalJs(`document.getElementById("pet-ring").dataset.open`), "0");
    }
    await openRing();
    await evalJs(`document.querySelector('.ring-btn[data-action="hide"]').click()`);
    await waitCall("hidePet");
    assert.equal((await callsOf("hidePet")).length, 1);
    assert.equal((await callsOf("openPanel")).length, 3);

    await openRing();
    await emit({ type: "set-ring", open: false });
    await waitFor(`document.getElementById("pet-ring").dataset.open === "0"`);

    await openRing();
    await emit({ type: "set-hover", inside: false });
    await waitFor(`document.getElementById("pet-ring").dataset.open === "0"`);
  });

  await step("桌面投喂：接收角色命中区的拖放、明确粘贴、切人丢弃迟到回执", async () => {
    const drop = (files, overBody = true) => evalJs(`(() => {
      const stage = document.getElementById("stage");
      const body = document.getElementById("pet-body");
      const box = document.querySelector("video.visible").getBoundingClientRect();
      const transfer = new DataTransfer();
      for (const { name, size } of ${JSON.stringify(files)}) {
        transfer.items.add(new File([new Uint8Array(size)], name, { type: "text/plain" }));
      }
      const dispatch = (type) => stage.dispatchEvent(new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: ${overBody} ? box.left + box.width / 2 : 2,
        clientY: ${overBody} ? box.top + box.height / 2 : 2,
      }));
      dispatch("dragenter");
      dispatch("dragover");
      const highlight = body.dataset.feedOver;
      const prevented = !dispatch("drop");
      return { highlight, prevented };
    })()`);
    const file = { name: "C:\\private\\agreement.txt", size: 1 };
    assert.deepEqual(await drop([file], false), { highlight: "0", prevented: false });
    assert.equal((await callsOf("feedDrop")).length, 0);
    await emit({ type: "set-bubble", bubble: { id: "feed-waiting", title: "已有审批等待", state: "waiting", tone: "warning", persistent: true } });
    assert.deepEqual(await drop([file]), { highlight: "1", prevented: true });
    await waitCall("feedDrop");
    await waitFor(`document.getElementById("pet-feed-feedback").textContent.includes("收好了")`);
    const saved = await evalJs(`window.__petTest.feedResults()`);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].roleId, "mock-role-1");
    assert.equal(saved[0].input.name, "agreement.txt");
    assert.equal("path" in saved[0].input, false);
    assert.equal(await evalJs(`document.getElementById("pet-bubble-title-text").textContent`), "已有审批等待");

    await drop([{ name: "too-large.txt", size: 13 * 1024 * 1024 }]);
    await waitFor(`document.getElementById("pet-feed-feedback").textContent.includes("文件太大")`);
    assert.equal((await callsOf("feedDrop")).length, 1);

    await openRing();
    const paste = await callsOf("feedPaste");
    await evalJs(`document.querySelector('[data-action="feed-paste"]').click()`);
    await waitCall("feedPaste", paste.length + 1);
    await waitFor(`document.getElementById("pet-feed-feedback").textContent.includes("剪贴板")`);

    await evalJs(`window.__petTest.holdFeedDrop()`);
    await drop([{ name: "later.txt", size: 1 }]);
    await waitCall("feedDrop", 2);
    await waitFor(`window.__petTest.feedDropIsHeld()`);
    await switchFeedRole(alternateFeedRole);
    await evalJs(`window.__petTest.releaseFeedDrop()`);
    await emit({ type: "feed-feedback", stamp: initialFeedRole, feedback: { ok: true, message: "旧角色的回执" } });
    assert.equal(await evalJs(`document.getElementById("pet-feed-feedback").textContent`), "");
    assert.deepEqual(await evalJs(`window.__petTest.feedResults()`), saved);
    await switchFeedRole(initialFeedRole);
    await emit({
      type: "feed-feedback",
      stamp: initialFeedRole,
      feedback: { ok: true, message: "当前实例回执" },
    });
    await waitFor(`document.getElementById("pet-feed-feedback").textContent === "当前实例回执"`);
    await emit({
      type: "feed-feedback",
      stamp: { ...initialFeedRole, runtimeNonce: "mock-runtime-stale" },
      feedback: { ok: true, message: "错配回执" },
    });
    assert.equal(
      await evalJs(`document.getElementById("pet-feed-feedback").textContent`),
      "当前实例回执",
    );
    await emit({ type: "set-bubble" });
  });

  await step("动作切换：双视频交叉淡化、文件回退与 hold 待播队列", async () => {
    await emit({
      type: "set-state",
      state: "working",
      group: "work",
      actionFile: "放大镜",
      actionId: workAction.id,
    });
    await waitFor(`document.getElementById("b").classList.contains("visible")`);
    await waitFor(`!document.getElementById("a").classList.contains("visible")`);
    const faded = await evalJs(`({
      bSrc: document.getElementById("b").src,
      aVisible: document.getElementById("a").classList.contains("visible"),
      bOpacity: getComputedStyle(document.getElementById("b")).opacity,
    })`);
    assert.match(faded.bSrc, /slot=main-work/);
    assert.equal(faded.aVisible, false);
    await waitFor(`getComputedStyle(document.getElementById("b")).opacity === "1"`);

    await emit({
      type: "set-state",
      state: "resting",
      group: "rest",
      actionFile: "打盹",
    });
    assert.equal(
      await evalJs(`document.getElementById("b").classList.contains("visible")`),
      true,
      "同场景切换窗口内应排队等待，而不是立即抢播",
    );
    await waitFor(`document.getElementById("a").classList.contains("visible")`, 2000);
    await waitFor(`!document.getElementById("b").classList.contains("visible")`);
    assert.match(await evalJs(`document.getElementById("a").src`), /slot=main-rest/);
    await wait(650);

    await emit({
      type: "set-state",
      state: "alert",
      group: "alert",
      actionId: alertAction.id,
    });
    await waitFor(`document.getElementById("b").classList.contains("visible")`);
    await waitFor(`!document.getElementById("a").classList.contains("visible")`);
    assert.match(await evalJs(`document.getElementById("b").src`), /slot=main-alert/);

    const beforeUnknown = await evalJs(`document.getElementById("b").src`);
    await emit({
      type: "set-state",
      state: "unknown",
      group: "missing",
      actionId: "does-not-exist",
    });
    await wait(100);
    assert.equal(await evalJs(`document.getElementById("b").src`), beforeUnknown);
  });

  await step("角色替换：无 idle 时回退首动作、清空气泡并重置播放器", async () => {
    await emit({
      type: "set-bubble",
      bubble: {
        id: "b3",
        state: "alert",
        title: "切换前",
        tone: "accent",
        persistent: true,
      },
    });
    await waitFor(`document.getElementById("pet-bubble").dataset.show === "1"`);
    await emit({ type: "set-character", character: altCharacter });
    await waitFor(`document.getElementById("a").src.includes("slot=alt-work")`);
    const adopted = await evalJs(`({
      aVisible: document.getElementById("a").classList.contains("visible"),
      bVisible: document.getElementById("b").classList.contains("visible"),
      aLoop: document.getElementById("a").loop,
      paused: document.getElementById("a").paused,
      bubble: document.getElementById("pet-bubble").dataset.show,
      ring: document.getElementById("pet-ring").dataset.open,
    })`);
    assert.equal(adopted.aVisible, true);
    assert.equal(adopted.bVisible, false);
    assert.equal(adopted.aLoop, true);
    assert.equal(adopted.paused, false);
    assert.equal(adopted.bubble, "0");
    assert.equal(adopted.ring, "0");

    await emit({ type: "set-character" });
    await wait(80);
    assert.match(await evalJs(`document.getElementById("a").src`), /slot=alt-work/);
  });

  await step("指针交互：4px 拖动阈值、悬停抑制、右键菜单与 hold 补播", async () => {
    const videoRect = await evalJs(`(() => {
      const rect = document.getElementById("a").getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    })()`);
    const cx = Math.round(videoRect.left + videoRect.width / 2);
    const cy = Math.round(videoRect.top + videoRect.height / 2);
    await evalJs(`window.__petTest.clearCalls()`);

    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 8, y: 8, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 28, y: 28, button: "left" });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 28, y: 28, button: "left", clickCount: 1 });
    await wait(60);
    assert.equal((await callsOf("beginWindowMove")).length, 0, "在透明留白处按下不应开始拖动");

    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
    await emit({ type: "set-hover", inside: true });
    await wait(240);
    assert.equal(await evalJs(`document.getElementById("pet-ring").dataset.open`), "0", "按下期间不应弹出悬停菜单");

    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + 2, y: cy + 1, button: "left" });
    await wait(30);
    assert.equal((await callsOf("beginWindowMove")).length, 0, "小于 4px 的抖动不应当拖动");

    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + 10, y: cy + 6, button: "left" });
    await waitFor(`window.__petTest.calls().some((item) => item.method === "beginWindowMove")`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + 28, y: cy + 18, button: "left" });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx + 28, y: cy + 18, button: "left", clickCount: 1 });
    await waitFor(`window.__petTest.calls().some((item) => item.method === "endWindowMove")`);

    const dragCalls = await calls();
    const begin = dragCalls.find((item) => item.method === "beginWindowMove");
    assert.deepEqual(begin.args[0], { x: cx, y: cy });
    assert.ok(dragCalls.filter((item) => item.method === "moveWindow").length >= 2);
    assert.equal(dragCalls.filter((item) => item.method === "endWindowMove").length, 1);

    const beforeMenu = (await callsOf("openMenu")).length;
    const menuPrevented = await evalJs(`(() => {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
      document.getElementById("stage").dispatchEvent(event);
      return event.defaultPrevented;
    })()`);
    assert.equal(menuPrevented, true);
    assert.equal((await callsOf("openMenu")).length, beforeMenu + 1);

    await emit({
      type: "set-state",
      state: "alert",
      group: "alert",
      actionId: altAlert.id,
    });
    assert.match(await evalJs(`document.getElementById("a").src`), /slot=alt-work/, "拖动后的 hold 期内应暂缓切动作");
    await waitFor(`document.getElementById("b").classList.contains("visible")`, 2200);
    assert.match(await evalJs(`document.getElementById("b").src`), /slot=alt-alert/);
    await waitFor(`!document.getElementById("a").classList.contains("visible")`);
  });

  await step("桌面对话框：点击展开、复用会话、逐字回复与收起", async () => {
    const videoRect = await evalJs(`(() => {
      const rect = document.getElementById("a").getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    })()`);
    const cx = Math.round(videoRect.left + videoRect.width / 2);
    const cy = Math.round(videoRect.top + videoRect.height / 2);

    const openCallsBefore = (await callsOf("setComposerOpen")).length;
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
    await waitFor(`document.getElementById("pet-composer").dataset.open === "1"`);
    await waitCall("setComposerOpen", openCallsBefore + 1);
    await waitFor(`document.getElementById("composer-vision").dataset.ready === "true"`);
    assert.equal((await callsOf("setComposerOpen")).slice(-1)[0].args[0], true);

    const opened = await evalJs(`({
      bodyOpen: document.body.classList.contains("composer-open"),
      hidden: document.getElementById("pet-composer").getAttribute("aria-hidden"),
      inputDisabled: document.getElementById("composer-input").disabled,
      name: document.getElementById("composer-name").textContent,
      note: document.getElementById("composer-note").textContent,
      empty: Boolean(document.querySelector(".composer-empty")),
    })`);
    assert.equal(opened.bodyOpen, true);
    assert.equal(opened.hidden, "false");
    assert.equal(opened.inputDisabled, false);
    assert.equal(opened.name, "模拟性格");
    assert.match(opened.note, /逐字回复/);
    assert.equal(opened.empty, true);
    assert.equal(
      await evalJs(`document.getElementById("composer-vision-toggle").disabled`),
      false,
      "已授权且有视觉能力时，桌面对话框可启用看当前页面",
    );
    assert.match(
      await evalJs(`document.getElementById("composer-vision-state").textContent`),
      /编辑器/,
    );
    await evalJs(`document.getElementById("composer-vision-toggle").click()`);
    await waitFor(`document.getElementById("composer-vision").dataset.on === "true"`);
    assert.equal(await evalJs(`document.getElementById("composer-memory-toggle").disabled`), false);
    assert.equal(await evalJs(`document.getElementById("composer-memory-toggle").getAttribute("aria-pressed")`), "false");
    await evalJs(`document.getElementById("composer-memory-toggle").click()`);
    assert.equal(await evalJs(`document.getElementById("composer-memory-toggle").getAttribute("aria-pressed")`), "true");

    // 输入并发送：用户那条立刻上屏，回复逐字出现，最终落定全文。
    await evalJs(`(() => {
      const input = document.getElementById("composer-input");
      input.value = "在吗";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("composer-form").requestSubmit();
    })()`);
    await waitFor(`document.querySelector(".composer-msg[data-role='user'] .composer-msg-bubble")?.textContent === "在吗"`);
    await waitFor(`document.getElementById("composer-log").textContent.includes("我在呢")`, 4000);
    await waitFor(`document.getElementById("composer-status").dataset.state === "idle"`, 4000);
    assert.deepEqual(await evalJs(`window.__petTest.lastSendInput()`), {
      text: "在吗",
      includeScreen: true,
      allowMemory: true,
      memoryTarget: "mock-model",
      expectedRoleStamp: initialFeedRole,
      authorizationId: "mock-auth-1",
    });
    assert.equal(await evalJs(`document.getElementById("composer-memory-toggle").getAttribute("aria-pressed")`), "false");
    assert.equal(
      await evalJs(`document.getElementById("composer-vision").dataset.on`),
      "false",
      "看屏只作用于本轮，发送成功后开关必须复位",
    );
    const messages = await evalJs(`[...document.querySelectorAll(".composer-msg")].map((row) => ({
      role: row.dataset.role,
      text: row.querySelector(".composer-msg-bubble").textContent,
    }))`);
    assert.deepEqual(messages, [
      { role: "user", text: "在吗" },
      { role: "assistant", text: "我在呢。" },
    ]);
    assert.match(await evalJs(`document.querySelector(".composer-msg-sources")?.textContent`), /引用收藏：项目约定/);

    await evalJs(`document.getElementById("composer-memory-toggle").click()`);
    await switchFeedRole(alternateFeedRole);
    await waitFor(`document.getElementById("pet-composer").dataset.open === "0"`);
    assert.equal(await evalJs(`document.querySelector(".composer-msg-sources")?.textContent ?? ""`), "", "引用来源在角色切换后不残留");
    const beforeReload = await callsOf("getChat");
    await emit({ type: "set-composer", open: true });
    await waitCall("getChat", beforeReload.length + 1);
    await waitFor(`!document.getElementById("composer-input").disabled`);
    assert.equal(await evalJs(`document.getElementById("composer-memory-toggle").disabled`), true);
    assert.equal(await evalJs(`document.getElementById("composer-memory-toggle").getAttribute("aria-pressed")`), "false");
    assert.equal(await evalJs(`document.querySelector(".composer-msg")`), null);

    // 收起：回执为 false，窗口回到角色本体尺寸。
    const closeBefore = (await callsOf("setComposerOpen")).length;
    await evalJs(`document.getElementById("composer-close").click()`);
    await waitFor(`document.getElementById("pet-composer").dataset.open === "0"`);
    await waitCall("setComposerOpen", closeBefore + 1);
    assert.equal((await callsOf("setComposerOpen")).slice(-1)[0].args[0], false);
    assert.equal(await evalJs(`document.body.classList.contains("composer-open")`), false);
    assert.equal(await evalJs(`document.querySelector(".composer-msg-sources")?.textContent ?? ""`), "");
    const sizeAfter = (await callsOf("reportContentSize")).slice(-1)[0];
    assert.deepEqual(sizeAfter.args[0], expectedContentSize(320));
    assert.equal(sizeAfter.args[1], "bottom");
  });

  await step("空角色首屏：提示导入角色包而不是留下空白舞台", async () => {
    await evalJs(`window.__petTest.setInitialCharacter(undefined)`);
    await evalJs(`location.reload()`).catch(() => {});
    await waitFor(`window.__PET_BOOTED__ === true`);
    await waitFor(`document.getElementById("stage")?.dataset.empty === "1"`);
    const empty = await evalJs(`({
      hint: document.getElementById("hint").textContent,
      hintDisplay: getComputedStyle(document.getElementById("hint")).display,
      ringHidden: document.getElementById("pet-ring").getAttribute("aria-hidden"),
      ringOpen: document.getElementById("pet-ring").dataset.open,
      activeVideos: [...document.querySelectorAll("video")].filter((video) => video.getAttribute("src")).length,
    })`);
    assert.match(empty.hint ?? "", /右键导入角色包/);
    assert.notEqual(empty.hintDisplay, "none");
    assert.equal(empty.ringHidden, "true");
    assert.equal(empty.ringOpen, "0");
    assert.equal(empty.activeVideos, 0);
  });

  await step("全程无脚本异常或未处理 Promise", async () => {
    const errors = await evalJs(`window.__petTest.errors()`);
    assert.deepEqual(errors, []);
    assert.deepEqual(cdpErrors, []);
  });

  console.log(`\n[verify-mock-pet] 通过：${passed.length} 组场景`);
} catch (error) {
  failed = true;
  console.error(`[verify-mock-pet] 失败：${error instanceof Error ? error.stack || error.message : error}`);
  if (cdpErrors.length) console.error(`[verify-mock-pet] 页面异常：\n${cdpErrors.join("\n")}`);
  console.error(log.slice(-4000));
  process.exitCode = 1;
} finally {
  cdp?.close();
  await stopTestProcess(child);
  if (!keepArtifacts || !failed) await removeTestDir(work);
  else console.error(`[verify-mock-pet] 临时现场保留在 ${work}`);
}
