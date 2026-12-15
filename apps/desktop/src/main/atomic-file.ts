import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";

/**
 * 原子写入文本文件：先写同目录临时文件并 fsync，再 rename 覆盖目标。
 *
 * rename 在同一文件系统内是原子的；临时文件带随机后缀，避免并发写互踩。
 * 失败时不留下临时文件，目标文件保持原状。
 */
export async function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
): Promise<void> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.tmp-${process.pid}-${randomUUID()}`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmp, "wx", 0o600);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmp, file);
    // POSIX 下目录项也要落盘才算真正持久；Windows/部分文件系统不支持，尽力而为。
    try {
      const directory = await open(dir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch {
      /* 目录 fsync 不是所有平台都可用，文件 fsync + rename 已完成原子替换 */
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}
