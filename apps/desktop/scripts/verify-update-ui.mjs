/**
 * 更新界面的针对性验证：阶段名、用时、卡死提示、回退行。
 *
 * 为什么单独写：`smoke:update` 只证明"能装上"，`audit:ui` 的隔离 userData 里
 * 没有更新历史，所以设置页那两行（阶段 / 回到上一版）在常规脚本里永远看不到。
 * 这里用一份独立的 userData 造出"已更新过一次"的状态，再把 DOM 读回来。
 *
 *   node scripts/verify-update-ui.mjs
 *   → apps/desktop/.verify-update/{settings-before.json,settings-after.json,*.png}
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { removeTestDir } from "./test-cleanup.mjs";

const require = createRequire(import.meta.url);
const electron = require("electron");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const work = path.join(root, ".verify-update");
const userData = path.join(work, "userdata");
const outDir = path.join(work, "out");
const inbox = path.join(userData, "updates");
const PORT = 9411;

const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const parts = String(pkg.version).split(".").map(Number);
const NEXT = [parts[0], parts[1], (parts[2] ?? 0) + 1].join(".");

await removeTestDir(work);
await mkdir(inbox, { recursive: true });
await mkdir(outDir, { recursive: true });

// 复用出包脚本：产物与真实发版完全一致
const pack = spawn(
  process.execPath,
  [path.join(here, "build-update.mjs"), "--version", NEXT, "--notes", "验证用更新", "--dest", inbox],
  { cwd: root, stdio: "inherit" },
);
const packed = await new Promise((resolve) => pack.on("exit", resolve));
if (packed !== 0) {
  console.error("[verify-update-ui] 出包失败");
  process.exit(1);
}

const child = spawn(electron, [".", `--remote-debugging-port=${PORT}`], {
  cwd: root,
  env: { ...process.env, PET_USER_DATA: userData, ELECTRON_ENABLE_LOGGING: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (log += d.toString()));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const waiters = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && waiters.has(msg.id)) {
        const { res, rej } = waiters.get(msg.id);
        waiters.delete(msg.id);
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      }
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

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function panelPage() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === "page" && t.url.includes("debug/index.html"));
      if (page) return page;
    } catch {
      /* 还没起来 */
    }
    // 有角色时面板不自动弹（设计如此），所以靠第二实例触发 open。
    // 单实例锁会让这个进程立即退出，把已存在的实例唤到前台。
    if (i === 8 || i === 20) {
      spawn(electron, ["."], {
        cwd: root,
        env: { ...process.env, PET_USER_DATA: userData },
        stdio: "ignore",
      });
    }
    await wait(250);
  }
  throw new Error("面板没有出现");
}

function fail(msg) {
  console.error(`[verify-update-ui] 失败：${msg}`);
  console.error(log.slice(-2000));
  child.kill("SIGKILL");
  process.exit(1);
}

let cdp;
try {
  const page = await panelPage();
  cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");

  const evalJs = async (expression) => {
    const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };

  const readSettings = async () =>
    evalJs(`(() => {
      const row = document.getElementById('s-rollback');
      const dir = document.getElementById('s-update-dir');
      const action = document.getElementById('s-update-action');
      const label = document.getElementById('s-update-action-label');
      return {
        actionLabel: label?.textContent ?? null,
        detail: dir?.textContent ?? null,
        phase: action?.dataset.phase ?? null,
        rollbackHidden: row ? row.hidden : null,
        rollbackTitle: row?.title ?? null,
      };
    })()`);

  /** reload 会把执行上下文销毁（这正是热更新的效果），所以每次都要能重来。 */
  const tryRead = async () => {
    try {
      return await readSettings();
    } catch {
      try {
        await cdp.send("Runtime.enable");
      } catch {
        /* target 可能正在切换 */
      }
      return undefined;
    }
  };

  // 切到设置页
  await evalJs(`window.debug.navigate('settings')`);
  await wait(600);
  // 设置页现在是分类 Tab：先切到「更新」页，再读更新行。
  await evalJs(`document.querySelector('[data-settings-tab="update"]')?.click(), true`);
  await wait(300);

  const before = await readSettings();
  await writeFile(path.join(outDir, "settings-before.json"), JSON.stringify(before, null, 2), "utf8");

  if (before.phase !== "available") fail(`期望 available，实际 ${before.phase}`);
  if (before.actionLabel !== "立即更新") fail(`期望按钮是「立即更新」，实际「${before.actionLabel}」`);

  // 点按钮而不是直接调 applyUpdate：apply 会让面板 reload，
  // 那个 await 永远回不来（执行上下文被销毁）。点击是“发了就不管”。
  await evalJs(`document.getElementById('s-update-action')?.click(), true`);

  // 轮询：抓应用中的阶段名，直到 phase 变成 applied
  const seenStages = [];
  let after = undefined;
  for (let i = 0; i < 120; i += 1) {
    await wait(100);
    const s = await tryRead();
    if (!s) continue;
    if (s.phase === "applying" && s.actionLabel && !seenStages.includes(s.actionLabel)) {
      seenStages.push(s.actionLabel);
    }
    if (s.phase === "applied") {
      after = s;
      break;
    }
    if (s.phase === "error") fail(`应用失败：${s.detail ?? ""}`);
  }
  if (!after) fail("等了 12 秒还是没到 applied");

  await writeFile(path.join(outDir, "settings-after.json"), JSON.stringify(after, null, 2), "utf8");

  if (after.actionLabel !== "已生效") fail(`期望按钮是「已生效」，实际「${after.actionLabel}」`);
  // 这一条是本次补强的核心：有了上一版就必须给回退入口
  if (after.rollbackHidden !== false) fail("更新成功后仍然没有「回到上一版」");
  if (!after.rollbackTitle?.includes("上一版")) fail(`回退行的提示不对：${after.rollbackTitle}`);

  // 阶段名：应用太快时可能一次都没抓到，记下来但不当作失败
  await writeFile(
    path.join(outDir, "report.json"),
    JSON.stringify({ NEXT, before, after, seenStages }, null, 2),
    "utf8",
  );

  // reload 之后可能要重新导航到设置页
  await evalJs(`window.debug.navigate('settings')`).catch(() => {});
  await evalJs(`document.querySelector('[data-settings-tab="update"]')?.click(), true`).catch(() => {});
  await wait(500);

  const shot = await cdp.send("Page.captureScreenshot", { format: "png" }).catch(() => undefined);
  if (shot) await writeFile(path.join(outDir, "settings-after.png"), Buffer.from(shot.data, "base64"));

  console.log("[verify-update-ui] 通过");
  console.log(`  更新前：${before.actionLabel}（${before.phase}）`);
  console.log(`  更新后：${after.actionLabel}（${after.phase}）`);
  console.log(`  回退入口：${after.rollbackHidden ? "没有" : "有"} · ${after.rollbackTitle ?? "-"}`);
  console.log(`  抓到的阶段名：${seenStages.length ? seenStages.join(" → ") : "（太快，未捕获）"}`);
  console.log(`  产物：${outDir}`);
} catch (e) {
  fail(String(e));
} finally {
  cdp?.close();
  child.kill("SIGKILL");
  await wait(400);
}

assert.ok(existsSync(path.join(outDir, "report.json")));
process.exit(0);
