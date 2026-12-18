import {
  chargeEvidenceEquals,
  cloneWorkLedger,
  computeTaskPlanDigest,
  createWorkLedger,
  deriveWorkIdempotencyKey,
  isRecord,
  isSafeNonNegativeInteger,
  isTerminalWorkRunStatus,
  isValidWorkId,
  normalizeChargeEvidence,
  normalizePlanBudget,
  normalizeTaskPlanDraft,
  normalizeWorkDeadline,
  normalizeWorkDescription,
  normalizeWorkMoney,
  normalizeWorkReceipt,
  normalizeWorkRoleStamp,
  normalizeWorkTarget,
  normalizeWorkText,
  normalizeWorkTitle,
  taskPlanBinding,
  workBudgetAvailability,
  workMoneyEquals,
  workReceiptSemanticallyEquals,
  workRoleStampEquals,
  type TaskPlan,
  type WorkBudgetAccount,
  type WorkChargeAdjustment,
  type WorkChargeEvidence,
  type WorkLedgerDocument,
  type WorkMoney,
  type WorkPlanConfirmation,
  type WorkPlanDraft,
  type WorkPlanTarget,
  type WorkProblem,
  type WorkReceiptInput,
  type WorkReceiptRecord,
  type WorkReservation,
  type WorkResult,
  type WorkRoleStamp,
  type WorkRun,
  type WorkTask,
} from "./work-ledger";

function fail<Value>(
  doc: WorkLedgerDocument,
  reason: WorkProblem,
  message: string,
): WorkResult<Value> {
  return { ok: false, reason, message, doc };
}

function changed<Value>(
  doc: WorkLedgerDocument,
  value: Value,
  changedFlag = true,
): WorkResult<Value> {
  if (changedFlag) doc.revision += 1;
  return {
    ok: true,
    doc: changedFlag ? doc : cloneWorkLedger(doc),
    value,
    changed: changedFlag,
  };
}

function releaseReservation(
  reservation: WorkReservation,
  now: number,
  actualZero = true,
): void {
  reservation.state = "released";
  reservation.actual = actualZero
    ? {
        amount: 0,
        currency: reservation.reserved.currency,
        unit: reservation.reserved.unit,
      }
    : undefined;
  reservation.chargeUnresolved = false;
  reservation.disputeReason = undefined;
  reservation.receiptId = undefined;
  reservation.updatedAt = now;
}

function planBudgetMatchesTarget(
  plan: Pick<TaskPlan, "budget" | "target" | "ownerRoleId">,
  budget: WorkBudgetAccount,
): boolean {
  return (
    plan.budget.kind === "hard" &&
    budget.ownerRoleId === plan.ownerRoleId &&
    budget.executorId === plan.target.executorId &&
    budget.connectionId === plan.target.connectionId &&
    workMoneyEquals(
      {
        amount: 0,
        currency: budget.cap.currency,
        unit: budget.cap.unit,
      },
      {
        amount: 0,
        currency: plan.budget.maxCost.currency,
        unit: plan.budget.maxCost.unit,
      },
    ) &&
    plan.budget.maxCost.amount <= budget.cap.amount
  );
}

export interface CreateWorkTaskInput {
  id: string;
  ownerRoleId: string;
  title: string;
  now: number;
}

export function createWorkTask(
  doc: WorkLedgerDocument,
  input: CreateWorkTaskInput,
): WorkResult<WorkTask> {
  if (
    !isValidWorkId(input.id) ||
    !isValidWorkId(input.ownerRoleId) ||
    !isSafeNonNegativeInteger(input.now)
  ) {
    return fail(doc, "invalid-input", "任务标识、角色或时间不合法");
  }
  const title = normalizeWorkTitle(input.title);
  if (!title) return fail(doc, "invalid-input", "任务标题不合法");
  if (doc.tasks.some((task) => task.id === input.id)) {
    return fail(doc, "duplicate-id", "任务标识已存在");
  }
  const next = cloneWorkLedger(doc);
  const task: WorkTask = {
    id: input.id,
    ownerRoleId: input.ownerRoleId,
    title,
    createdAt: input.now,
    updatedAt: input.now,
  };
  next.tasks.push(task);
  return changed(next, { ...task });
}

export interface CreateWorkBudgetInput {
  id: string;
  ownerKey: string;
  ownerRoleId: string;
  executorId: string;
  connectionId: string;
  cap: WorkMoney;
}

export function createWorkBudget(
  doc: WorkLedgerDocument,
  input: CreateWorkBudgetInput,
): WorkResult<WorkBudgetAccount> {
  if (
    !isValidWorkId(input.id) ||
    !isValidWorkId(input.ownerRoleId) ||
    !isValidWorkId(input.executorId) ||
    !isValidWorkId(input.connectionId)
  ) {
    return fail(doc, "invalid-input", "预算账户标识或执行方不合法");
  }
  const ownerKey = normalizeWorkDescription(input.ownerKey);
  const cap = normalizeWorkMoney(input.cap);
  if (!ownerKey || !cap) {
    return fail(doc, "invalid-input", "预算归属或金额不合法");
  }
  if (doc.budgets.some((budget) => budget.id === input.id)) {
    return fail(doc, "duplicate-id", "预算账户已存在");
  }
  const next = cloneWorkLedger(doc);
  const budget: WorkBudgetAccount = {
    id: input.id,
    ownerKey,
    ownerRoleId: input.ownerRoleId,
    executorId: input.executorId,
    connectionId: input.connectionId,
    cap,
  };
  next.budgets.push(budget);
  return changed(next, { ...budget, cap: { ...budget.cap } });
}

