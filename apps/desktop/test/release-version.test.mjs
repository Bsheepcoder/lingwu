import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.join(here, "..");
const repoRoot = path.join(appRoot, "..", "..");

test("发布版本号在 package.json、APP_VERSION 与 lockfile 中一致", async () => {
  const pkg = JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(path.join(repoRoot, "package-lock.json"), "utf8"));
  const updateSource = await readFile(path.join(appRoot, "src", "main", "update.ts"), "utf8");
  const match = updateSource.match(/export const APP_VERSION = "([^"]+)"/);
  assert.ok(match, "update.ts 中找不到 APP_VERSION");
  assert.equal(match[1], pkg.version, "APP_VERSION 必须与 apps/desktop/package.json 一致");
  assert.equal(lock.packages["apps/desktop"]?.version, pkg.version, "lockfile 版本必须同步");
});

test("更新说明已配置且标题版本与当前版本一致", async () => {
  const pkg = JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8"));
  assert.equal(
    pkg.build.releaseInfo.releaseNotesFile,
    "release-notes.md",
    "打包必须显式读取更新说明，避免生成不带说明的更新清单",
  );
  const notes = await readFile(path.join(appRoot, "build", "release-notes.md"), "utf8");
  const heading = notes.split(/\r?\n/).find((line) => line.trim());
  assert.ok(heading, "release-notes.md 不能为空");
  assert.match(
    heading,
    new RegExp(`v${pkg.version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\D|$)`),
    "发布前必须把 release-notes.md 更新到当前版本",
  );
});

test("Windows 安装器启用文件占用保护并保留诊断与重试入口", async () => {
  const pkg = JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8"));
  assert.equal(pkg.build.nsis.include, "build/installer.nsh", "NSIS 必须加载文件占用保护脚本");
  const script = await readFile(path.join(appRoot, "build", "installer.nsh"), "utf8");
  assert.match(script, /!ifndef BUILD_UNINSTALLER/, "保护逻辑只能进入安装器，不能改变卸载器构建");
  assert.match(script, /CreateFileW\(w "\$R0", i 0x00010000, i 7/, "必须用非破坏性 DELETE 权限探测共享占用");
  assert.match(script, /install-blocked-by-locked-file/, "阻塞现场必须写入可定位的诊断事件");
  assert.match(script, /app-update-installer\.log/, "诊断日志必须落到固定证据文件");
  assert.match(script, /IDRETRY/, "释放占用后必须允许用户直接重试");
  assert.doesNotMatch(script, /taskkill/i, "不能自动强杀可能承载用户工作的外部程序");
});
