import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  canonicalJson,
  cloneWorkLedger,
  createWorkLedger,
  parseWorkLedgerDocument,
  WORK_LEDGER_FORMAT,
  WORK_LEDGER_VERSION,
  type WorkLedgerDocument,
  type WorkResult,
} from "@desktop-pet/core";

import { writeFileAtomic } from "../atomic-file";

export interface TaskLedgerIssue {
  event:
    | "task-ledger-read-failed"
    | "task-ledger-corrupt"
    | "task-ledger-unsupported"
    | "task-ledger-write-failed"
    | "task-ledger-write-uncertain";
  error: Error;
  file: string;
  persisted?: boolean;
}

export class WorkLedgerBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkLedgerBlockedError";
  }
}

export class WorkLedgerWriteError extends Error {
  constructor(
    message: string,
    readonly persisted: boolean,
  ) {
    super(message);
    this.name = "WorkLedgerWriteError";
  }
}

export interface TaskLedgerStoreOptions {
  readText?: (file: string) => Promise<string>;
  writeText?: (file: string, data: string) => Promise<void>;
  now?: () => number;
}

interface LedgerEnvelope {
  format: typeof WORK_LEDGER_FORMAT;
  version: typeof WORK_LEDGER_VERSION;
  ledger: WorkLedgerDocument;
}

type EnvelopeParse =
  | { ok: true; ledger: WorkLedgerDocument }
  | { ok: false; reason: "corrupt" | "unsupported"; error: Error };

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function isErrno(error: unknown, code: string): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === code,
  );
}

export function workLedgerPath(userData: string): string {
  return path.join(userData, "work", "ledger.json");
}

