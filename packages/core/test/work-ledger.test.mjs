import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  canonicalJson,
  computeTaskPlanDigest,
  createWorkLedger,
  parseWorkLedgerDocument,
  projectWorkForRole,
  sha256Hex,
  workBudgetAvailability,
} from "../dist/work-ledger.js";
import {
  beginRunSubmission,
  confirmTaskPlan,
  createWorkBudget,
  createWorkTask,
  markRunNotSent,
  markRunUnknown,
  reconcileRunCharge,
  recordRunReceipt,
  recoverWorkLedgerOnStartup,
  requestRunCancellation,
  revertRunBeforeDispatch,
  saveTaskPlan,
} from "../dist/work-ledger-ops.js";

const NOW = 1_800_000_000_000;
const ROLE = {
  roleId: "role-lumi",
  activationEpoch: 2,
  profileRevision: 1,
};
const TARGET = {
  executorId: "executor-fake",
  connectionId: "connection-1",
  connectionEpoch: 4,
};
const CAP = { amount: 100, currency: "CNY", unit: "fen" };

function roundTrip(doc) {
  const parsed = parseWorkLedgerDocument(
    JSON.parse(JSON.stringify(doc)),
  );
  assert.ok(parsed, "账本应通过序列化回读校验");
  return parsed;
}

function draft(overrides = {}) {
  return {
    id: "plan-1",
    revision: 1,
    taskId: "task-1",
    ownerRoleId: ROLE.roleId,
    preparedFrom: { ...ROLE },
    target: { ...TARGET },
    objective: "分析本机项目并给出修改建议",
    parameters: { prompt: "只读分析", flags: ["a", "b"] },
    dataScopes: ["workspace"],
    allowedOperations: ["read"],
    budget: {
      kind: "hard",
      budgetId: "budget-1",
      maxCost: { amount: 30, currency: "CNY", unit: "fen" },
    },
    deadlineAt: NOW + 60_000,
    ...overrides,
  };
}

function seed() {
  let result = createWorkTask(createWorkLedger(), {
    id: "task-1",
    ownerRoleId: ROLE.roleId,
    title: "项目分析",
    now: NOW,
  });
  assert.equal(result.ok, true);
  let doc = result.doc;
  result = createWorkBudget(doc, {
    id: "budget-1",
    ownerKey: "role-lumi-workspace",
    ownerRoleId: ROLE.roleId,
    executorId: TARGET.executorId,
    connectionId: TARGET.connectionId,
    cap: CAP,
  });
  assert.equal(result.ok, true);
  doc = result.doc;
  result = saveTaskPlan(doc, { ...draft(), now: NOW });
  assert.equal(result.ok, true);
  return { doc: result.doc, plan: result.value };
}

function confirm(doc, overrides = {}) {
  const plan = doc.plans.at(-1);
  return confirmTaskPlan(doc, {
    planId: plan.id,
    revision: plan.revision,
    expectedDigest: plan.digest,
    confirmedBy: { ...plan.preparedFrom },
    runId: "run-1",
    reservationId: "reservation-1",
    now: NOW + 1_000,
    ...overrides,
  });
}

function beginSend(doc, runId = "run-1", overrides = {}) {
  const run = doc.runs.find((item) => item.id === runId);
  return beginRunSubmission(doc, {
    runId,
    connectionEpoch: TARGET.connectionEpoch,
    role: { ...run.confirmedBy },
    now: NOW + 2_000,
    ...overrides,
  });
}

function receipt(run, overrides = {}) {
  return {
    receiptId: "receipt-accepted-1",
    runId: run.id,
    idempotencyKey: run.idempotencyKey,
    executorId: run.executorId,
    connectionId: run.connectionId,
    connectionEpoch: run.sendConnectionEpoch,
    source: "submit",
    externalRunId: "external-1",
    status: "accepted",
    receivedAt: NOW + 3_000,
    ...overrides,
  };
}

test("规范化 JSON 与纯 TS SHA-256 稳定匹配 Node crypto", () => {
  assert.equal(
    canonicalJson({ b: 1, a: [true, "x", null] }),
    '{"a":[true,"x",null],"b":1}',
  );
  assert.throws(() => canonicalJson({ a: Number.NaN }));
  assert.throws(() => canonicalJson({ a: undefined }));
  const sparse = { items: [] };
  sparse.items.length = 1;
  assert.throws(() => canonicalJson(sparse));
  for (const value of ["", "abc", "灵坞 Lumi 🌊", "a".repeat(1000)]) {
    assert.equal(
      sha256Hex(value),
      createHash("sha256").update(value, "utf8").digest("hex"),
    );
  }
});

