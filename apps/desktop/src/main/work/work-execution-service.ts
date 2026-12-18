import { randomUUID } from "node:crypto";

import {
  beginRunSubmission,
  computeTaskPlanDigest,
  confirmTaskPlan,
  createWorkBudget,
  createWorkTask,
  isSafeNonNegativeInteger,
  isValidWorkId,
  markRunNotSent,
  markRunUnknown,
  normalizeWorkRoleStamp,
  projectWorkForRole,
  reconcileRunCharge as reconcileLedgerRunCharge,
  recordRunReceipt,
  recoverWorkLedgerOnStartup,
  requestRunCancellation,
  revertRunBeforeDispatch,
  saveTaskPlan,
  workBudgetAvailability,
  workRoleStampEquals,
  type CancellationAction,
  type ConfirmedTaskPlan,
  type TaskPlan,
  type WorkBudgetAccount,
  type WorkChargeEvidence,
  type WorkChargeAdjustment,
  type WorkJsonObject,
  type WorkLedgerDocument,
  type WorkMoney,
  type WorkPlanBudget,
  type WorkPlanConfirmation,
  type WorkPlanTarget,
  type WorkResult,
  type WorkReceiptInput,
  type WorkReservation,
  type WorkRoleStamp,
  type WorkRoleProjection,
  type WorkRun,
  type WorkTask,
} from "@desktop-pet/core";

import { TaskLedgerStore, WorkLedgerWriteError } from "./task-ledger-store";
import {
  type WorkCancelOutcome,
  type WorkCancelRequest,
  type WorkExecutionGuard,
  type WorkExecutor,
  type WorkExecutorDescriptor,
  type WorkQueryOutcome,
  type WorkQueryRequest,
  type WorkSubmitOutcome,
  type WorkSubmitRequest,
} from "./work-executor";

export interface WorkExecutionServiceOptions {
  store: TaskLedgerStore;
  executor?: WorkExecutor;
  guard: WorkExecutionGuard;
  now?: () => number;
  newId?: (prefix: string) => string;
  requestTimeoutMs?: number;
}

export interface WorkServiceFailure {
  ok: false;
  reason: string;
  message: string;
}

export type WorkServiceResult<Value> =
  | { ok: true; value: Value }
  | WorkServiceFailure;

export interface CreateWorkTaskRequest {
  id?: string;
  title: string;
}

export interface CreateWorkBudgetRequest {
  id?: string;
  ownerKey: string;
  cap: WorkMoney;
}

export interface SaveWorkPlanRequest {
  planId?: string;
  revision: number;
  taskId: string;
  target?: WorkPlanTarget;
  objective: string;
  parameters: WorkJsonObject;
  dataScopes: string[];
  allowedOperations: string[];
  budget: WorkPlanBudget;
  deadlineAt?: number;
}

export interface ConfirmWorkPlanRequest {
  planId: string;
  revision: number;
  expectedDigest: string;
  expectedRole: WorkRoleStamp;
}

export type WorkSendResult =
  | { ok: true; outcome: "accepted" | "running"; run: WorkRun }
  | { ok: true; outcome: "terminal"; run: WorkRun }
  | { ok: true; outcome: "not-received"; run: WorkRun }
  | { ok: true; outcome: "unknown"; run: WorkRun; reason: string }
  | { ok: true; outcome: "already-started"; run: WorkRun }
  | {
      ok: false;
      outcome: "blocked";
      reason: string;
      message: string;
      run?: WorkRun;
    };

export type WorkReconcileOutcome =
  | "terminal"
  | "not-needed"
  | "accepted"
  | "running"
  | "cancelling"
  | "not-received"
  | "unknown";

export type WorkReconcileResult =
  | { ok: true; outcome: WorkReconcileOutcome; run: WorkRun }
  | WorkServiceFailure;

export type WorkCancelResult =
  | { ok: true; action: CancellationAction; run: WorkRun }
  | {
      ok: false;
      reason: string;
      message: string;
      run?: WorkRun;
    };

export interface WorkConfirmAndSendValue {
  confirmation: ConfirmedTaskPlan;
  send?: WorkSendResult;
}

export interface WorkStartupRecoveryResult {
  abandonedRunIds: string[];
  reconciliations: WorkReconcileResult[];
}

export interface ReconcileWorkChargeRequest {
  runId: string;
  receiptId: string;
  charge: WorkChargeEvidence;
}

export interface WorkChargeReconcileResult {
  run: WorkRun;
  reservation: WorkReservation;
  adjustment: WorkChargeAdjustment;
}

function failure<Value>(
  reason: string,
  message: string,
): WorkServiceResult<Value> {
  return { ok: false, reason, message };
}

function workFailure<Value>(
  doc: WorkLedgerDocument,
  reason:
    | "invalid-input"
    | "run-not-found"
    | "plan-not-found"
    | "run-not-confirmed",
  message: string,
): WorkResult<Value> {
  return { ok: false, doc, reason, message };
}

function runOutcomeForService(run: WorkRun): WorkSendResult {
  if (
    run.status === "sending" ||
    run.status === "accepted" ||
    run.status === "running" ||
    run.status === "cancelling" ||
    run.status === "unknown"
  ) {
    return { ok: true, outcome: "already-started", run };
  }
  return { ok: true, outcome: "terminal", run };
}

function reconcileOutcomeForRun(run: WorkRun): WorkReconcileOutcome {
  switch (run.status) {
    case "succeeded":
    case "failed":
    case "cancelled":
    case "abandoned":
      return "terminal";
    case "accepted":
      return "accepted";
    case "running":
      return "running";
    case "cancelling":
      return "cancelling";
    case "confirmed":
      return "not-needed";
    default:
      return "unknown";
  }
}

const SUBMIT_UNKNOWN_REASON = "提交结果未知，等待执行器核对";
const QUERY_UNKNOWN_REASON = "查询回执失败，等待再次核对";
const CANCEL_UNKNOWN_REASON = "取消请求未确认，等待执行器核对";
const PENDING_SUBMIT_BLOCKS_RELEASE_REASON =
  "提交调用尚未结束，不能确认未受理";

