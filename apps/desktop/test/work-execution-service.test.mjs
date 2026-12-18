import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  TaskLedgerStore,
  WorkLedgerWriteError,
} from "../dist/main/work/task-ledger-store.js";
import { WorkExecutionService } from "../dist/main/work/work-execution-service.js";

const NOW = 1_800_000_000_000;
const ROLE = {
  roleId: "role-lumi",
  activationEpoch: 2,
  profileRevision: 1,
  runtimeNonce: "runtime-1",
};
const OTHER_ROLE = {
  roleId: "role-other",
  activationEpoch: 3,
  profileRevision: 0,
  runtimeNonce: "runtime-2",
};
const CAP = { amount: 100, currency: "CNY", unit: "fen" };

class FakeGuard {
  role = { ...ROLE };
  allowed = true;
  authorizeCalls = [];

  currentRole() {
    return this.role ? { ...this.role } : undefined;
  }

  authorize(request) {
    this.authorizeCalls.push(request);
    return this.allowed
      ? { ok: true }
      : { ok: false, reason: "任务授权已撤销" };
  }
}

class FakeExecutor {
  descriptor = {
    executorId: "executor-fake",
    connectionId: "conn-1",
    connectionEpoch: 4,
    supportsIdempotency: true,
    supportsQuery: true,
    supportsCancel: true,
    supportsHardBudget: true,
    supportsCrossEpochReconciliation: false,
  };
  submits = [];
  queries = [];
  cancels = [];
  remote = new Map();
  submitHandler;
  queryHandler;
  cancelHandler;
  submitHook;
  onSubmit;
  onQuery;
  onCancel;

  constructor(overrides = {}) {
    this.descriptor = { ...this.descriptor, ...overrides };
  }

  describe() {
    return { ...this.descriptor };
  }

  acceptRemote(request, overrides = {}) {
    const job = {
      externalRunId: "external-1",
      status: "accepted",
      receiptId: "receipt-accepted-1",
      ...overrides,
    };
    this.remote.set(request.idempotencyKey, job);
    return job;
  }

  async submit(request) {
    this.submits.push(request);
    this.submitHook?.(request, this);
    if (this.submitHandler) return this.submitHandler(request, this);
    const job = this.remote.get(request.idempotencyKey) ?? this.acceptRemote(request);
    return {
      kind: "accepted",
      externalRunId: job.externalRunId,
      receiptId: job.receiptId,
    };
  }

  async query(request) {
    this.queries.push(request);
    this.onQuery?.(request, this);
    if (this.queryHandler) return this.queryHandler(request, this);
    const job = this.remote.get(request.idempotencyKey);
    if (!job) return { kind: "unknown", reason: "远程没有记录" };
    return {
      kind: "found",
      receipt: {
        receiptId: `${job.receiptId}-query`,
        externalRunId: job.externalRunId,
        status: job.status,
        ...(job.charge ? { charge: job.charge } : {}),
        ...(job.resultRef ? { resultRef: job.resultRef } : {}),
      },
    };
  }

  async cancel(request) {
    this.cancels.push(request);
    this.onCancel?.(request, this);
    if (this.cancelHandler) return this.cancelHandler(request, this);
    return { kind: "requested" };
  }
}

class ControlledWriter {
  failNext = false;
  failNextWrites = 0;
  throwAfterNextWrite = false;
  beforeWrite;
  writes = 0;