test("方案摘要绑定目标、参数、范围、预算、期限与角色版本", () => {
  const base = draft();
  const digest = computeTaskPlanDigest(base);
  const variants = [
    draft({ objective: "分析并直接修改项目" }),
    draft({ parameters: { prompt: "只读分析2" } }),
    draft({ dataScopes: ["workspace", "logs"] }),
    draft({ allowedOperations: ["read", "write"] }),
    draft({ target: { ...TARGET, connectionEpoch: 5 } }),
    draft({
      budget: {
        kind: "hard",
        budgetId: "budget-1",
        maxCost: { amount: 31, currency: "CNY", unit: "fen" },
      },
    }),
    draft({ deadlineAt: NOW + 60_001 }),
    draft({
      preparedFrom: { ...ROLE, profileRevision: ROLE.profileRevision + 1 },
    }),
    draft({
      preparedFrom: { ...ROLE, runtimeNonce: "runtime-1" },
    }),
  ];
  for (const variant of variants) {
    assert.notEqual(computeTaskPlanDigest(variant), digest);
  }
  assert.equal(
    computeTaskPlanDigest(draft({ dataScopes: [...base.dataScopes].sort() })),
    digest,
  );
});

test("确认同次原子创建 Run 与预算预留，重复点击返回原 runId", () => {
  const { doc: seeded, plan } = seed();
  assert.equal(plan.digest, computeTaskPlanDigest(plan));
  const first = confirm(seeded);
  assert.equal(first.ok, true);
  assert.equal(first.value.created, true);
  assert.equal(first.value.run.status, "confirmed");
  assert.equal(first.value.reservation.state, "held");
  assert.equal(first.value.run.reservationId, "reservation-1");
  assert.equal(first.doc.runs.length, 1);
  assert.equal(first.doc.reservations.length, 1);
  const availability = workBudgetAvailability(first.doc, "budget-1");
  assert.deepEqual(
    {
      held: availability.held,
      settled: availability.settled,
      available: availability.available,
    },
    { held: 30, settled: 0, available: 70 },
  );
  roundTrip(first.doc);

  const duplicate = confirm(first.doc, {
    runId: "run-2",
    reservationId: "reservation-2",
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.value.created, false);
  assert.equal(duplicate.value.run.id, "run-1");
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.doc.runs.length, 1);
  assert.equal(duplicate.doc.reservations.length, 1);
  assert.equal(duplicate.doc.plans[0].status, "confirmed");

  const wrongDigest = confirm(first.doc, {
    expectedDigest: "0".repeat(64),
    runId: "run-3",
    reservationId: "reservation-3",
  });
  assert.equal(wrongDigest.ok, false);
  assert.equal(wrongDigest.reason, "digest-mismatch");

  const staleRole = confirm(first.doc, {
    confirmedBy: {
      ...ROLE,
      activationEpoch: ROLE.activationEpoch + 1,
    },
    runId: "run-3",
    reservationId: "reservation-3",
  });
  assert.equal(staleRole.ok, false);
  assert.equal(staleRole.reason, "role-mismatch");
});

