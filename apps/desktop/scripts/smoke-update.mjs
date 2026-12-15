/**
 * 更新链路的端到端冒烟：真窗口 + 真包。
 *
 * 两趟：
 *  1. 好包 → 必须热更成功（进程不退出、phase 为 applied）；
 *  2. 坏包（debug.js 直接抛错）→ 必须回滚，且当前版本还是旧的。
 *
 * 第 2 趟是整个更新方案唯一的"回滚真的能用"的证据，不能省。
 *
 *   npm run smoke:update
 *   → apps/desktop/.smoke-update/{good,bad}/{report.json,panel.png}
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { unzipSync, zipSync } from "fflate";

import { removeTestDir } from "./test-cleanup.mjs";
import { APP_VERSION } from "../dist/main/update.js";

const require = createRequire(import.meta.url);
const electron = require("electron");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const work = path.join(root, ".smoke-update");
// 永远比当前版本高一格；升 APP_VERSION 后不用再手改这里。
const VERSION = APP_VERSION.split(".")
  .map((x) => Number(x) || 0)
  .map((x, i, all) => (i === all.length - 1 ? x + 1 : x))
  .join(".");

async function runElectron({ userData, outDir }) {
  const child = spawn(electron, ["."], {
    cwd: root,
    env: { ...process.env, PET_USER_DATA: userData, PET_UPDATE_SMOKE: outDir },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let log = "";
  child.stdout.on("data", (d) => (log += d.toString()));
  child.stderr.on("data", (d) => (log += d.toString()));

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`electron 超时（60s）\n${log}`));
    }, 60_000);
    child.on("exit", (c) => {
      clearTimeout(timer);
      resolve(c ?? 1);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

  if (code !== 0) throw new Error(`electron 退出码 ${code}\n${log}`);
  return log;
}

async function readReport(dir) {
  const file = path.join(dir, "report.json");
  assert.ok(existsSync(file), `没有生成报告 ${file}`);
  return JSON.parse(await readFile(file, "utf8"));
}

async function packGood(inbox) {
  await mkdir(inbox, { recursive: true });
  const r = spawnSync(
    process.execPath,
    [path.join(here, "build-update.mjs"), "--version", VERSION, "--notes", "冒烟：好包", "--dest", inbox],
    { cwd: root, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`出包失败\n${r.stdout}\n${r.stderr}`);
}

/** 把好包里的 debug.js 换成一颗炸弹：脚本一执行就抛错，哨兵永远不会出现。 */
async function packBad(inbox) {
  await mkdir(inbox, { recursive: true });
  const name = `update-${VERSION}.zip`;
  const files = unzipSync(new Uint8Array(await readFile(path.join(inbox, name))));
  files["renderer/debug/debug.js"] = new TextEncoder().encode(
    'throw new Error("smoke boom"); // 故意让渲染层起不来',
  );

  const sorted = {};
  for (const k of Object.keys(files).sort()) sorted[k] = files[k];
  const zip = Buffer.from(zipSync(sorted, { level: 6, mtime: new Date("2020-01-01T00:00:00Z") }));
  await writeFile(path.join(inbox, name), zip);

  const manifestPath = path.join(inbox, "update.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.notes = ["冒烟：坏包"];
  manifest.sha256 = createHash("sha256").update(zip).digest("hex");
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
}

async function main() {
  await removeTestDir(work);
  await mkdir(work, { recursive: true });

  const goodUser = path.join(work, "good", "userdata");
  const goodOut = path.join(work, "good");
  await mkdir(path.join(goodUser, "updates"), { recursive: true });
  await packGood(path.join(goodUser, "updates"));

  console.log("[smoke:update] 第 1 趟：好包");
  await runElectron({ userData: goodUser, outDir: goodOut });
  const good = await readReport(goodOut);

  assert.equal(good.checked.phase, "available", "好包应被认作可用更新");
  assert.equal(good.apply.ok, true, "好包应应用成功");
  assert.equal(good.apply.phase, "applied", "只换渲染层不该需要重启");
  assert.equal(good.final.phase, "applied");
  assert.equal(good.final.current, VERSION, "生效版本应是新版本");
  assert.ok(existsSync(path.join(goodOut, "panel.png")), "应截到面板");
  assert.equal(good.beforeApply?.dot, true, "有更新时按钮上要有提示点");
  assert.match(good.beforeApply?.action ?? "", /立即更新/, "有更新时唯一按钮应变成立即更新");
  assert.ok(good.settingsRow, "设置页应能探测到软件更新那一行");
  assert.ok(good.settingsRow.width > 0, "软件更新行应真的排版出来，而不是被折叠");
  assert.match(good.settingsRow.text, /更新包|文件夹/, "那一行要说明更新包放哪儿");
  assert.match(good.settingsRow.title ?? "", /updates$/, "完整投递目录要保留在 title 里");
  // 设置页是内滚的（.view-scroll），新增卡片把这一行顶出首屏是允许的；
  // 不允许的是：横向溢出、或这一行落在滚动内容之外（真被裁掉）。
  assert.equal(good.settingsRow.overflowX, false, "设置页不该横向溢出");
  assert.equal(good.settingsRow.overflowY, false, "窗口本身不该被撑出视口");
  assert.ok(
    good.settingsRow.contentBottom <= good.settingsRow.contentHeight + 1,
    `软件更新行应在滚动内容内（行底 ${good.settingsRow.contentBottom} / 内容高 ${good.settingsRow.contentHeight}）`,
  );
  assert.match(good.settingsRow.action, /已生效|更新|目录|重试/, "唯一的更新按钮应在设置页");
  assert.equal(good.settingsRow.dot, false, "应用完成后提示点应消失");

  const badUser = path.join(work, "bad", "userdata");
  const badOut = path.join(work, "bad");
  await mkdir(path.join(badUser, "updates"), { recursive: true });
  await copyFile(
    path.join(goodUser, "updates", "update.json"),
    path.join(badUser, "updates", "update.json"),
  );
  await copyFile(
    path.join(goodUser, "updates", `update-${VERSION}.zip`),
    path.join(badUser, "updates", `update-${VERSION}.zip`),
  );
  await packBad(path.join(badUser, "updates"));

  console.log("[smoke:update] 第 2 趟：坏包（应回滚）");
  await runElectron({ userData: badUser, outDir: badOut });
  const bad = await readReport(badOut);

  assert.equal(bad.checked.phase, "available", "坏包在解压阶段是合法的");
  assert.equal(bad.apply.ok, false, "坏渲染层必须被判失败");
  assert.match(bad.apply.message, /回滚/, "失败文案要说明已回滚");
  assert.equal(bad.final.phase, "error");
  assert.equal(bad.final.current, APP_VERSION, "回滚后版本必须还是旧的");
  assert.ok(existsSync(path.join(badOut, "panel.png")), "应截到面板");

  console.log("\n[smoke:update] 通过");
  console.log(`  好包 ${good.apply.message}`);
  console.log(`  坏包 ${bad.apply.message}`);
  console.log(`  截图 ${path.join(work, "good/panel.png")}`);
  console.log(`        ${path.join(work, "bad/panel.png")}`);
}

await main().catch(async (e) => {
  console.error(`\n[smoke:update] 失败：${e instanceof Error ? e.message : e}`);
  // 失败时别删现场：report.json 与截图是唯一的线索
  console.error(`[smoke:update] 现场保留在 ${work}`);
  process.exit(1);
});
