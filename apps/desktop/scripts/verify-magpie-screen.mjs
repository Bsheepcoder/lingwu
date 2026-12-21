/**
 * Lumi 对话看图与主动观察的真实 Magpie 验收。
 *
 * 使用隔离的 PET_USER_DATA 启动真实 Electron 主进程，展示一个只存在于内存中的
 * 受控前景画面，再由 Lumi 的桌面对话链路与定时主动链路分别请求本机 Magpie。
 * 断言聚焦受控画面里的随机标识，避免把固定 mock 文案误判为真实看图。
 *
 * 默认服务：http://127.0.0.1:3425，模型：qoder/fast。
 * 可用环境变量：MAGPIE_BASE_URL / MAGPIE_MODEL / MAGPIE_PROACTIVE_WAIT_MS。
 *
 * 截图只在桌面捕获与模型请求的内存链路里存在；不写入磁盘、不输出原始画面，
 * 也不向 Magpie 发送 Authorization。运行期间需要已授予 Electron 屏幕录制权限。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { removeTestDir, stopTestProcess } from "./test-cleanup.mjs";

const require = createRequire(import.meta.url);
const electron = require("electron");

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.join(here, "..");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DEFAULT_BASE_URL = "http://127.0.0.1:3425";
const DEFAULT_MODEL = "qoder/fast";
const DEFAULT_PROACTIVE_WAIT_MS = 160_000;
const CHAT_TIMEOUT_MS = 120_000;
const CDP_TIMEOUT_MS = 130_000;

const SCREEN_HELPER = `
const { app, BrowserWindow, screen } = require("electron");

const token = process.env.LUMI_SCREEN_TOKEN || "";
const helperUserData = process.env.LUMI_SCREEN_HELPER_USERDATA;
if (helperUserData) app.setPath("userData", helperUserData);

const escaped = token.replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
})[char]);
const html = \`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #f8f1e3; }
    main { box-sizing: border-box; width: 100%; height: 100%; padding: 4vh 4vw; display: grid; place-items: center; position: relative; }
    .band { position: absolute; inset: 0; background: linear-gradient(135deg, #ffd95e 0 50%, #ff936c 50% 100%); opacity: .33; }
    .card { position: relative; z-index: 1; background: rgba(255,255,255,.94); border: 8px solid #191919; border-radius: 28px; padding: 4vh 3vw; text-align: center; box-shadow: 0 18px 60px rgba(0,0,0,.22); }
    .label { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: min(3.4vw, 42px); font-weight: 800; letter-spacing: .08em; margin-bottom: 3vh; }
    .code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: min(8.4vw, 118px); font-weight: 900; line-height: 1.08; letter-spacing: .035em; word-break: break-all; }
    .dot { width: 64px; height: 64px; border-radius: 50%; background: #1c7ed6; margin: 2.6vh auto 0; }
    .note { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: min(2.6vw, 32px); font-weight: 700; margin-top: 2vh; }
  </style>
</head>
<body>
  <main>
    <div class="band"></div>
    <div class="card">
      <div class="label">LUMI SCREEN PROBE</div>
      <div class="code">\${escaped}</div>
      <div class="dot"></div>
      <div class="note">only the large code is the test target</div>
    </div>
  </main>
</body>
</html>\`;

app.whenReady().then(async () => {
  const display = screen.getPrimaryDisplay();
  const area = display.workArea;
  const width = Math.max(760, Math.min(1320, Math.round(area.width * 0.82)));
  const height = Math.max(500, Math.min(820, Math.round(area.height * 0.74)));
  const win = new BrowserWindow({
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
    title: "Lumi Magpie Screen Probe",
    backgroundColor: "#f8f1e3",
    frame: false,
    show: false,
    alwaysOnTop: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: "lumi-screen-probe",
    },
  });
  win.setAlwaysOnTop(true, "screen-saver", 1);
  win.setFullScreenable(false);
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch {}
  await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  win.show();
  win.focus();
  app.focus({ steal: true });
  setTimeout(() => {
    if (win.isDestroyed()) return;
    win.setAlwaysOnTop(true, "screen-saver", 1);
    win.moveTop();
  }, 1000);
  setInterval(() => {
    if (!win.isDestroyed()) win.setAlwaysOnTop(true, "screen-saver", 1);
  }, 2500);
  console.log("LUMI_SCREEN_PROBE_READY");
}).catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  app.exit(1);
});
`;

function cleanElectronEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of [
    "PET_UI_AUDIT",
    "PET_SMOKE_OUT",
    "PET_UPDATE_SMOKE",
    "PET_CHAT_PORT",
    "LUMI_SCREEN_TOKEN",
    "LUMI_SCREEN_HELPER_USERDATA",
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function withoutSensitiveText(value) {
  return String(value ?? "")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, "[image redacted]")
    .replace(/[A-Za-z0-9+/=]{160,}/g, "[binary redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, 800);
}

function validateBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("MAGPIE_BASE_URL 不是有效 URL");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("MAGPIE_BASE_URL 不能携带凭据、查询参数或片段");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("MAGPIE_BASE_URL 只支持 HTTP 或 HTTPS");
  }
  const local =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1" ||
    url.hostname === "[::1]";
  if (url.protocol === "http:" && !local) {
    throw new Error("验收只允许本机回环地址使用 HTTP");
  }
  return url.toString().replace(/\/+$/, "");
}

function normalizeToken(value) {
  return String(value ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "");
}

function tokenMatches(text, token) {
  return normalizeToken(text).includes(normalizeToken(token));
}

async function preflight(baseUrl, model) {
  let response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
  } catch (error) {
    throw new Error(`无法连接本机 Magpie：${withoutSensitiveText(error?.message ?? error)}`);
  }
  if (!response.ok) {
    throw new Error(`Magpie /models 返回 HTTP ${response.status}；本验收不发送凭据`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Magpie /models 返回的不是 JSON");
  }
  const models = Array.isArray(payload?.data) ? payload.data : [];
  if (!models.some((entry) => entry?.id === model)) {
    throw new Error(`Magpie 未提供指定模型 ${model}`);
  }
  return models.length;
}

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

function connectCdp(wsUrl, timeoutMs = CDP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 0;
    const waiters = new Map();
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !waiters.has(message.id)) return;
      const waiter = waiters.get(message.id);
      waiters.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    };
    ws.onclose = () => {
      for (const waiter of waiters.values()) waiter.reject(new Error("CDP 连接已关闭"));
      waiters.clear();
    };
    ws.onerror = () => reject(new Error("CDP 连接失败"));
    ws.onopen = () =>
      resolve({
        send(method, params = {}, requestTimeoutMs = timeoutMs) {
          const id = ++nextId;
          return new Promise((resolveRequest, rejectRequest) => {
            const timer = setTimeout(() => {
              waiters.delete(id);
              rejectRequest(new Error(`CDP 超时：${method}`));
            }, requestTimeoutMs);
            waiters.set(id, {
              resolve(value) {
                clearTimeout(timer);
                resolveRequest(value);
              },
              reject(error) {
                clearTimeout(timer);
                rejectRequest(error);
              },
            });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          ws.close();
        },
      });
  });
}

async function panelTarget(port, userData) {
  const secondInstances = [];
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const panel = targets.find(
          (target) => target.type === "page" && target.url.includes("debug/index.html"),
        );
        if (panel) return panel;
      } catch {
        /* 应用仍在启动 */
      }
      if (attempt === 20 || attempt === 44) {
        const child = spawn(electron, [".", "--panel"], {
          cwd: appRoot,
          env: cleanElectronEnv({ PET_USER_DATA: userData, PET_PERCEPTION: "0" }),
          stdio: "ignore",
        });
        secondInstances.push(child);
        child.once("exit", () => {
          const index = secondInstances.indexOf(child);
          if (index >= 0) secondInstances.splice(index, 1);
        });
      }
      await wait(250);
    }
    throw new Error("Lumi 面板页没有启动");
  } finally {
    await Promise.all(secondInstances.map((instance) => stopTestProcess(instance, 1000)));
  }
}

