/**
 * 本地热更新。
 *
 * 为什么不做联网自动更新：一阶段只内测、不签名、不做安装包，装一个 updater
 * 只会带来「更新失败后应用打不开」这一类问题。所以这里只做**本地**通道：
 * 你把一个更新包放进目录，应用自己发现、自己换，不用关程序。
 *
 * 两条铁律：
 *  - **内容即真相**。包能不能热，看 zip 里实际有什么目录，不看 update.json 自述的
 *    `requiresRestart`。自述字段会说谎，解压结果不会。
 *  - **先写后换，永远留退路**。任何一次应用都是 staging → applied，换下来的先落
 *    previous。桌面上的那只不能因为一次坏更新变成白屏。
 *
 * 目录约定（都在 userData 下，不碰安装目录）：
 *   updates/update.json         投递清单：版本、日期、说明、包文件名
 *   updates/<包名>.zip          包：renderer/... characters/...（可选的 main/ preload/）
 *   update/state.json           唯一真相：当前版本、上一版、是否待验证
 *   update/applied/renderer/    已应用的渲染层（优先生效）
 *   update/previous/renderer/   回滚目标（只留一份）
 *   update/staging/             解压中；启动时无条件清掉
 *   update/broken/<时间戳>/      回滚下来的坏版本，留证据，只保留最近两份
 *
 * **这个文件不许 import electron。** 所有需要窗口的判定都在 main.ts，
 * 这样 §九 的十几个用例才能用普通 node 跑。
 */

import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "./atomic-file";
import {
  installEntries,
  recoverCharacterTransactions,
  removeInstalled,
  rollbackInstalled,
} from "./character-store";
import type { DiagnosticLevel } from "./diagnostics";
import { readZipSafely } from "./zip-safe";
import { verifySignature } from "./remote-update";
import type { ApplyResult, UpdateChanges, UpdateState } from "../shared/ipc";

/** 编译进主进程的版本。热更新后实际生效的版本可能比它新。 */
export const APP_VERSION = "0.12.0";

/** 包内必须齐全的文件。缺一个就整包拒绝——不做"部分应用"。 */
const REQUIRED = [
  "renderer/debug/index.html",
  "renderer/debug/debug.js",
  "renderer/pet/index.html",
  "renderer/pet/pet.js",
];

/**
 * 一次应用要跨过四步，每一步都可能慢：解压、落角色、换渲染层、写状态。
 * 把它们叫出名字，是因为"正在更新"这四个字在卡住时什么都说明不了。
 */
export type ApplyStage = "extract" | "characters" | "swap" | "state";

/** 超过这么久还没推进到下一阶段，就当它卡了（不中断，只如实说）。 */
export const STUCK_AFTER_MS = 90_000;

/** 投递箱补查周期。本地目录，成本只有一次 stat 与一次版本比较。 */
export const PERIODIC_CHECK_MS = 3 * 60_000;

const ALLOWED_EXT = /\.(html|css|js|json|woff2|woff|png|jpe?g|webp|svg|gif|webm|mp4)$/i;

const KEEP_BROKEN = 2;
/**
 * `pendingVerify` 的启动重试次数。
 *
 * 计划内重启（主进程更新）和“验证前崩溃”都会留下这个标记，所以不能在
 * init 里一看到就回滚——那会把成功的主进程更新也回滚掉。给新版本几次
 * 真正启动的机会：每次启动 attempts + 1，只有连续失败到上限才回滚。
 */
const MAX_VERIFY_ATTEMPTS = 3;

interface Manifest {
  version?: string;
  releasedAt?: string;
  notes?: string[];
  files?: string;
  requiresRestart?: boolean;
  allowDowngrade?: boolean;
  sha256?: string;
  /** Ed25519 签名（base64 或 `ed25519:` 前缀）；配置了 trustedKeys 时必填。 */
  signature?: string;
}

interface PersistedState {
  version: string;
  appliedAt: number;
  previous?: { version: string; appliedAt: number };
  pendingVerify?: boolean;
  /** 已尝试启动验证的次数；成功确认后清零。 */
  verifyAttempts?: number;
  /**
   * 这次更新落下的角色热更 id（`hot_*`）。
   *
   * 渲染层更新不一定重启进程，所以不能只靠内存里的 `changes` 判断
   * “要不要把当前内置角色切到新资源”。把它随 state.json 一起持久化，
   * 计划内重启（主进程更新）之后仍然知道该切哪只。
   */
  characters?: string[];
  /** 历次热更新管理过的角色 id 累积值，供安装包升级时统一清理旧 hot_*。 */
  hotCharacters?: string[];
  /** 当前这一代更新落盘前的外部文件基线，供主动回退恢复角色与主进程文件。 */
  rollback?: UpdateRollbackSnapshot;
}

interface UpdateTransactionCharacter {
  id: string;
  oldDirExists: boolean;
  oldIndexSha256?: string;
  newIndexSha256?: string;
}

type MainFileBucket = "main" | "preload";

interface UpdateTransactionMainFile {
  bucket: MainFileBucket;
  rel: string;
  existed: boolean;
}

interface UpdateRollbackSnapshot {
  /** `update/rollback/<name>/` 下的主进程文件备份目录。 */
  mainBackupDir?: string;
  mainFiles?: UpdateTransactionMainFile[];
  characters?: UpdateTransactionCharacter[];
}

interface ApplyUpdateTransaction {
  version: 1;
  id: string;
  op: "apply";
  startedAt: number;
  priorState?: PersistedState;
  nextState: PersistedState;
  previousBackup?: string;
  characters: UpdateTransactionCharacter[];
  mainFiles?: UpdateTransactionMainFile[];
  requiresRestart: boolean;
  hadApplied: boolean;
  hadPrevious: boolean;
}

interface RollbackUpdateTransaction {
  version: 1;
  id: string;
  op: "rollback";
  startedAt: number;
  priorState?: PersistedState;
  targetState?: PersistedState;
  brokenStamp: string;
  rollback?: UpdateRollbackSnapshot;
}

type UpdateTransaction = ApplyUpdateTransaction | RollbackUpdateTransaction;

interface RendererMarker {
  id: string;
  version: string;
  appliedAt: number;
}

const RENDERER_MARKER = ".update-transaction.json";
const MAIN_BACKUP_DIR = ".main-backup";

type UpdateOperation = "init" | "check" | "apply" | "rollback" | "confirm" | "flow";

export interface UpdateRecoveryResult {
  operation: "apply" | "rollback";
  status: "committed" | "rolled-back" | "cleaned" | "failed";
  detail?: string;
}

/** 回退结果：区分“已回退到安装版（无热更根）”与“真正失败”。 */
export interface RollbackResult {
  ok: boolean;
  rendererRoot?: string;
  /** 是否同时还原了开发态 main/preload，调用方需要重启进程才真正生效。 */
  restoredMain?: boolean;
  version: string;
  message: string;
}

/** 解压并归类之后的结果。纯数据，单测直接打它。 */
export interface PackPlan {
  renderer: Record<string, Uint8Array>;
  characters: { name: string; files: Record<string, Uint8Array> }[];
  main: Record<string, Uint8Array>;
  preload: Record<string, Uint8Array>;
  changes: UpdateChanges;
  hasRequired: boolean;
  ignored: number;
}

interface Pending {
  manifest: Manifest;
  zipPath: string;
  files: Record<string, Uint8Array>;
  plan: PackPlan;
  size: number;
  mtimeMs: number;
}

const EMPTY_CHANGES: UpdateChanges = { renderer: 0, characters: 0, main: 0, preload: 0 };

export class UpdateService {
  private state: UpdateState;
  private persisted: PersistedState | undefined;
  private pending: Pending | undefined;
  private watcher: FSWatcher | undefined;
  private onChange: ((s: UpdateState) => void) | undefined;
  private applying = false;
  private activeOperation: UpdateOperation | undefined;
  private readonly flowContext = new AsyncLocalStorage<symbol>();
  private activeFlowToken: symbol | undefined;
  private queueTail: Promise<void> = Promise.resolve();
  private queuedOperations = 0;
  private flowOperationTail: Promise<void> = Promise.resolve();
  private periodic: NodeJS.Timeout | undefined;
  private stageStartedAt = 0;
  /** 上次更新事务未能安全收口：启动阶段不得优先加载可能不一致的 applied。 */
  private recoveryBlocked = false;
  /** 角色库事务恢复失败时，启动阶段同样不得继续推进更新。 */
  private characterRecoveryBlocked = false;
  /** state.json 存在但不可读：保留现场，不能误用 applied 或覆盖状态。 */
  private stateUnreadable = false;
  /** 升级后的二进制若未能归档旧热更新，启动时必须强制回落安装目录。 */
  private staleHotStateBlocked = false;

  constructor(
    private readonly opts: {
      /** 投递箱：update.json 与 zip 放这儿。 */
      inboxDir: string;
      /** 已应用区根目录（`update/`）。 */
      appliedDir: string;
      /** 打包态：动了主进程只能换安装包。 */
      packaged: boolean;
      /** 角色落到哪儿；不传就跳过 characters/（单测用）。 */
      charactersRoot?: string;
      /** 开发态覆盖 dist/main、dist/preload 的根（`apps/desktop/dist`）。 */
      devDistRoot?: string;
      /** 关键失败写入统一诊断日志；不传时只走原有状态与 console。 */
      onDiagnostic?: (
        level: DiagnosticLevel,
        event: string,
        data?: Record<string, unknown>,
        error?: unknown,
      ) => void;
      /** 旧热更新角色被隔离后通知宿主修正当前角色偏好。 */
      onStaleHotCharacters?: (ids: string[]) => void | Promise<void>;
      /** 本地热更新清单的可选 Ed25519 公钥（PEM）；配置后清单签名必须通过。 */
      trustedKeys?: readonly string[];
    },
  ) {
    this.state = {
      phase: "idle",
      version: APP_VERSION,
      current: APP_VERSION,
      releasedAt: undefined,
      notes: [],
      requiresRestart: false,
      changes: { ...EMPTY_CHANGES },
      previous: undefined,
      appliedAt: undefined,
      error: undefined,
      inboxDir: opts.inboxDir,
      stage: undefined,
      stageStartedAt: undefined,
      stuck: false,
    };
  }

  private report(
    level: DiagnosticLevel,
    event: string,
    data?: Record<string, unknown>,
    error?: unknown,
  ): void {
    try {
      this.opts.onDiagnostic?.(level, event, data, error);
    } catch {
      /* 诊断上报失败不能反向影响更新状态机 */
    }
  }

  private isInsideFlow(): boolean {
    const token = this.flowContext.getStore();
    return token !== undefined && token === this.activeFlowToken;
  }