test("预算按账户串行预留，未知结果占用额度，明确零费用后才释放", () => {
  let result = createWorkTask(createWorkLedger(), {
    id: "task-1",
    ownerRoleId: ROLE.roleId,
    title: "任务一",
    now: NOW,
  });
  let doc = result.doc;
  result = createWorkTask(doc, {
    id: "task-2",
    ownerRoleId: ROLE.roleId,
    title: "任务二",
    now: NOW,
  });
  doc = result.doc;
  result = createWorkBudget(doc, {
    id: "budget-1",
    ownerKey: "shared",
    ownerRoleId: ROLE.roleId,
    executorId: TARGET.executorId,
    connectionId: TARGET.connectionId,
    cap: CAP,
  });
  doc = result.doc;
  result = saveTaskPlan(doc, { ...draft(), now: NOW });
  doc = result.doc;
  result = saveTaskPlan(doc, {
    ...draft({
      id: "plan-2",
      taskId: "task-2",
      budget: {
        kind: "hard",
        budgetId: "budget-1",
        maxCost: { amount: 80, currency: "CNY", unit: "fen" },
      },
    }),
    now: NOW,
  });
  doc = result.doc;

  result = confirmTaskPlan(doc, {
    planId: "plan-1",
    revision: 1,
    expectedDigest: doc.plans[0].digest,
    confirmedBy: ROLE,
    runId: "run-1",
    reservationId: "reservation-1",
    now: NOW + 1_000,
  });
  doc = result.doc;
  const blocked = confirmTaskPlan(doc, {
    planId: "plan-2",
    revision: 1,
    expectedDigest: doc.plans[1].digest,
    confirmedBy: ROLE,
    runId: "run-2",
    reservationId: "reservation-2",
    now: NOW + 1_500,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "budget-exceeded");

  result = beginSend(doc, "run-1");
  doc = result.doc;
  result = markRunUnknown(doc, {
    runId: "run-1",
    reason: "send-timeout",
    now: NOW + 2_500,
  });
  doc = result.doc;
  assert.equal(workBudgetAvailability(doc, "budget-1").available, 70);
  assert.equal(
    confirmTaskPlan(doc, {
      planId: "plan-2",
      revision: 1,
      expectedDigest: doc.plans[1].digest,
      confirmedBy: ROLE,
      runId: "run-2",
      reservationId: "reservation-2",
      now: NOW + 3_000,
    }).reason,
    "budget-exceeded",
  );

  result = recordRunReceipt(doc, {
    receiptId: "receipt-cancelled-1",
    runId: "run-1",
    idempotencyKey: doc.runs[0].idempotencyKey,
    executorId: TARGET.executorId,
    connectionId: TARGET.connectionId,
    connectionEpoch: TARGET.connectionEpoch,
    source: "query",
    externalRunId: "external-1",
    status: "cancelled",
    charge: { kind: "none" },
    receivedAt: NOW + 4_000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.run.status, "cancelled");
  doc = result.doc;
  assert.equal(workBudgetAvailability(doc, "budget-1").available, 100);
  const retry = confirmTaskPlan(doc, {
    planId: "plan-2",
    revision: 1,
    expectedDigest: doc.plans[1].digest,
    confirmedBy: ROLE,
    runId: "run-2",
    reservationId: "reservation-2",
    now: NOW + 5_000,
  });
  assert.equal(retry.ok, true);
  roundTrip(retry.doc);
});

test("实际费用部分释放、缺失费用保留、超额冻结预算", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;

  const unknownCharge = recordRunReceipt(doc, {
    receiptId: "receipt-success-unknown",
    runId: "run-1",
    idempotencyKey: doc.runs[0].idempotencyKey,
    executorId: TARGET.executorId,
    connectionId: TARGET.connectionId,
    connectionEpoch: TARGET.connectionEpoch,
    source: "query",
    externalRunId: "external-1",
    status: "succeeded",
    receivedAt: NOW + 3_000,
  });
  assert.equal(unknownCharge.ok, true);
  assert.equal(unknownCharge.value.run.status, "succeeded");
  assert.equal(unknownCharge.doc.reservations[0].state, "held");
  assert.equal(unknownCharge.doc.reservations[0].chargeUnresolved, true);
  assert.equal(
    workBudgetAvailability(unknownCharge.doc, "budget-1").available,
    70,
  );
  roundTrip(unknownCharge.doc);

  const partialBase = seed();
  result = confirm(partialBase.doc, { runId: "run-partial", reservationId: "res-partial" });
  doc = result.doc;
  result = beginSend(doc, "run-partial");
  doc = result.doc;
  const partial = recordRunReceipt(doc, {
    receiptId: "receipt-partial",
    runId: "run-partial",
    idempotencyKey: doc.runs[0].idempotencyKey,
    executorId: TARGET.executorId,
    connectionId: TARGET.connectionId,
    connectionEpoch: TARGET.connectionEpoch,
    source: "query",
    externalRunId: "external-partial",
    status: "succeeded",
    charge: {
      kind: "known",
      amount: { amount: 12, currency: "CNY", unit: "fen" },
    },
    receivedAt: NOW + 3_000,
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.doc.reservations[0].state, "settled");
  assert.equal(partial.doc.reservations[0].actual.amount, 12);
  assert.equal(workBudgetAvailability(partial.doc, "budget-1").available, 88);
  roundTrip(partial.doc);

  const overBase = seed();
  result = confirm(overBase.doc, { runId: "run-over", reservationId: "res-over" });
  doc = result.doc;
  result = beginSend(doc, "run-over");
  doc = result.doc;
  const over = recordRunReceipt(doc, {
    receiptId: "receipt-over",
    runId: "run-over",
    idempotencyKey: doc.runs[0].idempotencyKey,
    executorId: TARGET.executorId,
    connectionId: TARGET.connectionId,
    connectionEpoch: TARGET.connectionEpoch,
    source: "query",
    externalRunId: "external-over",
    status: "succeeded",
    charge: {
      kind: "known",
      amount: { amount: 40, currency: "CNY", unit: "fen" },
    },
    receivedAt: NOW + 3_000,
  });
  assert.equal(over.ok, true);
  assert.equal(over.doc.reservations[0].state, "disputed");
  const availability = workBudgetAvailability(over.doc, "budget-1");
  assert.equal(availability.disputed, true);
  assert.equal(availability.available, 0);
  roundTrip(over.doc);
});

test("新方案版本必须重新确认，旧版本不能借新摘要执行", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  const oldDigest = doc.plans[0].digest;
  result = saveTaskPlan(doc, {
    ...draft({
      revision: 2,
      parameters: { prompt: "重新只读分析" },
    }),
    now: NOW + 1_500,
  });
  assert.equal(result.ok, true);
  doc = result.doc;
  assert.equal(doc.plans[0].status, "confirmed");
  assert.equal(doc.plans[1].status, "awaiting-confirmation");
  assert.notEqual(doc.plans[1].digest, oldDigest);
  assert.equal(
    confirmTaskPlan(doc, {
      planId: "plan-1",
      revision: 2,
      expectedDigest: oldDigest,
      confirmedBy: ROLE,
      runId: "run-2",
      reservationId: "reservation-2",
      now: NOW + 2_000,
    }).reason,
    "digest-mismatch",
  );
  const next = confirmTaskPlan(doc, {
    planId: "plan-1",
    revision: 2,
    expectedDigest: doc.plans[1].digest,
    confirmedBy: ROLE,
    runId: "run-2",
    reservationId: "reservation-2",
    now: NOW + 2_000,
  });
  assert.equal(next.ok, true);
  doc = next.doc;
  assert.equal(doc.runs.length, 2);
  assert.notEqual(doc.runs[0].idempotencyKey, doc.runs[1].idempotencyKey);
  roundTrip(doc);

  const fresh = seed();
  result = saveTaskPlan(fresh.doc, {
    ...draft({ revision: 2 }),
    now: NOW + 10,
  });
  assert.equal(result.ok, true);
  assert.equal(result.doc.plans[0].status, "superseded");
  const expiredRevision = confirmTaskPlan(result.doc, {
    planId: "plan-1",
    revision: 1,
    expectedDigest: oldDigest,
    confirmedBy: ROLE,
    runId: "run-1",
    reservationId: "reservation-1",
    now: NOW + 20,
  });
  assert.equal(expiredRevision.ok, false);
  assert.equal(expiredRevision.reason, "plan-unavailable");
});

test("回执必须匹配身份与连接代次，旧推送被拒且新代次查询可核对", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  const run = doc.runs[0];

  const wrongKey = recordRunReceipt(doc, {
    ...receipt(run),
    idempotencyKey: "wrong-key",
  });
  assert.equal(wrongKey.reason, "receipt-mismatch");
  const oldPush = recordRunReceipt(doc, {
    ...receipt(run),
    connectionEpoch: TARGET.connectionEpoch + 1,
  });
  assert.equal(oldPush.reason, "receipt-mismatch");

  const accepted = recordRunReceipt(doc, receipt(run));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.value.run.status, "accepted");
  assert.equal(accepted.value.run.externalRunId, "external-1");
  doc = accepted.doc;
  const stale = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-running-stale",
      status: "running",
      source: "push",
      connectionEpoch: TARGET.connectionEpoch + 1,
      receivedAt: NOW + 3_500,
    }),
  });
  assert.equal(stale.reason, "receipt-mismatch");
  const queried = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-running-query",
      status: "running",
      source: "query",
      connectionEpoch: TARGET.connectionEpoch + 1,
      receivedAt: NOW + 4_000,
    }),
  });
  assert.equal(queried.ok, true);
  assert.equal(queried.value.run.status, "running");
  doc = queried.doc;

  const succeeded = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-succeeded",
      status: "succeeded",
      source: "query",
      charge: {
        kind: "known",
        amount: { amount: 15, currency: "CNY", unit: "fen" },
      },
      receivedAt: NOW + 5_000,
    }),
  });
  assert.equal(succeeded.ok, true);
  doc = succeeded.doc;
  const duplicate = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-succeeded-again",
      status: "succeeded",
      source: "query",
      charge: {
        kind: "known",
        amount: { amount: 15, currency: "CNY", unit: "fen" },
      },
      receivedAt: NOW + 5_000,
    }),
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.changed, false);
  const conflict = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-late-cancel",
      status: "cancelled",
      source: "query",
      charge: { kind: "none" },
      receivedAt: NOW + 6_000,
    }),
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, "receipt-conflict");
  assert.equal(doc.runs[0].status, "succeeded");
  roundTrip(doc);
});

