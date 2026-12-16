/**
 * GitHub 多端同步（MVP）。
 *
 * 同步内容：
 *  - 设置：字段级合并（明暗/皮肤/纹理/比例/显示/自启/当前角色）；窗口位置不同步。
 *  - 角色包：按 `packId@version` 不可变对象，存到 GitHub Releases 资产。
 *
 * 明确不做：
 *  - 上传令牌（只在本机 safeStorage 里）。
 *  - 删除传播（MVP 不做墓碑；删除本地包不会删云端）。
 *  - 实时同步（手动/启动时同步，避免后台频繁打 GitHub 限流）。
 */

import { safeStorage } from "electron";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { unzipSync } from "fflate";

import { writeFileAtomic } from "./atomic-file";
import { isPatternPref, isSkinPref } from "./settings";
import {
  GitHubClient,
  GitHubError,
  devicePoll,
  deviceStart,
  type DeviceCode,
  type GitHubRequestEvent,
  type GitHubRetryOptions,
} from "./github";
import { compareSemver, type FetchLike } from "./remote-update";
import {
  mergeSettings,
  snapshotOf,
  SYNC_FIELDS,
  syncSelection,
  type LocalSnapshot,
  type SyncSettingsDoc,
} from "./sync-merge";
import { parseRepoAddress } from "../shared/repo-address";
import { getOfficialTheme, normalizeAppearance } from "../shared/appearance";
import type {
  CharacterSummary,
  GitHubSyncConfig,
  GitHubSyncTestInput,
  GitHubSyncStatus,
  PanelSettings,
} from "../shared/ipc";
import type { ImportedCharacter } from "./character-store";

const SETTINGS_FILE = "sync/settings.json";
const INDEX_FILE = "sync/index.json";
/** 空仓库的初始化文件：先写一份空索引，仓库才有首个提交。 */
const EMPTY_INDEX = new TextEncoder().encode(
  JSON.stringify({ schema: 1 as const, characters: {} }, null, 2),
);
const BOOTSTRAP = { path: INDEX_FILE, bytes: EMPTY_INDEX };

interface SyncStateFile {
  lastSynced?: LocalSnapshot;
  lastSyncAt?: number;
  user?: string;
}

interface SyncPackIndex {
  schema: 1;
  characters: Record<string, { versions: string[] }>;
}

export interface GitHubSyncFailureContext {
  at: number;
  file: string;
  reason: string;
  remoteSha?: string;
  contentSha256: string;
  byteLength: number;
}

/**
 * 远端同步文件存在但内容损坏。
 *
 * 与 404 明确区分：404 表示首次同步，可以创建；损坏表示数据已经在云端，
 * 此时必须中止同步，绝不能把空文档写回去。
 */
export class GitHubSyncDocumentError extends Error {
  readonly contentSha256: string;

  constructor(
    readonly file: string,
    readonly reason: string,
    readonly snapshot: Uint8Array,
    readonly remoteSha?: string,
  ) {
    const contentSha256 = createHash("sha256").update(snapshot).digest("hex");
    super(
      `云端同步文件 ${file} 已损坏，已停止同步以保护云端数据${
        remoteSha ? `（SHA ${remoteSha.slice(0, 12)}）` : ""
      }：${reason}。请先备份或修复云端文件后再重试`,
    );
    this.name = "GitHubSyncDocumentError";
    this.contentSha256 = contentSha256;
  }
}

/** safeStorage 加密的令牌文件。 */
class TokenStore {
  constructor(private readonly file: string) {}

  private mutationTail: Promise<void> = Promise.resolve();
  private evidencePath: string | undefined;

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

  async read(): Promise<{
    token?: string;
    error?: string;
    corrupt?: boolean;
    evidencePath?: string;
  }> {
    if (!existsSync(this.file)) return {};
    let buf: Buffer;
    try {
      buf = await readFile(this.file);
    } catch (e) {
      return { error: `读取 GitHub 令牌失败：${messageOf(e)}` };
    }
    if (!safeStorage.isEncryptionAvailable()) {
      return { error: "系统钥匙串不可用，无法读取已保存的 GitHub 令牌" };
    }
    try {
      return { token: safeStorage.decryptString(buf) };
    } catch {
      const evidencePath = await this.preserveCorrupt();
      return {
        error: `GitHub 令牌文件无法解密，${
          evidencePath ? `已保留损坏文件：${evidencePath}` : "且损坏文件备份失败"
        }`,
        corrupt: true,
        ...(evidencePath ? { evidencePath } : {}),
      };
    }
  }

  async get(): Promise<string | undefined> {
    return (await this.read()).token;
  }