export interface SaveTaskPlanInput extends WorkPlanDraft {
  now: number;
}

export function saveTaskPlan(
  doc: WorkLedgerDocument,
  input: SaveTaskPlanInput,
): WorkResult<TaskPlan> {
  if (!isSafeNonNegativeInteger(input.now)) {
    return fail(doc, "invalid-input", "方案时间不合法");
  }
  const draft = normalizeTaskPlanDraft(input);
  if (!draft) return fail(doc, "invalid-input", "方案内容或范围不合法");
  const task = doc.tasks.find((item) => item.id === draft.taskId);
  if (!task) return fail(doc, "task-not-found", "任务不存在");
  if (task.ownerRoleId !== draft.ownerRoleId) {
    return fail(doc, "role-mismatch", "方案所属角色与任务不一致");
  }
  const priorPlans = doc.plans.filter((plan) => plan.id === draft.id);
  const at = Math.max(
    input.now,
    task.createdAt,
    ...priorPlans.map((plan) => plan.updatedAt),
  );
  if (draft.deadlineAt !== undefined && draft.deadlineAt <= at) {
    return fail(doc, "invalid-input", "方案期限必须晚于创建时间");
  }
  const digest = computeTaskPlanDigest(draft);
  const revisions = doc.plans
    .filter((plan) => plan.id === draft.id)
    .sort((left, right) => left.revision - right.revision);
  const existing = revisions.find((plan) => plan.revision === draft.revision);
  if (existing) {
    const same =
      existing.digest === digest &&
      existing.taskId === draft.taskId &&
      existing.ownerRoleId === draft.ownerRoleId &&
      workRoleStampEquals(existing.preparedFrom, draft.preparedFrom);
    if (!same) {
      return fail(doc, "plan-revision-conflict", "该方案版本已存在且内容不同");
    }
    return changed(cloneWorkLedger(doc), JSON.parse(JSON.stringify(existing)) as TaskPlan, false);
  }
  const expectedRevision = revisions.length > 0
    ? revisions[revisions.length - 1]!.revision + 1
    : 1;
  if (draft.revision !== expectedRevision) {
    return fail(doc, "plan-revision-conflict", "方案版本必须按顺序递增");
  }
  if (draft.budget.kind === "hard") {
    const hardBudget = draft.budget;
    const budget = doc.budgets.find((item) => item.id === hardBudget.budgetId);
    if (!budget) return fail(doc, "budget-not-found", "预算账户不存在");
    if (!planBudgetMatchesTarget(draft, budget)) {
      return fail(doc, "budget-mismatch", "预算账户与方案目标或上限不一致");
    }
  }

  const next = cloneWorkLedger(doc);
  const plan: TaskPlan = {
    ...draft,
    digest,
    status: "awaiting-confirmation",
    createdAt: at,
    updatedAt: at,
  };
  for (const previous of next.plans) {
    if (
      previous.id === plan.id &&
      previous.status === "awaiting-confirmation"
    ) {
      previous.status = "superseded";
      previous.updatedAt = at;
    }
  }
  next.plans.push(plan);
  return changed(next, JSON.parse(JSON.stringify(plan)) as TaskPlan);
}

export interface ConfirmTaskPlanInput {
  planId: string;
  revision: number;
  expectedDigest: string;
  confirmedBy: WorkRoleStamp;
  runId: string;
  reservationId?: string;
  now: number;
}

export interface ConfirmedTaskPlan {
  plan: TaskPlan;
  run: WorkRun;
  reservation?: WorkReservation;
  created: boolean;
}