  private enqueue<T>(
    operation: UpdateOperation,
    task: () => Promise<T>,
  ): Promise<T> {
    this.queuedOperations += 1;
    const run = this.queueTail.then(async () => {
      this.queuedOperations -= 1;
      this.activeOperation = operation;
      try {
        return await task();
      } finally {
        if (this.activeOperation === operation) this.activeOperation = undefined;
      }
    });
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private runOperation<T>(
    operation: UpdateOperation,
    task: () => Promise<T>,
  ): Promise<T> {
    if (this.isInsideFlow()) {
      const run = this.flowOperationTail.then(() => task());
      this.flowOperationTail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    }
    return this.enqueue(operation, task);
  }

  /**
   * 串行化外部整段更新流程（应用、加载渲染层、健康检查、确认）。
   * 流程内调用 check/apply/rollback/confirm 直接复用当前租约；流程外调用按 FIFO 排队。
   */
  async runFlow<T>(task: () => T | Promise<T>): Promise<T> {
    if (this.isInsideFlow()) return await task();
    return this.enqueue("flow", async () => {
      const token = Symbol("update-flow");
      this.activeFlowToken = token;
      try {
        return await this.flowContext.run(token, async () => task());
      } finally {
        await this.flowOperationTail;
        this.activeFlowToken = undefined;
        this.flowOperationTail = Promise.resolve();
      }
    });
  }

  isBusy(): boolean {
    return (
      this.activeOperation !== undefined ||
      this.queuedOperations > 0 ||
      this.applying ||
      this.state.phase === "applying"
    );
  }

  private isBlocked(): boolean {
    return (
      this.recoveryBlocked ||
      this.characterRecoveryBlocked ||
      this.stateUnreadable ||
      this.staleHotStateBlocked
    );
  }

  // ── 路径 ───────────────────────────────────────────────

  private get appliedRoot(): string {
    return path.join(this.opts.appliedDir, "applied");
  }

  private get previousRoot(): string {
    return path.join(this.opts.appliedDir, "previous");
  }

  private get stagingRoot(): string {
    return path.join(this.opts.appliedDir, "staging");
  }

  private get rollbackRoot(): string {
    return path.join(this.opts.appliedDir, "rollback");
  }

  private get brokenRoot(): string {
    return path.join(this.opts.appliedDir, "broken");
  }

  private get stateFile(): string {
    return path.join(this.opts.appliedDir, "state.json");
  }

  private get transactionFile(): string {
    return path.join(this.opts.appliedDir, "transaction.json");
  }

  /**
   * 启动前必须 await 一次。
   *
   * 顺序有硬要求：**回滚发生在建窗之前**。窗口一旦用坏渲染层加载过，
   * 再回滚就是一次白屏闪烁。
   */
  async init(): Promise<void> {
    await this.runOperation("init", async () => {
      await mkdir(this.opts.inboxDir, { recursive: true });
      await mkdir(this.opts.appliedDir, { recursive: true });

      const charactersRecovered = await this.recoverCharacters();
      this.characterRecoveryBlocked = !charactersRecovered;
      if (!charactersRecovered) {
        this.enterBlockedState("角色库事务恢复失败，已保留现场并回落安装版本");
        return;
      }

      // 先按事务日志恢复上次被杀时停下的跨目录切换，再清理无主 staging。
      const transactionRecovery = await this.recoverPendingTransaction();
      if (transactionRecovery?.status === "failed") {
        const persisted = await this.readState();
        if (
          persisted &&
          !this.stateUnreadable &&
          compareVersion(APP_VERSION, persisted.version) > 0
        ) {
          // 新安装包已明确覆盖旧热更新：连损坏的旧事务一起归档，避免阻断升级。
          this.persisted = persisted;
          await this.discardStaleHotState();
          if (!this.staleHotStateBlocked) await this.pruneBroken();
          return;
        }
        this.enterBlockedState(
          this.stateUnreadable
            ? "更新状态文件损坏，已保留现场并回落安装版本"
            : "更新事务恢复失败，已保留现场并回落安装版本",
        );
        return;
      }

      this.persisted = await this.readState();
      if (this.stateUnreadable) {
        this.enterBlockedState("更新状态文件损坏，已保留现场并回落安装版本");
        return;
      }

      if (!existsSync(this.transactionFile)) {
        await rm(this.stagingRoot, { recursive: true, force: true });
      }
      await this.pruneBroken();

      if (this.persisted && compareVersion(APP_VERSION, this.persisted.version) > 0) {
        await this.discardStaleHotState();
        if (!this.staleHotStateBlocked) await this.pruneBroken();
        return;
      }

      this.staleHotStateBlocked = false;
      this.state = {
        ...this.state,
        phase: "idle",
        version: this.persisted?.version ?? APP_VERSION,
        current: this.persisted?.version ?? APP_VERSION,
        appliedAt: this.persisted?.appliedAt,
        previous: this.persisted?.previous,
        error: undefined,
        stage: undefined,
        stageStartedAt: undefined,
        stuck: false,
      };

      if (this.persisted?.pendingVerify) {
        const attempts = (this.persisted.verifyAttempts ?? 0) + 1;
        if (attempts > MAX_VERIFY_ATTEMPTS) {
          // 连续多次都没走到健康检查：这才是真的坏更新
          await this.rollbackUnlocked("上次更新多次未通过启动检查");
          return;
        }
        // 先不要回滚：让新版本真的启动一次。成功路径会在两个窗口就绪后
        // 调用 confirm()；如果进程在确认前又挂了，下一次 attempts 继续累加。
        this.persisted.verifyAttempts = attempts;
        await this.writeState(this.persisted);
      }

      // applied 存在但不完整：当它没更新过，回落安装目录
      if (
        existsSync(this.appliedRoot) &&
        !(await this.hasUsableRenderer(this.appliedRoot))
      ) {
        this.report("warn", "update-applied-incomplete", {
          version: this.persisted?.version,
        });
        await this.discardApplied("applied 目录不完整");
      }
    });
  }

  private async recoverCharacters(): Promise<boolean> {
    const root = this.opts.charactersRoot;
    if (!root) return true;
    try {
      const results = await recoverCharacterTransactions(root);
      const failed = results.filter((item) => item.status === "failed");
      if (failed.length > 0) {
        this.report("error", "update-character-recovery-failed", {
          failed: failed.map((item) => item.id),
        });
        return false;
      }
      return true;
    } catch (error) {
      this.report("error", "update-character-recovery-failed", {}, error);
      return false;
    }
  }

  private enterBlockedState(reason: string): void {
    this.persisted = undefined;
    this.stageStartedAt = 0;
    this.state = {
      ...this.state,
      phase: "error",
      version: APP_VERSION,
      current: APP_VERSION,
      previous: undefined,
      appliedAt: undefined,
      error: reason,
      stage: undefined,
      stageStartedAt: undefined,
      stuck: false,
    };
  }

  get(): UpdateState {
    const now = Date.now();
    // 卡死判定不放后台定时器：没有谁在等就不需要刷。每次读取时算一次就够。
    const stuck =
      this.state.phase === "applying" &&
      this.stageStartedAt > 0 &&
      now - this.stageStartedAt > STUCK_AFTER_MS;
    return {
      ...this.state,
      blocked: this.isBlocked(),
      stuck,
      changes: { ...this.state.changes },
      notes: [...this.state.notes],
    };
  }

  // ── 跨目录事务恢复 ─────────────────────────────────────

  private async readTransaction(): Promise<UpdateTransaction | undefined> {
    if (!existsSync(this.transactionFile)) return undefined;
    const text = await readFile(this.transactionFile, "utf8");
    return parseUpdateTransaction(JSON.parse(text));
  }

  private async writeTransaction(transaction: UpdateTransaction): Promise<void> {
    await writeFileAtomic(this.transactionFile, JSON.stringify(transaction, null, 2));
  }

  private async recoverPendingTransaction(): Promise<UpdateRecoveryResult | undefined> {
    if (!existsSync(this.transactionFile)) {
      this.recoveryBlocked = false;
      return undefined;
    }

    let transaction: UpdateTransaction;
    try {
      const parsed = await this.readTransaction();
      if (!parsed) {
        this.recoveryBlocked = false;
        return undefined;
      }
      transaction = parsed;
    } catch (error) {
      this.recoveryBlocked = true;
      this.report("error", "update-recovery-failed", { stage: "read-transaction" }, error);
      return {
        operation: "apply",
        status: "failed",
        detail: `更新事务日志损坏：${message(error)}`,
      };
    }

    let result: UpdateRecoveryResult;
    try {
      result =
        transaction.op === "apply"
          ? await this.recoverApplyTransaction(transaction)
          : await this.recoverRollbackTransaction(transaction);
    } catch (error) {
      this.recoveryBlocked = true;
      this.report(
        "error",
        "update-recovery-failed",
        { operation: transaction.op, transactionId: transaction.id },
        error,
      );
      return {
        operation: transaction.op,
        status: "failed",
        detail: message(error),
      };
    }

    this.recoveryBlocked = result.status === "failed";
    const level: DiagnosticLevel =
      result.status === "failed" ? "error" : result.status === "committed" ? "info" : "warn";
    this.report(level, `update-recovery-${result.status}`, {
      operation: result.operation,
      transactionId: transaction.id,
      ...(result.detail ? { detail: result.detail } : {}),
    });
    return result;
  }

  private async recoverApplyTransaction(
    transaction: ApplyUpdateTransaction,
  ): Promise<UpdateRecoveryResult> {
    const state = await this.readState();
    const appliedExists = existsSync(this.appliedRoot);
    const appliedUsable =
      appliedExists && (await this.hasUsableRenderer(this.appliedRoot));
    const marker = await this.readRendererMarker(this.appliedRoot);
    const markerMatches =
      marker.status === "ok" &&
      marker.marker.id === transaction.id &&
      marker.marker.version === transaction.nextState.version &&
      marker.marker.appliedAt === transaction.nextState.appliedAt;
    const markerMatchesPrior =
      marker.status === "ok" &&
      transaction.priorState !== undefined &&
      marker.marker.version === transaction.priorState.version &&
      marker.marker.appliedAt === transaction.priorState.appliedAt;

    if (stateMatches(state, transaction.nextState)) {
      if (!appliedUsable) {
        throw new Error("更新状态已提交，但 applied 渲染层不可用");
      }
      if (marker.status === "invalid" || (marker.status === "ok" && !markerMatches)) {
        throw new Error("更新状态已提交，但 applied 事务标记不匹配");
      }
      await this.completeApplyCommit(transaction);
      return {
        operation: "apply",
        status: "committed",
        detail: "状态已落盘，补齐提交收尾",
      };
    }

    if (marker.status === "invalid") {
      throw new Error("applied 渲染层的事务标记损坏");
    }

    /*
     * 新 applied 在换入时一定带 marker，且 staging/renderer 已被 rename 走。
     * 因而 marker 缺失但 staging/renderer 也不在时，applied 只能是这次尚未提交的新目录；
     * marker 版本/事务号不匹配同样按不可信目录隔离，避免状态回滚了、渲染层却留着新版。
     * 但旧版提交后的 marker 清理失败时，marker 会对应 priorState；此时尚未换入的新事务
     * 绝不能把仍然有效的旧 applied 误当成新版隔离。
     */
    const stagedRendererExists = existsSync(path.join(this.stagingRoot, "renderer"));
    const discardApplied =
      markerMatches ||
      (marker.status === "ok" && !markerMatches && !markerMatchesPrior) ||
      (marker.status === "missing" && appliedExists && !stagedRendererExists);

    await this.rollbackApplyTransaction(transaction, appliedExists, discardApplied);
    if (markerMatchesPrior) {
      try {
        await rm(path.join(this.appliedRoot, RENDERER_MARKER), { force: true });
      } catch (error) {
        this.report(
          "warn",
          "update-recovery-marker-cleanup-failed",
          { transactionId: transaction.id },
          error,
        );
      }
    }
    const compensated = await this.readState();
    return {
      operation: "apply",
      status: "rolled-back",
      detail: compensated
        ? `已回滚到 ${compensated.version}`
        : "已撤销未提交的更新并回落安装版本",
    };
  }

  private async completeApplyCommit(transaction: ApplyUpdateTransaction): Promise<void> {
    if (
      transaction.hadApplied &&
      !(await this.hasUsableRenderer(this.previousRoot))
    ) {
      this.report("warn", "update-recovery-previous-missing", {
        transactionId: transaction.id,
      });
    }
    await this.ensureRollbackSnapshotAvailable(transaction);
    const failed: string[] = [];
    const cleanup = async (
      label: string,
      target: string,
      options: { recursive?: boolean; force?: boolean },
    ): Promise<void> => {
      try {
        await this.removeCommittedApplyPath(target, options);
      } catch (error) {
        failed.push(label);
        this.report(
          "warn",
          "update-recovery-cleanup-failed",
          { transactionId: transaction.id, target: label },
          error,
        );
      }
    };
    await cleanup("marker", path.join(this.appliedRoot, RENDERER_MARKER), { force: true });
    if (transaction.previousBackup) {
      await cleanup(
        "previous-backup",
        path.join(this.opts.appliedDir, transaction.previousBackup),
        { recursive: true, force: true },
      );
    }
    await cleanup("staging", this.stagingRoot, { recursive: true, force: true });
    if (failed.length === 0) {
      await cleanup("transaction", this.transactionFile, { force: true });
    }
    await this.cleanupRollbackSnapshots(
      transaction.nextState.rollback?.mainBackupDir,
      transaction.id,
    );
  }

  /** 可被子类在测试中注入故障，验证提交收尾失败不会误判整次更新失败。 */
  protected async removeCommittedApplyPath(
    target: string,
    options: { recursive?: boolean; force?: boolean },
  ): Promise<void> {
    await rm(target, options);
  }

  private async rollbackApplyTransaction(
    transaction: ApplyUpdateTransaction,
    appliedExists: boolean,
    discardApplied: boolean,
  ): Promise<void> {
    // 先把外部依赖恢复到事务前，再动渲染层：角色恢复失败时仍保留完整 marker 供重试。
    await this.restoreMainFiles(transaction);
    await this.restoreApplyCharacters(transaction.characters);

    let appliedPresent = appliedExists;
    if (appliedPresent && discardApplied) {
      await this.quarantineRenderer("apply-rollback", transaction.id);
      appliedPresent = false;
    }

    const backupPath = transaction.previousBackup
      ? path.join(this.opts.appliedDir, transaction.previousBackup)
      : undefined;
    const previousExists = existsSync(this.previousRoot);
    const previousUsable =
      previousExists && (await this.hasUsableRenderer(this.previousRoot));

    if (transaction.hadApplied) {
      if (!appliedPresent) {
        if (!previousUsable) {
          throw new Error("旧渲染层不在 previous，无法撤销本次更新");
        }
        await rename(this.previousRoot, this.appliedRoot);
      }
      if (!(await this.hasUsableRenderer(this.appliedRoot))) {
        throw new Error("旧渲染层恢复后仍不可用");
      }
    } else if (!appliedPresent && existsSync(this.appliedRoot)) {
      throw new Error("本次更新前不应存在 applied，但目录中出现了渲染层");
    }

    await this.restorePreviousBackup(backupPath, transaction);
    if (transaction.hadPrevious) {
      const previousExistsNow = existsSync(this.previousRoot);
      const hasPrevious =
        previousExistsNow && (await this.hasUsableRenderer(this.previousRoot));
      if (!hasPrevious) {
        if (previousExistsNow) {
          this.report("warn", "update-recovery-previous-incomplete", {
            transactionId: transaction.id,
          });
          await this.quarantinePath(this.previousRoot, "previous-incomplete", transaction.id);
        }
        this.report("warn", "update-recovery-previous-missing", {
          transactionId: transaction.id,
        });
      }
    }

    await this.restoreUpdateState(transaction.priorState);
    if (existsSync(this.stagingRoot)) {
      await this.quarantineRenderer("apply-aborted-staging", transaction.id);
    }
    await rm(this.transactionFile, { force: true });
    await this.removeRollbackSnapshot(transaction.nextState.rollback?.mainBackupDir);
  }

  private async restoreMainFiles(transaction: ApplyUpdateTransaction): Promise<void> {
    const snapshot = transaction.nextState.rollback;
    await this.restoreMainSnapshot(
      snapshot?.mainFiles ?? transaction.mainFiles ?? [],
      snapshot?.mainBackupDir,
      true,
    );
  }

  private async restoreRollbackSnapshot(
    snapshot: UpdateRollbackSnapshot | undefined,
  ): Promise<void> {
    if (!snapshot) return;
    await this.restoreMainSnapshot(
      snapshot.mainFiles ?? [],
      snapshot.mainBackupDir,
      false,
    );
    await this.restoreApplyCharacters(snapshot.characters ?? []);
  }

  private async restoreMainSnapshot(
    files: UpdateTransactionMainFile[],
    backupDir: string | undefined,
    allowStagingBackup: boolean,
  ): Promise<void> {
    const dist = this.opts.devDistRoot;
    if (!dist || files.length === 0) return;
    if (backupDir !== undefined && !simpleName(backupDir)) {
      throw new Error("主进程回退备份目录名不合法");
    }
    for (const item of files) {
      const root = path.join(dist, item.bucket);
      const target = path.join(root, item.rel);
      if (outside(root, target)) {
        throw new Error(`主进程事务路径越界：${item.bucket}/${item.rel}`);
      }
      if (item.existed) {
        const candidates: string[] = [];
        if (backupDir) {
          candidates.push(
            path.join(this.rollbackRoot, backupDir, item.bucket, item.rel),
          );
        }
        if (allowStagingBackup) {
          candidates.push(
            path.join(this.stagingRoot, MAIN_BACKUP_DIR, item.bucket, item.rel),
          );
        }
        const backup = candidates.find((candidate) => existsSync(candidate));
        if (!backup) {
          throw new Error(`缺少主进程备份：${item.bucket}/${item.rel}`);
        }
        await writeFileAtomic(target, await readFile(backup));
      } else {
        await removeCreatedMainFile(target);
      }
    }
  }

  private async ensureRollbackSnapshotAvailable(
    transaction: ApplyUpdateTransaction,
  ): Promise<void> {
    const snapshot = transaction.nextState.rollback;
    const files = snapshot?.mainFiles ?? [];
    const backupDir = snapshot?.mainBackupDir;
    const required = files.filter((item) => item.existed);
    if (!backupDir || required.length === 0) return;
    if (!simpleName(backupDir)) {
      throw new Error("主进程回退备份目录名不合法");
    }
    const hasAll = (root: string): boolean =>
      required.every((item) =>
        existsSync(path.join(root, item.bucket, item.rel)),
      );
    const target = path.join(this.rollbackRoot, backupDir);
    if (hasAll(target)) return;
    const staged = path.join(this.stagingRoot, MAIN_BACKUP_DIR);
    if (!hasAll(staged)) {
      throw new Error("主进程回退备份不完整，无法保证后续可回退");
    }
    await mkdir(this.rollbackRoot, { recursive: true });
    if (existsSync(target)) await rm(target, { recursive: true, force: true });
    await moveDir(staged, target);
  }

  private async cleanupRollbackSnapshots(
    keep?: string,
    keepAlias?: string,
  ): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.rollbackRoot, { withFileTypes: true });
    } catch {
      return;
    }
    const kept = new Set([keep, keepAlias].filter((name): name is string => Boolean(name)));
    for (const entry of entries) {
      if (!entry.isDirectory() || kept.has(entry.name)) continue;
      try {
        await rm(path.join(this.rollbackRoot, entry.name), {
          recursive: true,
          force: true,
        });
      } catch (error) {
        this.report(
          "warn",
          "update-rollback-snapshot-cleanup-failed",
          { target: entry.name },
          error,
        );
      }
    }
    try {
      if ((await readdir(this.rollbackRoot)).length === 0) {
        await rm(this.rollbackRoot, { recursive: true, force: true });
      }
    } catch {
      /* 空目录清理失败不影响更新状态 */
    }
  }

  private async removeRollbackSnapshot(name: string | undefined): Promise<void> {
    if (!name || !simpleName(name)) return;
    try {
      await rm(path.join(this.rollbackRoot, name), {
        recursive: true,
        force: true,
      });
    } catch (error) {
      this.report(
        "warn",
        "update-rollback-snapshot-cleanup-failed",
        { target: name },
        error,
      );
    }
  }

  private async restorePreviousBackup(
    backupPath: string | undefined,
    transaction: ApplyUpdateTransaction,
  ): Promise<void> {
    if (!backupPath || !existsSync(backupPath)) return;
    if (!(await this.hasUsableRenderer(backupPath))) {
      this.report("warn", "update-recovery-previous-incomplete", {
        transactionId: transaction.id,
      });
      await this.quarantinePath(backupPath, "previous-backup-incomplete", transaction.id);
      return;
    }
    if (!existsSync(this.previousRoot)) {
      await rename(backupPath, this.previousRoot);
      return;
    }
    const duplicate = path.join(this.brokenRoot, `${Date.now()}-previous-duplicate-${transaction.id}`);
    await mkdir(path.dirname(duplicate), { recursive: true });
    await moveDir(backupPath, duplicate);
  }

  private async restoreApplyCharacters(items: UpdateTransactionCharacter[]): Promise<void> {
    const root = this.opts.charactersRoot;
    if (!root || items.length === 0) return;

    const recovery = await recoverCharacterTransactions(root);
    const failed = recovery.filter((item) => item.status === "failed");
    if (failed.length > 0) {
      throw new Error(
        `角色库事务恢复失败，无法安全回滚热更角色：${failed
          .map((item) => `${item.id}${item.detail ? `（${item.detail}）` : ""}`)
          .join("、")}`,
      );
    }
    const failedIds = new Set(
      failed.map((item) => item.id.toLowerCase()),
    );
    for (const item of items) {
      if (failedIds.has(item.id.toLowerCase())) {
        throw new Error(`热更角色 ${item.id} 的事务恢复失败`);
      }
      const dir = path.join(root, item.id);
      const current = await fileSha256(path.join(dir, "index.json"));
      if (item.oldDirExists) {
        if (item.oldIndexSha256 && current === item.oldIndexSha256) continue;
        if (
          current !== undefined &&
          item.newIndexSha256 &&
          current !== item.newIndexSha256
        ) {
          this.report("warn", "update-character-rollback-skipped", {
            id: item.id,
            reason: "角色在更新后已被手动修改，保留当前版本",
          });
          continue;
        }
        const restored = await rollbackInstalled(root, item.id);
        if (!restored) {
          throw new Error(`无法回滚热更角色 ${item.id}`);
        }
        if (item.oldIndexSha256) {
          const after = await fileSha256(path.join(dir, "index.json"));
          if (after !== item.oldIndexSha256) {
            throw new Error(`热更角色 ${item.id} 回滚后的版本与基线不一致`);
          }
        }
      } else if (existsSync(dir)) {
        if (
          current !== undefined &&
          item.newIndexSha256 &&
          current !== item.newIndexSha256
        ) {
          this.report("warn", "update-character-rollback-skipped", {
            id: item.id,
            reason: "角色在更新后已被手动修改，保留当前版本",
          });
          continue;
        }
        await removeInstalled(root, item.id);
        if (existsSync(dir)) {
          throw new Error(`无法清理本次新安装的热更角色 ${item.id}`);
        }
      }
    }
  }

  private async restoreUpdateState(state: PersistedState | undefined): Promise<void> {
    if (state) {
      await this.writeState(state);
      return;
    }
    await this.writeState(undefined);
    await this.dropLegacyVersionFile();
  }

  private async recoverRollbackTransaction(
    transaction: RollbackUpdateTransaction,
  ): Promise<UpdateRecoveryResult> {
    const brokenDir = path.join(this.brokenRoot, transaction.brokenStamp);
    const brokenApplied = path.join(brokenDir, "applied");
    const state = await this.readState();
    const appliedExists = existsSync(this.appliedRoot);
    const appliedUsable =
      appliedExists && (await this.hasUsableRenderer(this.appliedRoot));
    const previousExists = existsSync(this.previousRoot);
    const previousUsable =
      previousExists && (await this.hasUsableRenderer(this.previousRoot));
    const brokenExists = existsSync(brokenApplied);
    const targetMatches = transaction.targetState
      ? stateMatches(state, transaction.targetState)
      : state === undefined && !existsSync(this.stateFile) && !appliedExists;

    if (targetMatches) {
      if (transaction.targetState) {
        if (!appliedUsable) {
          throw new Error("回退状态已写入，但 applied 渲染层不可用");
        }
        if (existsSync(this.previousRoot)) {
          await mkdir(brokenDir, { recursive: true });
          await moveDir(this.previousRoot, path.join(brokenDir, "previous"));
        }
      }
      await this.restoreRollbackSnapshot(transaction.rollback);
      await rm(this.transactionFile, { force: true });
      await this.cleanupRollbackSnapshots();
      return {
        operation: "rollback",
        status: "committed",
        detail: "回退已完成，补齐清理",
      };
    }

    if (brokenExists) {
      if (!transaction.targetState) {
        if (appliedExists) {
          throw new Error("回退到安装版本时 applied 与 broken 同时存在，无法判定当前版本");
        }
        await this.restoreRollbackSnapshot(transaction.rollback);
        await this.restoreUpdateState(undefined);
        await rm(this.transactionFile, { force: true });
        await this.cleanupRollbackSnapshots();
        return {
          operation: "rollback",
          status: "committed",
          detail: "已补写清空状态，完成回退",
        };
      }

      if (!appliedExists && previousUsable) {
        await rename(this.previousRoot, this.appliedRoot);
        await this.restoreRollbackSnapshot(transaction.rollback);
        await this.writeState(transaction.targetState);
        await rm(this.transactionFile, { force: true });
        await this.cleanupRollbackSnapshots();
        return {
          operation: "rollback",
          status: "committed",
          detail: "已补齐上一版渲染层与状态",
        };
      }

      if (appliedUsable && !previousExists) {
        await this.restoreRollbackSnapshot(transaction.rollback);
        await this.writeState(transaction.targetState);
        await rm(this.transactionFile, { force: true });
        await this.cleanupRollbackSnapshots();
        return {
          operation: "rollback",
          status: "committed",
          detail: "上一版已换入，已补写回退状态",
        };
      }

      if (!appliedExists && !previousUsable) {
        if (!(await this.hasUsableRenderer(brokenApplied))) {
          throw new Error("回退前版本与上一版均不可用");
        }
        await rename(brokenApplied, this.appliedRoot);
        if (
          existsSync(this.previousRoot) &&
          !(await this.hasUsableRenderer(this.previousRoot))
        ) {
          await this.quarantinePath(
            this.previousRoot,
            "rollback-previous-incomplete",
            transaction.id,
          );
        }
        await this.restoreUpdateState(transaction.priorState);
        await rm(this.transactionFile, { force: true });
        this.report("error", "update-recovery-rollback-target-missing", {
          transactionId: transaction.id,
          restoredVersion: transaction.priorState?.version ?? APP_VERSION,
        });
        return {
          operation: "rollback",
          status: "rolled-back",
          detail: "上一版缺失，已还原回滚前版本",
        };
      }

      throw new Error("回退中断后的目录状态不明确");
    }

    if (!appliedExists && transaction.targetState && previousUsable) {
      await rename(this.previousRoot, this.appliedRoot);
      await this.restoreRollbackSnapshot(transaction.rollback);
      await this.writeState(transaction.targetState);
      await rm(this.transactionFile, { force: true });
      await this.cleanupRollbackSnapshots();
      return {
        operation: "rollback",
        status: "committed",
        detail: "已补齐换入上一版",
      };
    }

    if (appliedUsable) {
      await this.restoreUpdateState(transaction.priorState);
      await rm(this.transactionFile, { force: true });
      return {
        operation: "rollback",
        status: "cleaned",
        detail: "回退尚未移动目录，已取消本次回退",
      };
    }

    if (!transaction.targetState && !appliedExists) {
      await this.restoreRollbackSnapshot(transaction.rollback);
      await this.restoreUpdateState(undefined);
      await rm(this.transactionFile, { force: true });
      await this.cleanupRollbackSnapshots();
      return {
        operation: "rollback",
        status: "committed",
        detail: "当前没有可移动的热更渲染层，已完成状态清理",
      };
    }

    throw new Error("回退事务中没有可恢复的渲染层");
  }

  private async readRendererMarker(
    root: string,
  ): Promise<
    | { status: "missing" }
    | { status: "invalid" }
    | { status: "ok"; marker: RendererMarker }
  > {
    const file = path.join(root, RENDERER_MARKER);
    if (!existsSync(file)) return { status: "missing" };
    try {
      const marker = parseRendererMarker(JSON.parse(await readFile(file, "utf8")));
      return marker ? { status: "ok", marker } : { status: "invalid" };
    } catch {
      return { status: "invalid" };
    }
  }

  private async quarantineRenderer(label: string, transactionId: string): Promise<void> {
    const source = label.includes("staging") ? this.stagingRoot : this.appliedRoot;
    await this.quarantinePath(source, label, transactionId);
  }

  private async quarantinePath(
    source: string,
    label: string,
    transactionId: string,
  ): Promise<void> {
    if (!existsSync(source)) return;
    const target = path.join(
      this.brokenRoot,
      `${Date.now()}-${sanitizeId(label)}-${transactionId.slice(0, 8)}`,
    );
    await mkdir(this.brokenRoot, { recursive: true });
    await moveDir(source, target);
  }

  /** 推进到下一阶段，并把"这一步什么时候开始的"记下来。 */
  private enterStage(stage: ApplyStage): void {
    this.stageStartedAt = Date.now();
    this.state = {
      ...this.state,
      stage,
      stageStartedAt: this.stageStartedAt,
      stuck: false,
    };
    this.onChange?.(this.get());
  }

  async currentVersion(): Promise<string> {
    if (this.isBlocked()) return APP_VERSION;
    if (!this.persisted) this.persisted = await this.readState();
    if (this.stateUnreadable) return APP_VERSION;
    return this.persisted?.version ?? APP_VERSION;
  }

  /** 当前版本是否还没通过一次完整的启动检查。 */
  needsVerification(): boolean {
    return this.persisted?.pendingVerify === true;
  }

  /**
   * 新版本已经真正启动并通过健康检查。清除验证标记；之后重启不再回滚。
   *
   * 必须在两个窗口都通过 `__PANEL_BOOTED__` / `__PET_BOOTED__` 之后调用。
   */
  async confirm(): Promise<void> {
    await this.runOperation("confirm", async () => {
      if (!this.persisted?.pendingVerify || this.stateUnreadable) return;
      this.persisted = {
        version: this.persisted.version,
        appliedAt: this.persisted.appliedAt,
        previous: this.persisted.previous,
        characters: this.persisted.characters,
        hotCharacters: this.persisted.hotCharacters,
        rollback: this.persisted.rollback,
      };
      await this.writeState(this.persisted);
    });
  }

  /** 最近一次应用装下的角色热更 id。用于启动后把当前角色切到新资源。 */
  updatedCharacters(): string[] {
    return [...(this.persisted?.characters ?? [])];
  }

  managesCharacter(id: string): boolean {
    return id.startsWith("hot_") && (this.persisted?.hotCharacters ?? this.persisted?.characters ?? []).includes(id);
  }

  /**
   * 渲染层根目录：热更新过就用 `update/applied`，否则用安装目录里的那份。
   * 两个窗口都从这一处取，所以"换掉面板"和"换掉桌宠页"是同一件事。
   */
  async rendererRoot(fallback: string): Promise<string> {
    if (!this.isBlocked() && (await this.hasUsableRenderer(this.appliedRoot))) {
      return this.appliedRoot;
    }
    return fallback;
  }

  // ── 发现 ───────────────────────────────────────────────

  /** 扫一遍投递箱。失败不抛，写进 state.error 让面板如实显示。 */
  async check(): Promise<UpdateState> {
    return this.runOperation("check", async () => {
      if (this.isBlocked()) return this.get();
      return await this.checkUnlocked();
    });
  }

  private async checkUnlocked(): Promise<UpdateState> {
    const current = await this.currentVersion();
    this.pending = undefined;

    const manifestPath = path.join(this.opts.inboxDir, "update.json");
    if (!existsSync(manifestPath)) {
      this.state = {
        ...this.state,
        phase: "idle",
        version: current,
        current,
        notes: [],
        changes: { ...EMPTY_CHANGES },
        error: undefined,
      };
      return this.get();
    }

    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
      const version = String(manifest.version ?? "").trim();
      if (!version) throw new Error("update.json 缺 version");

      // 包名只能是投递箱下的直接子文件，不接受任何路径
      const zipName = String(manifest.files ?? "update.zip").trim();
      if (!zipName || /[\\/]/.test(zipName) || zipName.includes("..")) {
        throw new Error(`包名非法：${zipName}`);
      }
      const zipPath = path.join(this.opts.inboxDir, zipName);
      if (!existsSync(zipPath)) throw new Error(`找不到更新包 ${zipName}`);

      const bytes = new Uint8Array(await readFile(zipPath));
      // sha256 必填：没有校验和的清单直接拒绝，不能默认信任投递箱里的 zip。
      if (!manifest.sha256 || !/^[0-9a-f]{64}$/i.test(String(manifest.sha256))) {
        throw new Error("更新清单缺少合法的 sha256，已拒绝应用");
      }
      if (sha256(bytes) !== String(manifest.sha256).toLowerCase()) {
        throw new Error("更新包校验失败（sha256 不符）");
      }
      // 签名校验为可选：配置了可信公钥就必须验签通过；未配置时只强制 sha256。
      const trustedKeys = this.opts.trustedKeys ?? [];
      if (trustedKeys.length > 0) {
        if (!manifest.signature) throw new Error("更新清单缺少签名，已拒绝应用");
        if (!verifySignature(bytes, manifest.signature, trustedKeys)) {
          throw new Error("更新包签名验证失败，已拒绝应用");
        }
      }

      const files = await this.readZip(bytes);
      const plan = planPack(files);

      if (!plan.hasRequired) {
        throw new Error(`包里缺 ${REQUIRED.filter((r) => !plan.renderer[r.slice("renderer/".length)]).join(" 或 ")}`);
      }

      const requiresRestart = plan.changes.main > 0 || plan.changes.preload > 0;
      const newer = compareVersion(version, current) > 0 || manifest.allowDowngrade === true;

      if (!newer) {
        this.state = {
          ...this.state,
          phase: "idle",
          version: current,
          current,
          requiresRestart,
          changes: plan.changes,
          notes: notesOf(manifest),
          releasedAt: manifest.releasedAt,
          error: undefined,
        };
        return this.get();
      }

      const st = await stat(zipPath);
      this.pending = { manifest, zipPath, files, plan, size: st.size, mtimeMs: st.mtimeMs };

      this.state = {
        ...this.state,
        phase: requiresRestart && this.opts.packaged ? "needs-install" : "available",
        version,
        current,
        releasedAt: manifest.releasedAt,
        notes: notesOf(manifest),
        requiresRestart,
        changes: plan.changes,
        error: undefined,
      };
      return this.get();
    } catch (e) {
      this.pending = undefined;
      this.state = {
        ...this.state,
        phase: "error",
        version: current,
        current,
        notes: [],
        requiresRestart: false,
        changes: { ...EMPTY_CHANGES },
        error: message(e),
      };
      return this.get();
    }
  }

  /**
   * 监视投递箱（400ms 防抖：Windows 上一次写入会触发多条事件）。
   *
   * 同时起一个周期补查：`fs.watch` 在三种情况下会静默失效（网络盘不支持、
   * 编辑器先写临时文件再改名、监听建立前的窗口期），那时用户放进去的包
   * 永远不会被发现。本地目录轮询只要一次 `stat`，代价可忽略。
   */
  watch(onChange: (s: UpdateState) => void): () => void {
    this.onChange = onChange;
    let timer: NodeJS.Timeout | undefined;
    try {
      this.watcher = watch(this.opts.inboxDir, { persistent: false }, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          // 与周期补查同一守卫：apply 期间 check 会清掉 pending，把正在进行的应用弄坏
          if (this.isBusy()) return;
          void this.check().then((s) => this.onChange?.(s));
        }, 400);
      });
      this.watcher.on("error", () => this.closeWatcher());
    } catch {
      // 某些网络盘不支持 watch：退化成周期补查 + 打开面板时检查
      this.closeWatcher();
    }

    this.startPeriodicCheck();
    return () => {
      if (timer) clearTimeout(timer);
      this.closeWatcher();
      this.stopPeriodicCheck();
    };
  }

  private startPeriodicCheck(): void {
    if (this.periodic) return;
    const tick = (): void => {
      // 正在应用时不抢：check 会清掉 pending，正好把 apply 弄坏
      if (this.isBusy()) return;
      void this.check().then((s) => this.onChange?.(s));
    };
    this.periodic = setInterval(tick, PERIODIC_CHECK_MS);
    // 不把进程钉在事件循环里
    this.periodic.unref?.();
  }

  private stopPeriodicCheck(): void {
    if (!this.periodic) return;
    clearInterval(this.periodic);
    this.periodic = undefined;
  }

  private closeWatcher(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  // ── 应用 ───────────────────────────────────────────────

  /**
   * 应用更新。只写盘，不碰窗口——reload / relaunch 由调用方决定。
   *
   * 顺序刻意是"先写到临时目录，再整体替换"：解压到一半失败，
   * 原来的渲染层还是完整的——桌面上的那只不会因为一次坏更新变成白屏。
   */
  async apply(): Promise<ApplyResult> {
    return this.runOperation("apply", async () => {
      try {
        return await this.applyUnlocked();
      } finally {
        this.applying = false;
      }
    });
  }

  private async blockedApply(message: string, version?: string): Promise<ApplyResult> {
    this.report("error", "update-apply-blocked", {
      ...(version ? { version } : {}),
      reason: message,
    });
    this.state = {
      ...this.state,
      phase: "error",
      error: message,
      stage: undefined,
      stageStartedAt: undefined,
      stuck: false,
    };
    this.onChange?.(this.get());
    return { ok: false, phase: "error", message, restarted: false };
  }

  private async applyUnlocked(): Promise<ApplyResult> {
    const pending = this.pending;
    if (!pending) {
      if (this.stateUnreadable) {
        return this.blockedApply("更新状态文件损坏，已停止自动更新并保留现场");
      }
      if (this.staleHotStateBlocked) {
        return this.blockedApply("旧热更新状态尚未清理，已保留现场并停止更新");
      }
      if (this.characterRecoveryBlocked) {
        const recovered = await this.recoverCharacters();
        this.characterRecoveryBlocked = !recovered;
        if (!recovered) {
          return this.blockedApply("角色库事务尚未恢复，已保留现场");
        }
      }
      if (this.recoveryBlocked) {
        const recovered = await this.recoverPendingTransaction();
        if (recovered?.status === "failed") {
          return this.blockedApply(
            `上次更新事务尚未恢复：${recovered.detail ?? "保留现场以便排查"}`,
          );
        }
        if (recovered) {
          this.persisted = await this.readState();
          if (this.stateUnreadable) {
            return this.blockedApply("更新状态文件损坏，已停止自动更新并保留现场");
          }
          const current = this.persisted?.version ?? APP_VERSION;
          this.state = {
            ...this.state,
            phase: "idle",
            version: current,
            current,
            appliedAt: this.persisted?.appliedAt,
            previous: this.persisted?.previous,
            error: undefined,
            stage: undefined,
            stageStartedAt: undefined,
            stuck: false,
          };
        }
      }
      return { ok: false, phase: "idle", message: "没有可应用的更新", restarted: false };
    }
    if (this.applying) {
      return { ok: false, phase: "applying", message: "正在更新，请稍候", restarted: false };
    }

    const { manifest, plan } = pending;
    const version = String(manifest.version);

    if (this.stateUnreadable) {
      return this.blockedApply("更新状态文件损坏，已停止自动更新并保留现场", version);
    }
    if (this.staleHotStateBlocked) {
      return this.blockedApply("旧热更新状态尚未清理，已保留现场并停止更新", version);
    }
    if (this.characterRecoveryBlocked) {
      const recovered = await this.recoverCharacters();
      this.characterRecoveryBlocked = !recovered;
      if (!recovered) {
        return this.blockedApply("角色库事务尚未恢复，已保留现场", version);
      }
    }

    // 打包态动了主进程：不写任何文件，直说换安装包
    if (this.opts.packaged && (plan.changes.main > 0 || plan.changes.preload > 0)) {
      this.state = { ...this.state, phase: "needs-install" };
      return {
        ok: false,
        phase: "needs-install",
        message: "这个包改动了主程序，需换新的安装包",
        restarted: false,
      };
    }

    const pendingRecovery = await this.recoverPendingTransaction();
    if (pendingRecovery?.status === "failed") {
      const msg = `上次更新事务尚未恢复：${pendingRecovery.detail ?? "保留现场以便排查"}`;
      return this.blockedApply(msg, version);
    }
    if (pendingRecovery) {
      this.persisted = await this.readState();
      if (this.stateUnreadable) {
        return this.blockedApply("更新状态文件损坏，已停止自动更新并保留现场", version);
      }
    }

    this.applying = true;
    this.state = { ...this.state, phase: "applying", error: undefined, stuck: false };
    this.enterStage("extract");

    const staging = this.stagingRoot;
    const requiresRestart = plan.changes.main > 0 || plan.changes.preload > 0;
    try {
      // TOCTOU：check 之后包可能被换掉
      const st = await stat(pending.zipPath);
      if (st.size !== pending.size || st.mtimeMs !== pending.mtimeMs) {
        // 与正常失败路径一致地收尾：不改回 error 会让面板一直停在「正在更新」。
        this.report("warn", "update-package-changed", { version });
        this.applying = false;
        this.stageStartedAt = 0;
        await rm(staging, { recursive: true, force: true });
        this.pending = undefined;
        this.state = {
          ...this.state,
          phase: "error",
          error: "更新包在应用前被改动，请重新检查",
          stage: undefined,
          stageStartedAt: undefined,
          stuck: false,
        };
        this.onChange?.(this.get());
        return {
          ok: false,
          phase: "error",
          message: "更新包在应用前被改动，请重新检查",
          restarted: false,
        };
      }

      await rm(staging, { recursive: true, force: true });
      await mkdir(staging, { recursive: true });

      await this.writeRenderer(plan, staging);
      const transactionId = randomUUID();
      const touchesMain = plan.changes.main > 0 || plan.changes.preload > 0;
      const mainFiles =
        !this.opts.packaged && touchesMain
          ? await this.stageMain(plan, staging)
          : [];
      /*
       * 回滚目标要包括"安装目录那版"。
       *
       * 第一次热更时 `persisted` 是空的（还没有 state.json），若此时把
       * previous 也置空，用户就把 0.1.1（安装目录）永久弄丢了——之后
       * 想回去只能重装。而 rollback() 本来就会在"有 previous、但没有
       * previous 目录"时回落安装目录，所以只要把版本号记上就够了。
       */
      const base = this.persisted ?? { version: APP_VERSION, appliedAt: 0 };
      const appliedAt = Math.max(Date.now(), (base.appliedAt ?? 0) + 1);
      const characters = await this.characterBaselines(plan);
      const inheritedHot =
        this.persisted?.hotCharacters ?? this.persisted?.characters ?? [];
      const hotCharacters = [
        ...new Set([...inheritedHot, ...characters.map((item) => item.id)]),
      ].slice(0, 500);
      const rollbackSnapshot: UpdateRollbackSnapshot | undefined =
        mainFiles.length > 0 || characters.length > 0
          ? {
              ...(mainFiles.length > 0 ? { mainBackupDir: transactionId } : {}),
              ...(mainFiles.length > 0 ? { mainFiles } : {}),
              ...(characters.length > 0 ? { characters } : {}),
            }
          : undefined;
      const nextState: PersistedState = {
        version,
        appliedAt,
        previous: { version: base.version, appliedAt: base.appliedAt },
        pendingVerify: true,
        verifyAttempts: 0,
        characters: characters.map((item) => item.id),
        ...(hotCharacters.length > 0 ? { hotCharacters } : {}),
        ...(rollbackSnapshot ? { rollback: rollbackSnapshot } : {}),
      };
      const hadApplied = existsSync(this.appliedRoot);
      const hadPrevious = existsSync(this.previousRoot);
      const previousBackup = hadPrevious ? `.previous-old-${transactionId}` : undefined;
      const marker: RendererMarker = { id: transactionId, version, appliedAt };
      await writeFileAtomic(
        path.join(staging, "renderer", RENDERER_MARKER),
        JSON.stringify(marker, null, 2),
      );
      const transaction: ApplyUpdateTransaction = {
        version: 1,
        id: transactionId,
        op: "apply",
        startedAt: Date.now(),
        ...(this.persisted ? { priorState: this.persisted } : {}),
        nextState,
        ...(previousBackup ? { previousBackup } : {}),
        characters,
        mainFiles,
        requiresRestart,
        hadApplied,
        hadPrevious,
      };
      await this.writeTransaction(transaction);

      this.enterStage("characters");
      const installedCharacters = await this.installCharacters(
        plan,
        characters.map((item) => item.id),
      );
      if (
        installedCharacters.length !== nextState.characters?.length ||
        installedCharacters.some((id, index) => id !== nextState.characters?.[index])
      ) {
        throw new Error("热更角色列表与事务计划不一致");
      }
      if (this.opts.charactersRoot) {
        for (const item of characters) {
          const digest = await fileSha256(
            path.join(this.opts.charactersRoot, item.id, "index.json"),
          );
          if (digest) item.newIndexSha256 = digest;
        }
      }
      this.enterStage("swap");
      await this.swapRenderer(staging, transaction);
      this.enterStage("state");

      // 开发态才允许覆盖主进程产物；打包态前面已经拒绝
      if (!this.opts.packaged && touchesMain) {
        await this.installMain(mainFiles);
      }
      await this.ensureRollbackSnapshotAvailable(transaction);
      await this.writeState(nextState);

      this.persisted = nextState;
      this.pending = undefined;
      this.applying = false;
      try {
        await this.finishApplyTransaction(transaction);
      } catch (error) {
        // 状态已经落盘，提交不能因为清理残留失败而反向报错；日志留给下次启动补齐。
        this.report("warn", "update-apply-cleanup-failed", { version }, error);
      }

      this.state = {
        ...this.state,
        phase: requiresRestart ? "needs-restart" : "applied",
        version,
        current: version,
        requiresRestart,
        appliedAt: this.persisted.appliedAt,
        previous: this.persisted.previous,
        error: undefined,
        stage: undefined,
        stageStartedAt: undefined,
        stuck: false,
      };
      this.stageStartedAt = 0;
      this.onChange?.(this.get());

      return {
        ok: true,
        phase: this.state.phase,
        message: requiresRestart
          ? `已替换到 ${version}，需要重启一次才生效`
          : `已更新到 ${version}，无需重启`,
        restarted: false,
      };
    } catch (e) {
      const failedStage = this.state.stage;
      const recovered = await this.recoverPendingTransaction();
      const persistedAfter = await this.readState();
      if (recovered?.operation === "apply" && recovered.status === "committed") {
        if (persistedAfter?.version === version) {
          this.persisted = persistedAfter;
          this.pending = undefined;
          this.applying = false;
          this.state = {
            ...this.state,
            phase: requiresRestart ? "needs-restart" : "applied",
            version,
            current: version,
            requiresRestart,
            appliedAt: persistedAfter.appliedAt,
            previous: persistedAfter.previous,
            error: undefined,
            stage: undefined,
            stageStartedAt: undefined,
            stuck: false,
          };
          this.stageStartedAt = 0;
          this.onChange?.(this.get());
          return {
            ok: true,
            phase: this.state.phase,
            message: requiresRestart
              ? `已替换到 ${version}，需要重启一次才生效`
              : `已更新到 ${version}，无需重启`,
            restarted: false,
          };
        }
      }
      this.applying = false;
      this.stageStartedAt = 0;
      if (!existsSync(this.transactionFile)) {
        await rm(staging, { recursive: true, force: true });
      }
      this.pending = undefined;
      this.persisted = persistedAfter;
      const msg =
        recovered?.status === "failed"
          ? `${message(e)}（恢复失败：${recovered.detail ?? "已保留事务现场"}）`
          : message(e);
      this.report("error", "update-apply-failed", { version, stage: failedStage }, e);
      this.state = {
        ...this.state,
        phase: "error",
        error: msg,
        stage: undefined,
        stageStartedAt: undefined,
        stuck: false,
      };
      this.onChange?.(this.get());
      return { ok: false, phase: "error", message: `更新失败：${msg}`, restarted: false };
    }
  }

  /**
   * 回滚到上一版，返回可用的渲染层根（没有可用版本就 undefined，调用方回落安装目录）。
   *
   * 只回滚一格。不做"回滚到任意历史版本"——那是版本管理器的活，
   * 这里只需要"别白屏"。
   */
  async rollback(reason: string): Promise<string | undefined> {
    const result = await this.rollbackWithResult(reason);
    return result.ok ? result.rendererRoot : undefined;
  }

  /** 与 rollback() 相同，但明确返回成功/失败，因此能识别回退到安装版本。 */
  async rollbackWithResult(reason: string): Promise<RollbackResult> {
    return this.runOperation("rollback", () => this.rollbackUnlocked(reason));
  }

  private async rollbackUnlocked(reason: string): Promise<RollbackResult> {
    try {
      if (this.isBlocked()) {
        throw new Error("更新状态尚未恢复，已保留现场，不能自动回滚");
      }
      const pendingRecovery = await this.recoverPendingTransaction();
      if (pendingRecovery?.status === "failed") {
        throw new Error(
          `上次更新事务尚未恢复：${pendingRecovery.detail ?? "已保留事务现场"}`,
        );
      }
      if (pendingRecovery) this.persisted = await this.readState();

      const priorState = this.persisted;
      const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;
      const brokenDir = path.join(this.brokenRoot, stamp);

      const prev = priorState?.previous;
      const restorable = Boolean(
        prev &&
          existsSync(this.previousRoot) &&
          (await this.hasUsableRenderer(this.previousRoot)),
      );
      const targetState = restorable && prev
        ? {
            version: prev.version,
            appliedAt: prev.appliedAt,
            ...(priorState?.hotCharacters?.length
              ? { hotCharacters: [...priorState.hotCharacters] }
              : priorState?.characters?.length
                ? { hotCharacters: [...priorState.characters] }
                : {}),
          }
        : undefined;
      const rollbackSnapshot = priorState?.rollback;
      await this.writeTransaction({
        version: 1,
        id: randomUUID(),
        op: "rollback",
        startedAt: Date.now(),
        ...(priorState ? { priorState } : {}),
        ...(targetState ? { targetState } : {}),
        brokenStamp: stamp,
        ...(rollbackSnapshot ? { rollback: rollbackSnapshot } : {}),
      });
      await mkdir(brokenDir, { recursive: true });

      let restored: string | undefined;
      try {
        if (existsSync(this.appliedRoot)) {
          await rename(this.appliedRoot, path.join(brokenDir, "applied"));
        }
        if (targetState) {
          if (!(await this.hasUsableRenderer(this.previousRoot))) {
            throw new Error("上一版渲染层不可用");
          }
          await rename(this.previousRoot, this.appliedRoot);
        }
        await this.restoreRollbackSnapshot(rollbackSnapshot);
        this.persisted = targetState;
        await this.writeState(this.persisted);
        await rm(this.transactionFile, { force: true });
        restored = targetState ? this.appliedRoot : undefined;
      } catch (error) {
        const recovered = await this.recoverPendingTransaction();
        if (recovered?.operation !== "rollback" || recovered.status !== "committed") {
          throw error;
        }
        this.persisted = await this.readState();
        restored =
          targetState && (await this.hasUsableRenderer(this.appliedRoot))
            ? this.appliedRoot
            : undefined;
      }
      await this.cleanupRollbackSnapshots();
      await this.pruneBroken();

      const current = this.persisted?.version ?? APP_VERSION;
      this.state = {
        ...this.state,
        phase: "error",
        version: current,
        current,
        requiresRestart: false,
        changes: { ...EMPTY_CHANGES },
        previous: undefined,
        appliedAt: this.persisted?.appliedAt,
        error: reason,
      };
      this.pending = undefined;
      this.onChange?.(this.get());
      this.report(
        "warn",
        "update-rolled-back",
        {
          reason,
          restoredVersion: this.persisted?.version ?? APP_VERSION,
          restored,
          brokenDir,
        },
      );
      return {
        ok: true,
        ...(restored ? { rendererRoot: restored } : {}),
        ...(rollbackSnapshot?.mainFiles?.length && this.opts.devDistRoot
          ? { restoredMain: true }
          : {}),
        version: current,
        message: `已回退到 ${current}`,
      };
    } catch (e) {
      this.report("error", "update-rollback-failed", { reason }, e);
      const errorMessage = `回滚失败：${message(e)}`;
      this.state = { ...this.state, phase: "error", error: errorMessage };
      this.onChange?.(this.get());
      return {
        ok: false,
        version: this.persisted?.version ?? this.state.current ?? APP_VERSION,
        message: errorMessage,
      };
    }
  }

  /** 首次启动时把旧的 `version.json` 迁移成 `state.json`，之后只维护一条读路径。 */
  private async readState(): Promise<PersistedState | undefined> {
    if (existsSync(this.stateFile)) {
      try {
        const raw = JSON.parse(await readFile(this.stateFile, "utf8")) as PersistedState;
        if (
          !raw ||
          typeof raw !== "object" ||
          Array.isArray(raw) ||
          typeof raw.version !== "string" ||
          !raw.version
        ) {
          throw new Error("state.json 缺少合法 version");
        }
        if (
          raw.hotCharacters !== undefined &&
          (!Array.isArray(raw.hotCharacters) ||
            raw.hotCharacters.length > 500 ||
            raw.hotCharacters.some((id) => typeof id !== "string"))
        ) {
          throw new Error("state.json 的 hotCharacters 不合法");
        }
        const rollback = parseRollbackSnapshot(raw.rollback);
        this.stateUnreadable = false;
        return {
          version: raw.version,
          appliedAt: Number(raw.appliedAt) || Date.now(),
          previous: isPrevious(raw.previous) ? raw.previous : undefined,
          pendingVerify: raw.pendingVerify === true,
          verifyAttempts: Number(raw.verifyAttempts) || 0,
          characters: Array.isArray(raw.characters)
            ? raw.characters.filter((id): id is string => typeof id === "string").slice(0, 50)
            : undefined,
          hotCharacters: Array.isArray(raw.hotCharacters)
            ? (raw.hotCharacters as string[]).slice(0, 500)
            : undefined,
          rollback,
        };
      } catch (error) {
        this.stateUnreadable = true;
        this.report("warn", "update-state-unreadable", {}, error);
        return undefined;
      }
    }

    const legacyFile = path.join(this.opts.appliedDir, "version.json");
    if (!existsSync(legacyFile)) {
      this.stateUnreadable = false;
      return undefined;
    }
    try {
      const legacy = JSON.parse(await readFile(legacyFile, "utf8")) as {
        version?: string;
        appliedAt?: number;
      };
      if (
        !legacy ||
        typeof legacy !== "object" ||
        Array.isArray(legacy) ||
        typeof legacy.version !== "string" ||
        !legacy.version
      ) {
        throw new Error("version.json 缺少合法 version");
      }
      const migrated: PersistedState = {
        version: legacy.version,
        appliedAt: Number(legacy.appliedAt) || Date.now(),
      };
      this.stateUnreadable = false;
      await this.writeState(migrated);
      await this.dropLegacyVersionFile();
      return migrated;
    } catch (error) {
      this.stateUnreadable = true;
      this.report("warn", "update-legacy-state-unreadable", {}, error);
      return undefined;
    }
  }

  private async writeState(state: PersistedState | undefined): Promise<void> {
    await mkdir(this.opts.appliedDir, { recursive: true });
    if (!state) {
      await rm(this.stateFile, { force: true });
      this.stateUnreadable = false;
      return;
    }
    await writeFileAtomic(this.stateFile, JSON.stringify(state, null, 2));
    this.stateUnreadable = false;
  }

  /** 旧版本遗留的 version.json：迁移后删掉，避免两条读路径长期并存。 */
  private async dropLegacyVersionFile(): Promise<void> {
    await rm(path.join(this.opts.appliedDir, "version.json"), { force: true });
  }

  private async hasUsableRenderer(root: string): Promise<boolean> {
    for (const rel of ["debug/index.html", "debug/debug.js", "pet/index.html", "pet/pet.js"]) {
      if (!existsSync(path.join(root, rel))) return false;
    }
    return true;
  }

  private async discardApplied(reason: string): Promise<void> {
    const stamp = path.join(this.brokenRoot, String(Date.now()));
    try {
      await mkdir(stamp, { recursive: true });
      await moveDir(this.appliedRoot, path.join(stamp, "applied"));
      if (existsSync(this.rollbackRoot)) {
        await moveDir(this.rollbackRoot, path.join(stamp, "rollback"));
      }
    } catch {
      /* 挪不动就算了，下面照样按"没有更新"处理 */
    }
    this.persisted = undefined;
    await this.writeState(undefined);
    await this.dropLegacyVersionFile();
    this.state = {
      ...this.state,
      phase: "idle",
      version: APP_VERSION,
      current: APP_VERSION,
      previous: undefined,
      appliedAt: undefined,
      error: reason,
    };
  }

  /**
   * 新安装包比用户此前跑的热更新版本新时，旧热更新的渲染层/状态全部作废。
   * 只归档 `update/` 里的热更新产物，不动角色库里用户自己的角色。
   */
  private async discardStaleHotState(): Promise<void> {
    const stale = this.persisted;
    if (!stale) return;
    const archive = path.join(this.brokenRoot, `${Date.now()}-stale-hot-state`);
    const staleHotCharacters = [
      ...new Set([...(stale.hotCharacters ?? []), ...(stale.characters ?? [])]),
    ].filter((id) => simpleName(id) && id.startsWith("hot_"));
    let error: unknown;
    try {
      if (this.opts.charactersRoot) {
        for (const id of staleHotCharacters) {
          const dir = path.join(this.opts.charactersRoot, id);
          if (existsSync(dir)) await removeInstalled(this.opts.charactersRoot, id);
        }
      }
      await mkdir(archive, { recursive: true });
      for (const name of ["applied", "previous", "staging", "rollback"]) {
        const source = path.join(this.opts.appliedDir, name);
        if (existsSync(source)) await moveDir(source, path.join(archive, name));
      }
      for (const name of ["transaction.json", "state.json", "version.json"]) {
        const source = path.join(this.opts.appliedDir, name);
        if (existsSync(source)) await rename(source, path.join(archive, name));
      }
    } catch (caught) {
      error = caught;
    }

    this.staleHotStateBlocked = Boolean(error);
    this.persisted = undefined;
    this.stageStartedAt = 0;
    this.state = {
      ...this.state,
      phase: "idle",
      version: APP_VERSION,
      current: APP_VERSION,
      releasedAt: undefined,
      notes: [],
      requiresRestart: false,
      changes: { ...EMPTY_CHANGES },
      previous: undefined,
      appliedAt: undefined,
      error: error ? `旧热更新状态清理失败：${message(error)}` : undefined,
      stage: undefined,
      stageStartedAt: undefined,
      stuck: false,
    };
    if (error) {
      this.report(
        "error",
        "update-stale-hot-state-cleanup-failed",
        { staleVersion: stale.version, appVersion: APP_VERSION, archive },
        error,
      );
      return;
    }
    this.staleHotStateBlocked = false;
    this.recoveryBlocked = false;
    if (staleHotCharacters.length > 0) {
      try {
        await this.opts.onStaleHotCharacters?.(staleHotCharacters);
      } catch (callbackError) {
        this.report(
          "warn",
          "update-stale-hot-character-callback-failed",
          { hotCharacters: staleHotCharacters },
          callbackError,
        );
      }
    }
    this.report("info", "update-stale-hot-state-discarded", {
      staleVersion: stale.version,
      appVersion: APP_VERSION,
      archive,
      ...(staleHotCharacters.length > 0 ? { hotCharacters: staleHotCharacters } : {}),
    });
  }

  private async pruneBroken(): Promise<void> {
    try {
      const names = (await readdir(this.brokenRoot, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      for (const n of names.slice(0, Math.max(0, names.length - KEEP_BROKEN))) {
        await rm(path.join(this.brokenRoot, n), { recursive: true, force: true });
      }
    } catch {
      /* 没有 broken/ 就是最好的情况 */
    }
  }

  private async writeRenderer(plan: PackPlan, staging: string): Promise<void> {
    const dest = path.join(staging, "renderer");
    for (const [rel, bytes] of Object.entries(plan.renderer)) {
      const out = path.join(dest, rel);
      if (outside(dest, out)) continue;
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, bytes);
    }
  }

  private async stageMain(
    plan: PackPlan,
    staging: string,
  ): Promise<UpdateTransactionMainFile[]> {
    const dist = this.opts.devDistRoot;
    if (!dist) return [];
    const files: UpdateTransactionMainFile[] = [];
    for (const [bucket, entries] of [
      ["main", plan.main],
      ["preload", plan.preload],
    ] as const) {
      for (const [rel, bytes] of Object.entries(entries)) {
        const stageRoot = path.join(staging, bucket);
        const staged = path.join(stageRoot, rel);
        if (outside(stageRoot, staged)) {
          throw new Error(`主程序热更路径越界：${bucket}/${rel}`);
        }
        await mkdir(path.dirname(staged), { recursive: true });
        await writeFile(staged, bytes);

        const targetRoot = path.join(dist, bucket);
        const target = path.join(targetRoot, rel);
        if (outside(targetRoot, target)) {
          throw new Error(`主程序热更路径越界：${bucket}/${rel}`);
        }
        const existed = existsSync(target);
        if (existed) {
          const targetStat = await stat(target);
          if (!targetStat.isFile()) {
            throw new Error(`主程序目标不是普通文件：${bucket}/${rel}`);
          }
          const backup = path.join(staging, MAIN_BACKUP_DIR, bucket, rel);
          await mkdir(path.dirname(backup), { recursive: true });
          await copyFile(target, backup);
        }
        files.push({ bucket, rel, existed });
      }
    }
    return files;
  }

  private async characterBaselines(plan: PackPlan): Promise<UpdateTransactionCharacter[]> {
    const root = this.opts.charactersRoot;
    if (!root || plan.characters.length === 0) return [];
    const seen = new Set<string>();
    const out: UpdateTransactionCharacter[] = [];
    for (const c of plan.characters) {
      const id = hotCharacterId(c.name);
      if (seen.has(id)) {
        throw new Error(`热更包包含重复的角色目录：${id}`);
      }
      seen.add(id);
      const dir = path.join(root, id);
      const oldDirExists = existsSync(dir);
      const oldIndexSha256 = oldDirExists
        ? await fileSha256(path.join(dir, "index.json"))
        : undefined;
      out.push({
        id,
        oldDirExists,
        ...(oldIndexSha256 ? { oldIndexSha256 } : {}),
      });
    }
    return out;
  }

  private async installCharacters(plan: PackPlan, plannedIds: string[]): Promise<string[]> {
    const root = this.opts.charactersRoot;
    if (!root || plan.characters.length === 0) return [];
    await mkdir(root, { recursive: true });
    const ids: string[] = [];
    for (let i = 0; i < plan.characters.length; i += 1) {
      const c = plan.characters[i]!;
      // 确定性 id：同一个角色更新两次是覆盖，不是越攒越多
      const id = hotCharacterId(c.name);
      if (plannedIds[i] !== id) {
        throw new Error(`热更角色计划与安装顺序不一致：${id}`);
      }
      await installEntries(c.files, root, id);
      ids.push(id);
    }
    return ids;
  }

  private async swapRenderer(
    staging: string,
    transaction: ApplyUpdateTransaction,
  ): Promise<void> {
    if (transaction.hadPrevious) {
      if (!transaction.previousBackup) {
        throw new Error("更新事务缺少 previous 备份名");
      }
      if (!existsSync(this.previousRoot)) {
        throw new Error("更新前记录的 previous 渲染层不存在");
      }
      await rename(
        this.previousRoot,
        path.join(this.opts.appliedDir, transaction.previousBackup),
      );
    }
    if (transaction.hadApplied) {
      if (!existsSync(this.appliedRoot)) {
        throw new Error("更新前记录的 applied 渲染层不存在");
      }
      await rename(this.appliedRoot, this.previousRoot);
    }
    const stagedRenderer = path.join(staging, "renderer");
    if (!(await this.hasUsableRenderer(stagedRenderer))) {
      throw new Error("待应用的渲染层不完整");
    }
    await rename(stagedRenderer, this.appliedRoot);
  }

  private async finishApplyTransaction(transaction: ApplyUpdateTransaction): Promise<void> {
    await rm(path.join(this.appliedRoot, RENDERER_MARKER), { force: true });
    if (transaction.previousBackup) {
      await rm(path.join(this.opts.appliedDir, transaction.previousBackup), {
        recursive: true,
        force: true,
      });
    }
    await rm(this.stagingRoot, { recursive: true, force: true });
    await rm(this.transactionFile, { force: true });
    await this.cleanupRollbackSnapshots(
      transaction.nextState.rollback?.mainBackupDir,
      transaction.id,
    );
  }

  private async installMain(files: UpdateTransactionMainFile[]): Promise<void> {
    const dist = this.opts.devDistRoot;
    if (!dist || files.length === 0) return;
    for (const item of files) {
      const staged = path.join(this.stagingRoot, item.bucket, item.rel);
      const targetRoot = path.join(dist, item.bucket);
      const target = path.join(targetRoot, item.rel);
      if (outside(targetRoot, target)) {
        throw new Error(`主程序热更路径越界：${item.bucket}/${item.rel}`);
      }
      await writeFileAtomic(target, await readFile(staged));
    }
  }

  /** 解压 + 上限检查。超限一律整包拒绝，不做"截断"。 */
  private readZip(bytes: Uint8Array): Promise<Record<string, Uint8Array>> {
    return readZipSafely(bytes);
  }
}

// ── 纯函数（单测直接打） ─────────────────────────────────

/** 把解压结果归类。不碰磁盘，所以可以直接喂一个 Record 进去测。 */
export function planPack(files: Record<string, Uint8Array>): PackPlan {
  const renderer: Record<string, Uint8Array> = {};
  const characters = new Map<string, Record<string, Uint8Array>>();
  const main: Record<string, Uint8Array> = {};
  const preload: Record<string, Uint8Array> = {};
  let ignored = 0;
  const seen = new Set<string>();
  const characterIds = new Map<string, string>();

  for (const [rawName, bytes] of Object.entries(files)) {
    if (rawName.endsWith("/")) continue;
    const safe = safeEntry(rawName);
    if (!safe) {
      ignored += 1;
      continue;
    }
    if (safe.startsWith("characters/")) {
      const rest = safe.slice("characters/".length);
      const slash = rest.indexOf("/");
      if (slash > 0) {
        const name = rest.slice(0, slash);
        const rel = rest.slice(slash + 1);
        if (ALLOWED_EXT.test(rel)) {
          const id = hotCharacterId(name);
          const existing = characterIds.get(id);
          if (existing !== undefined && existing !== name) {
            throw new Error(`热更包包含重复的角色目录：${id}`);
          }
          characterIds.set(id, name);
        }
      }
    }
    // 大小写冲突（Windows）：同一路径只留第一条
    const folded = safe.toLowerCase();
    if (seen.has(folded)) {
      ignored += 1;
      continue;
    }
    seen.add(folded);

    if (safe.startsWith("renderer/")) {
      const rel = safe.slice("renderer/".length);
      if (!ALLOWED_EXT.test(rel)) {
        ignored += 1;
        continue;
      }
      renderer[rel] = bytes;
    } else if (safe.startsWith("characters/")) {
      const rest = safe.slice("characters/".length);
      const slash = rest.indexOf("/");
      if (slash <= 0) {
        ignored += 1;
        continue;
      }
      const name = rest.slice(0, slash);
      const rel = rest.slice(slash + 1);
      if (!ALLOWED_EXT.test(rel)) {
        ignored += 1;
        continue;
      }
      const bucket = characters.get(name) ?? {};
      bucket[rel] = bytes;
      characters.set(name, bucket);
    } else if (safe.startsWith("main/")) {
      const rel = safe.slice("main/".length);
      if (!ALLOWED_EXT.test(rel)) {
        ignored += 1;
        continue;
      }
      main[rel] = bytes;
    } else if (safe.startsWith("preload/")) {
      const rel = safe.slice("preload/".length);
      if (!ALLOWED_EXT.test(rel)) {
        ignored += 1;
        continue;
      }
      preload[rel] = bytes;
    } else {
      ignored += 1;
    }
  }

  const hasRequired = REQUIRED.every((r) => renderer[r.slice("renderer/".length)] !== undefined);

  return {
    renderer,
    characters: [...characters.entries()].map(([name, list]) => ({ name, files: list })),
    main,
    preload,
    changes: {
      renderer: Object.keys(renderer).length,
      characters: characters.size,
      main: Object.keys(main).length,
      preload: Object.keys(preload).length,
    },
    hasRequired,
    ignored,
  };
}

/** 版本比较：按数字段比，`0.10.0` 要比 `0.9.0` 大（字符串比会错）。 */
export function compareVersion(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** 统一分隔符，拒绝绝对路径与上跳。 */
export function safeEntry(name: string): string | undefined {
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return undefined;
  for (const p of normalized.split("/")) {
    if (p === "..") return undefined;
  }
  return normalized;
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function notesOf(m: Manifest): string[] {
  return Array.isArray(m.notes) ? m.notes.map((n) => String(n).slice(0, 120)).slice(0, 8) : [];
}

function isPrevious(v: unknown): v is { version: string; appliedAt: number } {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { version?: unknown }).version === "string" &&
    typeof (v as { appliedAt?: unknown }).appliedAt === "number"
  );
}

function simpleName(v: unknown): v is string {
  return (
    typeof v === "string" &&
    /^[A-Za-z0-9._-]{1,120}$/.test(v) &&
    v !== "." &&
    v !== ".."
  );
}

function parsePersistedState(raw: unknown): PersistedState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.version !== "string" ||
    !value.version ||
    typeof value.appliedAt !== "number" ||
    !Number.isFinite(value.appliedAt)
  ) {
    return undefined;
  }
  if (
    value.pendingVerify !== undefined &&
    typeof value.pendingVerify !== "boolean"
  ) {
    return undefined;
  }
  if (
    value.verifyAttempts !== undefined &&
    (typeof value.verifyAttempts !== "number" || !Number.isFinite(value.verifyAttempts))
  ) {
    return undefined;
  }
  if (
    value.previous !== undefined &&
    (!isPrevious(value.previous) || !Number.isFinite(value.previous.appliedAt))
  ) {
    return undefined;
  }
  if (
    value.characters !== undefined &&
    (!Array.isArray(value.characters) ||
      value.characters.length > 500 ||
      value.characters.some((id) => typeof id !== "string"))
  ) {
    return undefined;
  }
  if (
    value.hotCharacters !== undefined &&
    (!Array.isArray(value.hotCharacters) ||
      value.hotCharacters.length > 500 ||
      value.hotCharacters.some((id) => typeof id !== "string"))
  ) {
    return undefined;
  }
  let rollback: UpdateRollbackSnapshot | undefined;
  try {
    rollback = parseRollbackSnapshot(value.rollback);
  } catch {
    return undefined;
  }
  return {
    version: value.version,
    appliedAt: value.appliedAt,
    ...(isPrevious(value.previous) ? { previous: value.previous } : {}),
    ...(typeof value.pendingVerify === "boolean"
      ? { pendingVerify: value.pendingVerify }
      : {}),
    ...(typeof value.verifyAttempts === "number"
      ? { verifyAttempts: value.verifyAttempts }
      : {}),
    ...(Array.isArray(value.characters)
      ? { characters: value.characters as string[] }
      : {}),
    ...(Array.isArray(value.hotCharacters)
      ? { hotCharacters: value.hotCharacters as string[] }
      : {}),
    ...(rollback ? { rollback } : {}),
  };
}

