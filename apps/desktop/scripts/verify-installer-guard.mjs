/**
 * Windows 安装器文件占用保护冒烟：
 * 用真实的 build/installer.nsh 编译一个最小 NSIS 程序，验证
 * 1) 文件被独占占用时阻止继续并写出诊断证据；
 * 2) 释放占用后点击“重试”可以继续完成；
 * 3) 点击“取消”返回错误码 2，且目标文件完全未动。
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const repoRoot = path.join(root, "..", "..");
const nsisIncludeDir = path.join(repoRoot, "node_modules", "app-builder-lib", "templates", "nsis", "include");
const installerSh = path.join(root, "build", "installer.nsh");

if (process.platform !== "win32") {
  console.log("[verify-installer-guard] 非 Windows，跳过");
  process.exit(0);
}

function findMakensis() {
  if (process.env.ELECTRON_BUILDER_NSIS_DIR) {
    const direct = path.join(process.env.ELECTRON_BUILDER_NSIS_DIR, "Bin", "makensis.exe");
    const fallback = path.join(process.env.ELECTRON_BUILDER_NSIS_DIR, "makensis.exe");
    if (existsSync(direct)) return direct;
    if (existsSync(fallback)) return fallback;
  }
  const cache = path.join(process.env.LOCALAPPDATA ?? "", "electron-builder", "Cache", "nsis");
  if (!existsSync(cache)) return undefined;
  const queue = [cache];
  while (queue.length > 0) {
    const dir = queue.shift();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else if (entry.name.toLowerCase() === "makensis.exe") return full;
    }
  }
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function psQuote(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function powershellPath() {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(150);
  }
  throw new Error(`等待超时：${label}`);
}

function waitExit(child, timeoutMs) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("安装器进程未在预期时间内退出")), timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function startFileLocker(file, readyFile) {
  const script = [
    `$stream = [System.IO.File]::Open(${psQuote(file)}, 'Open', 'Read', 'Read')`,
    `[System.IO.File]::WriteAllText(${psQuote(readyFile)}, 'ready')`,
    "Start-Sleep -Seconds 60",
    "$stream.Close()",
  ].join("; ");
  return spawn(
    powershellPath(),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { windowsHide: true, stdio: "ignore" },
  );
}

function makeDialogClicker(work) {
  const scriptPath = path.join(work, "click-dialog.ps1");
  writeFileSync(
    scriptPath,
    `Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class LingwuGuardDialog {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

  public static bool Click(int pid, int id) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hWnd, lParam) => {
      uint owner;
      GetWindowThreadProcessId(hWnd, out owner);
      if (owner != pid) return true;
      var className = new System.Text.StringBuilder(64);
      GetClassName(hWnd, className, 64);
      if (className.ToString() != "#32770") return true;
      found = hWnd;
      return false;
    }, IntPtr.Zero);
    return found != IntPtr.Zero && PostMessage(found, 0x0111, (IntPtr)id, IntPtr.Zero);
  }
}
'@
if ([LingwuGuardDialog]::Click([int]$args[0], [int]$args[1])) { 'OK' } else { 'NO_DIALOG' }
`,
    "utf8",
  );
  return (pid, id) => {
    const result = spawnSync(
      powershellPath(),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, String(pid), String(id)],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 },
    );
    assert.equal(result.status, 0, `弹窗点击脚本失败：${result.stderr}`);
    assert.equal(result.stdout.trim(), "OK", `未找到安装器弹窗：${result.stdout}`);
  };
}

const makensis = findMakensis();
assert.ok(makensis, "找不到 makensis.exe，请先执行一次 Windows 打包以准备 NSIS 缓存");
assert.ok(existsSync(installerSh), `缺少安装器保护脚本：${installerSh}`);

const work = mkdtempSync(path.join(os.tmpdir(), "lingwu-installer-guard-"));
const installDir = path.join(work, "installed");
const lockedFile = path.join(installDir, "resources", "app.asar");
const installerExe = path.join(work, "guard.exe");
const diagLog = path.join(process.env.APPDATA ?? "", "Lingwu", "diagnostics", "app-update-installer.log");
const diagExisted = existsSync(diagLog);
const diagBackup = diagExisted ? readFileSync(diagLog) : undefined;
const children = [];

try {
  mkdirSync(path.dirname(lockedFile), { recursive: true });
  const originalBytes = Buffer.from("lingwu-installer-guard-fixture");
  writeFileSync(lockedFile, originalBytes);

  const harness = path.join(work, "guard.nsi");
  writeFileSync(
    harness,
    `Unicode True
RequestExecutionLevel user
!addincludedir "${nsisIncludeDir}"
!include "StdUtils.nsh"
!macro _isUpdated _a _b _t _f
  StrCmp "true" "true" \`\${_t}\` \`\${_f}\`
!macroend
!define isUpdated \`"" isUpdated ""\`
!define PRODUCT_FILENAME "Lingwu"
!define APP_EXECUTABLE_FILENAME "LingwuInstallerGuardTest.exe"
!define UNINSTALL_FILENAME "Uninstall Lingwu.exe"
!define VERSION "installer-guard-test"
Name "Lingwu Installer Guard Test"
OutFile "${installerExe}"
InstallDir "${installDir}"
!include "${installerSh}"
!include "allowOnlyOneInstallerInstance.nsh"
Section
  SetOutPath $INSTDIR
  !insertmacro customCheckAppRunning
SectionEnd
`,
    "utf8",
  );

  const compile = spawnSync(makensis, ["/V2", harness], { encoding: "utf8", windowsHide: true });
  assert.equal(compile.status, 0, `NSIS 编译失败：\n${compile.stdout}\n${compile.stderr}`);

  const clickDialog = makeDialogClicker(work);
  rmSync(diagLog, { force: true });

  async function runLockedAttempt(action) {
    const readyFile = path.join(work, `ready-${action}.txt`);
    rmSync(readyFile, { force: true });
    rmSync(diagLog, { force: true });
    const locker = startFileLocker(lockedFile, readyFile);
    children.push(locker);
    await waitFor(() => existsSync(readyFile), 5_000, `占用进程就绪（${action}）`);

    const installer = spawn(installerExe, ["/S", `/D=${installDir}`], { windowsHide: true, stdio: "ignore" });
    children.push(installer);
    await waitFor(() => existsSync(diagLog), 12_000, `写出占用诊断（${action}）`);
    const log = readFileSync(diagLog, "utf8");
    assert.match(log, /event=install-blocked-by-locked-file/);
    assert.ok(log.includes(`blockedFile=${lockedFile}`), `诊断未记录具体占用文件：\n${log}`);
    assert.match(log, /win32Error=32/);
    assert.deepEqual(readFileSync(lockedFile), originalBytes, "探测过程不应修改目标文件");
    return { locker, installer };
  }

  const retryAttempt = await runLockedAttempt("retry");
  retryAttempt.locker.kill();
  await waitExit(retryAttempt.locker, 5_000);
  clickDialog(retryAttempt.installer.pid, 4);
  assert.equal(await waitExit(retryAttempt.installer, 10_000), 0, "释放占用后重试应成功退出");
  assert.deepEqual(readFileSync(lockedFile), originalBytes);
  console.log("[verify-installer-guard] 占用提示与释放后重试：通过");

  const cancelAttempt = await runLockedAttempt("cancel");
  clickDialog(cancelAttempt.installer.pid, 2);
  assert.equal(await waitExit(cancelAttempt.installer, 10_000), 2, "取消安装应安全返回错误码 2");
  assert.deepEqual(readFileSync(lockedFile), originalBytes, "取消后不应移动或删除文件");
  cancelAttempt.locker.kill();
  await waitExit(cancelAttempt.locker, 5_000);
  console.log("[verify-installer-guard] 取消安装非破坏性退出：通过");
  console.log("[verify-installer-guard] 全部通过");
} finally {
  for (const child of children) {
    if (child.exitCode === null) {
      try {
        child.kill();
      } catch {
        /* 清理失败不覆盖主断言 */
      }
    }
  }
  rmSync(work, { recursive: true, force: true });
  if (diagExisted) writeFileSync(diagLog, diagBackup);
  else rmSync(diagLog, { force: true });
}