test("取消只记录请求并等待终态，确认未发送时直接释放预留", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  result = requestRunCancellation(doc, {
    runId: "run-1",
    roleId: ROLE.roleId,
    now: NOW + 2_500,
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.action, "requested");
  assert.equal(result.value.run.status, "cancelling");
  assert.equal(result.doc.reservations[0].state, "held");
  doc = result.doc;
  assert.equal(
    requestRunCancellation(doc, {
      runId: "run-1",
      roleId: "other-role",
      now: NOW + 2_600,
    }).reason,
    "role-mismatch",
  );
  const terminal = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-cancel-terminal",
      status: "cancelled",
      source: "cancel",
      charge: { kind: "none" },
      receivedAt: NOW + 3_000,
    }),
  });
  assert.equal(terminal.ok, true);
  assert.equal(terminal.value.run.status, "cancelled");
  assert.equal(terminal.doc.reservations[0].state, "released");
  roundTrip(terminal.doc);

  const unsent = seed();
  result = confirm(unsent.doc, {
    runId: "run-unsent",
    reservationId: "res-unsent",
  });
  doc = result.doc;
  const cancelledUnsent = requestRunCancellation(doc, {
    runId: "run-unsent",
    roleId: ROLE.roleId,
    now: NOW + 2_000,
  });
  assert.equal(cancelledUnsent.ok, true);
  assert.equal(cancelledUnsent.value.action, "abandoned");
  assert.equal(cancelledUnsent.value.run.status, "abandoned");
  assert.equal(cancelledUnsent.doc.reservations[0].state, "released");
  roundTrip(cancelledUnsent.doc);
});

