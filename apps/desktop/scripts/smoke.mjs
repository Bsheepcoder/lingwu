/**
 * 冒烟脚本：用独立 userData 起一次真窗口，导入角色包，逐态截图，然后退出。
 *
 * 这是唯一能证明"Chromium 真的解出了带 alpha 的画面"的手段——单测证明不了。
 *
 * 用法：node scripts/smoke.mjs <角色包.zip> [秒数]
 */

import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import electronPath from "electron";

const root = path.join(import.meta.dirname, "..");
const pack = process.argv[2];
const timeoutSec = Number(process.argv[3] ?? 40);

if (!pack || !/\.(zip|petpkg)$/i.test(pack)) {
  console.error("用法: node scripts/smoke.mjs <角色包.zip> [秒数]");
  process.exit(2);
}

const userData = path.join(root, ".smoke-userdata");
const shots = path.join(root, ".smoke-shots");
await mkdir(userData, { recursive: true });
await mkdir(shots, { recursive: true });

// 关键：跑的是 electron 二进制，不是 node。用 process.execPath 会崩在
// `require("electron")` 返回路径字符串这件事上。
const child = spawn(electronPath, [".", `--user-data-dir=${userData}`, pack], {
  cwd: root,
  env: { ...process.env, PET_SMOKE_OUT: shots },
  stdio: ["ignore", "pipe", "pipe"],
});

let out = "";
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (d) => {
    out += d.toString();
  });
}

const exitCode = await new Promise((resolve) => {
  const timer = setTimeout(() => {
    child.kill();
    resolve("timeout");
  }, timeoutSec * 1000);
  child.on("exit", (code) => {
    clearTimeout(timer);
    resolve(code);
  });
});

await writeFile(path.join(userData, "smoke.log"), out, "utf8");

const bad = [
  ["MEDIA_ERR", /MEDIA_ERR|media error/i],
  ["video error", /video error/i],
  ["Uncaught", /Uncaught|UnhandledPromiseRejection|TypeError/i],
  ["CSP", /Refused to/i],
  ["pack error", /PackError|不是角色包|没有任何可用动作/],
];
const hits = bad.filter(([, re]) => re.test(out)).map(([name]) => name);

let report = [];
try {
  report = JSON.parse(await readFile(path.join(shots, "report.json"), "utf8"));
} catch {
  /* 没生成就是失败 */
}

console.log(`exit=${exitCode}  日志=${out.length}B  错误=${hits.length ? hits.join(",") : "无"}`);
if (hits.length) {
  for (const line of out.split(/\r?\n/)) {
    if (bad.some(([, re]) => re.test(line))) console.log("! " + line.slice(0, 260));
  }
}

if (report.length) {
  console.log("\n状态 → 组 → 动作 → 截图字节");
  for (const r of report) {
    console.log(`  ${r.state.padEnd(9)} ${String(r.group ?? "-").padEnd(6)} ${String(r.action ?? "-").padEnd(10)} ${r.bytes}`);
  }
}

const files = await readdir(shots).catch(() => []);
const pngs = files.filter((f) => f.endsWith(".png"));
const allTransparent = report.length > 0 && report.every((r) => r.bytes < 2000);

console.log(`\n截图 ${pngs.length} 张（${shots}）`);
if (allTransparent) console.log("⚠ 每张都 < 2KB，很可能是全透明空窗");

process.exit(hits.length || !report.length || allTransparent ? 1 : 0);