export function confirmTaskPlan(
  doc: WorkLedgerDocument,
  input: ConfirmTaskPlanInput,
): WorkResult<ConfirmedTaskPlan> {
  if (
    !isValidWorkId(input.planId) ||
    !isSafeNonNegativeInteger(input.revision) ||
    input.revision < 1 ||
    !isSafeNonNegativeInteger(input.now) ||
    !isValidWorkId(input.runId)
  ) {
    return fail(doc, "invalid-input", "确认请求不合法");
  }
  const confirmedBy = normalizeWorkRoleStamp(input.confirmedBy);
  if (!confirmedBy) {
    return fail(doc, "invalid-input", "确认角色版本不合法");
  }
  const plan = doc.plans.find(
    (item) => item.id === input.planId && item.revision === input.revision,
  );
  if (!plan) return fail(doc, "plan-not-found", "方案不存在");
  if (plan.ownerRoleId !== confirmedBy.roleId) {
    return fail(doc, "role-mismatch", "方案不属于当前角色实例");
  }
  if (!workRoleStampEquals(plan.preparedFrom, confirmedBy)) {
    return fail(doc, "role-mismatch", "角色实例或设定已变化，请重新生成方案");
  }
  const actualDigest = computeTaskPlanDigest(plan);
  if (
    plan.digest !== actualDigest ||
    input.expectedDigest !== actualDigest
  ) {
    return fail(doc, "digest-mismatch", "方案内容或参数摘要不匹配");
  }
  const existingConfirmation = doc.confirmations.find(
    (item) => item.planId === plan.id && item.revision === plan.revision,
  );
  if (existingConfirmation) {
    const existingRun = doc.runs.find(
      (run) => run.id === existingConfirmation.runId,
    );
    if (!existingRun) {
      return fail(doc, "confirmation-conflict", "确认记录缺少对应运行");
    }
    if (
      existingConfirmation.planDigest !== actualDigest ||
      !workRoleStampEquals(existingConfirmation.confirmedBy, confirmedBy)
    ) {
      return fail(doc, "confirmation-conflict", "该方案版本已由其他实例确认");
    }
    const existingReservation = existingRun.reservationId
      ? doc.reservations.find((item) => item.id === existingRun.reservationId)
      : undefined;
    return changed(
      cloneWorkLedger(doc),
      {
        plan: JSON.parse(JSON.stringify(plan)) as TaskPlan,
        run: JSON.parse(JSON.stringify(existingRun)) as WorkRun,
        ...(existingReservation
          ? {
              reservation: JSON.parse(
                JSON.stringify(existingReservation),
              ) as WorkReservation,
            }
          : {}),
        created: false,
      },
      false,
    );
  }
  if (plan.status !== "awaiting-confirmation") {
    return fail(doc, "plan-unavailable", "方案不再等待确认");
  }
  if (doc.runs.some((run) => run.id === input.runId)) {
    return fail(doc, "duplicate-id", "运行标识已存在");
  }
  const task = doc.tasks.find((item) => item.id === plan.taskId);
  if (!task) return fail(doc, "task-not-found", "任务不存在");
  const at = Math.max(
    input.now,
    plan.createdAt,
    plan.updatedAt,
    task.createdAt,
  );
  if (plan.deadlineAt !== undefined && at >= plan.deadlineAt) {
    return fail(doc, "plan-expired", "方案已超过确认期限");
  }

  let reservation: WorkReservation | undefined;
  if (plan.budget.kind === "hard") {
    const hardBudget = plan.budget;
    if (!input.reservationId || !isValidWorkId(input.reservationId)) {
      return fail(doc, "invalid-input", "硬预算方案必须提供预留标识");
    }
    if (
      doc.reservations.some((item) => item.id === input.reservationId) ||
      doc.reservations.some((item) => item.runId === input.runId)
    ) {
      return fail(doc, "duplicate-id", "预算预留标识已存在");
    }
    const budget = doc.budgets.find(
      (item) => item.id === hardBudget.budgetId,
    );
    if (!budget) return fail(doc, "budget-not-found", "预算账户不存在");
    if (!planBudgetMatchesTarget(plan, budget)) {
      return fail(doc, "budget-mismatch", "预算账户与方案不一致");
    }
    const availability = workBudgetAvailability(doc, budget.id)!;
    if (availability.disputed) {
      return fail(doc, "budget-disputed", "预算账户存在待核对费用");
    }
    if (hardBudget.maxCost.amount > availability.available) {
      return fail(doc, "budget-exceeded", "预算余额不足");
    }
    reservation = {
      id: input.reservationId,
      budgetId: budget.id,
      runId: input.runId,
      executorId: plan.target.executorId,
      connectionId: plan.target.connectionId,
      reserved: { ...hardBudget.maxCost },
      state: "held",
      createdAt: at,
      updatedAt: at,
    };
  } else if (input.reservationId) {
    return fail(doc, "invalid-input", "无预算方案不应创建预留");
  }

  const idempotencyKey = deriveWorkIdempotencyKey(
    plan.id,
    plan.revision,
    plan.digest,
  );
  if (doc.runs.some((run) => run.idempotencyKey === idempotencyKey)) {
    return fail(doc, "confirmation-conflict", "幂等键已被其他运行占用");
  }

  const next = cloneWorkLedger(doc);
  const nextPlan = next.plans.find(
    (item) => item.id === plan.id && item.revision === plan.revision,
  )!;
  const run: WorkRun = {
    id: input.runId,
    taskId: plan.taskId,
    planId: plan.id,
    planRevision: plan.revision,
    planDigest: plan.digest,
    ownerRoleId: plan.ownerRoleId,
    confirmedBy: { ...confirmedBy },
    executorId: plan.target.executorId,
    connectionId: plan.target.connectionId,
    idempotencyKey,
    status: "confirmed",
    reconcileRequired: false,
    confirmedAt: at,
    updatedAt: at,
    ...(reservation ? { reservationId: reservation.id } : {}),
  };
  nextPlan.status = "confirmed";
  nextPlan.updatedAt = at;
  const confirmation: WorkPlanConfirmation = {
    planId: plan.id,
    revision: plan.revision,
    planDigest: plan.digest,
    runId: run.id,
    confirmedBy: { ...confirmedBy },
    confirmedAt: at,
  };
  next.confirmations.push(confirmation);
  if (reservation) next.reservations.push(reservation);
  next.runs.push(run);
  return changed(next, {
    plan: JSON.parse(JSON.stringify(nextPlan)) as TaskPlan,
    run: JSON.parse(JSON.stringify(run)) as WorkRun,
    ...(reservation
      ? {
          reservation: JSON.parse(
            JSON.stringify(reservation),
          ) as WorkReservation,
        }
      : {}),
    created: true,
  });
}