test("重启恢复：确认未发送释放，发送中只标记核对且绝不重发", () => {
  let result = seed();
  let doc = result.doc;
  result = confirm(doc, {
    runId: "run-confirmed",
    reservationId: "res-confirmed",
  });
  doc = result.doc;
  result = saveTaskPlan(doc, {
    ...draft({
      revision: 2,
      parameters: { prompt: "第二个版本" },
    }),
    now: NOW + 1_100,
  });
  doc = result.doc;
  result = confirmTaskPlan(doc, {
    planId: "plan-1",
    revision: 2,
    expectedDigest: doc.plans[1].digest,
    confirmedBy: ROLE,
    runId: "run-sending",
    reservationId: "res-sending",
    now: NOW + 1_200,
  });
  doc = result.doc;
  result = beginSend(doc, "run-sending", { now: NOW + 1_300 });
  doc = result.doc;
  result = recoverWorkLedgerOnStartup(doc, { now: NOW + 9_000 });
  assert.equal(result.ok, true);
  doc = result.doc;
  assert.deepEqual(
    [...result.value.abandonedRunIds],
    ["run-confirmed"],
  );
  assert.deepEqual(
    [...result.value.reconcileRunIds],
    ["run-sending"],
  );
  const confirmedRun = doc.runs.find((run) => run.id === "run-confirmed");
  const sendingRun = doc.runs.find((run) => run.id === "run-sending");
  assert.equal(confirmedRun.status, "abandoned");
  assert.equal(confirmedRun.notSentReason, "restart-before-send");
  assert.equal(
    doc.reservations.find((item) => item.runId === "run-confirmed").state,
    "released",
  );
  assert.equal(sendingRun.status, "unknown");
  assert.equal(sendingRun.reconcileRequired, true);
  assert.equal(
    doc.reservations.find((item) => item.runId === "run-sending").state,
    "held",
  );
  roundTrip(doc);

  assert.equal(
    markRunNotSent(doc, {
      runId: "run-sending",
      reason: "missing-evidence",
      now: NOW + 10_000,
    }).reason,
    "transition-invalid",
  );
  const notSent = markRunNotSent(doc, {
    runId: "run-sending",
    reason: "executor-definitely-not-received",
    now: NOW + 10_000,
    evidence: {
      kind: "executor-confirmed",
      definite: true,
      noFutureEffect: true,
    },
  });
  assert.equal(notSent.ok, true);
  assert.equal(notSent.value.status, "abandoned");
  assert.equal(notSent.doc.reservations[1].state, "released");
  roundTrip(notSent.doc);
});

test("重启时钟回拨仍生成可回读账本，重启后的发送中不能凭本地证据释放", () => {
  let result = seed();
  let doc = result.doc;
  result = confirm(doc, {
    runId: "run-rollback",
    reservationId: "res-rollback",
  });
  doc = result.doc;
  result = beginSend(doc, "run-rollback", { now: NOW + 1_500 });
  doc = result.doc;
  const recovered = recoverWorkLedgerOnStartup(doc, { now: NOW - 5_000 });
  assert.equal(recovered.ok, true);
  roundTrip(recovered.doc);
  const run = recovered.doc.runs[0];
  assert.equal(run.status, "unknown");
  assert.equal(run.reconcileRequired, true);
  assert.equal(run.updatedAt, NOW + 1_500);
  assert.equal(
    markRunNotSent(recovered.doc, {
      runId: run.id,
      reason: "local-only",
      now: NOW + 2_000,
      evidence: { kind: "before-dispatch" },
    }).reason,
    "transition-invalid",
  );
});

test("调用执行器前可撤回发送意图并保留同一确认，结果未知后不可回退", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  const reverted = revertRunBeforeDispatch(doc, {
    runId: "run-1",
    now: NOW + 2_500,
  });
  assert.equal(reverted.ok, true);
  assert.equal(reverted.value.status, "confirmed");
  assert.equal(reverted.value.submitStartedAt, undefined);
  assert.equal(reverted.value.sendConnectionEpoch, undefined);
  assert.equal(reverted.doc.reservations[0].state, "held");
  roundTrip(reverted.doc);
  const sentAgain = beginSend(reverted.doc, "run-1", { now: NOW + 2_600 });
  assert.equal(sentAgain.ok, true);
  assert.equal(sentAgain.value.run.status, "sending");

  const unknown = markRunUnknown(sentAgain.doc, {
    runId: "run-1",
    reason: "timeout",
    now: NOW + 3_000,
  });
  assert.equal(
    revertRunBeforeDispatch(unknown.doc, {
      runId: "run-1",
      now: NOW + 3_100,
    }).reason,
    "transition-invalid",
  );
});