  async writeText(file, data) {
    this.writes += 1;
    await this.beforeWrite?.(file, data, this);
    if (this.failNext || this.failNextWrites > 0) {
      this.failNext = false;
      if (this.failNextWrites > 0) this.failNextWrites -= 1;
      throw new Error("injected write failure");
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
    if (this.throwAfterNextWrite) {
      this.throwAfterNextWrite = false;
      throw new Error("injected post-write failure");
    }
  }
}

function defaultPlan(overrides = {}) {
  return {
    planId: "plan-1",
    revision: 1,
    taskId: "task-1",
    objective: "只读分析本机项目",
    parameters: { prompt: "请分析", flags: ["read"] },
    dataScopes: ["workspace"],
    allowedOperations: ["read"],
    budget: {
      kind: "hard",
      budgetId: "budget-1",
      maxCost: { amount: 30, currency: "CNY", unit: "fen" },
    },
    deadlineAt: NOW + 3_600_000,
    ...overrides,
  };
}

async function withHarness(options, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-work-service-"));
  const file = path.join(dir, "work", "ledger.json");
  const clock = { t: NOW };
  const guard = new FakeGuard();
  const executor = options.noExecutor
    ? undefined
    : new FakeExecutor(options.descriptor);
  const writer = new ControlledWriter();
  const issues = [];
  let idCounter = 0;
  const newId = (prefix) => `${prefix}-${++idCounter}`;

  const makeStore = () =>
    new TaskLedgerStore(file, (issue) => issues.push(issue), {
      writeText: (target, data) => writer.writeText(target, data),
      now: () => clock.t,
    });
  const initialStore = makeStore();
  const makeService = (overrides = {}) =>
    new WorkExecutionService({
      store: initialStore,
      executor: "executor" in overrides ? overrides.executor : executor,
      guard: overrides.guard ?? guard,
      now: () => clock.t,
      newId: overrides.newId ?? newId,
      requestTimeoutMs: overrides.requestTimeoutMs ?? options.requestTimeoutMs,
    });
  const service = makeService();
  let task;
  let budget;
  let plan;
  try {
    task = await service.createTask(
      { id: "task-1", title: "项目分析" },
      ROLE,
    );
    assert.equal(task.ok, true);
    if (executor && options.seed !== false) {
      budget = await service.createBudget({
        id: "budget-1",
        ownerKey: "role-lumi-workspace",
        cap: CAP,
      }, ROLE);
      assert.equal(budget.ok, true);
      plan = await service.savePlan(
        defaultPlan(options.planOverrides),
        ROLE,
      );
      assert.equal(plan.ok, true);
    }
    await fn({
      dir,
      file,
      clock,
      guard,
      executor,
      writer,
      issues,
      service,
      task,
      budget,
      plan: plan?.value,
      makeStore,
      makeService,
      createFresh: (overrides = {}) => {
        const store = makeStore();
        return {
          store,
          service: new WorkExecutionService({
            store,
            executor: "executor" in overrides ? overrides.executor : executor,
            guard: overrides.guard ?? guard,
            now: () => clock.t,
            newId: overrides.newId ?? newId,
            requestTimeoutMs:
              overrides.requestTimeoutMs ?? options.requestTimeoutMs,
          }),
        };
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function confirmRequest(plan, overrides = {}) {
  return {
    planId: plan.id,
    revision: plan.revision,
    expectedDigest: plan.digest,
    expectedRole: { ...ROLE },
    ...overrides,
  };
}

test("无执行器不能创建预算或可确认方案，确认前零提交", async () => {
  await withHarness({ noExecutor: true, seed: false }, async (ctx) => {
    assert.deepEqual(ctx.service.availability(), { available: false });
    assert.equal(
      (await ctx.service.createBudget({
        id: "budget-1",
        ownerKey: "owner",
        cap: CAP,
      }, ROLE)).reason,
      "executor-unavailable",
    );
    assert.equal(
      (await ctx.service.savePlan(defaultPlan(), ROLE)).reason,
      "executor-unavailable",
    );
    assert.equal(ctx.executor, undefined);
    assert.deepEqual((await ctx.service.readLedger()).runs, []);
  });

  await withHarness({}, async (ctx) => {
    const disabled = ctx.createFresh({ executor: undefined });
    const result = await disabled.service.confirmPlan(
      confirmRequest(ctx.plan),
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "executor-unavailable");
    assert.equal((await disabled.store.read()).runs.length, 0);
    assert.equal(ctx.executor.submits.length, 0);
  });
});

test("确认写盘失败零 Run、零提交；重试只产生一个 runId", async () => {
  await withHarness({}, async (ctx) => {
    ctx.writer.failNext = true;
    await assert.rejects(
      () => ctx.service.confirmPlan(confirmRequest(ctx.plan)),
      (error) =>
        error instanceof WorkLedgerWriteError && error.persisted === false,
    );
    const afterFailure = await ctx.service.readLedger();
    assert.equal(afterFailure.runs.length, 0);
    assert.equal(afterFailure.reservations.length, 0);
    assert.equal(ctx.executor.submits.length, 0);

    const retried = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    assert.equal(retried.ok, true);
    assert.equal(retried.value.confirmation.created, true);
    assert.equal(retried.value.send.ok, true);
    assert.equal(retried.value.send.outcome, "accepted");
    assert.equal(ctx.executor.submits.length, 1);
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs.length, 1);
    assert.equal(ledger.reservations.length, 1);
  });
});

test("并发重复确认与发送只触发一次执行器提交", async () => {
  await withHarness({}, async (ctx) => {
    ctx.executor.submitHandler = async (request, executor) => {
      const job = executor.acceptRemote(request);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        kind: "accepted",
        externalRunId: job.externalRunId,
        receiptId: job.receiptId,
      };
    };
    const [left, right] = await Promise.all([
      ctx.service.confirmAndSend(confirmRequest(ctx.plan)),
      ctx.service.confirmAndSend(confirmRequest(ctx.plan)),
    ]);
    assert.equal(left.ok, true);
    assert.equal(right.ok, true);
    assert.equal(
      left.value.confirmation.run.id,
      right.value.confirmation.run.id,
    );
    assert.equal(ctx.executor.submits.length, 1);
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs.length, 1);
    assert.equal(ledger.reservations.length, 1);
    assert.equal(ledger.runs[0].status, "accepted");
  });
});

test("发送意图落盘失败不调用执行器；成功后重试也只提交一次", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(
      confirmRequest(ctx.plan),
    );
    assert.equal(confirmed.ok, true);
    ctx.writer.failNext = true;
    await assert.rejects(
      () =>
        ctx.service.submitConfirmedRun(
          confirmed.value.run.id,
          ROLE,
        ),
      (error) =>
        error instanceof WorkLedgerWriteError && error.persisted === false,
    );
    assert.equal(ctx.executor.submits.length, 0);
    assert.equal(
      (await ctx.service.readLedger()).runs[0].status,
      "confirmed",
    );
    const submitted = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(submitted.ok, true);
    assert.equal(submitted.outcome, "accepted");
    assert.equal(ctx.executor.submits.length, 1);
    const duplicate = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.outcome, "already-started");
    assert.equal(ctx.executor.submits.length, 1);
  });
});

test("发送意图已落盘但写入调用报错时继续一次提交，不把运行卡在发送中", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(
      confirmRequest(ctx.plan),
    );
    ctx.writer.throwAfterNextWrite = true;
    const sent = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(sent.ok, true);
    assert.equal(sent.outcome, "accepted");
    assert.equal(ctx.executor.submits.length, 1);
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "accepted");
    assert.equal(ledger.runs[0].externalRunId, "external-1");
    assert.equal(ledger.reservations[0].state, "held");
  });
});

test("发送前切角色、撤权或连接代次变化都会放弃并释放预留", async () => {
  await withHarness({}, async (ctx) => {
    let confirmed = await ctx.service.confirmPlan(confirmRequest(ctx.plan));
    ctx.guard.role = { ...OTHER_ROLE };
    let blocked = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "role-mismatch");
    assert.equal(blocked.run.status, "abandoned");
    assert.equal(
      (await ctx.service.readLedger()).reservations[0].state,
      "released",
    );

    ctx.guard.role = { ...ROLE };
    const nextPlan = await ctx.service.savePlan(
      defaultPlan({ revision: 2 }),
      ROLE,
    );
    confirmed = await ctx.service.confirmPlan(confirmRequest(nextPlan.value));
    ctx.guard.allowed = false;
    blocked = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(blocked.reason, "authorization-denied");
    assert.equal(blocked.run.status, "abandoned");

    ctx.guard.allowed = true;
    const thirdPlan = await ctx.service.savePlan(
      defaultPlan({ revision: 3 }),
      ROLE,
    );
    confirmed = await ctx.service.confirmPlan(confirmRequest(thirdPlan.value));
    ctx.executor.descriptor.connectionEpoch += 1;
    blocked = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(blocked.reason, "executor-incompatible");
    assert.equal(blocked.run.status, "abandoned");
    assert.equal(ctx.executor.submits.length, 0);
    const ledger = await ctx.service.readLedger();
    assert.ok(ledger.reservations.every((item) => item.state === "released"));
  });
});