export interface BeginRunSubmissionInput {
  runId: string;
  connectionEpoch: number;
  role: WorkRoleStamp;
  now: number;
}

export function beginRunSubmission(
  doc: WorkLedgerDocument,
  input: BeginRunSubmissionInput,
): WorkResult<{ run: WorkRun; plan: TaskPlan }> {
  if (
    !isValidWorkId(input.runId) ||
    !isSafeNonNegativeInteger(input.connectionEpoch) ||
    !isSafeNonNegativeInteger(input.now)
  ) {
    return fail(doc, "invalid-input", "发送请求不合法");
  }
  const role = normalizeWorkRoleStamp(input.role);
  if (!role) return fail(doc, "invalid-input", "角色版本不合法");
  const run = doc.runs.find((item) => item.id === input.runId);
  if (!run) return fail(doc, "run-not-found", "运行不存在");
  if (run.status !== "confirmed") {
    return fail(doc, "run-not-confirmed", "运行不处于待发送状态");
  }
  if (!workRoleStampEquals(run.confirmedBy, role)) {
    return fail(doc, "role-mismatch", "当前角色实例已变化");
  }
  const plan = doc.plans.find(
    (item) => item.id === run.planId && item.revision === run.planRevision,
  );
  if (!plan) return fail(doc, "plan-not-found", "方案不存在");
  if (computeTaskPlanDigest(plan) !== run.planDigest) {
    return fail(doc, "digest-mismatch", "方案摘要已变化");
  }
  const at = Math.max(input.now, run.confirmedAt);
  if (input.connectionEpoch !== plan.target.connectionEpoch) {
    return fail(doc, "invalid-input", "连接代次已变化");
  }
  if (plan.deadlineAt !== undefined && at >= plan.deadlineAt) {
    return fail(doc, "plan-expired", "方案已超过执行期限");
  }
  if (run.externalRunId) {
    return fail(doc, "transition-invalid", "运行已存在外部标识");
  }
  if (plan.budget.kind === "hard") {
    const reservation = run.reservationId
      ? doc.reservations.find((item) => item.id === run.reservationId)
      : undefined;
    if (!reservation || reservation.state !== "held") {
      return fail(doc, "budget-mismatch", "预算预留不可用");
    }
    const availability = workBudgetAvailability(doc, reservation.budgetId)!;
    if (availability.disputed) {
      return fail(doc, "budget-disputed", "预算账户存在待核对费用");
    }
  }
  const next = cloneWorkLedger(doc);
  const nextRun = next.runs.find((item) => item.id === run.id)!;
  nextRun.status = "sending";
  nextRun.submitStartedAt = at;
  nextRun.sendConnectionEpoch = input.connectionEpoch;
  nextRun.reconcileRequired = false;
  nextRun.lastProblem = undefined;
  nextRun.updatedAt = at;
  if (nextRun.reservationId) {
    const reservation = next.reservations.find(
      (item) => item.id === nextRun.reservationId,
    );
    if (reservation) reservation.updatedAt = at;
  }
  return changed(next, {
    run: JSON.parse(JSON.stringify(nextRun)) as WorkRun,
    plan: JSON.parse(JSON.stringify(plan)) as TaskPlan,
  });
}

export interface RevertRunBeforeDispatchInput {
  runId: string;
  now: number;
}

export function revertRunBeforeDispatch(
  doc: WorkLedgerDocument,
  input: RevertRunBeforeDispatchInput,
): WorkResult<WorkRun> {
  if (!isValidWorkId(input.runId) || !isSafeNonNegativeInteger(input.now)) {
    return fail(doc, "invalid-input", "回退发送意图的请求不合法");
  }
  const run = doc.runs.find((item) => item.id === input.runId);
  if (!run) return fail(doc, "run-not-found", "运行不存在");
  if (
    run.status !== "sending" ||
    run.reconcileRequired ||
    run.externalRunId ||
    run.lastReceiptId ||
    run.cancelRequestedAt ||
    run.terminalAt ||
    run.notSentReason ||
    run.notSentProof ||
    run.resultRef ||
    doc.receipts.some((receipt) => receipt.runId === run.id)
  ) {
    return fail(doc, "transition-invalid", "运行已可能有外部影响，不能回退");
  }
  if (run.reservationId) {
    const reservation = doc.reservations.find(
      (item) => item.id === run.reservationId,
    );
    if (!reservation || reservation.state !== "held") {
      return fail(doc, "budget-mismatch", "预算预留不可用");
    }
  }
  const at = Math.max(input.now, run.updatedAt, run.confirmedAt);
  const next = cloneWorkLedger(doc);
  const nextRun = next.runs.find((item) => item.id === run.id)!;
  nextRun.status = "confirmed";
  nextRun.submitStartedAt = undefined;
  nextRun.sendConnectionEpoch = undefined;
  nextRun.reconcileRequired = false;
  nextRun.lastProblem = undefined;
  nextRun.updatedAt = at;
  if (nextRun.reservationId) {
    const reservation = next.reservations.find(
      (item) => item.id === nextRun.reservationId,
    );
    if (reservation) reservation.updatedAt = at;
  }
  return changed(next, JSON.parse(JSON.stringify(nextRun)) as WorkRun);
}