async function stopTree(child) {
  if (!child) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* 进程可能已经退出 */
    }
    await wait(600);
  }
  await stopTestProcess(child, 3000);
}

async function listFiles(dir, prefix = "") {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listFiles(path.join(dir, entry.name), relative)));
    else files.push(relative);
  }
  return files.sort();
}

const baseUrl = validateBaseUrl(process.env.MAGPIE_BASE_URL || DEFAULT_BASE_URL);
const model = (process.env.MAGPIE_MODEL || DEFAULT_MODEL).trim();
if (!model) throw new Error("MAGPIE_MODEL 不能为空");
const proactiveWaitMs = Math.max(
  65_000,
  Number(process.env.MAGPIE_PROACTIVE_WAIT_MS || DEFAULT_PROACTIVE_WAIT_MS) || DEFAULT_PROACTIVE_WAIT_MS,
);
const token = `LUMI-${randomInt(1000, 9999)}-${randomInt(1000, 9999)}`;

const work = await mkdtemp(path.join(os.tmpdir(), "lingwu-magpie-screen-"));
const userData = path.join(work, "userdata");
const helperUserData = path.join(work, "helper-userdata");
const helperFile = path.join(work, "screen-helper.cjs");
await mkdir(userData, { recursive: true });
await mkdir(helperUserData, { recursive: true });
await writeFile(helperFile, SCREEN_HELPER, "utf8");

