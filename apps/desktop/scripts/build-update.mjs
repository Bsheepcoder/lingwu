/**
 * 打一个本地热更新包。
 *
 * 用法：
 *   npm run update:pack -- --version 0.1.1
 *   npm run update:pack -- --version 0.1.1 --notes notes/0.1.1.md
 *   npm run update:pack -- --version 0.1.1 --characters resources/characters/dafiyu
 *   npm run update:pack -- --version 0.1.1 --dest "/path/to/userData/updates"
 *
 * 三条约定：
 *  1. **requiresRestart 由包内容决定**，不由人手填。即使这样，应用侧也只当提示，
 *     真正的判定看解压后的目录。
 *  2. **可复现**：固定 mtime、排序条目，同样的输入两次打包得到同样的字节（和 sha256）。
 *  3. **不猜 userData 路径**。默认输出到 apps/desktop/updates-out/，
 *     打包态与开发态的 userData 不同，猜错一次就白折腾；要投递就从面板上抄路径。
 *
 * 脚本只收 `src/renderer`（里面已经有构建好的 debug.js / pet.js）与可选的
 * `characters/<名字>`，不会把主进程打进去——那种包在当前版本里必须拒绝。
 */

import { createHash } from "node:crypto";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { zipSync } from "fflate";

import { verifyUpdateArtifact } from "./verify-update-artifact.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");

const ALLOW = /\.(html|css|js|json|woff2|woff|png|jpe?g|webp|svg|gif|webm|mp4)$/i;

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
}

async function collect(dir, prefix, out) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      await collect(abs, `${prefix}${e.name}/`, out);
      continue;
    }
    if (!e.isFile() || !ALLOW.test(e.name)) continue;
    out[`${prefix}${e.name}`] = new Uint8Array(await readFile(abs));
  }
}

function fail(msg) {
  console.error(`[update:pack] ${msg}`);
  process.exit(1);
}

const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const version = String(arg("version") ?? "").trim();
if (!version) fail("缺少 --version，例如 --version 0.1.1");

if (version === pkg.version) {
  console.warn(`[update:pack] 版本与 package.json 相同（${version}）；升一版再发，否则应用会判定为“无更新”`);
}

const rendererDir = path.join(root, "src", "renderer");
for (const required of ["debug/index.html", "debug/debug.js", "pet/index.html", "pet/pet.js"]) {
  if (!existsSync(path.join(rendererDir, required))) {
    fail(`缺 ${required}。先跑 npm run build（渲染层要 esbuild 打包成 IIFE）`);
  }
}

const files = {};
await collect(rendererDir, "renderer/", files);

const charactersArg = arg("characters");
if (typeof charactersArg === "string") {
  const dir = path.resolve(charactersArg);
  if (!existsSync(dir)) fail(`找不到角色目录 ${dir}`);
  await collect(dir, `characters/${path.basename(dir)}/`, files);
}

const notesArg = arg("notes");
let notes = [];
if (typeof notesArg === "string" && notesArg.trim()) {
  const asFile = path.resolve(notesArg);
  // 传文件就读文件，传一句话就当一条说明——两种用法都很自然
  const text = existsSync(asFile)
    ? (await readFile(asFile, "utf8")).trim()
    : notesArg.trim();
  notes = text.split(/\r?\n/).map((l) => l.replace(/^[-*]\s*/, "").trim()).filter(Boolean);
}

// 可复现：固定 mtime + 按名字排序（fflate 按对象键序写入）
const sorted = {};
for (const key of Object.keys(files).sort()) sorted[key] = files[key];

// zip 的时间戳下限是 1980；用一个固定日期，保证两次打包字节一致
const zip = Buffer.from(zipSync(sorted, { level: 6, mtime: new Date("2020-01-01T00:00:00Z") }));
const zipName = `update-${version}.zip`;
const destArg = arg("dest");
const outDir = typeof destArg === "string" ? path.resolve(destArg) : path.join(root, "updates-out");
await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, zipName), zip);

const manifest = {
  version,
  releasedAt: new Date().toISOString().slice(0, 10),
  notes,
  files: zipName,
  // 内容判定：渲染层包永远不需要重启；脚本不产生 main/preload，所以这里恒为 false
  requiresRestart: Object.keys(sorted).some((k) => k.startsWith("main/") || k.startsWith("preload/")),
  sha256: createHash("sha256").update(zip).digest("hex"),
};
await writeFile(path.join(outDir, "update.json"), JSON.stringify(manifest, null, 2), "utf8");

// ── 自检：把产出的 zip 解回来，当外人验一遍 ──────────────
//
// 前面那段只查了**输入目录**；产物是否真的完整是另一件事：
// 写盘失败、zipSync 静默丢条目、清单写错名字，输入都看不出来。
const problems = await verifyUpdateArtifact({ outDir, version, zipName, expected: sorted });

if (problems.length) {
  console.error("[update:pack] 自检未通过：");
  for (const p of problems) console.error(`  × ${p}`);
  process.exit(1);
}

const kb = (zip.byteLength / 1024).toFixed(1);
console.log(`[update:pack] ${zipName}  ${kb} KB  ${Object.keys(sorted).length} 个文件`);
console.log(`[update:pack] 自检通过：解得出全部条目、sha256 对得上、无主进程文件`);
console.log(`[update:pack] 清单 → ${path.join(outDir, "update.json")}`);
console.log(`[update:pack] 投递：把这两个文件一起复制到 面板 → 设置 → 更新目录`);