test("执行器暂时不可用保留已确认运行和预留，恢复后仍可提交一次", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(confirmRequest(ctx.plan));
    assert.equal(confirmed.ok, true);
    const unavailable = ctx.createFresh({ executor: undefined });
    const blocked = await unavailable.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "executor-unavailable");
    assert.equal(blocked.run.status, "confirmed");
    let ledger = await unavailable.store.read();
    assert.equal(ledger.runs[0].status, "confirmed");
    assert.equal(ledger.reservations[0].state, "held");
    assert.equal(ctx.executor.submits.length, 0);

    const sent = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(sent.ok, true);
    assert.equal(sent.outcome, "accepted");
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "accepted");
    assert.equal(ctx.executor.submits.length, 1);
  });
});

test("发送意图落盘后执行器失效按调用前证据释放，绝不外发", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(confirmRequest(ctx.plan));
    let invalidated = false;
    ctx.writer.beforeWrite = (_file, data) => {
      if (!invalidated && data.includes('"status": "sending"')) {
        invalidated = true;
        ctx.executor.descriptor.connectionId = "conn-2";
      }
    };
    const blocked = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "executor-incompatible");
    assert.equal(blocked.run.status, "abandoned");
    assert.equal(blocked.run.notSentProof, "before-dispatch");
    assert.equal(ctx.executor.submits.length, 0);
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "released");
  });
});

test("发送意图落盘后执行器暂时不可用会回到已确认，恢复后沿用同一运行", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(confirmRequest(ctx.plan));
    const describe = ctx.executor.describe.bind(ctx.executor);
    let unavailable = false;
    let triggered = false;
    ctx.writer.beforeWrite = (_file, data) => {
      if (!triggered && data.includes('"status": "sending"')) {
        triggered = true;
        unavailable = true;
        ctx.executor.describe = () => (unavailable ? undefined : describe());
      }
    };
    const paused = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(paused.ok, false);
    assert.equal(paused.reason, "executor-unavailable");
    assert.equal(paused.run.status, "confirmed");
    assert.equal(ctx.executor.submits.length, 0);
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");

    unavailable = false;
    const sent = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(sent.ok, true);
    assert.equal(sent.outcome, "accepted");
    assert.equal(ctx.executor.submits.length, 1);
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "accepted");
  });
});

test("慢提交与并发核对按运行串行，核对不会提前释放预算", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(confirmRequest(ctx.plan));
    let releaseSubmit;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise((resolve) => {
      releaseSubmit = resolve;
    });
    ctx.executor.submitHandler = async (request, executor) => {
      const job = executor.acceptRemote(request);
      markStarted();
      await gate;
      return {
        kind: "accepted",
        externalRunId: job.externalRunId,
        receiptId: job.receiptId,
      };
    };
    const submitting = ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    await started;
    const reconciling = ctx.service.reconcileRun(confirmed.value.run.id);
    await assert.rejects(
      () => ctx.service.reconcileOnStartup(),
      /仍有运行操作进行中/,
    );
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "sending");
    assert.equal(ledger.reservations[0].state, "held");

    releaseSubmit();
    const [sent, reconciled] = await Promise.all([submitting, reconciling]);
    assert.equal(sent.ok, true);
    assert.equal(sent.outcome, "accepted");
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.outcome, "accepted");
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "accepted");
    assert.equal(ledger.reservations[0].state, "held");
    assert.equal(ctx.executor.submits.length, 1);
  });
});

test("挂起的提交或查询有界返回未知，并始终保留预算", async () => {
  await withHarness({ requestTimeoutMs: 15 }, async (ctx) => {
    ctx.executor.submitHandler = async () => new Promise(() => {});
    const sent = await ctx.service.confirmAndSend(confirmRequest(ctx.plan));
    assert.equal(sent.ok, true);
    assert.equal(sent.value.send.outcome, "unknown");
    assert.equal(sent.value.send.run.status, "unknown");
    assert.equal(sent.value.send.run.reconcileRequired, true);
    assert.equal(ctx.executor.submits.length, 1);
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");
  });

  await withHarness({ requestTimeoutMs: 15 }, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    assert.equal(accepted.value.send.outcome, "accepted");
    ctx.executor.queryHandler = async () => new Promise(() => {});
    const reconciled = await ctx.service.reconcileRun(
      accepted.value.send.run.id,
    );
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.outcome, "unknown");
    assert.equal(reconciled.run.status, "unknown");
    assert.equal(reconciled.run.reconcileRequired, true);
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");
    assert.equal(ctx.executor.submits.length, 1);
  });
});

test("提交返回期间连接代次变化忽略旧响应，改由新代次查询核对", async () => {
  await withHarness({}, async (ctx) => {
    ctx.executor.descriptor.supportsCrossEpochReconciliation = true;
    const confirmed = await ctx.service.confirmPlan(confirmRequest(ctx.plan));
    ctx.executor.submitHandler = async (request, executor) => {
      const job = executor.acceptRemote(request);
      executor.descriptor.connectionEpoch += 1;
      return {
        kind: "accepted",
        externalRunId: job.externalRunId,
        receiptId: job.receiptId,
      };
    };
    const sent = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(sent.ok, true);
    assert.equal(sent.outcome, "unknown");
    assert.equal(sent.run.status, "unknown");
    assert.equal(sent.run.reconcileRequired, true);
    assert.equal(sent.run.externalRunId, undefined);

    const reconciled = await ctx.service.reconcileRun(sent.run.id);
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.outcome, "accepted");
    assert.equal(reconciled.run.status, "accepted");
    assert.equal(reconciled.run.externalRunId, "external-1");
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");
  });
});