function parseMainFiles(raw: unknown): UpdateTransactionMainFile[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 2_000) {
    throw new Error("更新事务日志的 mainFiles 不合法");
  }
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("更新事务日志包含非法主程序文件");
    }
    const entry = item as Record<string, unknown>;
    if (entry.bucket !== "main" && entry.bucket !== "preload") {
      throw new Error("更新事务日志包含非法主程序目录");
    }
    if (typeof entry.rel !== "string" || !entry.rel || entry.rel.length > 500 || entry.rel.includes("\0")) {
      throw new Error("更新事务日志包含非法主程序路径");
    }
    const normalized = safeEntry(entry.rel);
    const parts = normalized?.split("/") ?? [];
    if (
      !normalized ||
      normalized.startsWith("/") ||
      /^[a-zA-Z]:/.test(normalized) ||
      parts.length === 0 ||
      parts.some((part) => !part || part === "." || part === "..")
    ) {
      throw new Error("更新事务日志包含非法主程序路径");
    }
    if (typeof entry.existed !== "boolean") {
      throw new Error("更新事务日志的主程序文件缺少 existed");
    }
    const key = `${entry.bucket}/${normalized.toLowerCase()}`;
    if (seen.has(key)) {
      throw new Error("更新事务日志包含重复的主程序文件");
    }
    seen.add(key);
    return { bucket: entry.bucket, rel: normalized, existed: entry.existed };
  });
}

