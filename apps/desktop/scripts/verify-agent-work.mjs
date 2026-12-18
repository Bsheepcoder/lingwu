/**
 * Agent 推荐与委托记录的真实 Electron 验收。
 *
 * 使用隔离 PET_USER_DATA 启动真实主进程、preload 与面板，通过 CDP 调用真实 IPC，
 * 验证目录、推荐、手动复制与委托记录在重启和切换角色时的隔离。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  beginRunSubmission,
  confirmTaskPlan,
  createWorkBudget,
  createWorkTask,
  markRunUnknown,
  recordRunReceipt,
  saveTaskPlan,
} from "@desktop-pet/core";
import { TaskLedgerStore, workLedgerPath } from "../dist/main/work/task-ledger-store.js";
import { removeTestDir, stopTestProcess } from "./test-cleanup.mjs";

const require = createRequire(import.meta.url);
const electron = require("electron");

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.join(here, "..");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CLIPBOARD_HELPER = `
const fs = require("node:fs");
const { app, clipboard, ClipboardItem } = require("electron");
const [mode, file] = process.argv.slice(2);
app.whenReady().then(async () => {
  app.setActivationPolicy?.("accessory");
  if (mode === "snapshot") {
    const items = await clipboard.read();
    const serializedItems = [];
    for (const item of items) {
      const entry = {};
      for (const type of item.types) {
        const value = await item.getType(type);
        if (value && typeof value === "object" && typeof value.arrayBuffer === "function") {
          entry[type] = {
            kind: "blob",
            data: Buffer.from(await value.arrayBuffer()).toString("base64"),
          };
        } else if (value && typeof value === "object") {
          entry[type] = { kind: "json", data: value };
        } else {
          entry[type] = { kind: "string", data: String(value) };
        }
      }
      serializedItems.push(entry);
    }
    const snapshot = {
      text: await clipboard.readText(),
      items: serializedItems,
    };
    fs.writeFileSync(file, JSON.stringify(snapshot), "utf8");
  } else if (mode === "read") {
    fs.writeFileSync(file, JSON.stringify({ text: await clipboard.readText() }), "utf8");
  } else if (mode === "restore") {
    const snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
    clipboard.clear();
    const items = [];
    for (const entry of snapshot.items ?? []) {
      const data = {};
      for (const [type, value] of Object.entries(entry)) {
        if (value.kind === "blob") {
          data[type] = new Blob([Buffer.from(value.data, "base64")], { type });
        } else if (value.kind === "json") {
          data[type] = value.data;
        } else {
          data[type] = value.data;
        }
      }
      items.push(new ClipboardItem(data));
    }
    if (items.length > 0) await clipboard.write(items);
    else if (snapshot.text) await clipboard.writeText(snapshot.text);
  } else {
    throw new Error("未知剪贴板动作");
  }
  app.exit(0);
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
`;

function cleanElectronEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of ["PET_UI_AUDIT", "PET_SMOKE_OUT", "PET_UPDATE_SMOKE", "PET_CHAT_PORT"]) {
    delete env[key];
  }
  return env;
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

function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? appRoot,
      env: options.env ?? cleanElectronEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`进程超时：${command} ${args.join(" ")}`));
    }, options.timeoutMs ?? 15_000);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`进程退出 ${code ?? signal}：${stderr || stdout}`));
    });
  });
}

async function clipboardHelper(work, helperFile, mode, payloadFile) {
  await runProcess(electron, [helperFile, mode, payloadFile], {
    timeoutMs: 15_000,
  }).catch((error) => {
    throw new Error(`剪贴板辅助进程失败：${error.message}`);
  });
  if (mode === "restore") return undefined;
  return JSON.parse(await readFile(payloadFile, "utf8"));
}

function connectCdp(wsUrl) {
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
      for (const waiter of waiters.values()) {
        waiter.reject(new Error("CDP 连接已关闭"));
      }
      waiters.clear();
    };
    ws.onerror = reject;
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          const id = ++nextId;
          return new Promise((resolveRequest, rejectRequest) => {
            const timer = setTimeout(() => {
              waiters.delete(id);
              rejectRequest(new Error(`CDP 超时：${method}`));
            }, 20_000);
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
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const panel = targets.find(
          (target) => target.type === "page" && target.url.includes("debug/index.html"),
        );
        if (panel) return panel;
      } catch {
        /* 应用尚在启动 */
      }
      if (attempt === 16 || attempt === 36) {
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
    throw new Error("面板页没有启动");
  } finally {
    await Promise.all(secondInstances.map((instance) => stopTestProcess(instance, 1000)));
  }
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

