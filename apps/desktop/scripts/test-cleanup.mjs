import { rm } from "node:fs/promises";

const RETRYABLE = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE", "ENFILE"]);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等 Electron 退出后再清临时目录；Windows 上残余子进程释放文件需要重试。 */
export async function stopTestProcess(child, timeoutMs = 3000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    child.kill("SIGKILL");
  } catch {
    /* 已经退出 */
  }
  await Promise.race([exited, delay(timeoutMs)]);
  await delay(150);
}

export async function removeTestDir(dir, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
      return;
    } catch (error) {
      lastError = error;
      if (!RETRYABLE.has(error?.code) || Date.now() >= deadline) throw error;
      await delay(Math.min(500, 100 * (attempt + 1)));
    }
  }
}