function parseCharacterBaselines(raw: unknown): UpdateTransactionCharacter[] {
  if (!Array.isArray(raw) || raw.length > 500) {
    throw new Error("更新事务日志的 characters 不合法");
  }
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("更新事务日志包含非法角色基线");
    }
    const entry = item as Record<string, unknown>;
    if (
      !simpleName(entry.id) ||
      !entry.id.startsWith("hot_") ||
      typeof entry.oldDirExists !== "boolean"
    ) {
      throw new Error("更新事务日志包含非法角色基线");
    }
    for (const key of ["oldIndexSha256", "newIndexSha256"] as const) {
      const digest = entry[key];
      if (
        digest !== undefined &&
        (typeof digest !== "string" || !/^[a-f0-9]{64}$/i.test(digest))
      ) {
        throw new Error("更新事务日志包含非法角色指纹");
      }
    }
    return {
      id: entry.id,
      oldDirExists: entry.oldDirExists,
      ...(typeof entry.oldIndexSha256 === "string"
        ? { oldIndexSha256: entry.oldIndexSha256 }
        : {}),
      ...(typeof entry.newIndexSha256 === "string"
        ? { newIndexSha256: entry.newIndexSha256 }
        : {}),
    };
  });
}

function parseRollbackSnapshot(raw: unknown): UpdateRollbackSnapshot | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("更新回退快照不是对象");
  }
  const value = raw as Record<string, unknown>;
  if (value.mainBackupDir !== undefined && !simpleName(value.mainBackupDir)) {
    throw new Error("更新回退快照的主进程备份目录不合法");
  }
  const mainFiles = parseMainFiles(value.mainFiles);
  if (value.mainBackupDir !== undefined && (!mainFiles || mainFiles.length === 0)) {
    throw new Error("更新回退快照缺少主进程文件清单");
  }
  const characters =
    value.characters === undefined ? undefined : parseCharacterBaselines(value.characters);
  if (
    value.mainBackupDir === undefined &&
    (!mainFiles || mainFiles.length === 0) &&
    (!characters || characters.length === 0)
  ) {
    return undefined;
  }
  return {
    ...(typeof value.mainBackupDir === "string"
      ? { mainBackupDir: value.mainBackupDir }
      : {}),
    ...(mainFiles && mainFiles.length > 0 ? { mainFiles } : {}),
    ...(characters && characters.length > 0 ? { characters } : {}),
  };
}

