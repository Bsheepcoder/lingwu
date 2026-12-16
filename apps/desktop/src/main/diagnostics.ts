import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { strToU8, zip } from "fflate";

export type DiagnosticLevel = "info" | "warn" | "error";

export interface DiagnosticError {
  name: string;
  message: string;
  code?: string;
  stack?: string;
}

export interface DiagnosticEntry {
  timestamp: string;
  level: DiagnosticLevel;
  event: string;
  message?: string;
  data?: Record<string, unknown>;
  error?: DiagnosticError;
}

export interface DiagnosticsOptions {
  directory: string;
  now?: () => number;
  homeDir?: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  retentionMs?: number;
  recentLimit?: number;
}

export interface DiagnosticDetails {
  message?: string;
  data?: Record<string, unknown>;
  error?: unknown;
}

export interface DiagnosticBundleMetadata {
  appVersion?: string;
  effectiveVersion?: string;
  packaged?: boolean;
  platform?: string;
  arch?: string;
  electron?: string;
  node?: string;
}

export interface DiagnosticBundleResult {
  path: string;
  bytes: number;
  files: string[];
  entries: number;
  exportedAt: string;
}

const ACTIVE_FILE = "events.jsonl";
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_RECENT_LIMIT = 200;
const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 80;
const MAX_STRING_LENGTH = 8000;
const SENSITIVE_KEY_SOURCE =
  "authorization|cookie|password|passwd|secret|api[-_]?key|credential|token";