let helper;
let appProcess;
let cdp;
let helperLog = "";
let appLog = "";
let exitCode = 0;

async function startHelper() {
  helper = spawn(electron, [helperFile], {
    cwd: appRoot,
    env: cleanElectronEnv({
      LUMI_SCREEN_TOKEN: token,
      LUMI_SCREEN_HELPER_USERDATA: helperUserData,
    }),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  for (const stream of [helper.stdout, helper.stderr]) {
    stream.on("data", (chunk) => {
      helperLog = `${helperLog}${chunk.toString()}`.slice(-20_000);
    });
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (helperLog.includes("LUMI_SCREEN_PROBE_READY")) {
      await wait(500);
      return;
    }
    if (helper.exitCode !== null || helper.signalCode !== null) {
      throw new Error("受控前景画面进程提前退出");
    }
    await wait(100);
  }
  throw new Error("等待受控前景画面就绪超时");
}

async function startApp() {
  const port = await freePort();
  appProcess = spawn(
    electron,
    [".", "--panel", `--remote-debugging-port=${port}`],
    {
      cwd: appRoot,
      env: cleanElectronEnv({
        PET_USER_DATA: userData,
        PET_PERCEPTION: "0",
      }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  for (const stream of [appProcess.stdout, appProcess.stderr]) {
    stream.on("data", (chunk) => {
      appLog = `${appLog}${chunk.toString()}`.slice(-20_000);
    });
  }
  const page = await panelTarget(port, userData);
  cdp = await connectCdp(page.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");
}

try {
  const modelCount = await preflight(baseUrl, model);
  console.log(
    `[verify-magpie-screen] Magpie 就绪：${baseUrl} · ${model} · ${modelCount} 个模型 · 无凭据`,
  );

  await startHelper();
  await startApp();

  const evaluate = async (expression, timeoutMs = CDP_TIMEOUT_MS) => {
    const response = await cdp.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      timeoutMs,
    );
    if (response.exceptionDetails) {
      const detail =
        response.exceptionDetails.exception?.description ||
        response.exceptionDetails.text ||
        "页面脚本失败";
      throw new Error(withoutSensitiveText(detail));
    }
    return response.result.value;
  };
  const waitFor = async (expression, timeoutMs = 20_000, intervalMs = 100) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return;
      await wait(intervalMs);
    }
    throw new Error(`等待超时：${withoutSensitiveText(expression)}`);
  };
  const getStatus = () => evaluate("window.debug.getStatus()");

  await waitFor("window.__PANEL_BOOTED__ === true", 30_000);
  await waitFor("window.debug.getStatus().then((s) => Boolean(s.roleStamp))", 20_000);

  let status = await getStatus();
  assert.ok(status.roleStamp, "隔离实例启动后应有当前数字人");
  assert.equal(status.roleStamp.roleId.length > 0, true);

  const permission = status.capabilities?.window?.screenPermission;
  if (process.platform === "darwin" && permission !== "granted") {
    throw new Error("macOS 未授予屏幕录制权限，无法进行真实整屏验收");
  }
  if (status.capabilities?.window?.captureReady === false) {
    throw new Error("Lumi 当前无法捕获屏幕，请检查屏幕录制权限");
  }

  status = await evaluate(`window.debug.saveModelConfig(${JSON.stringify({ baseUrl, model })})`);
  assert.equal(status.model?.configured, true);
  assert.equal(status.model?.config?.baseUrl, baseUrl);
  assert.equal(status.model?.config?.model, model);
  assert.equal(status.model?.hasCredential, false, "回环验收不应写入任何模型凭据");

  for (const capability of ["text", "structured"]) {
    status = await evaluate(`window.debug.checkModelCapability(${JSON.stringify(capability)})`);
    const state = status.model?.capabilities?.[capability];
    assert.equal(
      state?.status,
      "verified",
      `${capability} 能力未通过：${withoutSensitiveText(state?.error ?? "未知原因")}`,
    );
  }

  const fixture = await readFile(
    path.join(appRoot, "src", "renderer", "debug", "assets", "dafiyu.png"),
  );
  status = await evaluate(
    `window.debug.checkModelCapability("vision", ${JSON.stringify({
      mimeType: "image/png",
      dataBase64: fixture.toString("base64"),
    })})`,
  );
  const visionState = status.model?.capabilities?.vision;
  assert.equal(
    visionState?.status,
    "verified",
    `vision 能力未通过：${withoutSensitiveText(visionState?.error ?? "未知原因")}`,
  );
  assert.ok(status.modelTarget, "模型配置后应产生目标指纹");

  if (!status.settings.showPet) {
    status = await evaluate("window.debug.setShowPet(true)");
  }
  status = await evaluate("window.debug.setProactive(false)");
  status = await evaluate("window.debug.setProactiveInterval(0)");
  status = await evaluate(
    `window.debug.setProactivePaused(false, ${JSON.stringify(status.roleStamp)})`,
  );
  assert.equal(
    status.settings?.permissions?.screenObservation,
    true,
    "屏幕观察权限默认开启，不要求用户再逐目标授权",
  );

  const availableAuthorizations = (await evaluate("window.debug.listAuthorizations()"))
    .filter((item) => item.status === "available" && item.actionId === "window.observe");
  assert.equal(
    availableAuthorizations.length,
    1,
    "当前角色与模型应自动维护唯一一份主屏观察授权",
  );
  const authorization = availableAuthorizations[0];
  assert.equal(authorization.target, "screen:primary");
  assert.equal(authorization.scope, "screen");
  assert.equal(authorization.usage, "standing");
  assert.equal(authorization.allowProactive, true);
  assert.notEqual(authorization.modelAllowed, false);

  const chatBefore = await evaluate("window.debug.getChat()");
  assert.equal(chatBefore.vision?.visionReady, true);
  assert.equal(chatBefore.vision?.authorizationReady, true);
  assert.equal(chatBefore.vision?.authorizationId, authorization.id);
  assert.equal(chatBefore.vision?.targetScope, "screen");
  assert.equal(chatBefore.vision?.blockedCode, undefined);

  status = await getStatus();
  const chatContext = status.capabilities?.chatContext;
  assert.ok(chatContext, "能力页应返回模型对话上下文投影");
  assert.deepEqual(
    chatContext.sources.map((source) => source.id),
    ["profile", "history", "facts", "agent", "memory", "screen", "proactive-screen"],
    "主进程上下文投影应保留 7 个来源，其中主动来源归入主动性卡",
  );
  assert.equal(chatContext.excluded.length, 5, "上下文投影应明确列出 5 类排除项");
  const screenSource = chatContext.sources.find((source) => source.id === "screen");
  assert.ok(screenSource, "能力页上下文投影应包含屏幕来源");
  assert.equal(screenSource.state, "ready", "已授权时屏幕来源应显示可用");

  await evaluate(`document.querySelector('[data-primary-nav="capabilities"]')?.click()`);
  await waitFor(`document.querySelector(".view-capabilities:not([hidden])")`);
  await waitFor(
    `document.querySelector('#cap-context-screen')?.dataset.state === "ready"`,
    20_000,
  );
  const renderedContext = await evaluate(`(() => {
    const card = document.getElementById("cap-chat-context");
    const tabs = document.querySelector(".view-capabilities .capability-tabs");
    return {
      state: card?.dataset.state,
      sources: document.querySelectorAll("#cap-context-sources [data-source-id]").length,
      excluded: document.querySelectorAll("#cap-context-excluded [data-exclusion-id]").length,
      excludedOpen: document.querySelector(".capability-boundary-details")?.open,
      proactiveRow: document.getElementById("cap-context-proactive-screen"),
      screenState: document.getElementById("cap-context-screen")?.dataset.state,
      hasAction: !document.getElementById("cap-context-next")?.hidden,
      tabsVisible: Boolean(tabs && tabs.offsetParent !== null),
      tabs: [...(tabs?.querySelectorAll(".segmented-option") ?? [])].map((el) => el.textContent.trim()),
      readiness: document.getElementById("cap-readiness-steps")?.textContent ?? "",
      meta: document.getElementById("cap-context-meta")?.textContent ?? "",
    };
  })()`);
  assert.notEqual(renderedContext.state, "unavailable");
  assert.equal(renderedContext.sources, 6, "能力页对话来源只展示 Lumi 对话实际可用的 6 项");
  assert.equal(renderedContext.excluded, 5);
  assert.equal(renderedContext.excludedOpen, false, "排除项应默认折叠");
  assert.equal(renderedContext.proactiveRow, null, "主动观察不得混入对话来源列表");
  assert.equal(renderedContext.screenState, "ready");
  assert.equal(
    renderedContext.hasAction,
    Boolean(chatContext.nextAction),
    "界面只显示投影给出的单一下一步动作",
  );
  assert.equal(renderedContext.tabsVisible, true, "顶部上下文卡不得挤掉能力分区");
  assert.deepEqual(renderedContext.tabs, ["能力清单", "MCP"]);
  for (const label of ["屏幕观察权限", "系统录屏权限", "主动陪伴权限"]) {
    assert.ok(renderedContext.readiness.includes(label), `主动性准备清单缺少 ${label}`);
  }
  assert.equal(renderedContext.meta.includes(model), true);

  const prompt =
    "请只读取本轮附带的屏幕截图。画面中央最大的英文数字编号是什么？只输出这串编号，不要解释，也不要猜测。";
  let chatResult;
  let chatMatched = false;
  const chatStartedAt = Date.now();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    chatResult = await evaluate(
      `window.debug.sendChat(${JSON.stringify({
        text:
          attempt === 0
            ? prompt
            : "再看一眼本轮附带截图，只逐字转录画面中最大的英文数字编号，不要回答其他内容。",
        includeScreen: true,
        authorizationId: authorization.id,
        expectedRoleStamp: status.roleStamp,
      })})`,
      CHAT_TIMEOUT_MS,
    );
    assert.equal(
      chatResult.ok,
      true,
      `真实对话看图失败：${withoutSensitiveText(chatResult.message || chatResult.code || "未知原因")}`,
    );
    assert.equal(chatResult.includedScreen, true, "对话应实际附带授权屏幕画面");
    assert.equal(chatResult.screenScope, "screen", "对话回执应保留整屏范围");
    assert.ok(
      Number.isFinite(chatResult.screenObservedAt) &&
        chatResult.screenObservedAt >= chatStartedAt - 1000 &&
        chatResult.screenObservedAt <= Date.now(),
      "对话回执应保留本次画面的取得时间",
    );
    assert.ok(chatResult.reply?.text, "对话应返回模型文本");
    if (tokenMatches(chatResult.reply.text, token)) {
      chatMatched = true;
      break;
    }
  }
  assert.equal(
    chatMatched,
    true,
    "Magpie 对话回复未命中受控画面标识（未从日志打印原始画面或回复）",
  );

  const afterChat = await getStatus();
  const chatObserved = (afterChat.lifecycle?.events ?? []).some(
    (event) =>
      event.at >= chatStartedAt &&
      event.stage === "observe" &&
      event.status === "success" &&
      event.actionId === "window.observe",
  );
  assert.equal(chatObserved, true, "对话看图链路应留下屏幕观察成功事件");
  console.log("[verify-magpie-screen] Lumi 对话 → 授权截图 → Magpie：通过");

  status = await evaluate("window.debug.setProactive(true)");
  status = await evaluate(
    `window.debug.setProactivePaused(false, ${JSON.stringify(status.roleStamp)})`,
  );
  const armed = await evaluate("window.debug.setProactiveInterval(1)");
  const armedAt = Date.now();
  assert.equal(armed.proactive?.enabled, true);
  assert.equal(armed.proactive?.intervalMin, 1);
  console.log("[verify-magpie-screen] 已启动 1 分钟真实定时主动观察，等待 Magpie 完成两轮判断…");

  let last;
  let lastStatus;
  let bubbleSeen;
  let sawObservation = false;
  let timedOpportunityAt;
  const deadline = Date.now() + proactiveWaitMs;
  let nextProgressAt = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const current = await getStatus();
    lastStatus = current;
    const events = current.lifecycle?.events ?? [];
    const timedOpportunity = events.find(
      (event) =>
        event.at >= armedAt &&
        event.title === "发现主动机会" &&
        String(event.detail ?? "").startsWith("定时观察"),
    );
    if (timedOpportunity && timedOpportunityAt === undefined) {
      timedOpportunityAt = timedOpportunity.at;
    }
    if (
      timedOpportunityAt !== undefined &&
      events.some(
        (event) =>
          event.at >= timedOpportunityAt &&
          event.stage === "observe" &&
          event.status === "success" &&
          event.title === "观察到窗口画面",
      )
    ) {
      sawObservation = true;
    }
    const candidate = current.proactive?.last;
    if (
      candidate &&
      timedOpportunityAt !== undefined &&
      candidate.at >= timedOpportunityAt
    ) {
      last = candidate;
      if (current.bubble && Date.now() >= armedAt + 55_000) {
        bubbleSeen = {
          title: String(current.bubble.title ?? ""),
          detail: String(current.bubble.detail ?? ""),
          tone: current.bubble.tone,
        };
      }
      break;
    }
    if (Date.now() >= nextProgressAt) {
      nextProgressAt += 20_000;
      console.log("[verify-magpie-screen] 主动观察仍在等待定时器触发…");
    }
    await wait(400);
  }

  assert.ok(last, "等待期内主动链路应完成并写入最近一次结果");
  assert.ok(timedOpportunityAt, "主动观察应由 1 分钟定时机会触发，而不是仅由回到桌面事件触发");
  const lastDiagnostics = () =>
    JSON.stringify({
      last: lastStatus?.proactive?.last
        ? {
            ok: lastStatus.proactive.last.ok,
            reason: lastStatus.proactive.last.reason,
            actionId: lastStatus.proactive.last.actionId,
            hasSummary: Boolean(lastStatus.proactive.last.summary),
            afterArmMs: lastStatus.proactive.last.at - armedAt,
          }
        : null,
      events: (lastStatus?.lifecycle?.events ?? [])
        .filter((event) => event.at >= armedAt)
        .map((event) => ({
          afterArmMs: event.at - armedAt,
          stage: event.stage,
          status: event.status,
          title: event.title,
          actionId: event.actionId,
          reason: event.reason,
        })),
    });
  assert.equal(
    last.ok,
    true,
    `主动观察未成功：${withoutSensitiveText(last.reason || "未知原因")} · ${lastDiagnostics()}`,
  );
  assert.equal(last.actionId, "bubble.say", "主动观察后应通过表现层气泡回复");
  assert.equal(
    sawObservation,
    true,
    `主动链路应真实完成一次授权观察 · ${lastDiagnostics()}`,
  );
  if (typeof last.summary !== "string" || !last.summary.trim()) {
    throw new Error(`主动结果缺少模型生成的画面摘要 · ${lastDiagnostics()}`);
  }
  assert.equal(
    tokenMatches(last.summary, token),
    true,
    "主动观察摘要未命中受控画面标识（未打印摘要正文）",
  );

  if (!bubbleSeen) {
    const bubbleDeadline = Date.now() + 2500;
    while (Date.now() < bubbleDeadline) {
      const current = await getStatus();
      if (current.bubble) {
        bubbleSeen = {
          title: String(current.bubble.title ?? ""),
          detail: String(current.bubble.detail ?? ""),
          tone: current.bubble.tone,
        };
        break;
      }
      await wait(100);
    }
  }
  assert.ok(bubbleSeen?.title, "主动观察完成后应通过桌宠气泡呈现");

  console.log("[verify-magpie-screen] 主动观察 → Magpie 摘要 → 桌宠气泡：通过");

  const files = await listFiles(work);
  assert.equal(
    files.some((file) => /\.(?:png|jpe?g|webp)$/i.test(file)),
    false,
    "验收过程不应把截图写入磁盘",
  );
  for (const relative of await listFiles(userData)) {
    const file = path.join(userData, relative);
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile() || info.size > 1_000_000) continue;
    const content = await readFile(file, "utf8").catch(() => "");
    assert.equal(
      content.includes(token),
      false,
      `受控画面标识不应被持久化到 ${relative}`,
    );
  }

  console.log("[verify-magpie-screen] 通过：真实对话看图、真实主动观察与气泡、无截图落盘");
} catch (error) {
  exitCode = 1;
  console.error(
    `[verify-magpie-screen] 失败：${withoutSensitiveText(error instanceof Error ? error.message : error)}`,
  );
  void appLog;
  void helperLog;
} finally {
  try {
    cdp?.close();
  } catch {
    /* 连接可能已关闭 */
  }
  await stopTree(appProcess);
  await stopTree(helper);
  await removeTestDir(work);
}

process.exit(exitCode);