test("终态费用未知后只能补齐一次，重复核对幂等且冲突不回写", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  const terminal = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-unknown-charge",
      source: "query",
      status: "succeeded",
      receivedAt: NOW + 3_000,
    }),
  });
  assert.equal(terminal.ok, true);
  assert.equal(terminal.doc.reservations[0].state, "held");
  assert.equal(terminal.doc.reservations[0].chargeUnresolved, true);
  roundTrip(terminal.doc);

  const reconciled = reconcileRunCharge(terminal.doc, {
    runId: "run-1",
    receiptId: "charge-adjustment-1",
    charge: {
      kind: "known",
      amount: { amount: 12, currency: "CNY", unit: "fen" },
    },
    now: NOW + 4_000,
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.value.reservation.state, "settled");
  assert.equal(reconciled.value.reservation.actual.amount, 12);
  assert.equal(reconciled.value.adjustment.id, "charge-adjustment-1");
  roundTrip(reconciled.doc);

  const settledDoc = roundTrip(reconciled.doc);
  const settledRevision = settledDoc.revision;
  const settledAdjustment = JSON.parse(
    JSON.stringify(settledDoc.chargeAdjustments[0]),
  );
  const settledRun = JSON.parse(JSON.stringify(settledDoc.runs[0]));
  const settledReservation = JSON.parse(
    JSON.stringify(settledDoc.reservations[0]),
  );
  const repeated = reconcileRunCharge(settledDoc, {
    runId: "run-1",
    receiptId: "charge-adjustment-1",
    charge: {
      kind: "known",
      amount: { amount: 12, currency: "CNY", unit: "fen" },
    },
    now: NOW + 4_000,
  });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.changed, false);
  assert.equal(repeated.doc.revision, settledRevision);
  assert.deepEqual(repeated.doc, settledDoc);
  assert.deepEqual(repeated.value.adjustment, settledAdjustment);
  assert.deepEqual(repeated.value.run, settledRun);
  assert.deepEqual(repeated.value.reservation, settledReservation);
  const settledAvailability = workBudgetAvailability(
    repeated.doc,
    "budget-1",
  );
  assert.equal(settledAvailability.settled, 12);
  assert.equal(settledAvailability.available, 88);

  const conflictingId = reconcileRunCharge(settledDoc, {
    runId: "run-1",
    receiptId: "charge-adjustment-1",
    charge: {
      kind: "known",
      amount: { amount: 11, currency: "CNY", unit: "fen" },
    },
    now: NOW + 5_000,
  });
  assert.equal(conflictingId.ok, false);
  assert.equal(conflictingId.reason, "receipt-conflict");
  assert.equal(conflictingId.doc.revision, settledRevision);
  assert.deepEqual(conflictingId.doc, settledDoc);

  const conflictingRun = reconcileRunCharge(settledDoc, {
    runId: "run-1",
    receiptId: "charge-adjustment-2",
    charge: { kind: "none" },
    now: NOW + 5_000,
  });
  assert.equal(conflictingRun.ok, false);
  assert.equal(conflictingRun.reason, "receipt-conflict");
  assert.equal(conflictingRun.doc.revision, settledRevision);
  assert.deepEqual(conflictingRun.doc, settledDoc);
  assert.equal(conflictingRun.doc.chargeAdjustments.length, 1);
  assert.equal(
    workBudgetAvailability(conflictingRun.doc, "budget-1").settled,
    12,
  );
  assert.equal(
    workBudgetAvailability(conflictingRun.doc, "budget-1").available,
    88,
  );

  const forged = JSON.parse(JSON.stringify(settledDoc));
  forged.receipts[0].charge = {
    kind: "known",
    amount: { amount: 12, currency: "CNY", unit: "fen" },
  };
  assert.equal(parseWorkLedgerDocument(forged), undefined);
});