export class WorkExecutionService {
  private readonly store: TaskLedgerStore;
  private readonly executor?: WorkExecutor;
  private readonly guard: WorkExecutionGuard;
  private readonly now: () => number;
  private readonly newId: (prefix: string) => string;
  private readonly requestTimeoutMs: number;
  private readonly runChains = new Map<string, Promise<void>>();
  private readonly activeRunIds = new Map<string, number>();
  private readonly inFlightSubmits = new Map<
    string,
    Promise<WorkSubmitOutcome>
  >();
  private startupBarrier?: Promise<WorkStartupRecoveryResult>;

  constructor(options: WorkExecutionServiceOptions) {
    this.store = options.store;
    this.executor = options.executor;
    this.guard = options.guard;
    this.now = options.now ?? (() => Date.now());
    this.newId =
      options.newId ?? ((prefix) => `${prefix}-${randomUUID()}`);
    this.requestTimeoutMs =
      options.requestTimeoutMs &&
      Number.isSafeInteger(options.requestTimeoutMs) &&
      options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : 30_000;
  }

  availability(): {
    available: boolean;
    descriptor?: WorkExecutorDescriptor;
  } {
    const descriptor = this.validDescriptor();
    return descriptor
      ? { available: true, descriptor: { ...descriptor } }
      : { available: false };
  }

  private async readLedger(): Promise<WorkLedgerDocument> {
    return this.store.read();
  }

  async readProjection(
    expectedRole: WorkRoleStamp,
  ): Promise<WorkServiceResult<WorkRoleProjection>> {
    const role = this.requireCurrentRole(expectedRole);
    if (!role.ok) return role;
    const ledger = await this.readLedger();
    const current = this.requireCurrentRole(role.value);
    if (!current.ok) return current;
    return {
      ok: true,
      value: projectWorkForRole(ledger, current.value.roleId),
    };
  }

  private async runExclusive<Value>(
    runId: string,
    operation: () => Promise<Value>,
  ): Promise<Value> {
    const barrier = this.startupBarrier;
    if (barrier) await barrier;
    this.activeRunIds.set(runId, (this.activeRunIds.get(runId) ?? 0) + 1);
    const previous = this.runChains.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.runChains.set(runId, tail);
    try {
      await previous;
      return await operation();
    } finally {
      release();
      if (this.runChains.get(runId) === tail) {
        this.runChains.delete(runId);
      }
      const remaining = (this.activeRunIds.get(runId) ?? 1) - 1;
      if (remaining > 0) this.activeRunIds.set(runId, remaining);
      else this.activeRunIds.delete(runId);
    }
  }