function parseUpdateTransaction(raw: unknown): UpdateTransaction {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("更新事务日志不是对象");
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) throw new Error("更新事务日志版本不支持");
  if (!simpleName(value.id)) throw new Error("更新事务日志缺少合法 id");
  if (
    typeof value.startedAt !== "number" ||
    !Number.isFinite(value.startedAt)
  ) {
    throw new Error("更新事务日志缺少 startedAt");
  }
  const priorState =
    value.priorState === undefined
      ? undefined
      : parsePersistedState(value.priorState);
  if (value.priorState !== undefined && !priorState) {
    throw new Error("更新事务日志的 priorState 不合法");
  }

  if (value.op === "apply") {
    const nextState = parsePersistedState(value.nextState);
    if (!nextState) throw new Error("更新事务日志的 nextState 不合法");
    const characters = parseCharacterBaselines(value.characters);
    if (
      value.previousBackup !== undefined &&
      (!simpleName(value.previousBackup) ||
        !value.previousBackup.startsWith(".previous-old-"))
    ) {
      throw new Error("更新事务日志的 previousBackup 不合法");
    }
    if (
      typeof value.requiresRestart !== "boolean" ||
      typeof value.hadApplied !== "boolean" ||
      typeof value.hadPrevious !== "boolean"
    ) {
      throw new Error("更新事务日志缺少目录状态字段");
    }
    const mainFiles = parseMainFiles(value.mainFiles);
    return {
      version: 1,
      id: value.id,
      op: "apply",
      startedAt: value.startedAt,
      ...(priorState ? { priorState } : {}),
      nextState,
      ...(typeof value.previousBackup === "string"
        ? { previousBackup: value.previousBackup }
        : {}),
      characters,
      ...(mainFiles ? { mainFiles } : {}),
      requiresRestart: value.requiresRestart,
      hadApplied: value.hadApplied,
      hadPrevious: value.hadPrevious,
    };
  }

  if (value.op === "rollback") {
    const targetState =
      value.targetState === undefined
        ? undefined
        : parsePersistedState(value.targetState);
    if (value.targetState !== undefined && !targetState) {
      throw new Error("更新事务日志的 targetState 不合法");
    }
    if (!simpleName(value.brokenStamp)) {
      throw new Error("更新事务日志的 brokenStamp 不合法");
    }
    const rollback = parseRollbackSnapshot(value.rollback);
    return {
      version: 1,
      id: value.id,
      op: "rollback",
      startedAt: value.startedAt,
      ...(priorState ? { priorState } : {}),
      ...(targetState ? { targetState } : {}),
      brokenStamp: value.brokenStamp,
      ...(rollback ? { rollback } : {}),
    };
  }

  throw new Error("更新事务日志 op 不合法");
}