test("补核对发现超上限时冻结预算，未知或取消中的运行须凭执行器证据释放", () => {
  const unknownBase = seed();
  let result = confirm(unknownBase.doc);
  let doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  result = markRunUnknown(doc, {
    runId: "run-1",
    reason: "timeout",
    now: NOW + 3_000,
  });
  doc = result.doc;
  assert.equal(
    markRunNotSent(doc, {
      runId: "run-1",
      reason: "no-evidence",
      now: NOW + 4_000,
    }).reason,
    "transition-invalid",
  );
  assert.equal(
    markRunNotSent(doc, {
      runId: "run-1",
      reason: "wrong-proof",
      now: NOW + 4_000,
      evidence: { kind: "before-dispatch" },
    }).reason,
    "transition-invalid",
  );
  const released = markRunNotSent(doc, {
    runId: "run-1",
    reason: "executor-confirmed",
    now: NOW + 4_000,
    evidence: {
      kind: "executor-confirmed",
      definite: true,
      noFutureEffect: true,
    },
  });
  assert.equal(released.ok, true);
  assert.equal(released.value.notSentProof, "executor-confirmed");
  assert.equal(released.doc.reservations[0].state, "released");
  roundTrip(released.doc);

  const cancelBase = seed();
  result = confirm(cancelBase.doc, {
    runId: "run-cancel",
    reservationId: "res-cancel",
  });
  doc = result.doc;
  result = beginSend(doc, "run-cancel");
  doc = result.doc;
  result = requestRunCancellation(doc, {
    runId: "run-cancel",
    roleId: ROLE.roleId,
    now: NOW + 3_000,
  });
  doc = result.doc;
  const cancelledUnknown = markRunNotSent(doc, {
    runId: "run-cancel",
    reason: "executor-confirmed",
    now: NOW + 4_000,
    evidence: {
      kind: "executor-confirmed",
      definite: true,
      noFutureEffect: true,
    },
  });
  assert.equal(cancelledUnknown.ok, true);
  assert.equal(cancelledUnknown.doc.reservations[0].state, "released");
  roundTrip(cancelledUnknown.doc);

  const overBase = seed();
  result = confirm(overBase.doc);
  doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  result = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-unknown-over",
      source: "query",
      status: "succeeded",
      receivedAt: NOW + 3_000,
    }),
  });
  doc = result.doc;
  const disputed = reconcileRunCharge(doc, {
    runId: "run-1",
    receiptId: "charge-adjustment-over",
    charge: {
      kind: "known",
      amount: { amount: 40, currency: "CNY", unit: "fen" },
    },
    now: NOW + 4_000,
  });
  assert.equal(disputed.ok, true);
  assert.equal(disputed.value.reservation.state, "disputed");
  assert.equal(workBudgetAvailability(disputed.doc, "budget-1").disputed, true);
  assert.equal(workBudgetAvailability(disputed.doc, "budget-1").available, 0);
  roundTrip(disputed.doc);

  const repeated = reconcileRunCharge(disputed.doc, {
    runId: "run-1",
    receiptId: "charge-adjustment-over",
    charge: {
      kind: "known",
      amount: { amount: 40, currency: "CNY", unit: "fen" },
    },
    now: NOW + 4_000,
  });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.changed, false);
  assert.equal(repeated.value.reservation.state, "disputed");
  assert.equal(repeated.doc.chargeAdjustments.length, 1);
  const repeatedAvailability = workBudgetAvailability(
    repeated.doc,
    "budget-1",
  );
  assert.equal(repeatedAvailability.disputed, true);
  assert.equal(repeatedAvailability.held, 30);
  assert.equal(repeatedAvailability.available, 0);

  const conflicting = reconcileRunCharge(disputed.doc, {
    runId: "run-1",
    receiptId: "charge-adjustment-over-2",
    charge: { kind: "none" },
    now: NOW + 5_000,
  });
  assert.equal(conflicting.ok, false);
  assert.equal(conflicting.reason, "receipt-conflict");
  assert.equal(conflicting.doc.reservations[0].state, "disputed");
  assert.equal(workBudgetAvailability(conflicting.doc, "budget-1").available, 0);
});

test("重复回执必须保留首次语义，不能再改写成终态", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  result = recordRunReceipt(doc, receipt(doc.runs[0]));
  doc = result.doc;
  assert.equal(
    recordRunReceipt(doc, {
      ...receipt(doc.runs[0], {
        status: "succeeded",
        charge: { kind: "none" },
      }),
    }).reason,
    "receipt-conflict",
  );

  const repeated = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-accepted-2",
      receivedAt: NOW + 3_200,
    }),
  });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.value.created, true);
  doc = repeated.doc;
  assert.equal(doc.receipts.length, 2);
  roundTrip(doc);
  assert.equal(
    recordRunReceipt(doc, {
      ...receipt(doc.runs[0], {
        receiptId: "receipt-accepted-2",
        status: "succeeded",
        charge: { kind: "none" },
        receivedAt: NOW + 3_300,
      }),
    }).reason,
    "receipt-conflict",
  );
});

test("角色投影深拷贝且预算账户只能由所属角色使用", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  result = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-role-projection",
      source: "query",
      status: "succeeded",
      charge: {
        kind: "known",
        amount: { amount: 12, currency: "CNY", unit: "fen" },
      },
      receivedAt: NOW + 3_000,
    }),
  });
  doc = result.doc;
  const projection = projectWorkForRole(doc, ROLE.roleId);
  projection.tasks[0].title = "被外部修改";
  projection.runs[0].status = "failed";
  projection.reservations[0].reserved.amount = 1;
  projection.reservations[0].actual.amount = 1;
  assert.equal(doc.tasks[0].title, "项目分析");
  assert.equal(doc.runs[0].status, "succeeded");
  assert.equal(doc.reservations[0].reserved.amount, 30);
  assert.equal(doc.reservations[0].actual.amount, 12);

  let foreign = createWorkTask(createWorkLedger(), {
    id: "task-foreign",
    ownerRoleId: ROLE.roleId,
    title: "预算归属",
    now: NOW,
  });
  assert.equal(foreign.ok, true);
  foreign = createWorkBudget(foreign.doc, {
    id: "budget-foreign",
    ownerKey: "other-owner",
    ownerRoleId: "role-other",
    executorId: TARGET.executorId,
    connectionId: TARGET.connectionId,
    cap: CAP,
  });
  assert.equal(foreign.ok, true);
  assert.equal(
    saveTaskPlan(foreign.doc, {
      ...draft({
        id: "plan-foreign",
        taskId: "task-foreign",
        budget: {
          kind: "hard",
          budgetId: "budget-foreign",
          maxCost: { amount: 30, currency: "CNY", unit: "fen" },
        },
      }),
      now: NOW,
    }).reason,
    "budget-mismatch",
  );
});

