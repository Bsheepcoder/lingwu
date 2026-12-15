/**
 * 模型凭据的安全存储。
 *
 * 与 GitHub 令牌采用同一纪律：safeStorage 加密、原子写入、串行变更，
 * 无法解密时先保留损坏文件再允许覆盖。明文凭据只在调用期间经过内存。
 */

import { safeStorage } from "electron";
import { existsSync } from "node:fs";
import { copyFile, readFile, rm } from "node:fs/promises";

import { writeFileAtomic } from "./atomic-file";

export interface CredentialReadResult {
  value?: string;
  error?: string;
  corrupt?: boolean;
  unavailable?: boolean;
  evidencePath?: string;
}

export class ModelCredentialStore {
  private mutationTail: Promise<void> = Promise.resolve();
  private evidencePath: string | undefined;

  constructor(private readonly file: string) {}

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(task, task);
    this.mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async preserveCorrupt(): Promise<string | undefined> {
    if (!existsSync(this.file)) return undefined;
    if (this.evidencePath && existsSync(this.evidencePath)) return this.evidencePath;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = `${this.file}.broken-${stamp}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await copyFile(this.file, target);
      this.evidencePath = target;
      return target;
    } catch {
      return undefined;
    }
  }

  async read(): Promise<CredentialReadResult> {
    if (!existsSync(this.file)) return {};
    let encrypted: Buffer;
    try {
      encrypted = await readFile(this.file);
    } catch {
      return { error: "无法读取模型凭据文件，请检查文件权限" };
    }
    if (!safeStorage.isEncryptionAvailable()) {
      return {
        error: "系统安全存储不可用，无法读取已保存的模型凭据",
        unavailable: true,
      };
    }
    try {
      const value = safeStorage.decryptString(encrypted).trim();
      return value ? { value } : { error: "模型凭据文件为空，请重新填写凭据", corrupt: true };
    } catch {
      const evidencePath = await this.preserveCorrupt();
      return {
        error: evidencePath
          ? "模型凭据文件无法解密，已保留损坏文件，请重新填写凭据"
          : "模型凭据文件无法解密，且损坏文件备份失败",
        corrupt: true,
        ...(evidencePath ? { evidencePath } : {}),
      };
    }
  }

  async set(credential: string): Promise<{ evidencePath?: string }> {
    return this.enqueue(async () => {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error("系统安全存储不可用，无法保存模型凭据");
      }
      let evidencePath: string | undefined;
      if (existsSync(this.file)) {
        const existing = await this.read();
        if (!existing.value) {
          if (!existing.corrupt) {
            throw new Error(existing.error ?? "读取旧模型凭据失败，拒绝覆盖原文件");
          }
          evidencePath = existing.evidencePath ?? (await this.preserveCorrupt());
          if (!evidencePath) {
            throw new Error("旧模型凭据无法解密且备份失败，拒绝覆盖原文件");
          }
        }
      }
      await writeFileAtomic(this.file, safeStorage.encryptString(credential));
      this.evidencePath = undefined;
      return evidencePath ? { evidencePath } : {};
    });
  }

  async clear(): Promise<void> {
    await this.enqueue(async () => {
      await rm(this.file, { force: true });
      this.evidencePath = undefined;
    });
  }
}