async function readOptional(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function snapshotAgentSideEffects(userData) {
  const settingsRaw = await readOptional(path.join(userData, "settings.json"));
  const settings = settingsRaw ? JSON.parse(settingsRaw) : {};
  const pluginFiles = await listFiles(path.join(userData, "agent-plugins"));
  const pluginStore = {};
  for (const relative of pluginFiles) {
    pluginStore[relative] = await readOptional(path.join(userData, "agent-plugins", relative));
  }
  const workLikeFiles = (await listFiles(userData)).filter((relative) =>
    /(?:^|\/)(?:tasks?|work|drafts?|ledgers?|runs?)(?:\/|\.|$)/i.test(relative),
  );
  return {
    agents: settings.agents,
    settingsRaw,
    pluginStore,
    workLikeFiles,
  };
}

function agentProjection(status) {
  const agents = status.agents;
  return {
    enabled: agents?.enabled,
    linkedAdapterId: agents?.linkedAdapterId ?? null,
    adapters: (agents?.adapters ?? []).map((adapter) => ({
      id: adapter.id,
      enabled: adapter.enabled,
      running: adapter.running,
      available: adapter.available,
    })),
    plugins: (agents?.plugins ?? []).map((plugin) => ({
      id: plugin.id,
      installed: plugin.installed,
      linked: plugin.linked,
      connected: plugin.connected,
      running: plugin.running,
    })),
  };
}

async function stopApp(child) {
  if (!child) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* 进程可能已经退出 */
    }
    await wait(800);
  }
  await stopTestProcess(child, 3000);
}

async function seedWorkHistory(userData, role) {
  const now = Date.now() - 10_000;
  const target = { executorId: "history-fixture", connectionId: "history-local", connectionEpoch: 1 };
  const fixtures = [
    { key: "charge", title: "角色素材校验", updatedAt: now + 1, chargePending: true },
    { key: "result", title: "本机项目索引", updatedAt: now + 2, chargePending: false },
  ];
  const store = new TaskLedgerStore(workLedgerPath(userData));
  const saved = await store.transact((initial) => {
    let doc = initial;
    const record = (result) => {
      assert.equal(result.ok, true, result.message);
      doc = result.doc;
      return result.value;
    };
    const budget = record(createWorkBudget(doc, {
      id: "history-budget",
      ownerKey: "history-account",
      ownerRoleId: role.roleId,
      executorId: target.executorId,
      connectionId: target.connectionId,
      cap: { amount: 100, currency: "CNY", unit: "fen" },
    }));
    for (const { key, title, updatedAt, chargePending } of fixtures) {
      const task = record(createWorkTask(doc, { id: "task-" + key, ownerRoleId: role.roleId, title, now }));
      const plan = record(saveTaskPlan(doc, {
        id: "plan-" + key,
        revision: 1,
        taskId: task.id,
        ownerRoleId: role.roleId,
        preparedFrom: role,
        target,
        objective: "仅供隔离验收的任务正文",
        parameters: { input: "仅供隔离验收的参数" },
        dataScopes: ["workspace"],
        allowedOperations: ["read"],
        budget: chargePending
          ? { kind: "hard", budgetId: budget.id, maxCost: budget.cap }
          : { kind: "unbounded" },
        now,
      }));
      const { run } = record(confirmTaskPlan(doc, {
        planId: plan.id,
        revision: plan.revision,
        expectedDigest: plan.digest,
        confirmedBy: role,
        runId: "run-" + key,
        ...(chargePending ? { reservationId: "history-reservation" } : {}),
        now,
      }));
      record(beginRunSubmission(doc, { runId: run.id, connectionEpoch: target.connectionEpoch, role, now }));
      if (chargePending) {
        record(recordRunReceipt(doc, {
          ...target,
          runId: run.id,
          idempotencyKey: run.idempotencyKey,
          externalRunId: "history-external-id",
          receiptId: "history-receipt",
          status: "succeeded",
          source: "query",
          charge: { kind: "unknown" },
          receivedAt: updatedAt,
          resultRef: "仅供隔离验收的结果正文",
        }));
      } else {
        record(markRunUnknown(doc, { runId: run.id, reason: "等待执行器核对", now: updatedAt }));
      }
    }
    return { ok: true, doc, value: undefined, changed: true };
  });
  assert.equal(saved.ok, true, saved.message);
  return fixtures.reverse().map(({ title, updatedAt, chargePending }) => ({
    title,
    updatedAt,
    status: chargePending ? "succeeded" : "unknown",
    reconcileRequired: !chargePending,
    ...(chargePending ? { chargeStatus: "pending" } : {}),
  }));
}