  async set(token: string): Promise<{ evidencePath?: string }> {
    return this.enqueue(async () => {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error("系统钥匙串不可用，无法安全保存 GitHub 令牌");
      }
      let evidencePath: string | undefined;
      if (existsSync(this.file)) {
        const existing = await this.read();
        if (!existing.token) {
          if (!existing.corrupt) {
            throw new Error(existing.error ?? "读取旧令牌失败，拒绝覆盖原文件");
          }
          evidencePath = existing.evidencePath ?? (await this.preserveCorrupt());
          if (!evidencePath) {
            throw new Error("旧令牌文件无法解密且备份失败，拒绝覆盖原文件");
          }
        }
      }
      await writeFileAtomic(this.file, safeStorage.encryptString(token));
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

  async snapshot(): Promise<Uint8Array | undefined> {
    return this.enqueue(async () => {
      try {
        return new Uint8Array(await readFile(this.file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    });
  }

  async restore(bytes: Uint8Array | undefined): Promise<void> {
    await this.enqueue(async () => {
      if (bytes === undefined) {
        await rm(this.file, { force: true });
      } else {
        await writeFileAtomic(this.file, bytes);
      }
      this.evidencePath = undefined;
    });
  }
}

export interface GitHubSyncOptions {
  clientId: string;
  fetchImpl: FetchLike;
  stateFile: string;
  tokenFile: string;
  charactersRoot: string;
  getSettings: () => PanelSettings;
  /** 写回本机设置（不含 characterId，等角色包落地后再单独处理）。 */
  applySettings: (patch: Partial<LocalSnapshot>) => void;
  /** 远端要求切换到某个角色；返回是否成功（角色可能还没安装）。 */
  applyCharacterId: (id: string) => Promise<boolean>;
  setSyncConfig: (config: GitHubSyncConfig | undefined) => void;
  listInstalled: () => Promise<CharacterSummary[]>;
  importPack: (
    bytes: Uint8Array,
    opts: { expectedPackId: string; targetId: string; source: "sync" },
  ) => Promise<ImportedCharacter>;
  /** 缺少 pack.zip 时，从安装目录重建一份可上传的 v2 包。 */
  buildExport: (id: string) => Promise<{ bytes: Uint8Array }>;
  onChange?: (status: GitHubSyncStatus) => void;
  /** 远端文档损坏时上报结构化失败上下文与原始字节，供主进程留证。 */
  onFailure?: (
    error: unknown,
    failure: GitHubSyncFailureContext,
    snapshot?: Uint8Array,
  ) => void;
  /** 请求重试与最终失败事件（已脱敏）；供诊断层记录，不含令牌和请求头。 */
  onRequestEvent?: (event: GitHubRequestEvent) => void;
  /** 本地令牌/同步状态读写异常；供诊断层留证，普通状态错误同时写入 status.error。 */
  onPersistenceError?: (event: GitHubSyncPersistenceEvent) => void;
  /** 可覆盖 GitHub 请求的有限重试策略；默认 3 次、500ms 起指数退避、30s 上限。 */
  retry?: Omit<GitHubRetryOptions, "onRequest">;
}

export interface GitHubSyncPersistenceEvent {
  kind: "token" | "state";
  file: string;
  message: string;
  error?: unknown;
  evidencePath?: string;
  recovered?: boolean;
}

export class GitHubSyncService {
  private readonly tokens: TokenStore;
  private readonly state: SyncStateFile = {};
  private stateLoaded = false;
  private stateLoading: Promise<void> | undefined;
  private client: GitHubClient | undefined;
  private pending: DeviceCode | undefined;
  private syncInFlight: { controller: AbortController; promise: Promise<void> } | undefined;
  private syncGeneration = 0;
  private connectionGeneration = 0;
  private readonly authControllers = new Set<AbortController>();
  private stateWriteTail: Promise<void> = Promise.resolve();
  private stateWriteBlocked = false;
  private disconnecting = false;
  private lastFailure: GitHubSyncFailureContext | undefined;
  private lastFailureBytes: Uint8Array | undefined;
  private cache: GitHubSyncStatus = {
    configured: false,
    connected: false,
    syncing: false,
  };

  constructor(private readonly opts: GitHubSyncOptions) {
    this.tokens = new TokenStore(opts.tokenFile);
  }

  private emit(): void {
    this.opts.onChange?.(this.getStatus());
  }

  private reportPersistence(
    event: GitHubSyncPersistenceEvent,
    { setError = true }: { setError?: boolean } = {},
  ): void {
    try {
      this.opts.onPersistenceError?.(event);
    } catch {
      /* 诊断失败不能反向覆盖同步状态 */
    }
    if (setError) {
      this.cache = { ...this.cache, error: event.message, summary: undefined };
    }
  }

  private beginConnectionTask(): {
    generation: number;
    signal: AbortSignal;
    finish: () => void;
  } {
    this.connectionGeneration += 1;
    for (const controller of [...this.authControllers]) controller.abort();
    const generation = this.connectionGeneration;
    const controller = new AbortController();
    this.authControllers.add(controller);
    return {
      generation,
      signal: controller.signal,
      finish: () => {
        this.authControllers.delete(controller);
      },
    };
  }

  private isConnectionCurrent(generation: number, signal: AbortSignal): boolean {
    return generation === this.connectionGeneration && !signal.aborted;
  }

  private assertConnectionCurrent(generation: number, signal: AbortSignal): void {
    if (this.isConnectionCurrent(generation, signal)) return;
    const error = new Error("连接操作已取消");
    error.name = "AbortError";
    throw error;
  }

  private handleRequestEvent(event: GitHubRequestEvent): void {
    if (event.kind === "retry" && this.cache.syncing) {
      const delay = event.delayMs ?? 0;
      const retryLabel =
        delay >= 1000 ? `${Math.ceil(delay / 1000)} 秒后重试` : "正在重试";
      this.cache = {
        ...this.cache,
        summary: `${event.label}失败，${retryLabel}（${event.attempt + 1}/${event.maxAttempts}）`,
      };
      this.emit();
    }
    try {
      this.opts.onRequestEvent?.(event);
    } catch {
      /* 诊断回调失败不能覆盖同步结果 */
    }
  }

  private newClient(token: string): GitHubClient {
    return new GitHubClient(token, this.opts.fetchImpl, {
      ...(this.opts.retry ?? {}),
      onRequest: (event) => this.handleRequestEvent(event),
    });
  }

  getStatus(): GitHubSyncStatus {
    const config = this.opts.getSettings().sync;
    return {
      ...this.cache,
      configured: Boolean(config?.owner && config?.repo),
      lastSyncAt: this.state.lastSyncAt,
      user: this.state.user,
    };
  }

  async init(): Promise<void> {
    await this.ensureState();
    if (this.disconnecting) return;
    const task = this.beginConnectionTask();
    try {
      const stored = await this.tokens.read();
      this.assertConnectionCurrent(task.generation, task.signal);
      if (stored.error) {
        this.reportPersistence({
          kind: "token",
          file: this.opts.tokenFile,
          message: stored.error,
          ...(stored.evidencePath ? { evidencePath: stored.evidencePath } : {}),
        });
      }
      if (stored.token) {
        const client = this.newClient(stored.token);
        const user = await client.getUser(task.signal);
        this.assertConnectionCurrent(task.generation, task.signal);
        this.client = client;
        this.state.user = user;
        this.cache = {
          ...this.cache,
          connected: true,
          error: undefined,
          summary: undefined,
        };
      } else {
        this.client = undefined;
        this.cache = { ...this.cache, connected: false };
      }
    } catch (e) {
      if (!this.isConnectionCurrent(task.generation, task.signal)) return;
      this.client = undefined;
      this.cache = { ...this.cache, connected: false, error: messageOf(e), summary: undefined };
    } finally {
      task.finish();
    }
    this.emit();
  }

  /** 最近一次远端文档损坏的上下文，供诊断层取证；不进入普通状态文案。 */
  getLastFailure(): GitHubSyncFailureContext | undefined {
    return this.lastFailure ? { ...this.lastFailure } : undefined;
  }

  /** 最近一次损坏文档的原始字节副本。 */
  getFailureSnapshot(): Uint8Array | undefined {
    return this.lastFailureBytes?.slice();
  }

  private async ensureState(): Promise<void> {
    if (this.stateLoaded) return;
    if (!this.stateLoading) {
      this.stateLoading = this.loadState().finally(() => {
        this.stateLoaded = true;
        this.stateLoading = undefined;
      });
    }
    await this.stateLoading;
  }

  private async loadState(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.opts.stateFile, "utf8")) as SyncStateFile;
      if (raw.lastSynced && typeof raw.lastSynced === "object") this.state.lastSynced = raw.lastSynced;
      if (typeof raw.lastSyncAt === "number") this.state.lastSyncAt = raw.lastSyncAt;
      if (typeof raw.user === "string") this.state.user = raw.user;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      await this.recordStateReadFailure(error);
    }
  }

  private async preserveBrokenState(): Promise<string | undefined> {
    if (!existsSync(this.opts.stateFile)) return undefined;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = `${this.opts.stateFile}.broken-${stamp}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await copyFile(this.opts.stateFile, target);
      return target;
    } catch {
      return undefined;
    }
  }

  private async recordStateReadFailure(error: unknown): Promise<void> {
    const evidencePath = await this.preserveBrokenState();
    this.stateWriteBlocked = !evidencePath;
    const message = `本机同步状态文件无法读取${
      evidencePath ? `，已保留证据：${evidencePath}` : "，且备份失败，已禁止覆盖原文件"
    }`;
    this.reportPersistence({
      kind: "state",
      file: this.opts.stateFile,
      message,
      error,
      ...(evidencePath ? { evidencePath } : {}),
    });
  }

  private saveState(guard?: () => boolean): Promise<void> {
    const payload = JSON.stringify(
      { lastSynced: this.state.lastSynced, lastSyncAt: this.state.lastSyncAt, user: this.state.user },
      null,
      2,
    );
    const write = async (): Promise<void> => {
      if (guard && !guard()) return;
      let blockedError: Error | undefined;
      try {
        if (this.stateWriteBlocked) {
          if (existsSync(this.opts.stateFile)) {
            const evidencePath = await this.preserveBrokenState();
            if (!evidencePath) {
              blockedError = new Error("同步状态文件不可读且无法备份，拒绝覆盖原文件");
              throw blockedError;
            }
          }
          this.stateWriteBlocked = false;
        }
        try {
          await writeFileAtomic(this.opts.stateFile, payload);
        } catch (error) {
          throw new Error(`保存本机同步状态失败：${messageOf(error)}`);
        }
      } catch (error) {
        if (guard && !guard()) return;
        const wrapped =
          error === blockedError
            ? (error as Error)
            : error instanceof Error
              ? error
              : new Error(`保存本机同步状态失败：${messageOf(error)}`);
        this.reportPersistence({
          kind: "state",
          file: this.opts.stateFile,
          message: wrapped.message,
          error,
        });
        throw wrapped;
      }
    };
    const run = this.stateWriteTail.then(write, write);
    this.stateWriteTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private ensureClient(): GitHubClient {
    if (!this.client) throw new Error("尚未连接 GitHub");
    return this.client;
  }

  private config(): GitHubSyncConfig {
    const config = this.opts.getSettings().sync;
    if (!config?.owner || !config?.repo) throw new Error("还没有填写同步仓库");
    return config;
  }

  /** 开始 Device Flow。 */
  async connect(): Promise<GitHubSyncStatus> {
    if (this.disconnecting) return this.getStatus();
    const task = this.beginConnectionTask();
    try {
      const pending = await deviceStart(this.opts.clientId, this.opts.fetchImpl, task.signal);
      this.assertConnectionCurrent(task.generation, task.signal);
      this.pending = pending;
      this.cache = {
        ...this.cache,
        pending: {
          userCode: pending.userCode,
          verificationUri: pending.verificationUri,
          expiresIn: pending.expiresIn,
        },
        error: undefined,
      };
    } catch (e) {
      if (!this.isConnectionCurrent(task.generation, task.signal)) return this.getStatus();
      this.cache = { ...this.cache, error: messageOf(e), summary: undefined };
    } finally {
      task.finish();
    }
    this.emit();
    return this.getStatus();
  }

  /** 轮询授权结果。 */
  async poll(): Promise<GitHubSyncStatus> {
    if (!this.pending) return this.getStatus();
    if (this.disconnecting) return this.getStatus();
    const task = this.beginConnectionTask();
    try {
      const pending = this.pending;
      const r = await devicePoll(
        this.opts.clientId,
        pending.deviceCode,
        this.opts.fetchImpl,
        task.signal,
      );
      this.assertConnectionCurrent(task.generation, task.signal);
      if (r.pending) {
        this.cache = { ...this.cache, pending: this.cache.pending };
      } else if (r.token) {
        await this.applyToken(r.token, task);
      } else {
        this.cache = {
          ...this.cache,
          pending: undefined,
          error: r.error ?? "授权失败",
          summary: undefined,
        };
        this.pending = undefined;
      }
    } catch (e) {
      if (!this.isConnectionCurrent(task.generation, task.signal)) return this.getStatus();
      this.cache = { ...this.cache, error: messageOf(e), summary: undefined };
    } finally {
      task.finish();
    }
    this.emit();
    return this.getStatus();
  }

  /** PAT 兜底：用户也可以直接粘贴 token。 */
  async setToken(token: string): Promise<GitHubSyncStatus> {
    if (this.disconnecting) return this.getStatus();
    const task = this.beginConnectionTask();
    try {
      await this.applyToken(token.trim(), task);
    } catch (e) {
      if (!this.isConnectionCurrent(task.generation, task.signal)) return this.getStatus();
      this.cache = { ...this.cache, error: messageOf(e), summary: undefined };
    } finally {
      task.finish();
    }
    this.emit();
    return this.getStatus();
  }

  /**
   * 「测试连接」：仓库地址 + 分支 + Token 三件套。
   *
   * 成功后同时保存配置与令牌，失败只把原因放到 status.error，
   * 不覆盖已经能用的旧连接。
   */
  async test(input: GitHubSyncTestInput): Promise<GitHubSyncStatus> {
    const ref = parseRepoAddress(input.repoUrl);
    const requestedBranch = input.branch.trim();
    if (!ref) {
      this.cache = {
        ...this.cache,
        error: "仓库地址应形如 https://github.com/owner/repo",
        summary: undefined,
      };
      this.emit();
      return this.getStatus();
    }
    if (this.disconnecting) return this.getStatus();

    const typed = input.token?.trim() ?? "";
    const task = this.beginConnectionTask();
    let previousToken: Uint8Array | undefined;
    let tokenSaved = false;
    let previousConfig: GitHubSyncConfig | undefined;
    let previousClient: GitHubClient | undefined;
    let previousPending: DeviceCode | undefined;
    let previousUser: string | undefined;
    let previousCache: GitHubSyncStatus | undefined;
    let mutated = false;
    let recoveredEvidence: string | undefined;
    try {
      let token = typed;
      if (!token) {
        const stored = await this.tokens.read();
        this.assertConnectionCurrent(task.generation, task.signal);
        if (stored.error) {
          this.reportPersistence({
            kind: "token",
            file: this.opts.tokenFile,
            message: stored.error,
            ...(stored.evidencePath ? { evidencePath: stored.evidencePath } : {}),
          });
          throw new Error(stored.error);
        }
        token = stored.token ?? "";
      }
      if (!token) {
        this.cache = { ...this.cache, error: "请填写 GitHub Token", summary: undefined };
        this.emit();
        return this.getStatus();
      }

      const client = this.newClient(token);
      const user = await client.getUser(task.signal);
      this.assertConnectionCurrent(task.generation, task.signal);
      const info = await client.checkRepo(
        ref.owner,
        ref.repo,
        requestedBranch,
        BOOTSTRAP,
        task.signal,
      );
      this.assertConnectionCurrent(task.generation, task.signal);
      const branch = requestedBranch || info.defaultBranch || "main";
      if (typed) {
        previousToken = await this.tokens.snapshot();
        this.assertConnectionCurrent(task.generation, task.signal);
        const saved = await this.tokens.set(typed);
        this.assertConnectionCurrent(task.generation, task.signal);
        tokenSaved = true;
        recoveredEvidence = saved.evidencePath;
      }
      this.assertConnectionCurrent(task.generation, task.signal);
      previousConfig = this.opts.getSettings().sync;
      previousClient = this.client;
      previousPending = this.pending;
      previousUser = this.state.user;
      previousCache = { ...this.cache };
      mutated = true;
      this.client = client;
      this.state.user = user;
      this.pending = undefined;

      this.opts.setSyncConfig({
        enabled: previousConfig?.enabled ?? false,
        syncSettings: previousConfig?.syncSettings ?? true,
        syncCharacters: previousConfig?.syncCharacters ?? true,
        owner: ref.owner,
        repo: ref.repo,
        branch,
      });
      this.cache = {
        ...this.cache,
        connected: true,
        pending: undefined,
        error: undefined,
        summary: `连接正常：${user} · ${ref.owner}/${ref.repo}@${branch}${
          info.branchCreated ? "（已创建分支）" : ""
        }`,
      };
      await this.saveState(() => this.isConnectionCurrent(task.generation, task.signal));
      this.assertConnectionCurrent(task.generation, task.signal);
      mutated = false;
      if (recoveredEvidence) {
        this.reportPersistence(
          {
            kind: "token",
            file: this.opts.tokenFile,
            message: "旧令牌损坏或无法解密，已保留证据并写入新令牌",
            evidencePath: recoveredEvidence,
            recovered: true,
          },
          { setError: false },
        );
      }
    } catch (e) {
      if (!this.isConnectionCurrent(task.generation, task.signal)) return this.getStatus();
      let failureMessage = messageOf(e);
      if (mutated) {
        this.client = previousClient;
        this.pending = previousPending;
        this.state.user = previousUser;
        this.opts.setSyncConfig(previousConfig);
        if (previousCache) this.cache = previousCache;
        if (tokenSaved) {
          try {
            await this.tokens.restore(previousToken);
          } catch (rollbackError) {
            if (!this.isConnectionCurrent(task.generation, task.signal)) return this.getStatus();
            failureMessage = `${failureMessage}；恢复旧令牌失败：${messageOf(rollbackError)}`;
          }
          if (!this.isConnectionCurrent(task.generation, task.signal)) return this.getStatus();
        }
      }
      // 失败时不能继续展示上一次的成功摘要，否则界面会同时出现“连接正常”和报错。
      this.cache = { ...this.cache, error: failureMessage, summary: undefined };
    } finally {
      task.finish();
    }
    this.emit();
    return this.getStatus();
  }

  private async applyToken(
    token: string,
    task: { generation: number; signal: AbortSignal },
  ): Promise<void> {
    if (!token) throw new Error("令牌为空");
    const client = this.newClient(token);
    const user = await client.getUser(task.signal);
    this.assertConnectionCurrent(task.generation, task.signal);
    const saved = await this.tokens.set(token);
    this.assertConnectionCurrent(task.generation, task.signal);
    if (saved.evidencePath) {
      this.reportPersistence(
        {
          kind: "token",
          file: this.opts.tokenFile,
          message: "旧令牌损坏或无法解密，已保留证据并写入新令牌",
          evidencePath: saved.evidencePath,
          recovered: true,
        },
        { setError: false },
      );
    }
    this.client = client;
    this.state.user = user;
    this.pending = undefined;
    this.cache = { ...this.cache, connected: true, pending: undefined, error: undefined };
    await this.saveState(() => this.isConnectionCurrent(task.generation, task.signal));
    this.assertConnectionCurrent(task.generation, task.signal);
  }

  async configure(config: GitHubSyncConfig): Promise<GitHubSyncStatus> {
    this.opts.setSyncConfig(config);
    this.emit();
    return this.getStatus();
  }

  async disconnect(): Promise<GitHubSyncStatus> {
    this.disconnecting = true;
    this.connectionGeneration += 1;
    this.syncGeneration += 1;
    for (const controller of [...this.authControllers]) controller.abort();
    const stateLoad = this.stateLoading;
    const inFlight = this.syncInFlight;
    inFlight?.controller.abort();
    if (stateLoad) await stateLoad.catch(() => undefined);
    this.pending = undefined;
    this.client = undefined;
    this.state.user = undefined;
    this.state.lastSyncAt = undefined;
    this.state.lastSynced = undefined;
    this.opts.setSyncConfig(undefined);
    this.cache = { configured: false, connected: false, syncing: false };
    this.emit();
    try {
      if (inFlight) await inFlight.promise.catch(() => undefined);
      if (this.syncInFlight === inFlight) this.syncInFlight = undefined;
      try {
        await this.tokens.clear();
      } catch (error) {
        this.reportPersistence({
          kind: "token",
          file: this.opts.tokenFile,
          message: `清除本机 GitHub 令牌失败：${messageOf(error)}`,
          error,
        });
      }
      try {
        await this.saveState();
      } catch {
        /* saveState 已把失败写入 status.error 并上报诊断 */
      }
    } finally {
      this.disconnecting = false;
    }
    this.emit();
    return this.getStatus();
  }

  /** 立即同步：按总开关与两个分项决定拉设置、推/拉角色包。 */
  async syncNow(): Promise<GitHubSyncStatus> {
    await this.ensureState();
    if (this.disconnecting || this.syncInFlight || this.cache.syncing) return this.getStatus();
    let client: GitHubClient;
    let config: GitHubSyncConfig;
    let selection: ReturnType<typeof syncSelection>;
    try {
      const settings = this.opts.getSettings();
      if (!settings.sync?.enabled) {
        this.cache = {
          ...this.cache,
          syncing: false,
          error: undefined,
          summary: "多设备同步已关闭",
        };
        this.emit();
        return this.getStatus();
      }
      config = this.config();
      selection = syncSelection(config);
      if (!selection.settings && !selection.characters) {
        this.cache = {
          ...this.cache,
          syncing: false,
          error: undefined,
          summary: config.enabled ? "没有选择同步内容" : "多设备同步已关闭",
        };
        this.emit();
        return this.getStatus();
      }
      client = this.ensureClient();
    } catch (e) {
      this.cache = {
        ...this.cache,
        syncing: false,
        error: messageOf(e),
        summary: undefined,
      };
      this.emit();
      return this.getStatus();
    }

    const generation = ++this.syncGeneration;
    const controller = new AbortController();
    this.cache = { ...this.cache, syncing: true, error: undefined, summary: undefined };
    this.emit();
    const promise = this.runSync(generation, controller.signal, client, config, selection);
    this.syncInFlight = { controller, promise };
    try {
      await promise;
    } finally {
      if (this.syncInFlight?.promise === promise) this.syncInFlight = undefined;
    }
    return this.getStatus();
  }

  private isCurrent(generation: number, signal: AbortSignal): boolean {
    return generation === this.syncGeneration && !signal.aborted;
  }

  private assertCurrent(generation: number, signal: AbortSignal): void {
    if (this.isCurrent(generation, signal)) return;
    const error = new Error("同步已取消");
    error.name = "AbortError";
    throw error;
  }

  private rememberFailure(error: unknown): GitHubSyncFailureContext | undefined {
    if (!(error instanceof GitHubSyncDocumentError)) return undefined;
    const failure: GitHubSyncFailureContext = {
      at: Date.now(),
      file: error.file,
      reason: error.reason,
      ...(error.remoteSha ? { remoteSha: error.remoteSha } : {}),
      contentSha256: error.contentSha256,
      byteLength: error.snapshot.byteLength,
    };
    this.lastFailure = failure;
    this.lastFailureBytes = error.snapshot.slice();
    return failure;
  }

  private async runSync(
    generation: number,
    signal: AbortSignal,
    client: GitHubClient,
    config: GitHubSyncConfig,
    selection: ReturnType<typeof syncSelection>,
  ): Promise<void> {
    try {
      // 分支可能在连接之后被删掉，或配置是别的设备同步过来的：写入前先确保它存在。
      const branchCreated = await client.ensureBranch(
        config.owner,
        config.repo,
        config.branch,
        "",
        BOOTSTRAP,
        signal,
      );
      this.assertCurrent(generation, signal);

      const deferred = selection.settings
        ? await this.syncSettings(client, config, signal)
        : undefined;
      this.assertCurrent(generation, signal);
      const packs = selection.characters
        ? await this.syncPacks(client, config, signal)
        : { uploaded: 0, downloaded: 0, notes: [] };
      this.assertCurrent(generation, signal);
      if (deferred) {
        const ok = await this.opts.applyCharacterId(deferred);
        this.assertCurrent(generation, signal);
        if (!ok) packs.notes.push(`角色 ${deferred} 还没安装，已跳过切换`);
      }

      const previousSynced = this.state.lastSynced;
      const previousSyncAt = this.state.lastSyncAt;
      if (selection.settings) this.state.lastSynced = snapshotOf(this.opts.getSettings());
      this.state.lastSyncAt = Date.now();
      try {
        await this.saveState(() => this.isCurrent(generation, signal));
      } catch (error) {
        this.state.lastSynced = previousSynced;
        this.state.lastSyncAt = previousSyncAt;
        throw error;
      }
      this.assertCurrent(generation, signal);
      this.cache = {
        ...this.cache,
        syncing: false,
        connected: true,
        lastSyncAt: this.state.lastSyncAt,
        summary: [
          selection.settings ? "设置已同步" : "已跳过设置",
          branchCreated ? `已创建分支 ${config.branch}` : "",
          selection.characters
            ? [
                packs.uploaded ? `上传 ${packs.uploaded} 个角色包` : "",
                packs.downloaded ? `下载 ${packs.downloaded} 个角色包` : "",
              ]
                .filter(Boolean)
                .join(" · ") || "角色已同步"
            : "已跳过角色",
          deferred ? "已合并当前角色" : "",
          ...packs.notes,
        ]
          .filter(Boolean)
          .join(" · ") || "设置已同步",
      };
      this.emit();
    } catch (e) {
      // 断连会递增代次并中止在途任务；旧代次不得把错误、连接态或同步时间写回来。
      if (!this.isCurrent(generation, signal)) return;
      const failure = this.rememberFailure(e);
      if (failure) {
        try {
          this.opts.onFailure?.(e, failure, this.lastFailureBytes?.slice());
        } catch {
          /* 诊断上报失败不能覆盖同步错误 */
        }
      }
      this.cache = { ...this.cache, syncing: false, error: messageOf(e), summary: undefined };
      this.emit();
    }
  }

  /** 拉/推设置，返回需要等角色包落地后再切换的 characterId。 */
  private async syncSettings(
    client: GitHubClient,
    config: GitHubSyncConfig,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    throwIfAborted(signal);
    const remoteFile = await client.getFile(
      config.owner,
      config.repo,
      SETTINGS_FILE,
      config.branch,
      signal,
    );
    throwIfAborted(signal);
    const remote = remoteFile
      ? parseSettingsDoc(remoteFile.bytes, remoteFile.sha)
      : undefined;

    const merged = mergeSettings(
      remote,
      snapshotOf(this.opts.getSettings()),
      this.state.lastSynced,
      this.opts.getSettings().deviceId ?? "local",
      Date.now(),
    );

    let deferred = merged.apply.characterId;
    const { characterId: _drop, ...rest } = merged.apply;
    if (Object.keys(rest).length) {
      throwIfAborted(signal);
      this.opts.applySettings(rest);
    }

    const bytes = new TextEncoder().encode(JSON.stringify(merged.doc, null, 2));
    // 没有变化就不要制造空提交：启动同步和手动同步都可能频繁触发。
    if (!remoteFile || !sameBytes(bytes, remoteFile.bytes)) {
      throwIfAborted(signal);
      let conflictApply: Partial<LocalSnapshot> | undefined;
      await this.putWithRetry(
        client,
        config,
        SETTINGS_FILE,
        bytes,
        remoteFile?.sha,
        async () => {
          const rebuilt = await this.buildSettingsDoc(client, config, signal);
          conflictApply = rebuilt.apply;
          return { bytes: rebuilt.bytes, sha: rebuilt.sha };
        },
        signal,
      );
      if (conflictApply) {
        deferred = conflictApply.characterId;
        const { characterId: _deferred, ...conflictRest } = conflictApply;
        if (Object.keys(conflictRest).length) {
          throwIfAborted(signal);
          this.opts.applySettings(conflictRest);
        }
      }
    }
    return deferred;
  }

  /** 冲突时重新拉取并合并，返回要写的字节。 */
  private async buildSettingsDoc(
    client: GitHubClient,
    config: GitHubSyncConfig,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; sha?: string; apply: Partial<LocalSnapshot> }> {
    throwIfAborted(signal);
    const file = await client.getFile(
      config.owner,
      config.repo,
      SETTINGS_FILE,
      config.branch,
      signal,
    );
    throwIfAborted(signal);
    const remote = file ? parseSettingsDoc(file.bytes, file.sha) : undefined;
    const merged = mergeSettings(
      remote,
      snapshotOf(this.opts.getSettings()),
      this.state.lastSynced,
      this.opts.getSettings().deviceId ?? "local",
      Date.now(),
    );
    return {
      bytes: new TextEncoder().encode(JSON.stringify(merged.doc, null, 2)),
      sha: file?.sha,
      apply: merged.apply,
    };
  }

  private async syncPacks(
    client: GitHubClient,
    config: GitHubSyncConfig,
    signal?: AbortSignal,
  ): Promise<{ uploaded: number; downloaded: number; notes: string[] }> {
    const notes: string[] = [];
    throwIfAborted(signal);
    const indexFile = await client.getFile(
      config.owner,
      config.repo,
      INDEX_FILE,
      config.branch,
      signal,
    );
    throwIfAborted(signal);
    const index = indexFile
      ? parseIndex(indexFile.bytes, indexFile.sha)
      : { schema: 1 as const, characters: {} };

    let uploaded = 0;
    let downloaded = 0;
    let indexChanged = false;

    throwIfAborted(signal);
    const installed = await this.opts.listInstalled();
    throwIfAborted(signal);
    const localKey = new Set(
      installed
        .filter((c) => c.meta.packId && c.meta.version)
        .map((c) => `${c.meta.packId}@${c.meta.version}`),
    );
    const highestLocal = new Map<string, string>();
    let legacy = 0;
    for (const c of installed) {
      const packId = c.meta.packId;
      const version = c.meta.version;
      if (!packId || !version) {
        if (c.meta.source !== "builtin") legacy += 1;
        continue;
      }
      const known = highestLocal.get(packId);
      if (!known || compareSemver(version, known) > 0) highestLocal.set(packId, version);
    }

    // 推：本机有、远端 index 没有的版本
    for (const c of installed) {
      throwIfAborted(signal);
      const packId = c.meta.packId;
      const version = c.meta.version;
      if (!packId || !version || c.meta.source === "builtin") continue;
      const versions = index.characters[packId]?.versions ?? [];
      if (versions.includes(version)) continue;

      const assetPath = path.join(this.opts.charactersRoot, c.id, "pack.zip");
      let bytes: Uint8Array;
      if (existsSync(assetPath)) {
        bytes = new Uint8Array(await readFile(assetPath));
        throwIfAborted(signal);
      } else {
        // 旧版本安装时还没有 pack.zip；从安装目录重建，避免角色永远同步不出去。
        try {
          bytes = (await this.opts.buildExport(c.id)).bytes;
          notes.push(`${c.name} 原包缺失，已从安装目录重建后上传`);
        } catch (e) {
          throwIfAborted(signal);
          notes.push(`${c.name} 缺少 pack.zip，重建失败：${messageOf(e)}`);
          continue;
        }
        throwIfAborted(signal);
      }
      const tag = `pack-${packId}-v${version}`;
      throwIfAborted(signal);
      let release = await client.getReleaseByTag(config.owner, config.repo, tag, signal);
      throwIfAborted(signal);
      if (!release) {
        release = await client.createRelease(
          config.owner,
          config.repo,
          tag,
          `${c.name} ${version}`,
          signal,
        );
        throwIfAborted(signal);
      }
      const assetName = `${packId}-${version}.petpkg`;
      if (!release.assets.some((a) => a.name === assetName)) {
        await client.uploadAsset(release.uploadUrl, assetName, bytes, signal);
        throwIfAborted(signal);
        uploaded += 1;
      }
      // 资产可能上次已经上传成功但索引没写成功；只要索引缺这一版，就要补写。
      indexChanged = true;
      index.characters[packId] = {
        versions: [...(index.characters[packId]?.versions ?? []), version].sort(compareSemver),
      };
    }

    if (indexChanged) {
      throwIfAborted(signal);
      await this.putWithRetry(
        client,
        config,
        INDEX_FILE,
        new TextEncoder().encode(JSON.stringify(index, null, 2)),
        indexFile?.sha,
        async () => {
          throwIfAborted(signal);
          const fresh = await client.getFile(
            config.owner,
            config.repo,
            INDEX_FILE,
            config.branch,
            signal,
          );
          throwIfAborted(signal);
          const merged = fresh
            ? parseIndex(fresh.bytes, fresh.sha)
            : { schema: 1 as const, characters: {} };
          for (const [id, v] of Object.entries(index.characters)) {
            const set = new Set([...(merged.characters[id]?.versions ?? []), ...v.versions]);
            merged.characters[id] = { versions: [...set].sort(compareSemver) };
          }
          return {
            bytes: new TextEncoder().encode(JSON.stringify(merged, null, 2)),
            sha: fresh?.sha,
          };
        },
        signal,
      );
      throwIfAborted(signal);
    }

    // 拉：每个角色只取 index 里的最新版本；本机没有这个版本就下载
    throwIfAborted(signal);
    const latestFile = await client.getFile(
      config.owner,
      config.repo,
      INDEX_FILE,
      config.branch,
      signal,
    );
    throwIfAborted(signal);
    const latestIndex = latestFile ? parseIndex(latestFile.bytes, latestFile.sha) : index;
    for (const [packId, info] of Object.entries(latestIndex.characters)) {
      throwIfAborted(signal);
      const latest = [...info.versions].sort(compareSemver).at(-1);
      if (!latest) continue;
      // 远端 index 可能暂时落后（例如本机某个版本上传失败）：不要因此降级本地角色。
      const localVersion = highestLocal.get(packId);
      if (localVersion && compareSemver(latest, localVersion) <= 0) continue;
      if (localKey.has(`${packId}@${latest}`)) continue;

      const tag = `pack-${packId}-v${latest}`;
      const release = await client.getReleaseByTag(config.owner, config.repo, tag, signal);
      throwIfAborted(signal);
      if (!release) {
        notes.push(`${packId} ${latest} 的远端包不存在`);
        continue;
      }
      const asset = release.assets.find((a) => a.name === `${packId}-${latest}.petpkg`);
      if (!asset) {
        notes.push(`${packId} ${latest} 缺少安装包`);
        continue;
      }
      const expectedDigest = asset.digest ? parseAssetDigest(asset.digest) : undefined;
      const bytes = await client.downloadAsset(config.owner, config.repo, asset.id, signal);
      throwIfAborted(signal);
      verifySyncedPack(bytes, {
        packId,
        version: latest,
        ...(expectedDigest ? { digest: expectedDigest } : {}),
        ...(asset.size !== undefined ? { size: asset.size } : {}),
      });
      await this.opts.importPack(bytes, {
        expectedPackId: packId,
        targetId: packId,
        source: "sync",
      });
      throwIfAborted(signal);
      downloaded += 1;
    }

    if (legacy > 0) {
      notes.push(`${legacy} 个旧格式角色没有 id/version，未参与同步`);
    }
    return { uploaded, downloaded, notes };
  }

  /** Contents API 的乐观并发：409/422 时重新构建并重试。 */
  private async putWithRetry(
    client: GitHubClient,
    config: GitHubSyncConfig,
    file: string,
    bytes: Uint8Array,
    sha: string | undefined,
    rebuild: () => Promise<{ bytes: Uint8Array; sha?: string }>,
    signal?: AbortSignal,
  ): Promise<void> {
    let current: { bytes: Uint8Array; sha?: string } = { bytes, sha };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      throwIfAborted(signal);
      try {
        await client.putFile(
          config.owner,
          config.repo,
          file,
          current.bytes,
          "lingwu: sync",
          config.branch,
          current.sha,
          signal,
        );
        throwIfAborted(signal);
        return;
      } catch (e) {
        const conflict =
          e instanceof GitHubError &&
          (e.status === 409 || (e.status === 422 && /sha/i.test(e.message)));
        if (!conflict) throw e;
        throwIfAborted(signal);
        current = await rebuild();
        throwIfAborted(signal);
      }
    }
    throw new Error("同步冲突次数过多，请稍后再试");
  }
}

function parseSettingsDoc(
  bytes: Uint8Array,
  remoteSha?: string,
  file = SETTINGS_FILE,
): SyncSettingsDoc {
  const json = parseDocumentObject(bytes, file, remoteSha);
  if (json.schema !== 1) {
    throw new GitHubSyncDocumentError(file, "schema 版本不受支持", bytes, remoteSha);
  }
  assertOnlyKeys(json, ["schema", "fields"], file, bytes, remoteSha);
  if (!isPlainRecord(json.fields)) {
    throw new GitHubSyncDocumentError(file, "fields 不是对象", bytes, remoteSha);
  }
  const allowedFields = new Set<string>(SYNC_FIELDS);
  for (const [name, field] of Object.entries(json.fields)) {
    if (!allowedFields.has(name)) {
      throw new GitHubSyncDocumentError(file, `包含未知设置字段「${name}」`, bytes, remoteSha);
    }
    const reason = settingsFieldProblem(name, field);
    if (reason) throw new GitHubSyncDocumentError(file, reason, bytes, remoteSha);
  }
  return json as unknown as SyncSettingsDoc;
}

function parseIndex(
  bytes: Uint8Array,
  remoteSha?: string,
  file = INDEX_FILE,
): SyncPackIndex {
  const json = parseDocumentObject(bytes, file, remoteSha);
  if (json.schema !== 1) {
    throw new GitHubSyncDocumentError(file, "schema 版本不受支持", bytes, remoteSha);
  }
  assertOnlyKeys(json, ["schema", "characters"], file, bytes, remoteSha);
  if (!isPlainRecord(json.characters)) {
    throw new GitHubSyncDocumentError(file, "characters 不是对象", bytes, remoteSha);
  }
  const characters: SyncPackIndex["characters"] = {};
  for (const [id, entry] of Object.entries(json.characters)) {
    if (!id.trim()) {
      throw new GitHubSyncDocumentError(file, "角色索引包含空 id", bytes, remoteSha);
    }
    if (id !== id.trim()) {
      throw new GitHubSyncDocumentError(file, `角色 id「${id}」含首尾空白`, bytes, remoteSha);
    }
    if (!isPlainRecord(entry)) {
      throw new GitHubSyncDocumentError(file, `角色 ${id} 的索引项不是对象`, bytes, remoteSha);
    }
    assertOnlyKeys(entry, ["versions"], file, bytes, remoteSha, `角色 ${id} 的索引项`);
    if (!Array.isArray(entry.versions)) {
      throw new GitHubSyncDocumentError(file, `角色 ${id} 的 versions 不是数组`, bytes, remoteSha);
    }
    const versions: string[] = [];
    for (const version of entry.versions) {
      if (typeof version !== "string" || !version.trim() || version !== version.trim()) {
        throw new GitHubSyncDocumentError(
          file,
          `角色 ${id} 的版本号不是合法非空字符串`,
          bytes,
          remoteSha,
        );
      }
      versions.push(version);
    }
    characters[id] = { versions };
  }
  return { schema: 1, characters };
}

function parseAssetDigest(digest: string): string {
  const match = /^sha256:([0-9a-f]{64})$/i.exec(digest.trim());
  if (!match) {
    throw new Error(`远端角色包摘要格式不受支持：${digest.slice(0, 40)}`);
  }
  return match[1]!.toLowerCase();
}

function inspectSyncedPack(bytes: Uint8Array): { packId: string; version: string } {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name.replace(/\\/g, "/").normalize("NFC");
        if (name !== "character.json" && name !== "states.json") return false;
        if (file.originalSize > 2 * 1024 * 1024) {
          throw new Error("角色包清单超过 2MB 上限");
        }
        return true;
      },
    });
  } catch (error) {
    throw new Error(`远端角色包不是有效的 zip：${messageOf(error)}`);
  }
  const manifests = new Map<string, Uint8Array>();
  for (const [name, data] of Object.entries(files)) {
    manifests.set(name.replace(/\\/g, "/").normalize("NFC"), data);
  }
  const manifest = manifests.get("character.json") ?? manifests.get("states.json");
  if (!manifest) throw new Error("远端角色包缺少 character.json 或 states.json");
  let json: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(manifest)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("清单不是对象");
    }
    json = parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`远端角色包清单无法解析：${messageOf(error)}`);
  }
  const format = typeof json.format === "string" ? json.format.trim() : "";
  if (!format.startsWith("homeport-pack/")) {
    throw new Error(`远端角色包格式不受同步支持：${format || "未声明"}`);
  }
  const packId = typeof json.id === "string" ? json.id.trim() : "";
  const version = typeof json.version === "string" ? json.version.trim() : "";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(packId)) {
    throw new Error("远端角色包缺少合法 id");
  }
  if (!/^[0-9]+(\.[0-9]+){0,3}(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error("远端角色包缺少合法 version");
  }
  return { packId, version };
}

function verifySyncedPack(
  bytes: Uint8Array,
  expected: { packId: string; version: string; digest?: string; size?: number },
): void {
  if (expected.size !== undefined && bytes.byteLength !== expected.size) {
    throw new Error(
      `角色包大小不一致（期望 ${expected.size}，实际 ${bytes.byteLength}），已拒绝安装`,
    );
  }
  if (expected.digest) {
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expected.digest) {
      throw new Error("远端角色包摘要不匹配，已拒绝安装");
    }
  }
  const identity = inspectSyncedPack(bytes);
  if (identity.packId !== expected.packId) {
    throw new Error(
      `远端角色包 id 不一致（期望 ${expected.packId}，实际 ${identity.packId}），已拒绝安装`,
    );
  }
  if (identity.version !== expected.version) {
    throw new Error(
      `远端角色包版本不一致（期望 ${expected.version}，实际 ${identity.version}），已拒绝安装`,
    );
  }
}

function parseDocumentObject(
  bytes: Uint8Array,
  file: string,
  remoteSha?: string,
): Record<string, unknown> {
  let value: unknown;
  try {
    const text = new TextDecoder().decode(bytes).replace(/^\uFEFF/, "");
    value = JSON.parse(text);
  } catch {
    throw new GitHubSyncDocumentError(file, "内容不是合法 JSON", bytes, remoteSha);
  }
  if (!isPlainRecord(value)) {
    throw new GitHubSyncDocumentError(file, "顶层必须是 JSON 对象", bytes, remoteSha);
  }
  return value;
}

function assertOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  file: string,
  bytes: Uint8Array,
  remoteSha?: string,
  label = "顶层",
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) {
    throw new GitHubSyncDocumentError(
      file,
      `${label}包含未知字段「${unknown}」，无法安全重写`,
      bytes,
      remoteSha,
    );
  }
}

function settingsFieldProblem(name: string, field: unknown): string | undefined {
  if (!isPlainRecord(field)) return `${name} 字段不是对象`;
  const unknown = Object.keys(field).find((key) => !["value", "at", "by"].includes(key));
  if (unknown) return `${name} 字段包含未知属性「${unknown}」`;
  if (typeof field.at !== "number" || !Number.isFinite(field.at)) {
    return `${name}.at 不是有限数字`;
  }
  if (typeof field.by !== "string") return `${name}.by 不是字符串`;
  const value = field.value;
  switch (name) {
    case "theme":
      if (value !== "auto" && value !== "light" && value !== "dark") {
        return "theme 值不合法";
      }
      break;
    case "appearance": {
      if (!isPlainRecord(value) || value.version !== 2) return "appearance 版本不合法";
      if (!getOfficialTheme(String(value.themeId))) return "appearance 主题不合法";
      normalizeAppearance(value as never);
      break;
    }
    case "skin":
      if (!isSkinPref(value)) return "skin 值不合法";
      break;
    case "pattern":
      if (!isPatternPref(value)) return "pattern 值不合法";
      break;
    case "scale":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return "scale 值不是有限数字";
      }
      break;
    case "autostart":
    case "showPet":
      if (typeof value !== "boolean") return `${name} 值不是布尔值`;
      break;
    case "characterId":
      if (typeof value !== "string") return "characterId 值不是字符串";
      break;
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error("同步已取消");
  error.name = "AbortError";
  throw error;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