const SENSITIVE_KEY = new RegExp(`(${SENSITIVE_KEY_SOURCE})`, "i");
const SENSITIVE_PAIR = new RegExp(
  `(["']?(?:${SENSITIVE_KEY_SOURCE})["']?\\s*[:=]\\s*)` +
    `(?:(?:Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]+|"[^"]*"|'[^']*'|[^\\s,;}\\]]+)`,
  "gi",
);
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g;
const WINDOWS_USER_PATH = /([A-Za-z]:\\{1,2}Users\\{1,2})([^\\\s"'<>]+)/gi;
const UNIX_USER_PATH = /((?:\/Users|\/home)\/)([^/\s"'<>]+)/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactText(input: string, homeDir = os.homedir()): string {
  let output = input;
  const homes = new Set(
    [homeDir, homeDir.replace(/\\/g, "/"), homeDir.replace(/\\/g, "\\\\")].filter(Boolean),
  );
  for (const home of homes) {
    output = output.replace(new RegExp(escapeRegExp(home), "gi"), "[home]");
  }
  return output
    .replace(WINDOWS_USER_PATH, "$1[user]")
    .replace(UNIX_USER_PATH, "$1[user]")
    .replace(SENSITIVE_PAIR, "$1[redacted]")
    .replace(BEARER_TOKEN, "Bearer [redacted]")
    .replace(GITHUB_TOKEN, "[redacted-token]");
}

function limitText(value: string, homeDir: string): string {
  const redacted = redactText(value, homeDir);
  return redacted.length > MAX_STRING_LENGTH
    ? `${redacted.slice(0, MAX_STRING_LENGTH)}…[truncated]`
    : redacted;
}

function sanitizeValue(
  value: unknown,
  homeDir: string,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") return limitText(value, homeDir);
  if (typeof value === "bigint") return value.toString();
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  if (value instanceof Error) return describeDiagnosticError(value, homeDir);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[binary ${value.byteLength} bytes]`;
  }
  if (depth >= MAX_DEPTH) return "[max-depth]";
  if (seen.has(value as object)) return "[circular]";
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      return value
        .slice(0, MAX_ARRAY_ITEMS)
        .map((item) => sanitizeValue(item, homeDir, seen, depth + 1));
    }
    if (value instanceof Date) return value.toISOString();
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>).slice(
      0,
      MAX_OBJECT_KEYS,
    )) {
      const safeKey = limitText(key, homeDir);
      out[safeKey] = SENSITIVE_KEY.test(key)
        ? "[redacted]"
        : sanitizeValue(raw, homeDir, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value as object);
  }
}

function errorCode(value: object): string | undefined {
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? String(code) : undefined;
}

export function describeDiagnosticError(
  error: unknown,
  homeDir = os.homedir(),
): DiagnosticError {
  if (error instanceof Error) {
    const code = errorCode(error);
    return {
      name: error.name || "Error",
      message: limitText(error.message || String(error), homeDir),
      ...(code ? { code } : {}),
      ...(error.stack ? { stack: limitText(error.stack, homeDir) } : {}),
    };
  }
  if (error && typeof error === "object") {
    const candidate = error as { name?: unknown; message?: unknown };
    const code = errorCode(error);
    let fallback: string;
    try {
      fallback = JSON.stringify(error);
    } catch {
      fallback = String(error);
    }
    return {
      name: typeof candidate.name === "string" ? candidate.name : "Error",
      message: limitText(
        typeof candidate.message === "string" ? candidate.message : fallback,
        homeDir,
      ),
      ...(code ? { code } : {}),
    };
  }
  return { name: "Error", message: limitText(String(error), homeDir) };
}

/**
 * 主进程诊断日志：按天/大小切分 JSONL，保留最近事件并有界清理。
 *
 * 写日志失败绝不能反过来影响业务，因此所有落盘异常都会收敛到 `lastWriteFailure`。
 */
export class DiagnosticsLog {
  readonly directory: string;
  private readonly now: () => number;
  private readonly homeDir: string;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly retentionMs: number;
  private readonly recentLimit: number;
  private readonly entries: DiagnosticEntry[] = [];
  private rotationSeq = 0;
  private lastWriteFailure: string | undefined;
  /** 日志落盘串行队列：所有写入异步执行，不阻塞主进程事件循环。 */
  private writeChain: Promise<void> = Promise.resolve();
  private pruned = false;

  constructor(options: DiagnosticsOptions) {
    this.directory = options.directory;
    this.now = options.now ?? Date.now;
    this.homeDir = options.homeDir ?? os.homedir();
    this.maxFileBytes = Math.max(1, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.maxTotalBytes = Math.max(this.maxFileBytes, options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
    this.retentionMs = Math.max(0, options.retentionMs ?? DEFAULT_RETENTION_MS);
    this.recentLimit = Math.max(1, options.recentLimit ?? DEFAULT_RECENT_LIMIT);
    this.pruned = true;
    this.writeChain = this.writeChain.then(() => this.pruneNow());
  }

  get activeFile(): string {
    return path.join(this.directory, ACTIVE_FILE);
  }

  get lastWriteError(): string | undefined {
    return this.lastWriteFailure;
  }

  info(event: string, data?: Record<string, unknown>): DiagnosticEntry {
    return this.record("info", event, { data });
  }

  warn(event: string, data?: Record<string, unknown>, message?: string): DiagnosticEntry {
    return this.record("warn", event, { data, message });
  }

  error(event: string, error?: unknown, data?: Record<string, unknown>): DiagnosticEntry {
    return this.record("error", event, { error, data });
  }

  record(level: DiagnosticLevel, event: string, details: DiagnosticDetails = {}): DiagnosticEntry {
    const timestamp = new Date(this.now()).toISOString();
    let sanitized: DiagnosticEntry;
    try {
      sanitized = {
        timestamp,
        level,
        event: limitText(event, this.homeDir),
        ...(details.message ? { message: limitText(details.message, this.homeDir) } : {}),
        ...(details.data
          ? {
              data: sanitizeValue(
                details.data,
                this.homeDir,
                new WeakSet<object>(),
                0,
              ) as Record<string, unknown>,
            }
          : {}),
        ...(details.error !== undefined
          ? { error: describeDiagnosticError(details.error, this.homeDir) }
          : {}),
      };
    } catch {
      sanitized = {
        timestamp,
        level: "error",
        event: "diagnostic-entry-unserializable",
        message: limitText(event || "无法序列化诊断上下文", this.homeDir),
      };
    }
    this.entries.push(sanitized);
    if (this.entries.length > this.recentLimit) {
      this.entries.splice(0, this.entries.length - this.recentLimit);
    }
    this.append(sanitized);
    return sanitized;
  }

  recent(limit = this.recentLimit): DiagnosticEntry[] {
    return this.entries
      .slice(-Math.max(1, limit))
      .map((entry) => JSON.parse(JSON.stringify(entry)) as DiagnosticEntry);
  }

  /**
   * 保存一份远端异常响应的脱敏副本。
   *
   * 文件名以 `.jsonl` 结尾，导出诊断包时会连同日志一起收集并再次脱敏；
   * 内容被包装成单行 JSON，原始令牌、Cookie 和用户目录不会落盘。
   */
  async captureSnapshot(prefix: string, label: string, bytes: Uint8Array): Promise<string> {
    const safePrefix = prefix.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32) || "snapshot";
    const safeLabel =
      redactText(path.basename(label), this.homeDir)
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .slice(0, 80) || "evidence";
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    const target = path.join(
      this.directory,
      `${safePrefix}-${stamp}-${process.pid}-${randomUUID().slice(0, 8)}-${safeLabel}.jsonl`,
    );
    const raw = new TextDecoder().decode(bytes);
    let content: string;
    try {
      content = JSON.stringify(
        sanitizeValue(JSON.parse(raw), this.homeDir, new WeakSet<object>(), 0),
      );
    } catch {
      content = redactText(raw, this.homeDir);
    }
    const entry = {
      timestamp: new Date(this.now()).toISOString(),
      level: "error",
      event: "evidence-snapshot",
      data: {
        prefix: safePrefix,
        source: safeLabel,
        byteLength: bytes.byteLength,
        content: limitText(content, this.homeDir),
      },
    };
    await mkdir(this.directory, { recursive: true });
    const temp = path.join(
      this.directory,
      `.${path.basename(target)}.tmp-${process.pid}-${randomUUID()}`,
    );
    try {
      await writeFile(temp, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return target;
  }

  async files(): Promise<string[]> {
    try {
      return (await readdir(this.directory, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => path.join(this.directory, entry.name))
        .sort();
    } catch {
      return [];
    }
  }

  async exportTo(destination: string): Promise<{ directory: string; files: string[] }> {
    await mkdir(destination, { recursive: true });
    const copied: string[] = [];
    for (const source of await this.files()) {
      const target = path.join(destination, path.basename(source));
      const sanitized = await this.sanitizeLogFile(source);
      await writeFile(target, sanitized.content, { encoding: "utf8", mode: 0o600 });
      copied.push(target);
    }
    await writeFile(
      path.join(destination, "manifest.json"),
      JSON.stringify(
        {
          exportedAt: new Date(this.now()).toISOString(),
          files: copied.map((file) => path.basename(file)),
          recent: this.recent(),
        },
        null,
        2,
      ),
      "utf8",
    );
    return { directory: destination, files: copied };
  }

  /**
   * 导出可直接发给他人的诊断 ZIP。
   *
   * 这里会重新清洗每一行（而不是只复制原文件），因为日志目录可能保留旧版本
   * 写入的记录。manifest 只放运行环境与文件清单，不包含用户名、主机名、
   * deviceId 或 userData 绝对路径。
   */
  async exportZip(
    destination: string,
    metadata: DiagnosticBundleMetadata = {},
  ): Promise<DiagnosticBundleResult> {
    const exportedAt = new Date(this.now()).toISOString();
    const entries: Record<string, Uint8Array> = {};
    const files: Array<{ name: string; bytes: number; entries: number }> = [];
    let totalEntries = 0;
    await this.flush();
    for (const source of await this.files()) {
      const name = redactText(path.basename(source), this.homeDir);
      const sanitized = await this.sanitizeLogFile(source);
      const bytes = strToU8(sanitized.content);
      entries[name] = bytes;
      files.push({ name, bytes: bytes.byteLength, entries: sanitized.entries });
      totalEntries += sanitized.entries;
    }
    const manifest = {
      schema: "lingwu-diagnostics/1",
      exportedAt,
      app: {
        version: metadata.appVersion ?? "",
        effectiveVersion: metadata.effectiveVersion ?? metadata.appVersion ?? "",
        packaged: metadata.packaged ?? false,
      },
      runtime: {
        platform: metadata.platform ?? process.platform,
        arch: metadata.arch ?? process.arch,
        electron: metadata.electron ?? process.versions.electron ?? "",
        node: metadata.node ?? process.versions.node,
      },
      entryCount: totalEntries,
      files,
    };
    entries["manifest.json"] = strToU8(JSON.stringify(manifest, null, 2));
    const zipBytes = Buffer.from(
      await new Promise<Uint8Array>((resolve, reject) => {
        zip(entries, { level: 6, mtime: new Date(this.now()) }, (error, data) => {
          if (error) reject(error);
          else resolve(data);
        });
      }),
    );
    const directory = path.dirname(destination);
    const temp = path.join(
      directory,
      `.${path.basename(destination)}.tmp-${process.pid}-${randomUUID()}`,
    );
    await mkdir(directory, { recursive: true });
    try {
      await writeFile(temp, zipBytes, { mode: 0o600 });
      await rename(temp, destination);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return {
      path: destination,
      bytes: zipBytes.byteLength,
      files: files.map((file) => file.name),
      entries: totalEntries,
      exportedAt,
    };
  }

  private async sanitizeLogFile(source: string): Promise<{ content: string; entries: number }> {
    const raw = await readFile(source, "utf8");
    const lines: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let safeLine: string;
      try {
        const parsed: unknown = JSON.parse(line);
        const sanitized = sanitizeValue(parsed, this.homeDir, new WeakSet<object>(), 0);
        const serialized = JSON.stringify(sanitized);
        safeLine = serialized === undefined ? redactText(line, this.homeDir) : serialized;
      } catch {
        safeLine = redactText(line, this.homeDir);
      }
      lines.push(safeLine);
    }
    return {
      content: lines.length > 0 ? `${lines.join("\n")}\n` : "",
      entries: lines.length,
    };
  }

  /** 排队落盘；失败收敛到 lastWriteFailure，不向业务抛错。 */
  private append(entry: DiagnosticEntry): void {
    this.writeChain = this.writeChain.then(async () => {
      try {
        await mkdir(this.directory, { recursive: true });
        const line = `${JSON.stringify(entry)}\n`;
        const bytes = Buffer.byteLength(line, "utf8");
        let size = 0;
        try {
          size = (await stat(this.activeFile)).size;
        } catch {
          size = 0;
        }
        if (size > 0 && size + bytes > this.maxFileBytes) await this.rotate();
        await appendFile(this.activeFile, line, { encoding: "utf8", mode: 0o600 });
        this.lastWriteFailure = undefined;
        await this.pruneNow();
      } catch (error) {
        this.lastWriteFailure = redactText(
          error instanceof Error ? error.message : String(error),
          this.homeDir,
        );
      }
    });
  }

  /** 等待已排队日志写完（退出/导出前调用）。 */
  async flush(): Promise<void> {
    await this.writeChain;
  }

  private async rotate(): Promise<void> {
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    let target: string;
    do {
      this.rotationSeq += 1;
      target = path.join(
        this.directory,
        `events-${stamp}-${process.pid}-${this.rotationSeq}.jsonl`,
      );
    } while (await this.safeExists(target));
    await rename(this.activeFile, target);
  }

  /** 清理过期/超总量日志；失败不影响主流程。 */
  private async pruneNow(): Promise<void> {
    try {
      const files = (await readdir(this.directory, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => ({ full: path.join(this.directory, entry.name), name: entry.name }));
      const withStat: { full: string; name: string; size: number; mtimeMs: number }[] = [];
      for (const file of files) {
        try {
          const info = await stat(file.full);
          withStat.push({ ...file, size: info.size, mtimeMs: info.mtimeMs });
        } catch {
          /* 文件在扫描间被删是正常竞态 */
        }
      }
      const cutoff = this.now() - this.retentionMs;
      const kept: typeof withStat = [];
      for (const file of withStat) {
        if (file.mtimeMs < cutoff) {
          try {
            await rm(file.full, { force: true });
          } catch {
            kept.push(file);
          }
        } else {
          kept.push(file);
        }
      }
      let total = kept.reduce((sum, file) => sum + file.size, 0);
      const rotated = kept
        .filter((file) => file.name !== ACTIVE_FILE)
        .sort((left, right) => left.mtimeMs - right.mtimeMs);
      for (const file of rotated) {
        if (total <= this.maxTotalBytes) break;
        try {
          await rm(file.full, { force: true });
          total -= file.size;
        } catch {
          /* 仍被占用的旧文件下一轮再试 */
        }
      }
    } catch {
      /* 诊断清理失败不能影响主流程 */
    }
  }

  private async safeExists(file: string): Promise<boolean> {
    try {
      await stat(file);
      return true;
    } catch {
      return false;
    }
  }
}

export interface ProcessDiagnosticTarget {
  on(event: "uncaughtException", listener: NodeJS.UncaughtExceptionListener): unknown;
  on(event: "unhandledRejection", listener: NodeJS.UnhandledRejectionListener): unknown;
  off(event: "uncaughtException", listener: NodeJS.UncaughtExceptionListener): unknown;
  off(event: "unhandledRejection", listener: NodeJS.UnhandledRejectionListener): unknown;
}

export function installProcessErrorHandlers(
  target: ProcessDiagnosticTarget,
  diagnostics: DiagnosticsLog,
  hooks: { onUncaughtException?: (error: Error, origin: string) => void } = {},
): () => void {
  const onUncaught: NodeJS.UncaughtExceptionListener = (error, origin) => {
    diagnostics.error("process-uncaught-exception", error, { origin });
    try {
      hooks.onUncaughtException?.(error, origin);
    } catch {
      /* 致命提示失败不能覆盖原始诊断 */
    }
  };
  const onRejection: NodeJS.UnhandledRejectionListener = (reason) => {
    diagnostics.error("process-unhandled-rejection", reason);
  };
  target.on("uncaughtException", onUncaught);
  target.on("unhandledRejection", onRejection);
  return () => {
    target.off("uncaughtException", onUncaught);
    target.off("unhandledRejection", onRejection);
  };
}
