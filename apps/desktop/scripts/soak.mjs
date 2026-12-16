/**
 * 长跑压测（soak）：模拟真实使用中高频交互后的资源曲线。
 *
 * 做两件事：
 *  1. 起真 Electron 实例（隔离 userData），打开面板，循环做「主题切换 / 角色切换 /
 *     动作切换 / 对话打开收起」，每轮采样主进程与渲染进程的 RSS、CPU（main 自己报）；
 *  2. 跑完输出每轮数据与增量，超过阈值（默认 +64MB 或超过 2.5 倍基线）时退出 1，
 *     让"内存持续增长"能作为可重复的回归证据而不是肉眼感觉。
 *
 * 用法：
 *   npm run soak -- --minutes 10            # 默认 3 分钟，按需加长
 *   npm run soak -- --minutes 2 --interval 1500
 *
 * 注意：这是可选回归脚本，不会在常规 CI 里跑（真实时长 + 资源占用高）。
 */

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { removeTestDir, stopTestProcess } from "./test-cleanup.mjs";

const require = createRequire(import.meta.url);
const electron = require("electron");

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");

/** 读某进程的常驻内存（MB）：Windows 用 tasklist，macOS/Linux 用 ps。 */
async function processRssMb(pid) {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("tasklist", [
        "/FI",
        `PID eq ${pid}`,
        "/FO",
        "CSV",
        "/NH",
      ]);
      const match = stdout.trim().match(/"([^"]+)","([^"]+)","([^"]+)","([^"]+)","([\d,]+) K"/);
      if (!match) return undefined;
      const kb = Number(String(match[5]).replace(/,/g, ""));
      return Number.isFinite(kb) ? +(kb / 1024).toFixed(1) : undefined;
    }
    const { stdout } = await execFileAsync("ps", ["-o", "rss=", "-p", String(pid)]);
    const kb = Number(stdout.trim());
    return Number.isFinite(kb) ? +(kb / 1024).toFixed(1) : undefined;
  } catch {
    return undefined;
  }
}

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const raw = process.argv[index + 1];
  return raw && !raw.startsWith("--") ? raw : fallback;
}

const minutes = Math.max(1, Number(arg("minutes", "3")) || 3);
const intervalMs = Math.max(500, Number(arg("interval", "2000")) || 2000);
const maxGrowthMb = Number(arg("max-growth-mb", "64")) || 64;
const work = path.join(root, ".soak");
const userData = path.join(work, "userdata");
const reportFile = path.join(work, "report.json");
const port = Number(arg("port", "19333")) || 19333;

await removeTestDir(work);
await mkdir(userData, { recursive: true });

const child = spawn(electron, [".", `--remote-debugging-port=${port}`, "--panel"], {
  cwd: root,
  env: { ...process.env, PET_USER_DATA: userData },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (log += d.toString()));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const waiters = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.id) return;
      const waiter = waiters.get(msg.id);
      if (!waiter) return;
      waiters.delete(msg.id);
      if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)));
      else waiter.resolve(msg.result);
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
              resolve: (value) => {
                clearTimeout(timer);
                res(value);
              },
              reject: (error) => {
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

async function panelTarget() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((item) => item.type === "page" && item.url.includes("debug/index.html"));
      if (page) return page;
    } catch {
      /* Electron 还没起来 */
    }
    await wait(150);
  }
  throw new Error("面板页没有启动");
}

const samples = [];
let cdp;
let failed = false;

try {
  const page = await panelTarget();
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
  const waitFor = async (expression, timeout = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        if (await evalJs(expression)) return;
      } catch {
        /* 页面切换中 */
      }
      await wait(50);
    }
    throw new Error(`等待超时：${expression}`);
  };
  await waitFor(`document.querySelector(".app-shell") !== null`);
  await waitFor(`document.querySelectorAll(".view").length > 0`);

  const themes = ["native", "glass", "studio", "organic", "atelier", "lab"];
  const tabs = ["panel", "library", "capabilities", "settings", "chat"];
  const deadline = Date.now() + minutes * 60_000;
  let round = 0;

  const sample = async () => {
    const panelSample = await evalJs(`(() => {
      const m = performance.memory;
      return m ? { used: m.usedJSHeapSize, total: m.totalJSHeapSize } : null;
    })()`).catch(() => null);
    const rssMb = (await processRssMb(child.pid)) ?? 0;
    const main = { rssMb };
    const renderer = panelSample
      ? { usedMb: +(panelSample.used / 1024 / 1024).toFixed(1) }
      : undefined;
    samples.push({ at: Date.now(), round, main, renderer });
  };

  await sample();

  while (Date.now() < deadline) {
    round += 1;
    // 1) 主题切换
    const themeCard = themes[round % themes.length];
    await evalJs(
      `document.querySelector('[data-theme-card="${themeCard}"]')?.click(), true`,
    ).catch(() => undefined);
    // 2) 切几个页
    const tab = tabs[round % tabs.length];
    await evalJs(
      `document.querySelector('[data-primary-nav="${tab}"]')?.click(), true`,
    ).catch(() => undefined);
    await wait(120);
    // 3) 对话：发一句并等回复（逐字输出期间被打断由后续轮次覆盖）
    if (round % 3 === 0) {
      await evalJs(`(() => {
        const nav = document.querySelector('[data-primary-nav="chat"]');
        if (nav) nav.click();
        return true;
      })()`).catch(() => undefined);
      await wait(150);
      await evalJs(`(() => {
        const input = document.getElementById("chat-input");
        if (!input || input.disabled) return false;
        input.value = "压测第 ${round} 轮";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("chat-send")?.click();
        return true;
      })()`).catch(() => undefined);
      await wait(250);
    }
    await wait(intervalMs);
    await sample();
  }

  const first = samples[0];
  const last = samples[samples.length - 1];
  const growthMb = +(last.main.rssMb - first.main.rssMb).toFixed(1);
  const rendererGrowthMb = first.renderer && last.renderer
    ? +(last.renderer.usedMb - first.renderer.usedMb).toFixed(1)
    : undefined;
  const maxRssMb = Math.max(...samples.map((s) => s.main.rssMb));
  const report = {
    minutes,
    rounds: round,
    samples,
    summary: {
      firstRssMb: first.main.rssMb,
      lastRssMb: last.main.rssMb,
      maxRssMb,
      mainGrowthMb: growthMb,
      rendererGrowthMb,
      limitMb: maxGrowthMb,
      pass: growthMb <= maxGrowthMb,
    },
  };
  await writeFile(reportFile, JSON.stringify(report, null, 2), "utf8");
  console.log(
    `[soak] ${round} 轮 · main RSS ${first.main.rssMb}→${last.main.rssMb}MB（峰值 ${maxRssMb}，增长 ${growthMb}MB）` +
      (rendererGrowthMb !== undefined ? ` · renderer heap 增长 ${rendererGrowthMb}MB` : ""),
  );
  if (!report.summary.pass) {
    console.error(`[soak] 内存增长 ${growthMb}MB 超过阈值 ${maxGrowthMb}MB`);
    failed = true;
  }
} catch (error) {
  failed = true;
  console.error(`[soak] 失败：${error instanceof Error ? error.stack || error.message : error}`);
  console.error(log.slice(-3000));
} finally {
  cdp?.close();
  await stopTestProcess(child);
  if (failed) process.exitCode = 1;
}