export interface MarkRunInput {
  runId: string;
  reason: string;
  now: number;
}

export type WorkNotSentEvidence =
  | { kind: "before-dispatch" }
  | { kind: "executor-confirmed"; definite: true; noFutureEffect: true };

export interface MarkRunNotSentInput extends MarkRunInput {
  evidence?: WorkNotSentEvidence;
}

export function markRunNotSent(
  doc: WorkLedgerDocument,
  input: MarkRunNotSentInput,
): WorkResult<WorkRun> {
  if (!isValidWorkId(input.runId) || !isSafeNonNegativeInteger(input.now)) {
    return fail(doc, "invalid-input", "未发送记录不合法");
  }
  const reason = normalizeWorkDescription(input.reason);
  if (!reason) return fail(doc, "invalid-input", "未发送原因不合法");
  const run = doc.runs.find((item) => item.id === input.runId);
  if (!run) return fail(doc, "run-not-found", "运行不存在");
  if (
    run.status !== "confirmed" &&
    run.status !== "sending" &&
    run.status !== "unknown" &&
    run.status !== "cancelling"
  ) {
    return fail(doc, "transition-invalid", "当前状态不能标为未发送");
  }
  if (run.externalRunId) {
    return fail(doc, "transition-invalid", "已有外部标识，不能标为未发送");
  }
  let proof: WorkRun["notSentProof"];
  if (run.status !== "confirmed") {
    if (!input.evidence) {
      return fail(doc, "transition-invalid", "缺少确定未受理的核验证据");
    }
    if (input.evidence.kind === "before-dispatch") {
      if (run.status !== "sending" || run.reconcileRequired) {
        return fail(doc, "transition-invalid", "重启后的运行必须先向执行器核对");
      }
      proof = "before-dispatch";
    } else {
      if (
        input.evidence.definite !== true ||
        input.evidence.noFutureEffect !== true
      ) {
        return fail(doc, "transition-invalid", "未受理证据不完整");
      }
      proof = "executor-confirmed";
    }
  }
  const at = Math.max(input.now, run.updatedAt);
  const next = cloneWorkLedger(doc);
  const nextRun = next.runs.find((item) => item.id === run.id)!;
  nextRun.status = "abandoned";
  nextRun.terminalAt = at;
  nextRun.notSentReason = reason;
  if (proof) nextRun.notSentProof = proof;
  nextRun.reconcileRequired = false;
  nextRun.lastProblem = undefined;
  nextRun.updatedAt = at;
  if (nextRun.reservationId) {
    const reservation = next.reservations.find(
      (item) => item.id === nextRun.reservationId,
    );
    if (!reservation) {
      return fail(doc, "budget-mismatch", "预算预留记录缺失");
    }
    releaseReservation(reservation, at);
  }
  return changed(next, JSON.parse(JSON.stringify(nextRun)) as WorkRun);
}

export function markRunUnknown(
  doc: WorkLedgerDocument,
  input: MarkRunInput,
): WorkResult<WorkRun> {
  if (!isValidWorkId(input.runId) || !isSafeNonNegativeInteger(input.now)) {
    return fail(doc, "invalid-input", "待核对记录不合法");
  }
  const reason = normalizeWorkDescription(input.reason);
  if (!reason) return fail(doc, "invalid-input", "待核对原因不合法");
  const run = doc.runs.find((item) => item.id === input.runId);
  if (!run) return fail(doc, "run-not-found", "运行不存在");
  if (
    run.status === "confirmed" ||
    run.status === "abandoned" ||
    isTerminalWorkRunStatus(run.status)
  ) {
    return fail(doc, "transition-invalid", "当前状态不能标记为待核对");
  }
  const next = cloneWorkLedger(doc);
  const nextRun = next.runs.find((item) => item.id === run.id)!;
  const at = Math.max(input.now, run.updatedAt);
  if (nextRun.status !== "cancelling") nextRun.status = "unknown";
  nextRun.reconcileRequired = true;
  nextRun.lastProblem = reason;
  nextRun.updatedAt = at;
  return changed(next, JSON.parse(JSON.stringify(nextRun)) as WorkRun);
}

export interface StartupRecovery {
  abandonedRunIds: string[];
  reconcileRunIds: string[];
}