const work = await mkdtemp(path.join(os.tmpdir(), "lingwu-agent-work-"));
const userData = path.join(work, "userdata");
const helperFile = path.join(work, "clipboard-helper.cjs");
const clipboardBeforeFile = path.join(work, "clipboard-before.json");
const clipboardAfterFile = path.join(work, "clipboard-after.json");
await mkdir(userData, { recursive: true });
await writeFile(helperFile, CLIPBOARD_HELPER, "utf8");

let clipboardBefore;
let child;
let cdp;
let appLog = "";
let exitCode = 0;

async function startApp() {
  const port = await freePort();
  child = spawn(
    electron,
    [".", "--panel", `--remote-debugging-port=${port}`, "--disable-gpu"],
    {
      cwd: appRoot,
      env: cleanElectronEnv({
        PET_USER_DATA: userData,
        PET_PERCEPTION: "0",
        ELECTRON_ENABLE_LOGGING: "1",
      }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => (appLog += chunk.toString()));
  }

  const page = await panelTarget(port, userData);
  cdp = await connectCdp(page.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");
}

try {
  clipboardBefore = await clipboardHelper(work, helperFile, "snapshot", clipboardBeforeFile);
  await startApp();

  const evaluate = async (expression) => {
    const response = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (response.exceptionDetails) {
      throw new Error(`页面脚本失败：${JSON.stringify(response.exceptionDetails)}`);
    }
    return response.result.value;
  };
  const waitFor = async (expression, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return;
      await wait(100);
    }
    throw new Error(`等待超时：${expression}`);
  };
  const selectAgentTab = (label) => waitFor(`(() => {
    const tab = [...document.querySelectorAll(".agent-page-tabs .segmented-option")]
      .find((node) => node.textContent.trim() === ${JSON.stringify(label)});
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  const readWorkHistory = (stamp) => evaluate(`window.debug.getWorkHistory(${JSON.stringify(stamp)})`);
  const ledgerFile = workLedgerPath(userData);

  await waitFor("window.__PANEL_BOOTED__ === true");
  const initial = await evaluate("window.debug.getStatus()");
  assert.ok(initial.roleStamp, "隔离实例启动后应有当前数字人");
  assert.equal(typeof initial.roleStamp.runtimeNonce, "string");

  const catalog = await evaluate("window.debug.getAgentCatalog()");
  assert.equal(catalog.items.length, 5, "目录应返回五个有来源的产品");
  for (const item of catalog.items) {
    assert.match(item.entry.source.url ?? "", /^https:\/\//);
    assert.equal(item.entry.cost.kind, "unknown");
    assert.equal(item.local.productInstalled, "unknown");
  }

  await evaluate(`window.debug.setAgentLink("codex")`);
  await waitFor(
    `window.debug.getStatus().then((s) =>
      s.agents?.enabled === true &&
      s.agents?.linkedAdapterId === "codex" &&
      s.agents?.plugins?.some((p) => p.id === "codex" && p.connected === true)
    )`,
  );
  await waitFor(
    `window.debug.getAgentCatalog().then((c) =>
      c.items.some((i) => i.entry.id === "codex" && i.local.linked && i.local.connected)
    )`,
  );
  await evaluate("window.debug.retrySaveSettings()");
  await wait(500);

  const statusBefore = await evaluate("window.debug.getStatus()");
  const effectsBefore = await snapshotAgentSideEffects(userData);
  const agentsBefore = agentProjection(statusBefore);
  const oldStamp = statusBefore.roleStamp;

  const catalogBeforeFailure = await evaluate("window.debug.getAgentCatalog()");
  const codexBeforeFailure = catalogBeforeFailure.items.find(
    (item) => item.entry.id === "codex",
  );
  assert.equal(codexBeforeFailure?.local.connectorInstalled, true);
  assert.equal(codexBeforeFailure?.local.linked, true);
  assert.equal(codexBeforeFailure?.local.connected, true);

  await wait(700);
  const invalidLink = await evaluate(`(async () => {
    try {
      await window.debug.setAgentLink("missing-agent");
      return { rejected: false, message: "" };
    } catch (error) {
      return { rejected: true, message: String(error?.message ?? error) };
    }
  })()`);
  assert.equal(invalidLink.rejected, true, "不存在的 Agent id 必须明确失败");
  assert.match(invalidLink.message, /未找到插件|不存在/);

  const catalogAfterFailure = await evaluate("window.debug.getAgentCatalog()");
  const codexAfterFailure = catalogAfterFailure.items.find(
    (item) => item.entry.id === "codex",
  );
  assert.equal(codexAfterFailure?.local.connectorInstalled, true);
  assert.equal(codexAfterFailure?.local.linked, true);
  assert.equal(codexAfterFailure?.local.connected, true);
  assert.ok(
    codexAfterFailure.local.observedAt > codexBeforeFailure.local.observedAt,
    "失效缓存后重新读取目录应刷新本机观察时间",
  );
  const statusAfterFailure = await evaluate("window.debug.getStatus()");
  const effectsAfterFailure = await snapshotAgentSideEffects(userData);
  assert.deepEqual(agentProjection(statusAfterFailure), agentsBefore);
  assert.deepEqual(effectsAfterFailure, effectsBefore);

  await evaluate("window.debug.navigate('plugins')");
  await waitFor("document.body.dataset.view === 'plugins'");
  await selectAgentTab("委托记录");
  await waitFor(`document.querySelector('[data-agent-pane="work"]:not([hidden])')?.dataset.state === "empty"`);
  assert.deepEqual(await readWorkHistory(oldStamp), {
    kind: "ready",
    roleStamp: oldStamp,
    runs: [],
    totalRuns: 0,
    globalActiveRuns: 0,
  });
  assert.match(
    await evaluate('document.getElementById("work-history-availability")?.textContent ?? ""'),
    /当前没有可用的任务执行器/,
  );
  assert.equal(await readOptional(ledgerFile), undefined, "读取空记录不应创建账本文件");

  await selectAgentTab("帮我选");
  await waitFor(
    `document.querySelector('[data-agent-pane="recommend"]')?.dataset.loaded === "true"`,
  );
  await waitFor(
    `document.querySelectorAll("#agent-catalog-list .agent-catalog-card").length === 5`,
  );
  const catalogText = await evaluate(
    `document.getElementById("agent-catalog-list")?.textContent ?? ""`,
  );
  assert.match(catalogText, /费用未知/);
  assert.match(catalogText, /https:\/\/developers\.openai\.com\/codex\//);

  const task = "排查构建错误并给出最小修复建议";
  await evaluate(`(() => {
    const setValue = (selector, value, eventName) => {
      const node = document.querySelector(selector);
      if (!node) throw new Error("缺少控件：" + selector);
      node.value = value;
      node.dispatchEvent(new Event(eventName, { bubbles: true }));
    };
    setValue("#agent-recommend-task", ${JSON.stringify(task)}, "input");
    setValue("#agent-recommend-capability", "coding", "change");
    setValue("#agent-recommend-data-scope", "unspecified", "change");
    setValue("#agent-recommend-handoff", "manual-handoff", "change");
    setValue("#agent-recommend-budget", "", "input");
    setValue("#agent-recommend-budget-unit", "次任务", "input");
    document.getElementById("agent-recommend-submit").click();
  })()`);
  await waitFor(`(() => {
    const card = document.querySelector('#agent-recommend-results .agent-recommend-card');
    return card?.dataset.candidateId === "codex";
  })()`);

  const uiResult = await evaluate(`(() => {
    const card = document.querySelector('#agent-recommend-results .agent-recommend-card');
    return {
      id: card?.dataset.candidateId ?? "",
      text: card?.textContent ?? "",
      hasCopy: Boolean(card?.querySelector('[data-agent-copy="codex"]')),
    };
  })()`);
  assert.equal(uiResult.id, "codex");
  assert.match(uiResult.text, /费用未知/);
  assert.match(uiResult.text, /已链接且已连接/);
  assert.equal(uiResult.hasCopy, true);

  const editedBrief = [
    `给 Codex 的手动交接说明（真实 Electron 验收）`,
    task,
    "仅修改必要文件；先说明计划，不自动提交。",
    "用户编辑标记：#LUMI-STAGE4-7F3A",
  ].join("\n");
  await evaluate(`(() => {
    const draft = document.querySelector('[data-agent-brief="codex"]');
    if (!draft) throw new Error("缺少任务说明编辑区");
    draft.value = ${JSON.stringify(editedBrief)};
    draft.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-agent-copy="codex"]').click();
  })()`);
  await waitFor(`(() => {
    const feedback = document.getElementById("agent-recommend-feedback");
    return !feedback?.hidden && /已复制任务说明/.test(feedback.textContent ?? "");
  })()`);

  const copied = await clipboardHelper(work, helperFile, "read", clipboardAfterFile);
  assert.equal(copied.text, editedBrief, "剪贴板应逐字保留用户编辑后的任务说明");

  const localOnly = await evaluate(`window.debug.recommendAgents({
    task: "只在本机分析日志，不外发",
    requiredCapabilities: ["coding"],
    dataScope: "local-only",
    handoff: "manual-handoff",
    expectedRoleStamp: ${JSON.stringify(oldStamp)},
  })`);
  assert.equal(localOnly.candidates.length, 0);
  assert.match(localOnly.missingRequirements.join(" "), /仅本机/);

  const budgeted = await evaluate(`window.debug.recommendAgents({
    task: "修复构建错误",
    requiredCapabilities: ["coding"],
    dataScope: "unspecified",
    handoff: "manual-handoff",
    budget: { max: 20, currency: "CNY", unit: "次任务" },
    expectedRoleStamp: ${JSON.stringify(oldStamp)},
  })`);
  assert.equal(budgeted.candidates.length, 0);
  assert.match(budgeted.missingRequirements.join(" "), /费用未知/);

  const statusAfter = await evaluate("window.debug.getStatus()");
  const effectsAfter = await snapshotAgentSideEffects(userData);
  assert.deepEqual(agentProjection(statusAfter), agentsBefore);
  assert.deepEqual(effectsAfter.agents, effectsBefore.agents);
  assert.deepEqual(effectsAfter.pluginStore, effectsBefore.pluginStore);
  assert.deepEqual(effectsAfter.workLikeFiles, effectsBefore.workLikeFiles);
  assert.equal(effectsAfter.settingsRaw, effectsBefore.settingsRaw);

  const activeRole = statusAfter.roleInstances.find((role) => role.active);
  assert.ok(activeRole, "应有当前激活角色实例");
  const createdRoleId = await evaluate(`(async () => {
    const before = await window.debug.getStatus();
    const active = before.roleInstances.find((role) => role.active);
    const after = await window.debug.createRoleInstance(active.packageId);
    return after.roleInstances.find(
      (role) => role.packageId === active.packageId && role.roleId !== active.roleId,
    )?.roleId ?? "";
  })()`);
  assert.ok(createdRoleId, "应能创建同包的新角色实例");
  const switched = await evaluate(
    `window.debug.useRoleInstance(${JSON.stringify(createdRoleId)})`,
  );
  assert.notEqual(switched.roleStamp.roleId, oldStamp.roleId);

  const staleCopy = await evaluate(`(async () => {
    try {
      await window.debug.copyAgentTaskDraft(
        ${JSON.stringify(editedBrief)},
        ${JSON.stringify(oldStamp)},
      );
      return { rejected: false, message: "" };
    } catch (error) {
      return { rejected: true, message: String(error?.message ?? error) };
    }
  })()`);
  assert.equal(staleCopy.rejected, true, "切换角色后旧 RoleStamp 不应还能复制");
  assert.match(staleCopy.message, /当前数字人或设定已切换/);

  await waitFor(`(() => {
    const task = document.getElementById("agent-recommend-task");
    const cards = document.querySelectorAll("#agent-recommend-results .agent-recommend-card");
    return task?.value === "" && cards.length === 0;
  })()`);
  assert.equal(
    await evaluate("document.getElementById('agent-recommend-task')?.value ?? ''"),
    "",
  );

  const restored = await evaluate(`window.debug.useRoleInstance(${JSON.stringify(oldStamp.roleId)})`);
  assert.equal(restored.roleStamp.roleId, oldStamp.roleId);
  cdp.close();
  cdp = undefined;
  await stopApp(child);
  child = undefined;

  const expectedRuns = await seedWorkHistory(userData, restored.roleStamp);
  const pristineLedger = await readFile(ledgerFile, "utf8");
  await startApp();
  await waitFor("window.__PANEL_BOOTED__ === true");

  const reopened = await evaluate("window.debug.getStatus()");
  assert.equal(reopened.roleStamp.roleId, restored.roleStamp.roleId);
  assert.notEqual(reopened.roleStamp.runtimeNonce, restored.roleStamp.runtimeNonce);
  assert.deepEqual(await readWorkHistory(restored.roleStamp), { kind: "role-changed" });
  assert.deepEqual(await readWorkHistory(reopened.roleStamp), {
    kind: "ready",
    roleStamp: reopened.roleStamp,
    runs: expectedRuns,
    totalRuns: 2,
    globalActiveRuns: 1,
  }, "仅返回展示字段，按更新时间从新到旧排序");

  await evaluate("window.debug.navigate('plugins')");
  await waitFor("document.body.dataset.view === 'plugins'");
  await selectAgentTab("委托记录");
  await waitFor(`document.querySelector('[data-agent-pane="work"]:not([hidden])')?.dataset.state === "ready"`);
  const rows = await evaluate(`[...document.querySelectorAll('[data-agent-pane="work"] [data-work-run]')]
    .map((row) => ({ status: row.dataset.workRun, text: row.textContent }))`);
  assert.deepEqual(rows.map((row) => row.status), expectedRuns.map((run) => run.status));
  assert.ok(rows[0].text.includes(expectedRuns[0].title));
  assert.ok(rows[1].text.includes(expectedRuns[1].title));

  const other = await evaluate(`window.debug.useRoleInstance(${JSON.stringify(createdRoleId)})`);
  assert.deepEqual(await readWorkHistory(reopened.roleStamp), { kind: "role-changed" });
  assert.deepEqual(await readWorkHistory(other.roleStamp), {
    kind: "ready",
    roleStamp: other.roleStamp,
    runs: [],
    totalRuns: 0,
    globalActiveRuns: 1,
  });
  await waitFor(`document.querySelector('[data-agent-pane="work"]:not([hidden])')?.dataset.state === "empty"`);
  assert.equal(await evaluate(`document.querySelectorAll('[data-agent-pane="work"] [data-work-run]').length`), 0);
  assert.equal(await readFile(ledgerFile, "utf8"), pristineLedger, "读取记录不应改写账本");

  console.log("[verify-agent-work] 通过目录、推荐、剪贴板、委托记录、只读账本与角色隔离");
} catch (error) {
  exitCode = 1;
  console.error(`[verify-agent-work] 失败：${error instanceof Error ? error.stack : error}`);
  if (appLog) console.error(`[verify-agent-work] Electron 日志：\n${appLog.slice(-5000)}`);
} finally {
  try {
    cdp?.close();
  } catch {
    /* 连接可能已关闭 */
  }
  await stopApp(child);
  if (clipboardBefore) {
    try {
      await clipboardHelper(work, helperFile, "restore", clipboardBeforeFile);
      const restored = await clipboardHelper(work, helperFile, "read", clipboardAfterFile);
      if (restored.text !== clipboardBefore.text) {
        console.warn("[verify-agent-work] 已尝试恢复剪贴板，但文本回读与原值不同");
      }
    } catch (error) {
      console.warn(`[verify-agent-work] 恢复剪贴板失败：${error.message}`);
    }
  }
  await removeTestDir(work);
}

process.exit(exitCode);
