/**
 * 渲染层打包。
 *
 * 为什么单独用 esbuild：渲染层跑在 file:// 下，`<script type="module">` 会被 CORS 挡掉，
 * 所以必须打成 IIFE。tsc 只负责主进程/preload 的 CommonJS 与类型检查。
 */

import { build, context } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const watch = process.argv.includes("--watch");

const ENTRIES = [
  { in: path.join(root, "src/renderer/pet/pet.ts"), out: path.join(root, "src/renderer/pet/pet.js") },
  { in: path.join(root, "src/renderer/debug/debug.ts"), out: path.join(root, "src/renderer/debug/debug.js") },
];

/** @type {import('esbuild').BuildOptions} */
const base = {
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome120"],
  sourcemap: false,
  minify: false,
  logLevel: "warning",
};

if (watch) {
  for (const e of ENTRIES) {
    const ctx = await context({ ...base, entryPoints: [e.in], outfile: e.out });
    await ctx.watch();
  }
  console.log("[renderer] watching");
} else {
  await Promise.all(ENTRIES.map((e) => build({ ...base, entryPoints: [e.in], outfile: e.out })));
  console.log(`[renderer] built ${ENTRIES.length} entries`);
}