function parseRendererMarker(raw: unknown): RendererMarker | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (
    !simpleName(value.id) ||
    typeof value.version !== "string" ||
    !value.version ||
    typeof value.appliedAt !== "number" ||
    !Number.isFinite(value.appliedAt)
  ) {
    return undefined;
  }
  return {
    id: value.id,
    version: value.version,
    appliedAt: value.appliedAt,
  };
}

function stateMatches(
  current: PersistedState | undefined,
  expected: PersistedState,
): boolean {
  if (!current || current.version !== expected.version) return false;
  if (current.appliedAt !== expected.appliedAt) return false;
  if (Boolean(current.previous) !== Boolean(expected.previous)) return false;
  if (
    current.previous &&
    expected.previous &&
    (current.previous.version !== expected.previous.version ||
      current.previous.appliedAt !== expected.previous.appliedAt)
  ) {
    return false;
  }
  return true;
}

async function fileSha256(file: string): Promise<string | undefined> {
  try {
    return sha256(new Uint8Array(await readFile(file)));
  } catch {
    return undefined;
  }
}

function sanitizeId(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "pack";
}

function hotCharacterId(name: string): string {
  return `hot_${sanitizeId(name).toLowerCase()}`;
}

function outside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel.startsWith("..") || path.isAbsolute(rel);
}

function message(e: unknown): string {
  return String(e instanceof Error ? e.message : e);
}

async function moveDir(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch {
    // 跨盘（理论上不会）或目标已存在：退回拷贝
    await copyDir(from, to);
    await rm(from, { recursive: true, force: true });
  }
}

async function removeCreatedMainFile(target: string): Promise<void> {
  try {
    await rm(target, { force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
}

async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const d of await readdir(from, { withFileTypes: true })) {
    const src = path.join(from, d.name);
    const dst = path.join(to, d.name);
    if (d.isDirectory()) await copyDir(src, dst);
    else if (d.isFile()) {
      await mkdir(path.dirname(dst), { recursive: true });
      await copyFile(src, dst);
    }
  }
}