export function recoverWorkLedgerOnStartup(
  doc: WorkLedgerDocument,
  input: { now: number },
): WorkResult<StartupRecovery> {
  if (!isSafeNonNegativeInteger(input.now)) {
    return fail(doc, "invalid-input", "恢复时间不合法");
  }
  const next = cloneWorkLedger(doc);
  const abandonedRunIds: string[] = [];
  const reconcileRunIds: string[] = [];
  let changedFlag = false;
  for (const run of next.runs) {
    const at = Math.max(input.now, run.updatedAt, run.confirmedAt);
    if (run.status === "confirmed") {
      run.status = "abandoned";
      run.terminalAt = at;
      run.notSentReason = "restart-before-send";
      run.notSentProof = undefined;
      run.reconcileRequired = false;
      run.lastProblem = undefined;
      run.updatedAt = at;
      if (run.reservationId) {
        const reservation = next.reservations.find(
          (item) => item.id === run.reservationId,
        );
        if (reservation) releaseReservation(reservation, at);
      }
      abandonedRunIds.push(run.id);
      changedFlag = true;
    } else if (
      run.status === "sending" ||
      run.status === "accepted" ||
      run.status === "running" ||
      run.status === "cancelling" ||
      run.status === "unknown"
    ) {
      if (run.status === "sending") {
        run.status = "unknown";
        changedFlag = true;
      }
      if (!run.reconcileRequired) {
        run.reconcileRequired = true;
        run.updatedAt = at;
        changedFlag = true;
      }
      reconcileRunIds.push(run.id);
    }
  }
  return changed(
    next,
    { abandonedRunIds, reconcileRunIds },
    changedFlag,
  );
}

function applyTerminalCharge(
  reservation: WorkReservation,
  charge: WorkReceiptRecord["charge"],
  receiptId: string,
  now: number,
): void {
  const normalized = charge ?? { kind: "unknown" };
  reservation.receiptId = receiptId;
  reservation.updatedAt = now;
  if (normalized.kind === "none") {
    reservation.state = "released";
    reservation.actual = {
      amount: 0,
      currency: reservation.reserved.currency,
      unit: reservation.reserved.unit,
    };
    reservation.chargeUnresolved = false;
    reservation.disputeReason = undefined;
    return;
  }
  if (normalized.kind === "unknown") {
    reservation.state = "held";
    reservation.actual = undefined;
    reservation.chargeUnresolved = true;
    reservation.disputeReason = undefined;
    return;
  }
  const actual = normalized.amount;
  if (
    actual.currency !== reservation.reserved.currency ||
    actual.unit !== reservation.reserved.unit
  ) {
    reservation.state = "disputed";
    reservation.actual = actual;
    reservation.chargeUnresolved = true;
    reservation.disputeReason = "费用币种或单位与预留不一致";
    return;
  }
  if (actual.amount > reservation.reserved.amount) {
    reservation.state = "disputed";
    reservation.actual = actual;
    reservation.chargeUnresolved = true;
    reservation.disputeReason = "实际费用超过预留上限";
    return;
  }
  reservation.state = "settled";
  reservation.actual = actual;
  reservation.chargeUnresolved = false;
  reservation.disputeReason = undefined;
}

function receiptMatchesTerminal(
  receipt: WorkReceiptRecord,
  run: WorkRun,
  existing: WorkReceiptRecord | undefined,
): boolean {
  if (
    receipt.status !== run.status ||
    receipt.externalRunId !== run.externalRunId
  ) {
    return false;
  }
  if (!existing) return false;
  return (
    chargeEvidenceEquals(receipt.charge, existing.charge) &&
    (receipt.resultRef ?? undefined) === (existing.resultRef ?? undefined)
  );
}