  private async waitForExecutor<Value>(
    promise: Promise<Value>,
    action: string,
  ): Promise<Value> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${action}超时`)),
            this.requestTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private trackSubmission(
    runId: string,
    promise: Promise<WorkSubmitOutcome>,
  ): void {
    if (!promise || typeof promise.then !== "function") {
      throw new Error("执行器未返回有效提交调用");
    }
    this.inFlightSubmits.set(runId, promise);
    const clear = () => {
      if (this.inFlightSubmits.get(runId) === promise) {
        this.inFlightSubmits.delete(runId);
      }
    };
    void promise.then(clear, clear);
  }

  async createTask(
    input: CreateWorkTaskRequest,
    expectedRole: WorkRoleStamp,
  ): Promise<WorkServiceResult<WorkTask>> {
    const role = this.requireCurrentRole(expectedRole);
    if (!role.ok) return role;
    const id = input.id ?? this.newId("task");
    const result = await this.store.transact((doc) =>
      createWorkTask(doc, {
        id,
        ownerRoleId: role.value.roleId,
        title: input.title,
        now: this.now(),
      }),
    );
    return this.mapResult(result);
  }

  async createBudget(
    input: CreateWorkBudgetRequest,
    expectedRole: WorkRoleStamp,
  ): Promise<WorkServiceResult<WorkBudgetAccount>> {
    const role = this.requireCurrentRole(expectedRole);
    if (!role.ok) return role;
    const descriptor = this.validDescriptor();
    if (!descriptor) {
      return failure("executor-unavailable", "尚无已核验执行器");
    }
    const id = input.id ?? this.newId("budget");
    const result = await this.store.transact((doc) =>
      createWorkBudget(doc, {
        id,
        ownerKey: input.ownerKey,
        ownerRoleId: role.value.roleId,
        executorId: descriptor.executorId,
        connectionId: descriptor.connectionId,
        cap: input.cap,
      }),
    );
    return this.mapResult(result);
  }

  async savePlan(
    input: SaveWorkPlanRequest,
    expectedRole: WorkRoleStamp,
  ): Promise<WorkServiceResult<TaskPlan>> {
    const role = this.requireCurrentRole(expectedRole);
    if (!role.ok) return role;
    const descriptor = this.validDescriptor();
    if (!descriptor) {
      return failure("executor-unavailable", "尚无已核验执行器");
    }
    const target: WorkPlanTarget = input.target ?? {
      executorId: descriptor.executorId,
      connectionId: descriptor.connectionId,
      connectionEpoch: descriptor.connectionEpoch,
    };
    if (
      target.executorId !== descriptor.executorId ||
      target.connectionId !== descriptor.connectionId ||
      target.connectionEpoch !== descriptor.connectionEpoch
    ) {
      return failure(
        "executor-incompatible",
        "方案目标与当前执行器或连接代次不一致",
      );
    }
    const planId = input.planId ?? this.newId("plan");
    const result = await this.store.transact((doc) =>
      saveTaskPlan(doc, {
        id: planId,
        revision: input.revision,
        taskId: input.taskId,
        ownerRoleId: role.value.roleId,
        preparedFrom: { ...role.value },
        target,
        objective: input.objective,
        parameters: input.parameters,
        dataScopes: input.dataScopes,
        allowedOperations: input.allowedOperations,
        budget: input.budget,
        ...(input.deadlineAt !== undefined
          ? { deadlineAt: input.deadlineAt }
          : {}),
        now: this.now(),
      }),
    );
    return this.mapResult(result);
  }

  async confirmPlan(
    input: ConfirmWorkPlanRequest,
  ): Promise<WorkServiceResult<ConfirmedTaskPlan>> {
    const role = this.requireCurrentRole(input.expectedRole);
    if (!role.ok) return role;
    const snapshot = await this.store.read();
    const plan = snapshot.plans.find(
      (item) => item.id === input.planId && item.revision === input.revision,
    );
    if (!plan) return failure("plan-not-found", "方案不存在");
    if (!workRoleStampEquals(plan.preparedFrom, role.value)) {
      return failure("role-mismatch", "角色实例或设定已变化，请重新生成方案");
    }
    const executorCheck = this.checkExecutorForPlan(plan);
    if (!executorCheck.ok) return executorCheck;
    if (
      computesDigestOrUndefined(plan) !== input.expectedDigest ||
      plan.digest !== input.expectedDigest
    ) {
      return failure("digest-mismatch", "方案内容或参数摘要不匹配");
    }
    const runId = this.newId("run");
    const reservationId =
      plan.budget.kind === "hard" ? this.newId("reservation") : undefined;
    const result = await this.store.transact((doc) =>
      confirmTaskPlan(doc, {
        planId: input.planId,
        revision: input.revision,
        expectedDigest: input.expectedDigest,
        confirmedBy: { ...role.value },
        runId,
        ...(reservationId ? { reservationId } : {}),
        now: this.now(),
      }),
    );
    return this.mapResult(result);
  }

  async confirmAndSend(
    input: ConfirmWorkPlanRequest,
  ): Promise<WorkServiceResult<WorkConfirmAndSendValue>> {
    const confirmed = await this.confirmPlan(input);
    if (!confirmed.ok) return confirmed;
    if (confirmed.value.run.status !== "confirmed") {
      return {
        ok: true,
        value: { confirmation: confirmed.value },
      };
    }
    const send = await this.submitConfirmedRun(
      confirmed.value.run.id,
      input.expectedRole,
    );
    return {
      ok: true,
      value: { confirmation: confirmed.value, send },
    };
  }

  async submitConfirmedRun(
    runId: string,
    expectedRole: WorkRoleStamp,
  ): Promise<WorkSendResult> {
    return this.runExclusive(runId, () =>
      this.submitConfirmedRunCore(runId, expectedRole),
    );
  }

  private async submitConfirmedRunCore(
    runId: string,
    expectedRole: WorkRoleStamp,
  ): Promise<WorkSendResult> {
    const expected = normalizeWorkRoleStamp(expectedRole);
    if (!expected) {
      return {
        ok: false,
        outcome: "blocked",
        reason: "invalid-input",
        message: "角色版本不合法",
      };
    }
    const snapshot = await this.store.read();
    const existingRun = snapshot.runs.find((run) => run.id === runId);
    if (!existingRun) {
      return {
        ok: false,
        outcome: "blocked",
        reason: "run-not-found",
        message: "运行不存在",
      };
    }
    if (
      existingRun.ownerRoleId !== expected.roleId ||
      !workRoleStampEquals(existingRun.confirmedBy, expected)
    ) {
      return {
        ok: false,
        outcome: "blocked",
        reason: "role-mismatch",
        message: "只有所属角色实例可以提交该运行",
      };
    }
    if (existingRun.status !== "confirmed") {
      return runOutcomeForService(existingRun);
    }
    const existingPlan = snapshot.plans.find(
      (plan) =>
        plan.id === existingRun.planId &&
        plan.revision === existingRun.planRevision,
    );
    if (!existingPlan) {
      return {
        ok: false,
        outcome: "blocked",
        reason: "plan-not-found",
        message: "方案不存在",
        run: existingRun,
      };
    }
    if (
      existingPlan.ownerRoleId !== expected.roleId ||
      !workRoleStampEquals(existingPlan.preparedFrom, expected)
    ) {
      return {
        ok: false,
        outcome: "blocked",
        reason: "role-mismatch",
        message: "方案所属角色版本已失效",
      };
    }
    const precheck = this.checkDispatch(
      snapshot,
      existingRun,
      existingPlan,
      expected,
    );
    if (!precheck.ok) {
      if (precheck.reason === "executor-unavailable") {
        return {
          ok: false,
          outcome: "blocked",
          reason: precheck.reason,
          message: precheck.message,
          run: existingRun,
        };
      }
      const abandoned = await this.abandonRun(
        existingRun.id,
        precheck.message,
        this.now(),
      );
      return {
        ok: false,
        outcome: "blocked",
        reason: precheck.reason,
        message: precheck.message,
        run: abandoned,
      };
    }

    type TransitionValue =
      | {
          action: "send";
          run: WorkRun;
          plan: TaskPlan;
        }
      | {
          action: "blocked";
          run: WorkRun;
          reason: string;
          message: string;
        };
    let blockedTransition:
      | { reason: string; message: string }
      | undefined;
    let transition: WorkResult<TransitionValue>;
    try {
      transition = await this.store.transact<TransitionValue>((doc) => {
        const currentRun = doc.runs.find((run) => run.id === runId);
        if (!currentRun) {
          return workFailure(doc, "run-not-found", "运行不存在");
        }
        if (currentRun.status !== "confirmed") {
          return workFailure(doc, "run-not-confirmed", "运行状态已变化");
        }
        const currentPlan = doc.plans.find(
          (plan) =>
            plan.id === currentRun.planId &&
            plan.revision === currentRun.planRevision,
        );
        if (!currentPlan) {
          return workFailure(doc, "plan-not-found", "方案不存在");
        }
        const currentCheck = this.checkDispatch(
          doc,
          currentRun,
          currentPlan,
          expected,
        );
        if (!currentCheck.ok) {
          if (currentCheck.reason === "executor-unavailable") {
            blockedTransition = {
              reason: currentCheck.reason,
              message: currentCheck.message,
            };
            return {
              ok: true,
              doc,
              changed: false,
              value: {
                action: "blocked",
                run: currentRun,
                reason: currentCheck.reason,
                message: currentCheck.message,
              },
            };
          }
          const marked = markRunNotSent(doc, {
            runId,
            reason: currentCheck.message,
            now: this.now(),
          });
          if (!marked.ok) return marked;
          blockedTransition = {
            reason: currentCheck.reason,
            message: currentCheck.message,
          };
          return {
            ok: true,
            doc: marked.doc,
            changed: marked.changed,
            value: {
              action: "blocked",
              run: marked.value,
              reason: currentCheck.reason,
              message: currentCheck.message,
            },
          };
        }
        const begun = beginRunSubmission(doc, {
          runId,
          connectionEpoch: currentCheck.descriptor.connectionEpoch,
          role: expected,
          now: this.now(),
        });
        if (!begun.ok) return begun;
        return {
          ...begun,
          value: {
            action: "send",
            run: begun.value.run,
            plan: begun.value.plan,
          },
        };
      });
    } catch (error) {
      if (
        !(error instanceof WorkLedgerWriteError) ||
        !error.persisted
      ) {
        throw error;
      }
      const current = this.store.current();
      const currentRun = current.runs.find((run) => run.id === runId);
      const currentPlan = currentRun
        ? current.plans.find(
            (plan) =>
              plan.id === currentRun.planId &&
              plan.revision === currentRun.planRevision,
          )
        : undefined;
      if (blockedTransition && currentRun) {
        transition = {
          ok: true,
          doc: current,
          changed: true,
          value: {
            action: "blocked",
            run: currentRun,
            reason: blockedTransition.reason,
            message: blockedTransition.message,
          },
        };
      } else if (
        currentRun?.status === "sending" &&
        currentPlan
      ) {
        transition = {
          ok: true,
          doc: current,
          changed: true,
          value: {
            action: "send",
            run: currentRun,
            plan: currentPlan,
          },
        };
      } else {
        throw error;
      }
    }
    if (!transition.ok) {
      const latest = this.store.current().runs.find((run) => run.id === runId);
      if (latest && latest.status !== "confirmed") {
        return runOutcomeForService(latest);
      }
      return {
        ok: false,
        outcome: "blocked",
        reason: transition.reason,
        message: transition.message,
        ...(latest ? { run: latest } : {}),
      };
    }
    if (transition.value.action === "blocked") {
      return {
        ok: false,
        outcome: "blocked",
        reason: transition.value.reason,
        message: transition.value.message,
        run: transition.value.run,
      };
    }

    const finalDoc = this.store.current();
    const finalRun = finalDoc.runs.find((run) => run.id === runId);
    const finalPlan = finalDoc.plans.find(
      (plan) =>
        plan.id === finalRun?.planId &&
        plan.revision === finalRun?.planRevision,
    );
    if (!finalRun || !finalPlan) {
      return {
        ok: false,
        outcome: "blocked",
        reason: "run-not-found",
        message: "运行状态已丢失",
      };
    }
    const finalCheck = this.checkDispatch(
      finalDoc,
      finalRun,
      finalPlan,
      expected,
    );
    if (!finalCheck.ok) {
      if (
        finalCheck.reason === "executor-unavailable" ||
        finalCheck.reason === "budget-disputed"
      ) {
        const paused = await this.store.transact((doc) =>
          revertRunBeforeDispatch(doc, {
            runId: finalRun.id,
            now: this.now(),
          }),
        );
        if (paused.ok) {
          return {
            ok: false,
            outcome: "blocked",
            reason: finalCheck.reason,
            message: finalCheck.message,
            run: paused.value,
          };
        }
        const unknown = await this.markUnknown(
          finalRun.id,
          `发送前暂停失败：${paused.message}`,
        );
        return {
          ok: false,
          outcome: "blocked",
          reason: finalCheck.reason,
          message: finalCheck.message,
          run: unknown,
        };
      }
      const abandoned = await this.abandonRun(
        finalRun.id,
        finalCheck.message,
        this.now(),
        { kind: "before-dispatch" },
      );
      return {
        ok: false,
        outcome: "blocked",
        reason: finalCheck.reason,
        message: finalCheck.message,
        run: abandoned,
      };
    }
    const request = this.buildSubmitRequest(finalRun, finalPlan);
    const executor = this.executor!;
    let outcomePromise: Promise<WorkSubmitOutcome>;
    try {
      outcomePromise = executor.submit(request);
      this.trackSubmission(runId, outcomePromise);
    } catch {
      const run = await this.markUnknown(runId, SUBMIT_UNKNOWN_REASON);
      return {
        ok: true,
        outcome: "unknown",
        run,
        reason: SUBMIT_UNKNOWN_REASON,
      };
    }

    let outcome: WorkSubmitOutcome;
    try {
      outcome = await this.waitForExecutor(outcomePromise, "提交");
    } catch {
      const run = await this.markUnknown(runId, SUBMIT_UNKNOWN_REASON);
      return {
        ok: true,
        outcome: "unknown",
        run,
        reason: SUBMIT_UNKNOWN_REASON,
      };
    }
    if (!this.descriptorStillMatches(finalCheck.descriptor)) {
      const reason = "提交返回期间执行器连接已变化";
      const run = await this.markUnknown(runId, reason);
      return { ok: true, outcome: "unknown", run, reason };
    }
    return this.applySubmitOutcome(
      finalRun,
      finalPlan,
      finalCheck.descriptor,
      outcome,
    );
  }

  async receiveReceipt(
    input: WorkReceiptInput,
  ): Promise<
    WorkServiceResult<{
      run: WorkRun;
      receipt: WorkReceiptInput;
      created: boolean;
    }>
  > {
    return this.runExclusive(input.runId, async () => {
      const result = await this.store.transact((doc) =>
        recordRunReceipt(doc, input),
      );
      return this.mapResult(result);
    });
  }

  async reconcileOnStartup(): Promise<WorkStartupRecoveryResult> {
    if (this.startupBarrier) return this.startupBarrier;
    if (this.activeRunIds.size > 0 || this.inFlightSubmits.size > 0) {
      throw new Error("仍有运行操作进行中，不能执行启动恢复");
    }
    const barrier = this.runStartupRecovery();
    this.startupBarrier = barrier;
    const clear = () => {
      if (this.startupBarrier === barrier) this.startupBarrier = undefined;
    };
    void barrier.then(clear, clear);
    return barrier;
  }

  private async runStartupRecovery(): Promise<WorkStartupRecoveryResult> {
    const recovery = await this.store.transact((doc) =>
      recoverWorkLedgerOnStartup(doc, { now: this.now() }),
    );
    if (!recovery.ok) {
      throw new Error(recovery.message);
    }
    const reconciliations: WorkReconcileResult[] = [];
    for (const runId of recovery.value.reconcileRunIds) {
      reconciliations.push(await this.reconcileRunCore(runId));
    }
    return {
      abandonedRunIds: recovery.value.abandonedRunIds,
      reconciliations,
    };
  }

  async reconcileRun(runId: string): Promise<WorkReconcileResult> {
    if (!isValidWorkId(runId)) {
      return { ok: false, reason: "invalid-input", message: "运行标识不合法" };
    }
    return this.runExclusive(runId, () => this.reconcileRunCore(runId));
  }

  async reconcilePending(): Promise<WorkReconcileResult[]> {
    const barrier = this.startupBarrier;
    if (barrier) await barrier;
    const snapshot = await this.store.read();
    const runIds = snapshot.runs
      .filter(
        (run) =>
          run.status === "sending" ||
          run.status === "accepted" ||
          run.status === "running" ||
          run.status === "cancelling" ||
          run.status === "unknown",
      )
      .map((run) => run.id);
    const results: WorkReconcileResult[] = [];
    for (const runId of runIds) {
      results.push(await this.reconcileRun(runId));
    }
    return results;
  }

  async reconcileCharge(
    input: ReconcileWorkChargeRequest,
    expectedRole: WorkRoleStamp,
  ): Promise<WorkServiceResult<WorkChargeReconcileResult>> {
    if (
      !input ||
      !isValidWorkId(input.runId) ||
      !isValidWorkId(input.receiptId)
    ) {
      return failure("invalid-input", "费用核对请求不合法");
    }
    return this.runExclusive(input.runId, async () => {
      const role = this.requireCurrentRole(expectedRole);
      if (!role.ok) return role;
      const snapshot = await this.store.read();
      const run = snapshot.runs.find((item) => item.id === input.runId);
      if (!run) {
        return failure("run-not-found", "运行不存在");
      }
      if (run.ownerRoleId !== role.value.roleId) {
        return failure("role-mismatch", "只有所属角色实例可以核对费用");
      }
      const result = await this.store.transact((doc) =>
        reconcileLedgerRunCharge(doc, {
          runId: input.runId,
          receiptId: input.receiptId,
          charge: input.charge,
          now: this.now(),
        }),
      );
      return this.mapResult(result);
    });
  }

  private async reconcileRunCore(
    runId: string,
  ): Promise<WorkReconcileResult> {
    if (!isValidWorkId(runId)) {
      return { ok: false, reason: "invalid-input", message: "运行标识不合法" };
    }
    const snapshot = await this.store.read();
    const run = snapshot.runs.find((item) => item.id === runId);
    if (!run) return { ok: false, reason: "run-not-found", message: "运行不存在" };
    if (run.status === "confirmed") {
      return { ok: true, outcome: "not-needed", run };
    }
    if (
      run.status === "succeeded" ||
      run.status === "failed" ||
      run.status === "cancelled" ||
      run.status === "abandoned"
    ) {
      return { ok: true, outcome: "terminal", run };
    }
    const plan = snapshot.plans.find(
      (item) => item.id === run.planId && item.revision === run.planRevision,
    );
    if (!plan) {
      return { ok: false, reason: "plan-not-found", message: "方案不存在" };
    }
    let currentRun = run;
    if (currentRun.cancelRequestedAt && currentRun.status === "cancelling") {
      const cancelDescriptor = this.descriptorForRun(currentRun, "cancel");
      if (cancelDescriptor) {
        currentRun = await this.deliverCancel(
          currentRun,
          plan,
          cancelDescriptor,
        );
        if (reconcileOutcomeForRun(currentRun) === "terminal") {
          return {
            ok: true,
            outcome: "terminal",
            run: currentRun,
          };
        }
      }
    }
    const descriptor = this.descriptorForRun(currentRun, "query");
    if (!descriptor) {
      const available = this.validDescriptor();
      const disconnected =
        !available ||
        !this.descriptorCoversRun(available, currentRun);
      const updated = await this.markUnknown(
        runId,
        disconnected
          ? "无法连接原执行器核对回执"
          : "执行器不支持查询回执",
      );
      return {
        ok: true,
        outcome: reconcileOutcomeForRun(updated),
        run: updated,
      };
    }
    let outcome: WorkQueryOutcome;
    const submitAtQueryStart = this.inFlightSubmits.get(runId);
    try {
      outcome = await this.waitForExecutor(
        this.executor!.query(this.buildQueryRequest(currentRun, plan)),
        "查询",
      );
    } catch {
      const updated = await this.markUnknown(runId, QUERY_UNKNOWN_REASON);
      return {
        ok: true,
        outcome: reconcileOutcomeForRun(updated),
        run: updated,
      };
    }
    if (!this.descriptorStillMatches(descriptor)) {
      const updated = await this.markUnknown(
        runId,
        "查询期间执行器连接已变化",
      );
      return {
        ok: true,
        outcome: reconcileOutcomeForRun(updated),
        run: updated,
      };
    }

    if (outcome.kind === "found") {
      const recorded = await this.store.transact((doc) =>
        recordRunReceipt(doc, {
          receiptId: outcome.receipt.receiptId,
          runId: currentRun.id,
          idempotencyKey: currentRun.idempotencyKey,
          executorId: descriptor.executorId,
          connectionId: descriptor.connectionId,
          connectionEpoch: descriptor.connectionEpoch,
          source: "query",
          externalRunId: outcome.receipt.externalRunId,
          status: outcome.receipt.status,
          ...(outcome.receipt.charge
            ? { charge: outcome.receipt.charge }
            : {}),
          ...(outcome.receipt.resultRef
            ? { resultRef: outcome.receipt.resultRef }
            : {}),
          receivedAt: Math.max(this.now(), currentRun.updatedAt),
        }),
      );
      if (!recorded.ok) {
        const updated = await this.markUnknown(
          runId,
          `查询回执不匹配：${recorded.message}`,
        );
        return {
          ok: true,
          outcome: reconcileOutcomeForRun(updated),
          run: updated,
        };
      }
      const latestRun = recorded.value.run;
      return {
        ok: true,
        outcome: reconcileOutcomeForRun(latestRun),
        run: latestRun,
      };
    }
    if (
      outcome.kind === "not-received" &&
      outcome.definite === true &&
      outcome.noFutureEffect === true &&
      !currentRun.externalRunId &&
      (currentRun.status === "sending" ||
        currentRun.status === "unknown" ||
        currentRun.status === "cancelling") &&
      !submitAtQueryStart &&
      !this.inFlightSubmits.has(runId)
    ) {
      const marked = await this.store.transact((doc) =>
        markRunNotSent(doc, {
          runId,
          reason: "query-proved-not-received",
          now: this.now(),
          evidence: {
            kind: "executor-confirmed",
            definite: true,
            noFutureEffect: true,
          },
        }),
      );
      if (marked.ok) {
        return { ok: true, outcome: "not-received", run: marked.value };
      }
    }
    if (
      outcome.kind === "not-received" &&
      outcome.definite === true &&
      outcome.noFutureEffect === true &&
      Boolean(submitAtQueryStart || this.inFlightSubmits.has(runId))
    ) {
      const updated = await this.markUnknown(
        runId,
        PENDING_SUBMIT_BLOCKS_RELEASE_REASON,
      );
      return {
        ok: true,
        outcome: reconcileOutcomeForRun(updated),
        run: updated,
      };
    }
    const reason =
      outcome.kind === "unknown"
        ? QUERY_UNKNOWN_REASON
        : outcome.kind === "not-supported"
          ? "执行器不支持查询回执"
          : outcome.kind === "not-received"
            ? "查询结果与本地运行状态冲突"
            : "执行器返回了无法识别的查询结果";
    const updated = await this.markUnknown(runId, reason);
    return {
      ok: true,
      outcome: reconcileOutcomeForRun(updated),
      run: updated,
    };
  }

  async requestCancel(
    runId: string,
    expectedRole: WorkRoleStamp,
  ): Promise<WorkCancelResult> {
    return this.runExclusive(runId, () =>
      this.requestCancelCore(runId, expectedRole),
    );
  }

  private async requestCancelCore(
    runId: string,
    expectedRole: WorkRoleStamp,
  ): Promise<WorkCancelResult> {
    const role = this.requireCurrentRole(expectedRole);
    if (!role.ok) return role;
    const snapshot = await this.store.read();
    const run = snapshot.runs.find((item) => item.id === runId);
    if (!run) {
      return { ok: false, reason: "run-not-found", message: "运行不存在" };
    }
    if (run.ownerRoleId !== role.value.roleId) {
      return {
        ok: false,
        reason: "role-mismatch",
        message: "只有所属角色实例可以请求取消",
      };
    }
    if (
      run.status === "abandoned" ||
      run.status === "succeeded" ||
      run.status === "failed" ||
      run.status === "cancelled"
    ) {
      return { ok: true, action: "terminal", run };
    }
    if (run.status === "confirmed") {
      const cancelled = await this.store.transact((doc) =>
        requestRunCancellation(doc, {
          runId,
          roleId: role.value.roleId,
          now: this.now(),
        }),
      );
      if (!cancelled.ok) {
        return {
          ok: false,
          reason: cancelled.reason,
          message: cancelled.message,
          run,
        };
      }
      return {
        ok: true,
        action: cancelled.value.action,
        run: cancelled.value.run,
      };
    }
    if (!this.descriptorForRun(run, "cancel")) {
      return {
        ok: false,
        reason: "cancel-unavailable",
        message: "执行器当前无法请求取消",
        run,
      };
    }
    const plan = snapshot.plans.find(
      (item) => item.id === run.planId && item.revision === run.planRevision,
    );
    if (!plan) {
      return {
        ok: false,
        reason: "plan-not-found",
        message: "方案不存在",
        run,
      };
    }
    const marked = await this.store.transact((doc) =>
      requestRunCancellation(doc, {
        runId,
        roleId: role.value.roleId,
        now: this.now(),
      }),
    );
    if (!marked.ok) {
      return {
        ok: false,
        reason: marked.reason,
        message: marked.message,
        run,
      };
    }
    let latestRun = marked.value.run;
    if (latestRun.status === "cancelling") {
      const freshDescriptor = this.descriptorForRun(latestRun, "cancel");
      if (freshDescriptor) {
        latestRun = await this.deliverCancel(
          latestRun,
          plan,
          freshDescriptor,
        );
      }
    }
    return {
      ok: true,
      action:
        reconcileOutcomeForRun(latestRun) === "terminal"
          ? "terminal"
          : marked.value.action,
      run: latestRun,
    };
  }

  private async applySubmitOutcome(
    run: WorkRun,
    plan: TaskPlan,
    descriptor: WorkExecutorDescriptor,
    outcome: WorkSubmitOutcome,
  ): Promise<WorkSendResult> {
    if (
      outcome &&
      outcome.kind === "accepted" &&
      isValidWorkId(outcome.externalRunId)
    ) {
      const record = await this.store.transact((doc) =>
        recordRunReceipt(doc, {
          receiptId:
            outcome.receiptId && isValidWorkId(outcome.receiptId)
              ? outcome.receiptId
              : `submit:${run.idempotencyKey}`,
          runId: run.id,
          idempotencyKey: run.idempotencyKey,
          executorId: descriptor.executorId,
          connectionId: descriptor.connectionId,
          connectionEpoch: descriptor.connectionEpoch,
          source: "submit",
          externalRunId: outcome.externalRunId,
          status: "accepted",
          ...(outcome.resultRef ? { resultRef: outcome.resultRef } : {}),
          receivedAt: Math.max(this.now(), run.updatedAt),
        }),
      );
      if (record.ok) {
        return {
          ok: true,
          outcome: "accepted",
          run: record.value.run,
        };
      }
      const updated = await this.markUnknown(
        run.id,
        `受理回执无法入账：${record.message}`,
      );
      return {
        ok: true,
        outcome: "unknown",
        run: updated,
        reason: record.message,
      };
    }
    if (
      outcome &&
      outcome.kind === "not-received" &&
      outcome.definite === true &&
      outcome.noFutureEffect === true
    ) {
      const marked = await this.store.transact((doc) =>
        markRunNotSent(doc, {
          runId: run.id,
          reason: "executor-proved-not-received",
          now: this.now(),
          evidence: {
            kind: "executor-confirmed",
            definite: true,
            noFutureEffect: true,
          },
        }),
      );
      if (marked.ok) {
        return { ok: true, outcome: "not-received", run: marked.value };
      }
    }
    const reason =
      outcome && outcome.kind === "unknown"
        ? SUBMIT_UNKNOWN_REASON
        : "执行器返回了无法识别的提交结果";
    const updated = await this.markUnknown(run.id, reason);
    return { ok: true, outcome: "unknown", run: updated, reason };
  }

  private async deliverCancel(
    run: WorkRun,
    plan: TaskPlan,
    descriptor: WorkExecutorDescriptor,
  ): Promise<WorkRun> {
    let outcome: WorkCancelOutcome;
    try {
      outcome = await this.waitForExecutor(
        this.executor!.cancel(this.buildCancelRequest(run, plan)),
        "取消",
      );
    } catch {
      return this.markUnknown(run.id, CANCEL_UNKNOWN_REASON);
    }
    if (outcome.kind === "requested") return run;
    if (outcome.kind === "terminal") {
      if (!this.descriptorStillMatches(descriptor)) {
        return this.markUnknown(
          run.id,
          "取消返回期间执行器连接已变化",
        );
      }
      const recorded = await this.store.transact((doc) =>
        recordRunReceipt(doc, {
          receiptId: outcome.receipt.receiptId,
          runId: run.id,
          idempotencyKey: run.idempotencyKey,
          executorId: descriptor.executorId,
          connectionId: descriptor.connectionId,
          connectionEpoch: descriptor.connectionEpoch,
          source: "cancel",
          externalRunId: outcome.receipt.externalRunId,
          status: outcome.receipt.status,
          ...(outcome.receipt.charge
            ? { charge: outcome.receipt.charge }
            : {}),
          ...(outcome.receipt.resultRef
            ? { resultRef: outcome.receipt.resultRef }
            : {}),
          receivedAt: Math.max(this.now(), run.updatedAt),
        }),
      );
      if (recorded.ok) return recorded.value.run;
      return this.markUnknown(
        run.id,
        `取消终态回执不匹配：${recorded.message}`,
      );
    }
    const reason =
      outcome.kind === "not-supported"
        ? "执行器不支持取消"
        : CANCEL_UNKNOWN_REASON;
    return this.markUnknown(run.id, reason);
  }

  private async abandonRun(
    runId: string,
    reason: string,
    now: number,
    evidence?: { kind: "before-dispatch" },
  ): Promise<WorkRun | undefined> {
    const marked = await this.store.transact((doc) =>
      markRunNotSent(doc, {
        runId,
        reason,
        now,
        ...(evidence ? { evidence } : {}),
      }),
    );
    if (marked.ok) return marked.value;
    const current = this.store.current().runs.find((run) => run.id === runId);
    if (current && reconcileOutcomeForRun(current) === "terminal") {
      return current;
    }
    throw new Error(marked.message);
  }

  private async markUnknown(
    runId: string,
    reason: string,
  ): Promise<WorkRun> {
    const safeReason = safeLedgerReason(reason);
    const latest = this.store.current().runs.find((run) => run.id === runId);
    if (
      latest &&
      latest.status === "unknown" &&
      latest.reconcileRequired &&
      latest.lastProblem === safeReason
    ) {
      return latest;
    }
    const write = (candidate: string) =>
      this.store.transact((doc) =>
        markRunUnknown(doc, {
          runId,
          reason: candidate,
          now: Math.max(this.now(), latest?.updatedAt ?? 0),
        }),
      );
    let result: WorkResult<WorkRun>;
    try {
      result = await write(safeReason);
    } catch (error) {
      if (!(error instanceof WorkLedgerWriteError)) throw error;
      if (error.persisted) {
        const current = this.store
          .current()
          .runs.find((run) => run.id === runId);
        if (
          current &&
          (current.status === "unknown" ||
            (current.status === "cancelling" &&
              current.reconcileRequired === true) ||
            reconcileOutcomeForRun(current) === "terminal")
        ) {
          return current;
        }
        throw error;
      }
      const fallback = "执行器结果待核对";
      result = await write(fallback);
    }
    if (result.ok) return result.value;
    const current = this.store.current().runs.find((run) => run.id === runId);
    if (
      current &&
      (reconcileOutcomeForRun(current) === "terminal" ||
        ((current.status === "unknown" ||
          current.status === "cancelling") &&
          current.reconcileRequired))
    ) {
      return current;
    }
    throw new Error(result.message);
  }

  private checkDispatch(
    doc: WorkLedgerDocument,
    run: WorkRun,
    plan: TaskPlan,
    expected: WorkRoleStamp,
  ):
    | { ok: true; descriptor: WorkExecutorDescriptor }
    | { ok: false; reason: string; message: string } {
    const currentRole = normalizeWorkRoleStamp(this.guard.currentRole());
    if (!currentRole || !workRoleStampEquals(currentRole, expected)) {
      return {
        ok: false,
        reason: "role-mismatch",
        message: "当前角色实例或设定已切换",
      };
    }
    if (
      !workRoleStampEquals(run.confirmedBy, expected) ||
      !workRoleStampEquals(plan.preparedFrom, expected) ||
      run.ownerRoleId !== expected.roleId
    ) {
      return {
        ok: false,
        reason: "role-mismatch",
        message: "方案所属角色版本已失效",
      };
    }
    if (
      computeTaskPlanDigest(plan) !== run.planDigest ||
      plan.taskId !== run.taskId ||
      plan.ownerRoleId !== run.ownerRoleId ||
      plan.target.executorId !== run.executorId ||
      plan.target.connectionId !== run.connectionId
    ) {
      return {
        ok: false,
        reason: "digest-mismatch",
        message: "方案内容、目标或参数摘要已变化",
      };
    }
    if (plan.deadlineAt !== undefined && this.now() >= plan.deadlineAt) {
      return {
        ok: false,
        reason: "plan-expired",
        message: "方案已超过执行期限",
      };
    }
    const executorCheck = this.checkExecutorForPlan(plan);
    if (!executorCheck.ok) return executorCheck;
    if (run.reservationId) {
      const reservation = doc.reservations.find(
        (item) => item.id === run.reservationId,
      );
      if (!reservation || reservation.state !== "held") {
        return {
          ok: false,
          reason: "budget-mismatch",
          message: "预算预留已不可用",
        };
      }
      const availability = workBudgetAvailability(doc, reservation.budgetId);
      if (!availability || availability.disputed) {
        return {
          ok: false,
          reason: "budget-disputed",
          message: "预算账户存在待核对费用",
        };
      }
    }
    let authorized = false;
    try {
      authorized = this.guard.authorize({ plan, run }).ok === true;
    } catch {
      authorized = false;
    }
    if (!authorized) {
      return {
        ok: false,
        reason: "authorization-denied",
        message: "任务授权不可用或已撤销",
      };
    }
    return { ok: true, descriptor: executorCheck.descriptor };
  }

  private checkExecutorForPlan(
    plan: TaskPlan,
  ):
    | { ok: true; descriptor: WorkExecutorDescriptor }
    | WorkServiceFailure {
    const descriptor = this.validDescriptor();
    if (!descriptor) {
      return {
        ok: false,
        reason: "executor-unavailable",
        message: "尚无已核验执行器",
      };
    }
    if (
      descriptor.executorId !== plan.target.executorId ||
      descriptor.connectionId !== plan.target.connectionId ||
      descriptor.connectionEpoch !== plan.target.connectionEpoch
    ) {
      return {
        ok: false,
        reason: "executor-incompatible",
        message: "执行器或连接代次与方案不一致",
      };
    }
    if (!descriptor.supportsIdempotency) {
      return {
        ok: false,
        reason: "executor-incompatible",
        message: "执行器不支持幂等提交",
      };
    }
    if (plan.budget.kind === "hard" && !descriptor.supportsHardBudget) {
      return {
        ok: false,
        reason: "executor-incompatible",
        message: "执行器不支持硬预算",
      };
    }
    return { ok: true, descriptor };
  }

  private validDescriptor(): WorkExecutorDescriptor | undefined {
    let descriptor: WorkExecutorDescriptor | undefined;
    try {
      descriptor = this.executor?.describe();
    } catch {
      return undefined;
    }
    if (
      !descriptor ||
      !isValidWorkId(descriptor.executorId) ||
      !isValidWorkId(descriptor.connectionId) ||
      !isSafeNonNegativeInteger(descriptor.connectionEpoch)
    ) {
      return undefined;
    }
    return {
      executorId: descriptor.executorId,
      connectionId: descriptor.connectionId,
      connectionEpoch: descriptor.connectionEpoch,
      supportsIdempotency: descriptor.supportsIdempotency === true,
      supportsQuery: descriptor.supportsQuery === true,
      supportsCancel: descriptor.supportsCancel === true,
      supportsHardBudget: descriptor.supportsHardBudget === true,
      supportsCrossEpochReconciliation:
        descriptor.supportsCrossEpochReconciliation === true,
    };
  }

  private descriptorCoversRun(
    descriptor: WorkExecutorDescriptor,
    run: WorkRun,
  ): boolean {
    if (
      run.sendConnectionEpoch === undefined ||
      descriptor.executorId !== run.executorId ||
      descriptor.connectionId !== run.connectionId
    ) {
      return false;
    }
    if (descriptor.connectionEpoch === run.sendConnectionEpoch) return true;
    return (
      descriptor.connectionEpoch > run.sendConnectionEpoch &&
      descriptor.supportsCrossEpochReconciliation
    );
  }

  private descriptorForRun(
    run: WorkRun,
    capability: "query" | "cancel",
  ): WorkExecutorDescriptor | undefined {
    const descriptor = this.validDescriptor();
    if (!descriptor || !this.descriptorCoversRun(descriptor, run)) return undefined;
    if (capability === "query" && !descriptor.supportsQuery) return undefined;
    if (capability === "cancel" && !descriptor.supportsCancel) return undefined;
    return descriptor;
  }

  private descriptorStillMatches(
    expected: WorkExecutorDescriptor,
  ): boolean {
    const current = this.validDescriptor();
    return Boolean(
      current &&
        current.executorId === expected.executorId &&
        current.connectionId === expected.connectionId &&
        current.connectionEpoch === expected.connectionEpoch &&
        current.supportsIdempotency === expected.supportsIdempotency &&
        current.supportsQuery === expected.supportsQuery &&
        current.supportsCancel === expected.supportsCancel &&
        current.supportsHardBudget === expected.supportsHardBudget &&
        current.supportsCrossEpochReconciliation ===
          expected.supportsCrossEpochReconciliation,
    );
  }

  private requireCurrentRole(
    expectedRole: WorkRoleStamp,
  ):
    | { ok: true; value: WorkRoleStamp }
    | WorkServiceFailure {
    const expected = normalizeWorkRoleStamp(expectedRole);
    if (!expected) {
      return { ok: false, reason: "invalid-input", message: "角色版本不合法" };
    }
    const current = normalizeWorkRoleStamp(this.guard.currentRole());
    if (!current || !workRoleStampEquals(current, expected)) {
      return {
        ok: false,
        reason: "role-mismatch",
        message: "当前角色实例或设定已切换",
      };
    }
    return { ok: true, value: current };
  }

  private buildSubmitRequest(
    run: WorkRun,
    plan: TaskPlan,
  ): WorkSubmitRequest {
    return {
      runId: run.id,
      idempotencyKey: run.idempotencyKey,
      planId: plan.id,
      planRevision: plan.revision,
      planDigest: plan.digest,
      objective: plan.objective,
      parameters: JSON.parse(JSON.stringify(plan.parameters)),
      dataScopes: [...plan.dataScopes],
      allowedOperations: [...plan.allowedOperations],
      ...(plan.budget.kind === "hard"
        ? { budget: { ...plan.budget.maxCost } }
        : {}),
      ...(plan.deadlineAt !== undefined
        ? { deadlineAt: plan.deadlineAt }
        : {}),
    };
  }

  private buildQueryRequest(
    run: WorkRun,
    plan: TaskPlan,
  ): WorkQueryRequest {
    return {
      runId: run.id,
      idempotencyKey: run.idempotencyKey,
      ...(run.externalRunId ? { externalRunId: run.externalRunId } : {}),
      planId: plan.id,
      planRevision: plan.revision,
      planDigest: plan.digest,
    };
  }

  private buildCancelRequest(
    run: WorkRun,
    plan: TaskPlan,
  ): WorkCancelRequest {
    return {
      ...this.buildQueryRequest(run, plan),
      requestedAt: run.cancelRequestedAt ?? this.now(),
    };
  }

  private mapResult<Value>(
    result: WorkResult<Value>,
  ): WorkServiceResult<Value> {
    return result.ok
      ? { ok: true, value: result.value }
      : { ok: false, reason: result.reason, message: result.message };
  }
}

function computesDigestOrUndefined(plan: TaskPlan): string | undefined {
  try {
    return computeTaskPlanDigest(plan);
  } catch {
    return undefined;
  }
}

function safeLedgerReason(reason: string): string {
  const normalized = reason
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "执行器结果待核对";
  return [...normalized].slice(0, 160).join("");
}