test("发送意图写入期间切人，落盘后同步复核阻止外发", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(
      confirmRequest(ctx.plan),
    );
    let switched = false;
    ctx.writer.beforeWrite = (_file, data) => {
      if (!switched && data.includes('"status": "sending"')) {
        switched = true;
        ctx.guard.role = { ...OTHER_ROLE };
      }
    };
    const result = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "role-mismatch");
    assert.equal(result.run.status, "abandoned");
    assert.equal(ctx.executor.submits.length, 0);
    assert.equal(
      (await ctx.service.readLedger()).reservations[0].state,
      "released",
    );
  });
});

test("受理回执落盘失败后重启只查询找回，不再次提交", async () => {
  await withHarness({}, async (ctx) => {
    ctx.executor.submitHook = (request, executor) => {
      executor.acceptRemote(request);
      ctx.writer.failNext = true;
    };
    await assert.rejects(
      () => ctx.service.confirmAndSend(confirmRequest(ctx.plan)),
      (error) =>
        error instanceof WorkLedgerWriteError && error.persisted === false,
    );
    assert.equal(ctx.executor.submits.length, 1);
    const pending = await ctx.service.readLedger();
    assert.equal(pending.runs[0].status, "sending");
    assert.equal(pending.reservations[0].state, "held");

    const fresh = ctx.createFresh();
    const recovery = await fresh.service.reconcileOnStartup();
    assert.deepEqual(recovery.abandonedRunIds, []);
    assert.equal(recovery.reconciliations.length, 1);
    assert.equal(recovery.reconciliations[0].outcome, "accepted");
    const recovered = await fresh.store.read();
    assert.equal(recovered.runs[0].status, "accepted");
    assert.equal(recovered.runs[0].externalRunId, "external-1");
    assert.equal(ctx.executor.submits.length, 1);
    assert.equal(ctx.executor.queries.length, 1);
  });
});

test("提交结果未知保留预留，启动查询核对后才推进终态", async () => {
  await withHarness({}, async (ctx) => {
    ctx.executor.submitHandler = async (request, executor) => {
      executor.acceptRemote(request, { status: "running" });
      return { kind: "unknown", reason: "connection dropped" };
    };
    const result = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    assert.equal(result.ok, true);
    assert.equal(result.value.send.outcome, "unknown");
    assert.equal(result.value.send.run.status, "unknown");
    assert.equal(result.value.send.run.reconcileRequired, true);
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");
    assert.equal(ctx.executor.submits.length, 1);

    const fresh = ctx.createFresh();
    const startup = await fresh.service.reconcileOnStartup();
    assert.equal(startup.reconciliations[0].outcome, "running");
    ledger = await fresh.store.read();
    assert.equal(ledger.runs[0].status, "running");
    assert.equal(ledger.runs[0].reconcileRequired, false);
    assert.equal(ctx.executor.submits.length, 1);

    ctx.executor.queryHandler = async (request, executor) => {
      const job = executor.remote.get(request.idempotencyKey);
      return {
        kind: "found",
        receipt: {
          receiptId: "receipt-terminal-1",
          externalRunId: job.externalRunId,
          status: "succeeded",
          charge: {
            kind: "known",
            amount: { amount: 18, currency: "CNY", unit: "fen" },
          },
        },
      };
    };
    const terminal = await fresh.service.reconcileRun(ledger.runs[0].id);
    assert.equal(terminal.ok, true);
    assert.equal(terminal.outcome, "terminal");
    assert.equal(terminal.run.status, "succeeded");
    ledger = await fresh.store.read();
    assert.equal(ledger.reservations[0].state, "settled");
    assert.equal(ledger.reservations[0].actual.amount, 18);
    assert.equal(ctx.executor.submits.length, 1);
  });
});

test("查询明确未受理且无后续影响才释放；普通未找到仍保留未知", async () => {
  await withHarness({}, async (ctx) => {
    ctx.executor.submitHandler = async () => ({
      kind: "unknown",
      reason: "no response",
    });
    const result = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    assert.equal(result.value.send.outcome, "unknown");

    ctx.executor.queryHandler = async () => ({
      kind: "not-received",
      definite: true,
      noFutureEffect: false,
    });
    let reconciled = await ctx.service.reconcileRun(
      result.value.send.run.id,
    );
    assert.equal(reconciled.outcome, "unknown");
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");

    ctx.executor.queryHandler = async () => ({
      kind: "not-received",
      definite: true,
      noFutureEffect: true,
    });
    reconciled = await ctx.service.reconcileRun(
      result.value.send.run.id,
    );
    assert.equal(reconciled.outcome, "not-received");
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "abandoned");
    assert.equal(ledger.reservations[0].state, "released");
    assert.equal(ctx.executor.submits.length, 1);
  });
});

test("取消中的未知运行被查询证明未受理后释放，不因取消请求卡住预算", async () => {
  await withHarness({}, async (ctx) => {
    ctx.executor.submitHandler = async () => ({
      kind: "unknown",
      reason: "timeout",
    });
    const result = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    assert.equal(result.value.send.outcome, "unknown");
    const runId = result.value.send.run.id;
    const cancel = await ctx.service.requestCancel(runId, ROLE);
    assert.equal(cancel.ok, true);
    assert.equal(cancel.run.status, "cancelling");
    assert.equal(ctx.executor.cancels.length, 1);

    ctx.executor.queryHandler = async () => ({
      kind: "not-received",
      definite: true,
      noFutureEffect: true,
    });
    const reconciled = await ctx.service.reconcileRun(runId);
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.outcome, "not-received");
    assert.equal(reconciled.run.status, "abandoned");
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "released");
  });
});