export class TaskLedgerStore {
  private doc = createWorkLedger();
  private loaded = false;
  private loadPromise?: Promise<void>;
  private fileExists = false;
  private blockedError: Error | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly readText: (file: string) => Promise<string>;
  private readonly writeText: (
    file: string,
    data: string,
  ) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly file: string,
    private readonly onIssue?: (issue: TaskLedgerIssue) => void,
    options: TaskLedgerStoreOptions = {},
  ) {
    this.readText =
      options.readText ?? ((target) => readFile(target, "utf8"));
    this.writeText = options.writeText ?? writeFileAtomic;
    this.now = options.now ?? (() => Date.now());
  }

  isBlocked(): boolean {
    return Boolean(this.blockedError);
  }

  error(): Error | undefined {
    return this.blockedError;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) this.loadPromise = this.loadOnce();
    await this.loadPromise;
  }

  private async loadOnce(): Promise<void> {
    let text: string;
    try {
      text = await this.readText(this.file);
      this.fileExists = true;
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        this.doc = createWorkLedger();
        this.fileExists = false;
        this.loaded = true;
        return;
      }
      this.block(
        "task-ledger-read-failed",
        asError(error),
        "运行账本读取失败，已停止写入",
      );
      this.loaded = true;
      return;
    }
    const parsed = this.parseEnvelope(text);
    if (!parsed.ok) {
      this.block(
        parsed.reason === "unsupported"
          ? "task-ledger-unsupported"
          : "task-ledger-corrupt",
        parsed.error,
        "运行账本格式不受支持或已损坏，已停止写入",
      );
      this.loaded = true;
      return;
    }
    this.doc = parsed.ledger;
    this.loaded = true;
  }

  async read(): Promise<WorkLedgerDocument> {
    await this.load();
    return this.current();
  }

  current(): WorkLedgerDocument {
    if (!this.loaded) throw new Error("运行账本尚未加载");
    if (this.blockedError) throw this.blockedError;
    return cloneWorkLedger(this.doc);
  }

  async transact<Value>(
    operation: (doc: WorkLedgerDocument) => WorkResult<Value>,
  ): Promise<WorkResult<Value>> {
    const run = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        await this.load();
        if (this.blockedError) throw this.blockedError;
        const current = cloneWorkLedger(this.doc);
        const result = operation(current);
        if (!result.ok || !result.changed) return result;
        const validated = parseWorkLedgerDocument(
          JSON.parse(JSON.stringify(result.doc)),
        );
        if (!validated) {
          const error = new WorkLedgerBlockedError(
            "账本变更未通过完整性校验，已停止写入",
          );
          this.blockedError = error;
          this.report("task-ledger-corrupt", error);
          throw error;
        }
        await this.persist(validated);
        return {
          ...result,
          doc: cloneWorkLedger(validated),
        };
      });
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private parseEnvelope(text: string): EnvelopeParse {
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch (error) {
      return {
        ok: false,
        reason: "corrupt",
        error: new Error(`账本不是合法 JSON：${asError(error).message}`),
      };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        ok: false,
        reason: "corrupt",
        error: new Error("账本顶层不是对象"),
      };
    }
    const envelope = raw as Record<string, unknown>;
    if (
      envelope.format !== WORK_LEDGER_FORMAT ||
      envelope.version !== WORK_LEDGER_VERSION
    ) {
      return {
        ok: false,
        reason: "unsupported",
        error: new Error("账本格式或版本不受支持"),
      };
    }
    const ledger = parseWorkLedgerDocument(envelope.ledger);
    if (!ledger) {
      return {
        ok: false,
        reason: "corrupt",
        error: new Error("账本字段或状态不变量不合法"),
      };
    }
    return { ok: true, ledger };
  }

  private serialize(doc: WorkLedgerDocument): string {
    const envelope: LedgerEnvelope = {
      format: WORK_LEDGER_FORMAT,
      version: WORK_LEDGER_VERSION,
      ledger: doc,
    };
    return `${JSON.stringify(envelope, null, 2)}\n`;
  }

  private async persist(candidate: WorkLedgerDocument): Promise<void> {
    const previous = cloneWorkLedger(this.doc);
    const previousText = this.serialize(previous);
    const candidateText = this.serialize(candidate);
    try {
      await this.writeText(this.file, candidateText);
      this.doc = candidate;
      this.fileExists = true;
      return;
    } catch (error) {
      const writeError = asError(error);
      const verified = await this.verifyWrite(
        previous,
        candidate,
        previousText,
        candidateText,
      );
      if (verified === "candidate") {
        this.doc = candidate;
        this.fileExists = true;
        this.report("task-ledger-write-failed", writeError, true);
        throw new WorkLedgerWriteError(
          "账本写入调用失败，但回读确认新版本已落盘",
          true,
        );
      }
      if (verified === "previous") {
        this.report("task-ledger-write-failed", writeError, false);
        throw new WorkLedgerWriteError(
          "账本写入失败，回读确认仍为旧版本",
          false,
        );
      }
      this.report("task-ledger-write-uncertain", writeError);
      const uncertain = new WorkLedgerBlockedError(
        "账本写入后无法核对磁盘版本，已停止后续写入",
      );
      this.blockedError = uncertain;
      throw uncertain;
    }
  }

  private async verifyWrite(
    previous: WorkLedgerDocument,
    candidate: WorkLedgerDocument,
    previousText: string,
    candidateText: string,
  ): Promise<"previous" | "candidate" | "uncertain"> {
    let text: string;
    try {
      text = await this.readText(this.file);
    } catch (error) {
      if (isErrno(error, "ENOENT") && !this.fileExists) {
        return previous.revision === 0 ? "previous" : "uncertain";
      }
      return "uncertain";
    }
    const parsed = this.parseEnvelope(text);
    if (parsed.ok) {
      try {
        const disk = canonicalJson(parsed.ledger);
        if (disk === canonicalJson(candidate)) return "candidate";
        if (disk === canonicalJson(previous)) return "previous";
      } catch {
        return "uncertain";
      }
      return "uncertain";
    }
    const trimmed = text.trim();
    if (trimmed === previousText.trim()) return "previous";
    if (trimmed === candidateText.trim()) return "candidate";
    return "uncertain";
  }

  private block(
    event: "task-ledger-read-failed" | "task-ledger-corrupt" | "task-ledger-unsupported",
    error: Error,
    message: string,
  ): void {
    this.blockedError = new WorkLedgerBlockedError(message);
    this.report(event, error);
  }

  private report(
    event: TaskLedgerIssue["event"],
    error: Error,
    persisted?: boolean,
  ): void {
    this.onIssue?.({
      event,
      error,
      file: this.file,
      ...(persisted !== undefined ? { persisted } : {}),
    });
  }
}