test("角色投影只返回所属任务，其他角色只得到无正文全局计数", () => {
  let result = seed();
  let doc = result.doc;
  result = confirm(doc);
  doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  const accepted = recordRunReceipt(doc, receipt(doc.runs[0]));
  doc = accepted.doc;

  const otherRole = {
    roleId: "role-other",
    activationEpoch: 1,
    profileRevision: 0,
  };
  result = createWorkTask(doc, {
    id: "task-other",
    ownerRoleId: otherRole.roleId,
    title: "另一个角色的私密任务",
    now: NOW + 4_000,
  });
  doc = result.doc;

  const own = projectWorkForRole(doc, ROLE.roleId);
  assert.equal(own.tasks.length, 1);
  assert.equal(own.runs.length, 1);
  assert.equal(own.globalActiveRuns, 1);
  assert.equal(JSON.stringify(own).includes("另一个角色"), false);

  const other = projectWorkForRole(doc, otherRole.roleId);
  assert.equal(other.tasks.length, 1);
  assert.equal(other.tasks[0].id, "task-other");
  assert.equal(other.runs.length, 0);
  assert.equal(other.globalActiveRuns, 1);
  assert.equal(JSON.stringify(other).includes("分析本机项目"), false);
  assert.equal(JSON.stringify(other).includes("external-1"), false);
});

test("持久化解析拒绝错误摘要、重复身份与不一致的预留状态", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  const accepted = recordRunReceipt(doc, receipt(doc.runs[0]));
  doc = accepted.doc;
  roundTrip(doc);

  assert.equal(
    parseWorkLedgerDocument({ ...doc, schema: 99 }),
    undefined,
  );
  const badDigest = JSON.parse(JSON.stringify(doc));
  badDigest.plans[0].objective = "被篡改的内容";
  assert.equal(parseWorkLedgerDocument(badDigest), undefined);

  const badReservation = JSON.parse(JSON.stringify(doc));
  badReservation.reservations[0].state = "released";
  assert.equal(parseWorkLedgerDocument(badReservation), undefined);

  const duplicateExternal = JSON.parse(JSON.stringify(doc));
  const secondRun = JSON.parse(JSON.stringify(duplicateExternal.runs[0]));
  secondRun.id = "run-2";
  secondRun.planRevision = 2;
  duplicateExternal.runs.push(secondRun);
  assert.equal(parseWorkLedgerDocument(duplicateExternal), undefined);

  const badReceipt = JSON.parse(JSON.stringify(doc));
  badReceipt.receipts[0].connectionEpoch = TARGET.connectionEpoch + 1;
  assert.equal(parseWorkLedgerDocument(badReceipt), undefined);
});

test("持久化解析拒绝伪造的费用、回执顺序与不完整的运行关联", () => {
  const base = seed();
  let result = confirm(base.doc);
  let doc = result.doc;
  result = markRunNotSent(doc, {
    runId: "run-1",
    reason: "cancelled-before-send",
    now: NOW + 2_000,
  });
  doc = result.doc;
  roundTrip(doc);
  const releasedWithCharge = JSON.parse(JSON.stringify(doc));
  releasedWithCharge.reservations[0].actual.amount = 1;
  assert.equal(parseWorkLedgerDocument(releasedWithCharge), undefined);

  const acceptedBase = seed();
  result = confirm(acceptedBase.doc);
  doc = result.doc;
  result = beginSend(doc);
  doc = result.doc;
  result = recordRunReceipt(doc, receipt(doc.runs[0]));
  doc = result.doc;
  result = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-running",
      source: "query",
      status: "running",
      receivedAt: NOW + 4_000,
    }),
  });
  doc = result.doc;
  roundTrip(doc);
  const stalePointer = JSON.parse(JSON.stringify(doc));
  stalePointer.runs[0].lastReceiptId = "receipt-accepted-1";
  assert.equal(parseWorkLedgerDocument(stalePointer), undefined);
  const missingReceipt = JSON.parse(JSON.stringify(doc));
  delete missingReceipt.runs[0].lastReceiptId;
  assert.equal(parseWorkLedgerDocument(missingReceipt), undefined);

  result = recordRunReceipt(doc, {
    ...receipt(doc.runs[0], {
      receiptId: "receipt-terminal",
      source: "query",
      status: "succeeded",
      charge: { kind: "none" },
      receivedAt: NOW + 5_000,
    }),
  });
  doc = result.doc;
  roundTrip(doc);
  const lateConflict = JSON.parse(JSON.stringify(doc));
  lateConflict.receipts.push({
    ...lateConflict.receipts[0],
    receiptId: "receipt-late-conflict",
    status: "failed",
    charge: { kind: "none" },
    receivedAt: NOW + 6_000,
  });
  assert.equal(parseWorkLedgerDocument(lateConflict), undefined);
});

test("运行期 Nonce 变化会让旧方案确认失效", () => {
  const base = seed();
  const result = confirmTaskPlan(base.doc, {
    planId: base.plan.id,
    revision: base.plan.revision,
    expectedDigest: base.plan.digest,
    confirmedBy: { ...ROLE, runtimeNonce: "runtime-2" },
    runId: "run-nonce",
    reservationId: "reservation-nonce",
    now: NOW + 1_000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "role-mismatch");
});