test("启动恢复时取消中的运行即使不支持查询也会补发幂等取消", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const runId = accepted.value.send.run.id;
    const cancel = await ctx.service.requestCancel(runId, ROLE);
    assert.equal(cancel.run.status, "cancelling");
    assert.equal(ctx.executor.cancels.length, 1);

    ctx.executor.descriptor.supportsQuery = false;
    const fresh = ctx.createFresh();
    const recovery = await fresh.service.reconcileOnStartup();
    assert.equal(recovery.reconciliations.length, 1);
    assert.equal(recovery.reconciliations[0].outcome, "cancelling");
    assert.ok(ctx.executor.cancels.length >= 2);
    const ledger = await fresh.store.read();
    assert.equal(ledger.runs[0].status, "cancelling");
    assert.equal(ledger.reservations[0].state, "held");
  });
});

test("重启时确认未发送直接释放，绝不自动调用执行器", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(
      confirmRequest(ctx.plan),
    );
    assert.equal(confirmed.ok, true);
    const fresh = ctx.createFresh();
    const recovery = await fresh.service.reconcileOnStartup();
    assert.deepEqual(recovery.abandonedRunIds, [confirmed.value.run.id]);
    assert.deepEqual(recovery.reconciliations, []);
    const ledger = await fresh.store.read();
    assert.equal(ledger.runs[0].status, "abandoned");
    assert.equal(ledger.runs[0].notSentReason, "restart-before-send");
    assert.equal(ledger.reservations[0].state, "released");
    assert.equal(ctx.executor.submits.length, 0);
  });
});

test("取消只进入取消中，收到终态回执后才显示已取消并释放预算", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const run = accepted.value.send.run;
    const cancel = await ctx.service.requestCancel(run.id, ROLE);
    assert.equal(cancel.ok, true);
    assert.equal(cancel.action, "requested");
    assert.equal(cancel.run.status, "cancelling");
    assert.equal(ctx.executor.cancels.length, 1);
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");

    const terminal = await ctx.service.receiveReceipt({
      receiptId: "receipt-cancelled-1",
      runId: run.id,
      idempotencyKey: run.idempotencyKey,
      executorId: run.executorId,
      connectionId: run.connectionId,
      connectionEpoch: run.sendConnectionEpoch,
      source: "push",
      externalRunId: run.externalRunId,
      status: "cancelled",
      charge: { kind: "none" },
      receivedAt: NOW,
    });
    assert.equal(terminal.ok, true);
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "cancelled");
    assert.equal(ledger.reservations[0].state, "released");
    const lateSuccess = await ctx.service.receiveReceipt({
      receiptId: "receipt-late-success",
      runId: run.id,
      idempotencyKey: run.idempotencyKey,
      executorId: run.executorId,
      connectionId: run.connectionId,
      connectionEpoch: run.sendConnectionEpoch,
      source: "push",
      externalRunId: run.externalRunId,
      status: "succeeded",
      charge: {
        kind: "known",
        amount: { amount: 10, currency: "CNY", unit: "fen" },
      },
      receivedAt: NOW,
    });
    assert.equal(lateSuccess.ok, false);
    assert.equal(lateSuccess.reason, "receipt-conflict");
    assert.equal((await ctx.service.readLedger()).runs[0].status, "cancelled");
  });
});

test("取消能力缺失时不改账本，其他角色不能取消已发出的工作", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const runId = accepted.value.send.run.id;
    ctx.guard.role = { ...OTHER_ROLE };
    const foreign = await ctx.service.requestCancel(runId, OTHER_ROLE);
    assert.equal(foreign.ok, false);
    assert.equal(foreign.reason, "role-mismatch");

    ctx.guard.role = { ...ROLE };
    ctx.executor.descriptor.supportsCancel = false;
    const unavailable = await ctx.service.requestCancel(runId, ROLE);
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.reason, "cancel-unavailable");
    assert.equal(ctx.executor.cancels.length, 0);
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "accepted");
    assert.equal(ledger.reservations[0].state, "held");
  });
});

test("缺幂等、缺硬预算能力或预算不足都不能确认执行", async () => {
  for (const descriptor of [
    { supportsIdempotency: false },
    { supportsHardBudget: false },
  ]) {
    await withHarness({ descriptor, seed: false }, async (ctx) => {
      ctx.guard.role = { ...ROLE };
      const budget = await ctx.service.createBudget({
        id: "budget-1",
        ownerKey: "owner",
        cap: CAP,
      }, ROLE);
      assert.equal(budget.ok, true);
      const plan = await ctx.service.savePlan(defaultPlan(), ROLE);
      assert.equal(plan.ok, true);
      const result = await ctx.service.confirmPlan(confirmRequest(plan.value));
      assert.equal(result.ok, false);
      assert.equal(result.reason, "executor-incompatible");
      const ledger = await ctx.service.readLedger();
      assert.equal(ledger.runs.length, 0);
      assert.equal(ledger.reservations.length, 0);
      assert.equal(ctx.executor.submits.length, 0);
    });
  }

  await withHarness({}, async (ctx) => {
    const first = await ctx.service.confirmPlan(confirmRequest(ctx.plan));
    assert.equal(first.ok, true);
    const task = await ctx.service.createTask(
      { id: "task-2", title: "第二个任务" },
      ROLE,
    );
    assert.equal(task.ok, true);
    const secondPlan = await ctx.service.savePlan(
      defaultPlan({
        planId: "plan-2",
        taskId: "task-2",
        budget: {
          kind: "hard",
          budgetId: "budget-1",
          maxCost: { amount: 80, currency: "CNY", unit: "fen" },
        },
      }),
      ROLE,
    );
    assert.equal(secondPlan.ok, true);
    const blocked = await ctx.service.confirmPlan(
      confirmRequest(secondPlan.value),
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "budget-exceeded");
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs.length, 1);
    assert.equal(ledger.reservations.length, 1);
  });
});