export function recordRunReceipt(
  doc: WorkLedgerDocument,
  input: WorkReceiptInput,
): WorkResult<{ run: WorkRun; receipt: WorkReceiptRecord; created: boolean }> {
  const parsed = normalizeWorkReceipt(input);
  if (!parsed) return fail(doc, "invalid-input", "回执格式不合法");
  const parsedWithCharge: WorkReceiptRecord = {
    ...parsed,
    ...(isTerminalWorkRunStatus(parsed.status)
      ? { charge: parsed.charge ?? { kind: "unknown" } }
      : {}),
  };
  const existingReceipt = doc.receipts.find(
    (receipt) => receipt.receiptId === parsed.receiptId,
  );
  if (existingReceipt) {
    if (!workReceiptSemanticallyEquals(existingReceipt, parsedWithCharge)) {
      return fail(doc, "receipt-conflict", "同一回执标识对应不同内容");
    }
    const run = doc.runs.find((item) => item.id === existingReceipt.runId);
    if (!run) return fail(doc, "run-not-found", "运行不存在");
    return changed(
      cloneWorkLedger(doc),
      {
        run: JSON.parse(JSON.stringify(run)) as WorkRun,
        receipt: JSON.parse(JSON.stringify(existingReceipt)) as WorkReceiptRecord,
        created: false,
      },
      false,
    );
  }
  if (parsed.source === "submit" && parsed.status !== "accepted") {
    return fail(doc, "receipt-invalid", "提交回执只能确认受理");
  }
  const run = doc.runs.find((item) => item.id === parsed.runId);
  if (!run) return fail(doc, "run-not-found", "运行不存在");
  if (
    parsed.idempotencyKey !== run.idempotencyKey ||
    parsed.executorId !== run.executorId ||
    parsed.connectionId !== run.connectionId
  ) {
    return fail(doc, "receipt-mismatch", "回执与运行身份不匹配");
  }
  if (run.sendConnectionEpoch === undefined) {
    return fail(doc, "run-not-sent", "运行尚未写入发送意图");
  }
  if (
    (parsed.source === "submit" || parsed.source === "push") &&
    parsed.connectionEpoch !== run.sendConnectionEpoch
  ) {
    return fail(doc, "receipt-mismatch", "回执连接代次与发送时不一致");
  }
  if (
    (parsed.source === "query" || parsed.source === "cancel") &&
    parsed.connectionEpoch < run.sendConnectionEpoch
  ) {
    return fail(doc, "receipt-mismatch", "查询或取消回执使用了过期连接代次");
  }
  const externalRunId = parsed.externalRunId ?? run.externalRunId;
  if (!externalRunId) {
    return fail(doc, "receipt-invalid", "回执缺少外部运行标识");
  }
  if (run.externalRunId && run.externalRunId !== externalRunId) {
    return fail(doc, "receipt-mismatch", "外部运行标识与已受理记录不一致");
  }
  if (
    doc.runs.some(
      (item) =>
        item.id !== run.id && item.externalRunId === externalRunId,
    )
  ) {
    return fail(doc, "receipt-mismatch", "外部运行标识已被其他运行占用");
  }
  if (
    parsed.receivedAt < run.confirmedAt ||
    parsed.receivedAt < run.updatedAt
  ) {
    return fail(doc, "receipt-invalid", "回执时间早于当前运行状态");
  }
  if (run.status === "confirmed" || run.status === "abandoned") {
    return fail(doc, "run-not-sent", "运行尚未发送或已确定未发送");
  }
  const terminal = isTerminalWorkRunStatus(run.status);
  if (terminal) {
    const previous = run.lastReceiptId
      ? doc.receipts.find((item) => item.receiptId === run.lastReceiptId)
      : undefined;
    if (
      receiptMatchesTerminal(parsedWithCharge, run, previous)
    ) {
      return changed(
        cloneWorkLedger(doc),
        {
          run: JSON.parse(JSON.stringify(run)) as WorkRun,
          receipt: JSON.parse(
            JSON.stringify(previous ?? parsed),
          ) as WorkReceiptRecord,
          created: false,
        },
        false,
      );
    }
    return fail(doc, "receipt-conflict", "运行已终结，迟到回执与结果冲突");
  }

  const receipt: WorkReceiptRecord = {
    ...parsedWithCharge,
    externalRunId,
  };
  if (
    !isTerminalWorkRunStatus(receipt.status) &&
    run.status === "running" &&
    receipt.status === "accepted"
  ) {
    return fail(doc, "receipt-conflict", "迟到受理回执不能覆盖运行中状态");
  }

  const next = cloneWorkLedger(doc);
  const nextRun = next.runs.find((item) => item.id === run.id)!;
  nextRun.externalRunId = externalRunId;
  nextRun.lastReceiptId = receipt.receiptId;
  nextRun.reconcileRequired = false;
  nextRun.lastProblem = undefined;
  nextRun.updatedAt = receipt.receivedAt;
  next.receipts.push(receipt);

  if (isTerminalWorkRunStatus(receipt.status)) {
    nextRun.status = receipt.status;
    nextRun.terminalAt = receipt.receivedAt;
    if (receipt.resultRef) nextRun.resultRef = receipt.resultRef;
    if (nextRun.reservationId) {
      const reservation = next.reservations.find(
        (item) => item.id === nextRun.reservationId,
      );
      if (!reservation) {
        return fail(doc, "budget-mismatch", "预算预留记录缺失");
      }
      applyTerminalCharge(
        reservation,
        receipt.charge,
        receipt.receiptId,
        receipt.receivedAt,
      );
    }
  } else if (nextRun.status === "cancelling" || nextRun.cancelRequestedAt) {
    nextRun.status = "cancelling";
  } else {
    nextRun.status = receipt.status;
  }
  return changed(next, {
    run: JSON.parse(JSON.stringify(nextRun)) as WorkRun,
    receipt: JSON.parse(JSON.stringify(receipt)) as WorkReceiptRecord,
    created: true,
  });
}

export interface ReconcileRunChargeInput {
  runId: string;
  receiptId: string;
  charge: WorkChargeEvidence;
  now: number;
}