test("授权回执必须精确匹配，错误或迟到回执不改写状态", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const run = accepted.value.send.run;
    const wrong = await ctx.service.receiveReceipt({
      receiptId: "wrong-receipt",
      runId: run.id,
      idempotencyKey: "not-the-key",
      executorId: run.executorId,
      connectionId: run.connectionId,
      connectionEpoch: run.sendConnectionEpoch,
      source: "push",
      externalRunId: run.externalRunId,
      status: "succeeded",
      charge: { kind: "none" },
      receivedAt: NOW,
    });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.reason, "receipt-mismatch");
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "accepted");
    assert.equal(ledger.reservations[0].state, "held");
    assert.equal(ledger.receipts.length, 1);
    const persisted = JSON.parse(await readFile(ctx.file, "utf8"));
    assert.equal(persisted.ledger.runs.length, 1);
  });
});

test("其他角色不能查看、提交或放弃不属于自己的运行", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(
      confirmRequest(ctx.plan),
    );
    const runId = confirmed.value.run.id;
    const foreignSubmit = await ctx.service.submitConfirmedRun(
      runId,
      OTHER_ROLE,
    );
    assert.equal(foreignSubmit.ok, false);
    assert.equal(foreignSubmit.reason, "role-mismatch");
    assert.equal("run" in foreignSubmit, false);
    assert.equal(ctx.executor.submits.length, 0);
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "confirmed");
    assert.equal(ledger.reservations[0].state, "held");

    ctx.guard.role = { ...OTHER_ROLE };
    const foreignCancel = await ctx.service.requestCancel(
      runId,
      OTHER_ROLE,
    );
    assert.equal(foreignCancel.ok, false);
    assert.equal(foreignCancel.reason, "role-mismatch");
    assert.equal("run" in foreignCancel, false);
    const denied = await ctx.service.readProjection(ROLE);
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "role-mismatch");
    const otherProjection = await ctx.service.readProjection(OTHER_ROLE);
    assert.equal(otherProjection.ok, true);
    assert.deepEqual(otherProjection.value.runs, []);

    ctx.guard.role = { ...ROLE };
    const ownProjection = await ctx.service.readProjection(ROLE);
    assert.equal(ownProjection.ok, true);
    assert.equal(ownProjection.value.runs.length, 1);
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "confirmed");
    assert.equal(ledger.reservations[0].state, "held");
  });
});

test("首次读取账本期间切换数字人后，旧快照不返回记录", async () => {
  await withHarness({}, async (ctx) => {
    const confirmation = await ctx.service.confirmPlan(confirmRequest(ctx.plan));
    assert.equal(confirmation.ok, true);
    let releaseRead;
    const gate = new Promise((resolve) => { releaseRead = resolve; });
    const store = new TaskLedgerStore(ctx.file, undefined, {
      readText: async (file) => {
        await gate;
        return readFile(file, "utf8");
      },
    });
    const history = new WorkExecutionService({ store, guard: ctx.guard });

    const pending = history.readProjection(ROLE);
    ctx.guard.role = { ...OTHER_ROLE };
    releaseRead();

    assert.deepEqual(await pending, {
      ok: false,
      reason: "role-mismatch",
      message: "当前角色实例或设定已切换",
    });
    const other = await history.readProjection(OTHER_ROLE);
    assert.equal(other.ok, true);
    assert.deepEqual(other.value.runs, []);
    assert.equal(other.value.globalActiveRuns, 1);
  });
});

test("提交超时后底层请求未结束时，未受理查询不能释放预算", async () => {
  await withHarness({ requestTimeoutMs: 15 }, async (ctx) => {
    let releaseSubmit;
    const gate = new Promise((resolve) => {
      releaseSubmit = resolve;
    });
    ctx.executor.submitHandler = async (request, executor) => {
      executor.acceptRemote(request);
      await gate;
      return {
        kind: "accepted",
        externalRunId: "external-1",
        receiptId: "receipt-accepted-late",
      };
    };
    const sent = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    assert.equal(sent.ok, true);
    assert.equal(sent.value.send.outcome, "unknown");
    const runId = sent.value.send.run.id;

    ctx.executor.queryHandler = async () => ({
      kind: "not-received",
      definite: true,
      noFutureEffect: true,
    });
    const reconciled = await ctx.service.reconcileRun(runId);
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.outcome, "unknown");
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "unknown");
    assert.equal(ledger.runs[0].reconcileRequired, true);
    assert.equal(ledger.reservations[0].state, "held");
    await assert.rejects(
      () => ctx.service.reconcileOnStartup(),
      /仍有运行操作进行中/,
    );

    releaseSubmit();
    await new Promise((resolve) => setTimeout(resolve, 5));
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "unknown");
    assert.equal(ledger.reservations[0].state, "held");

    ctx.executor.queryHandler = undefined;
    const verified = await ctx.service.reconcileRun(runId);
    assert.equal(verified.ok, true);
    assert.equal(verified.outcome, "accepted");
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "accepted");
    assert.equal(ledger.reservations[0].state, "held");
  });
});

test("执行器原始错误不会落入账本，未知写入失败时不返回陈旧状态", async () => {
  await withHarness({}, async (ctx) => {
    const secret = "https://executor.invalid/token=secret-value " + "x".repeat(300);
    ctx.executor.submitHandler = async (request, executor) => {
      executor.acceptRemote(request);
      return { kind: "unknown", reason: `${secret}\nsecond line` };
    };
    const sent = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    assert.equal(sent.ok, true);
    assert.equal(sent.value.send.outcome, "unknown");
    assert.equal(sent.value.send.reason.includes("secret-value"), false);
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "unknown");
    assert.equal(ledger.runs[0].reconcileRequired, true);
    assert.equal(ledger.runs[0].lastProblem.includes("secret-value"), false);
    assert.equal([...ledger.runs[0].lastProblem].length <= 256, true);
    assert.equal(ledger.reservations[0].state, "held");

    ctx.executor.queryHandler = async () => ({
      kind: "unknown",
      reason: `${secret}\nthird line`,
    });
    const queried = await ctx.service.reconcileRun(
      sent.value.send.run.id,
    );
    assert.equal(queried.outcome, "unknown");
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].lastProblem.includes("secret-value"), false);
  });

  await withHarness({}, async (ctx) => {
    const secret = "token=retry-secret";
    ctx.executor.submitHook = () => {
      ctx.writer.failNext = true;
    };
    ctx.executor.submitHandler = async () => ({
      kind: "unknown",
      reason: secret,
    });
    const sent = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    assert.equal(sent.value.send.outcome, "unknown");
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "unknown");
    assert.equal(ledger.runs[0].reconcileRequired, true);
    assert.equal(ledger.runs[0].lastProblem.includes(secret), false);
  });

  await withHarness({}, async (ctx) => {
    ctx.executor.submitHook = () => {
      ctx.writer.failNextWrites = 2;
    };
    ctx.executor.submitHandler = async () => ({
      kind: "unknown",
      reason: "connection lost",
    });
    await assert.rejects(
      () => ctx.service.confirmAndSend(confirmRequest(ctx.plan)),
      (error) =>
        error instanceof WorkLedgerWriteError && error.persisted === false,
    );
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "sending");
    assert.equal(ledger.reservations[0].state, "held");
  });
});

test("取消调用返回其他终态回执时返回 terminal，而非 requested", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const run = accepted.value.send.run;
    ctx.executor.cancelHandler = async (request) => ({
      kind: "terminal",
      receipt: {
        receiptId: "receipt-cancel-observed-success",
        externalRunId: request.externalRunId,
        status: "succeeded",
        charge: {
          kind: "known",
          amount: { amount: 18, currency: "CNY", unit: "fen" },
        },
      },
    });
    const cancel = await ctx.service.requestCancel(run.id, ROLE);
    assert.equal(cancel.ok, true);
    assert.equal(cancel.action, "terminal");
    assert.equal(cancel.run.status, "succeeded");
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "settled");
    assert.equal(ledger.reservations[0].actual.amount, 18);
  });
});

test("新连接代次默认不能核对旧运行，显式声明能力后才可查询", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(
      confirmRequest(ctx.plan),
    );
    ctx.executor.submitHandler = async (request, executor) => {
      const job = executor.acceptRemote(request);
      executor.descriptor.connectionEpoch += 1;
      return {
        kind: "accepted",
        externalRunId: job.externalRunId,
        receiptId: job.receiptId,
      };
    };
    const sent = await ctx.service.submitConfirmedRun(
      confirmed.value.run.id,
      ROLE,
    );
    assert.equal(sent.outcome, "unknown");
    const blocked = await ctx.service.reconcileRun(sent.run.id);
    assert.equal(blocked.outcome, "unknown");
    assert.equal(ctx.executor.queries.length, 0);
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");

    ctx.executor.descriptor.supportsCrossEpochReconciliation = true;
    const verified = await ctx.service.reconcileRun(sent.run.id);
    assert.equal(verified.ok, true);
    assert.equal(verified.outcome, "accepted");
    assert.equal(ctx.executor.queries.length, 1);
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "accepted");
  });
});

test("终态未知费用可由所属角色幂等补核对，其他角色不能读写", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const run = accepted.value.send.run;
    const terminal = await ctx.service.receiveReceipt({
      receiptId: "receipt-terminal-unknown-charge",
      runId: run.id,
      idempotencyKey: run.idempotencyKey,
      executorId: run.executorId,
      connectionId: run.connectionId,
      connectionEpoch: run.sendConnectionEpoch,
      source: "push",
      externalRunId: run.externalRunId,
      status: "succeeded",
      receivedAt: NOW + 1_000,
    });
    assert.equal(terminal.ok, true);
    let ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");
    assert.equal(ledger.reservations[0].chargeUnresolved, true);

    const request = {
      runId: run.id,
      receiptId: "charge-adjustment-1",
      charge: {
        kind: "known",
        amount: { amount: 12, currency: "CNY", unit: "fen" },
      },
    };
    const wrongCurrent = await ctx.service.reconcileCharge(
      request,
      OTHER_ROLE,
    );
    assert.equal(wrongCurrent.ok, false);
    assert.equal(wrongCurrent.reason, "role-mismatch");
    ctx.guard.role = { ...OTHER_ROLE };
    const foreignOwner = await ctx.service.reconcileCharge(
      request,
      OTHER_ROLE,
    );
    assert.equal(foreignOwner.ok, false);
    assert.equal(foreignOwner.reason, "role-mismatch");
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.reservations[0].state, "held");

    ctx.guard.role = { ...ROLE };
    const reconciled = await ctx.service.reconcileCharge(request, ROLE);
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.value.reservation.state, "settled");
    assert.equal(reconciled.value.reservation.actual.amount, 12);
    const repeated = await ctx.service.reconcileCharge(request, ROLE);
    assert.equal(repeated.ok, true);
    assert.equal(repeated.value.adjustment.id, "charge-adjustment-1");
    const conflict = await ctx.service.reconcileCharge(
      { ...request, receiptId: "charge-adjustment-2", charge: { kind: "none" } },
      ROLE,
    );
    assert.equal(conflict.ok, false);
    ledger = await ctx.service.readLedger();
    assert.equal(ledger.chargeAdjustments.length, 1);
    assert.equal(ledger.reservations[0].state, "settled");
    assert.equal(ledger.reservations[0].actual.amount, 12);
  });
});