export function reconcileRunCharge(
  doc: WorkLedgerDocument,
  input: ReconcileRunChargeInput,
): WorkResult<{
  run: WorkRun;
  reservation: WorkReservation;
  adjustment: WorkChargeAdjustment;
}> {
  if (
    !isValidWorkId(input.runId) ||
    !isValidWorkId(input.receiptId) ||
    !isSafeNonNegativeInteger(input.now)
  ) {
    return fail(doc, "invalid-input", "费用核对请求不合法");
  }
  const charge = normalizeChargeEvidence(input.charge);
  if (!charge || charge.kind === "unknown") {
    return fail(doc, "invalid-input", "费用核对必须给出明确金额或零费用");
  }
  const existingAdjustment = doc.chargeAdjustments.find(
    (item) => item.id === input.receiptId || item.runId === input.runId,
  );
  if (existingAdjustment) {
    if (
      existingAdjustment.id !== input.receiptId ||
      existingAdjustment.runId !== input.runId ||
      !chargeEvidenceEquals(existingAdjustment.charge, charge)
    ) {
      return fail(doc, "receipt-conflict", "费用核对回执与既有调整冲突");
    }
    const existingRun = doc.runs.find((item) => item.id === input.runId);
    if (!existingRun) return fail(doc, "run-not-found", "运行不存在");
    const existingReservation = existingRun.reservationId
      ? doc.reservations.find((item) => item.id === existingRun.reservationId)
      : undefined;
    if (!existingReservation) {
      return fail(doc, "budget-mismatch", "运行没有可结算的预算预留");
    }
    return changed(
      cloneWorkLedger(doc),
      {
        run: JSON.parse(JSON.stringify(existingRun)) as WorkRun,
        reservation: JSON.parse(
          JSON.stringify(existingReservation),
        ) as WorkReservation,
        adjustment: JSON.parse(
          JSON.stringify(existingAdjustment),
        ) as WorkChargeAdjustment,
      },
      false,
    );
  }
  const run = doc.runs.find((item) => item.id === input.runId);
  if (!run) return fail(doc, "run-not-found", "运行不存在");
  if (!isTerminalWorkRunStatus(run.status)) {
    return fail(doc, "transition-invalid", "运行尚未终结，不能结算费用");
  }
  const reservation = run.reservationId
    ? doc.reservations.find((item) => item.id === run.reservationId)
    : undefined;
  if (!reservation) {
    return fail(doc, "budget-mismatch", "运行没有可结算的预算预留");
  }
  if (reservation.state !== "held" || reservation.chargeUnresolved !== true) {
    return fail(doc, "transition-invalid", "该预留没有待核对的费用");
  }
  if (doc.receipts.some((item) => item.receiptId === input.receiptId)) {
    return fail(doc, "duplicate-id", "费用核对回执标识已存在");
  }
  const at = Math.max(input.now, run.updatedAt);
  const next = cloneWorkLedger(doc);
  const nextRun = next.runs.find((item) => item.id === run.id)!;
  const nextReservation = next.reservations.find(
    (item) => item.id === reservation.id,
  )!;
  applyTerminalCharge(nextReservation, charge, input.receiptId, at);
  const adjustment: WorkChargeAdjustment = {
    id: input.receiptId,
    runId: run.id,
    charge,
    at,
  };
  next.chargeAdjustments.push(adjustment);
  nextRun.updatedAt = at;
  return changed(next, {
    run: JSON.parse(JSON.stringify(nextRun)) as WorkRun,
    reservation: JSON.parse(
      JSON.stringify(nextReservation),
    ) as WorkReservation,
    adjustment: JSON.parse(
      JSON.stringify(adjustment),
    ) as WorkChargeAdjustment,
  });
}

export interface RequestRunCancellationInput {
  runId: string;
  roleId: string;
  now: number;
}

export type CancellationAction =
  | "abandoned"
  | "requested"
  | "already-requested"
  | "terminal";

export function requestRunCancellation(
  doc: WorkLedgerDocument,
  input: RequestRunCancellationInput,
): WorkResult<{ run: WorkRun; action: CancellationAction }> {
  if (
    !isValidWorkId(input.runId) ||
    !isValidWorkId(input.roleId) ||
    !isSafeNonNegativeInteger(input.now)
  ) {
    return fail(doc, "invalid-input", "取消请求不合法");
  }
  const run = doc.runs.find((item) => item.id === input.runId);
  if (!run) return fail(doc, "run-not-found", "运行不存在");
  if (run.ownerRoleId !== input.roleId) {
    return fail(doc, "role-mismatch", "只有所属角色实例可以请求取消");
  }
  if (
    run.status === "abandoned" ||
    isTerminalWorkRunStatus(run.status)
  ) {
    return changed(
      cloneWorkLedger(doc),
      {
        run: JSON.parse(JSON.stringify(run)) as WorkRun,
        action: "terminal",
      },
      false,
    );
  }
  if (run.status === "cancelling") {
    return changed(
      cloneWorkLedger(doc),
      {
        run: JSON.parse(JSON.stringify(run)) as WorkRun,
        action: "already-requested",
      },
      false,
    );
  }
  const at = Math.max(input.now, run.updatedAt);
  const next = cloneWorkLedger(doc);
  const nextRun = next.runs.find((item) => item.id === run.id)!;
  if (nextRun.status === "confirmed") {
    nextRun.status = "abandoned";
    nextRun.cancelRequestedAt = at;
    nextRun.terminalAt = at;
    nextRun.notSentReason = "cancelled-before-send";
    nextRun.notSentProof = undefined;
    nextRun.reconcileRequired = false;
    nextRun.lastProblem = undefined;
    nextRun.updatedAt = at;
    if (nextRun.reservationId) {
      const reservation = next.reservations.find(
        (item) => item.id === nextRun.reservationId,
      );
      if (!reservation) {
        return fail(doc, "budget-mismatch", "预算预留记录缺失");
      }
      releaseReservation(reservation, at);
    }
    return changed(next, {
      run: JSON.parse(JSON.stringify(nextRun)) as WorkRun,
      action: "abandoned",
    });
  }
  nextRun.status = "cancelling";
  nextRun.cancelRequestedAt = at;
  nextRun.updatedAt = at;
  return changed(next, {
    run: JSON.parse(JSON.stringify(nextRun)) as WorkRun,
    action: "requested",
  });
}

export { createWorkLedger };