test("进程重启后相同角色代次但 Nonce 变化，旧方案和请求全部失效", async () => {
  await withHarness({}, async (ctx) => {
    const confirmed = await ctx.service.confirmPlan(
      confirmRequest(ctx.plan),
    );
    const runId = confirmed.value.run.id;
    ctx.guard.role = { ...ROLE, runtimeNonce: "runtime-restarted" };
    const fresh = ctx.createFresh({ guard: ctx.guard });

    const staleConfirm = await fresh.service.confirmPlan(
      confirmRequest(ctx.plan),
    );
    assert.equal(staleConfirm.ok, false);
    assert.equal(staleConfirm.reason, "role-mismatch");
    const staleProjection = await fresh.service.readProjection(ROLE);
    assert.equal(staleProjection.ok, false);
    assert.equal(staleProjection.reason, "role-mismatch");
    const staleCancel = await fresh.service.requestCancel(runId, ROLE);
    assert.equal(staleCancel.ok, false);
    assert.equal(staleCancel.reason, "role-mismatch");

    const staleSubmit = await fresh.service.submitConfirmedRun(runId, ROLE);
    assert.equal(staleSubmit.ok, false);
    assert.equal(staleSubmit.reason, "role-mismatch");
    assert.equal(ctx.executor.submits.length, 0);
    const ledger = await fresh.store.read();
    assert.equal(ledger.runs[0].status, "abandoned");
    assert.equal(ledger.reservations[0].state, "released");
  });
});

test("执行器晚就绪后可重新核对全部待处理运行，不重复提交", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const runId = accepted.value.send.run.id;
    const describe = ctx.executor.describe.bind(ctx.executor);
    const fresh = ctx.createFresh();
    ctx.executor.describe = () => undefined;
    const startup = await fresh.service.reconcileOnStartup();
    assert.equal(startup.reconciliations[0].outcome, "unknown");
    let ledger = await fresh.store.read();
    assert.equal(ledger.runs[0].status, "unknown");
    assert.equal(ledger.reservations[0].state, "held");

    ctx.executor.describe = describe;
    const results = await fresh.service.reconcilePending();
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true);
    assert.equal(results[0].outcome, "accepted");
    ledger = await fresh.store.read();
    assert.equal(ledger.runs[0].id, runId);
    assert.equal(ledger.runs[0].status, "accepted");
    assert.equal(ctx.executor.submits.length, 1);
    assert.equal(ctx.executor.queries.length, 1);
  });
});

test("重启后同角色新 Nonce 可核对旧终态费用，旧 Nonce 请求仍被拒绝", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const run = accepted.value.send.run;
    const terminal = await ctx.service.receiveReceipt({
      receiptId: "receipt-terminal-charge-restart",
      runId: run.id,
      idempotencyKey: run.idempotencyKey,
      executorId: run.executorId,
      connectionId: run.connectionId,
      connectionEpoch: run.sendConnectionEpoch,
      source: "push",
      externalRunId: run.externalRunId,
      status: "succeeded",
      receivedAt: NOW + 1_000,
    });
    assert.equal(terminal.ok, true);
    const restartedRole = {
      ...ROLE,
      runtimeNonce: "runtime-restarted",
    };
    ctx.guard.role = restartedRole;
    const fresh = ctx.createFresh({ guard: ctx.guard });
    const request = {
      runId: run.id,
      receiptId: "charge-adjustment-after-restart",
      charge: {
        kind: "known",
        amount: { amount: 9, currency: "CNY", unit: "fen" },
      },
    };
    const stale = await fresh.service.reconcileCharge(request, ROLE);
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "role-mismatch");
    const projection = await fresh.service.readProjection(restartedRole);
    assert.equal(projection.ok, true);
    assert.equal(projection.value.runs[0].id, run.id);
    const reconciled = await fresh.service.reconcileCharge(
      request,
      restartedRole,
    );
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.value.reservation.state, "settled");
    assert.equal(reconciled.value.reservation.actual.amount, 9);
    const ledger = await fresh.store.read();
    assert.equal(ledger.reservations[0].state, "settled");
    assert.equal(ledger.chargeAdjustments.length, 1);
  });
});

test("取消未知已落盘但写入确认丢失时，不把持久化成功误报为失败", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    ctx.executor.onCancel = () => {
      ctx.writer.throwAfterNextWrite = true;
    };
    ctx.executor.cancelHandler = async () => ({
      kind: "unknown",
      reason: "cancel timeout",
    });
    const cancelled = await ctx.service.requestCancel(
      accepted.value.send.run.id,
      ROLE,
    );
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.action, "requested");
    assert.equal(cancelled.run.status, "cancelling");
    assert.equal(cancelled.run.reconcileRequired, true);
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "cancelling");
    assert.equal(ledger.runs[0].reconcileRequired, true);
    assert.equal(ledger.reservations[0].state, "held");
  });
});

test("取消中的运行核对失败仍返回 cancelling，不误报为 unknown", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const runId = accepted.value.send.run.id;
    const cancel = await ctx.service.requestCancel(runId, ROLE);
    assert.equal(cancel.run.status, "cancelling");
    ctx.executor.queryHandler = async () => ({
      kind: "unknown",
      reason: "query timeout",
    });
    const reconciled = await ctx.service.reconcileRun(runId);
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.outcome, "cancelling");
    assert.equal(reconciled.run.status, "cancelling");
    assert.equal(reconciled.run.reconcileRequired, true);
    const ledger = await ctx.service.readLedger();
    assert.equal(ledger.runs[0].status, "cancelling");
    assert.equal(ledger.reservations[0].state, "held");
  });
});

test("同角色新进程快照可请求取消旧运行，但旧快照请求仍被拒绝", async () => {
  await withHarness({}, async (ctx) => {
    const accepted = await ctx.service.confirmAndSend(
      confirmRequest(ctx.plan),
    );
    const runId = accepted.value.send.run.id;
    const restartedRole = {
      ...ROLE,
      runtimeNonce: "runtime-restarted",
    };
    ctx.guard.role = restartedRole;
    const fresh = ctx.createFresh({ guard: ctx.guard });
    const stale = await fresh.service.requestCancel(runId, ROLE);
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "role-mismatch");
    const current = await fresh.service.requestCancel(runId, restartedRole);
    assert.equal(current.ok, true);
    assert.equal(current.action, "requested");
    assert.equal(current.run.status, "cancelling");
    assert.equal(ctx.executor.cancels.length, 1);
  });
});
