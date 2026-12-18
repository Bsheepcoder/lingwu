/**
 * 工作委托账本的纯领域模型。
 *
 * 这里只定义不可变计划、运行、预算预留和回执校验规则，不读写文件、不访问系统时钟，
 * 也不调用执行器；主进程负责原子持久化和真实 I/O。
 */

export const WORK_LEDGER_FORMAT = "lingwu-work-ledger";
export const WORK_LEDGER_VERSION = 1;
export const WORK_LEDGER_SCHEMA = 1;
export const WORK_PLAN_DIGEST_VERSION = 1;

const MAX_ID_CHARS = 128;
const MAX_TEXT_CHARS = 4000;
const MAX_TITLE_CHARS = 160;
const MAX_DESCRIPTION_CHARS = 256;
const MAX_PARAMETER_CHARS = 65_536;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY_PATTERN = /^[A-Z]{3,12}$/;
const HEX_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const INVALID_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export type WorkJson =
  | null
  | boolean
  | number
  | string
  | WorkJson[]
  | { [key: string]: WorkJson };

export type WorkJsonObject = { [key: string]: WorkJson };

export interface WorkRoleStamp {
  roleId: string;
  activationEpoch: number;
  profileRevision: number;
  runtimeNonce?: string;
}

export interface WorkMoney {
  /** 非负安全整数；由调用方明确币种和最小计价单位。 */
  amount: number;
  currency: string;
  unit: string;
}

export interface WorkBudgetAccount {
  id: string;
  ownerKey: string;
  ownerRoleId: string;
  executorId: string;
  connectionId: string;
  cap: WorkMoney;
}

export interface WorkTask {
  id: string;
  ownerRoleId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkPlanTarget {
  executorId: string;
  connectionId: string;
  connectionEpoch: number;
}

export type WorkPlanBudget =
  | { kind: "unbounded" }
  | { kind: "hard"; budgetId: string; maxCost: WorkMoney };

export type WorkPlanStatus =
  | "awaiting-confirmation"
  | "confirmed"
  | "rejected"
  | "expired"
  | "superseded";

export interface TaskPlan {
  id: string;
  revision: number;
  taskId: string;
  ownerRoleId: string;
  preparedFrom: WorkRoleStamp;
  target: WorkPlanTarget;
  objective: string;
  parameters: WorkJsonObject;
  dataScopes: string[];
  allowedOperations: string[];
  budget: WorkPlanBudget;
  deadlineAt?: number;
  digest: string;
  status: WorkPlanStatus;
  createdAt: number;
  updatedAt: number;
}

export type WorkPlanDraft = Omit<
  TaskPlan,
  "digest" | "status" | "createdAt" | "updatedAt"
>;

export type WorkRunStatus =
  | "confirmed"
  | "sending"
  | "accepted"
  | "running"
  | "cancelling"
  | "unknown"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "abandoned";

export type WorkTerminalRunStatus = "succeeded" | "failed" | "cancelled";

export const WORK_TERMINAL_RUN_STATUSES: readonly WorkTerminalRunStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
];

export function isTerminalWorkRunStatus(
  status: WorkRunStatus,
): status is WorkTerminalRunStatus {
  return (
    status === "succeeded" || status === "failed" || status === "cancelled"
  );
}

export function isFinishedWorkRunStatus(status: WorkRunStatus): boolean {
  return isTerminalWorkRunStatus(status) || status === "abandoned";
}

export interface WorkRun {
  id: string;
  taskId: string;
  planId: string;
  planRevision: number;
  planDigest: string;
  ownerRoleId: string;
  confirmedBy: WorkRoleStamp;
  executorId: string;
  connectionId: string;
  sendConnectionEpoch?: number;
  idempotencyKey: string;
  status: WorkRunStatus;
  reconcileRequired: boolean;
  confirmedAt: number;
  updatedAt: number;
  submitStartedAt?: number;
  externalRunId?: string;
  cancelRequestedAt?: number;
  terminalAt?: number;
  notSentReason?: string;
  notSentProof?: "before-dispatch" | "executor-confirmed";
  lastProblem?: string;
  resultRef?: string;
  lastReceiptId?: string;
  reservationId?: string;
}

export type WorkReservationState = "held" | "settled" | "released" | "disputed";

export interface WorkReservation {
  id: string;
  budgetId: string;
  runId: string;
  executorId: string;
  connectionId: string;
  reserved: WorkMoney;
  state: WorkReservationState;
  actual?: WorkMoney;
  chargeUnresolved?: boolean;
  disputeReason?: string;
  createdAt: number;
  updatedAt: number;
  receiptId?: string;
}

export interface WorkPlanConfirmation {
  planId: string;
  revision: number;
  planDigest: string;
  runId: string;
  confirmedBy: WorkRoleStamp;
  confirmedAt: number;
}

export type WorkReceiptStatus =
  | "accepted"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type WorkReceiptSource = "submit" | "push" | "query" | "cancel";

export type WorkChargeEvidence =
  | { kind: "none" }
  | { kind: "known"; amount: WorkMoney }
  | { kind: "unknown" };

export interface WorkReceiptInput {
  receiptId: string;
  runId: string;
  idempotencyKey: string;
  executorId: string;
  connectionId: string;
  connectionEpoch: number;
  source: WorkReceiptSource;
  externalRunId?: string;
  status: WorkReceiptStatus;
  charge?: WorkChargeEvidence;
  resultRef?: string;
  receivedAt: number;
}

export interface WorkReceiptRecord {
  receiptId: string;
  runId: string;
  idempotencyKey: string;
  executorId: string;
  connectionId: string;
  connectionEpoch: number;
  source: WorkReceiptSource;
  externalRunId?: string;
  status: WorkReceiptStatus;
  charge?: WorkChargeEvidence;
  resultRef?: string;
  receivedAt: number;
}

export interface WorkChargeAdjustment {
  id: string;
  runId: string;
  charge: WorkChargeEvidence;
  at: number;
}

export interface WorkLedgerDocument {
  schema: typeof WORK_LEDGER_SCHEMA;
  revision: number;
  tasks: WorkTask[];
  budgets: WorkBudgetAccount[];
  plans: TaskPlan[];
  confirmations: WorkPlanConfirmation[];
  runs: WorkRun[];
  reservations: WorkReservation[];
  receipts: WorkReceiptRecord[];
  chargeAdjustments: WorkChargeAdjustment[];
}

export type WorkProblem =
  | "invalid-input"
  | "duplicate-id"
  | "task-not-found"
  | "plan-not-found"
  | "plan-revision-conflict"
  | "plan-unavailable"
  | "plan-expired"
  | "budget-not-found"
  | "budget-mismatch"
  | "budget-exceeded"
  | "budget-disputed"
  | "role-mismatch"
  | "digest-mismatch"
  | "confirmation-conflict"
  | "run-not-found"
  | "run-not-confirmed"
  | "run-not-sent"
  | "run-terminal"
  | "transition-invalid"
  | "receipt-mismatch"
  | "receipt-conflict"
  | "receipt-invalid";

export type WorkResult<Value> =
  | {
      ok: true;
      doc: WorkLedgerDocument;
      value: Value;
      changed: boolean;
    }
  | {
      ok: false;
      reason: WorkProblem;
      message: string;
      doc: WorkLedgerDocument;
    };

export interface WorkBudgetAvailability {
  cap: WorkMoney;
  held: number;
  settled: number;
  consumed: number;
  available: number;
  disputed: boolean;
}

export interface WorkRoleProjection {
  roleId: string;
  tasks: WorkTask[];
  plans: TaskPlan[];
  runs: WorkRun[];
  reservations: WorkReservation[];
  globalActiveRuns: number;
}

export function createWorkLedger(): WorkLedgerDocument {
  return {
    schema: WORK_LEDGER_SCHEMA,
    revision: 0,
    tasks: [],
    budgets: [],
    plans: [],
    confirmations: [],
    runs: [],
    reservations: [],
    receipts: [],
    chargeAdjustments: [],
  };
}

export function cloneWorkLedger(
  doc: WorkLedgerDocument,
): WorkLedgerDocument {
  return JSON.parse(JSON.stringify(doc)) as WorkLedgerDocument;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isSafeNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

export function isValidWorkId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_ID_CHARS &&
    ID_PATTERN.test(value)
  );
}

export function normalizeWorkText(
  value: unknown,
  maxChars: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  if (INVALID_CONTROL.test(value)) return undefined;
  const normalized = value.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return undefined;
  if ([...normalized].length > maxChars) return undefined;
  return normalized;
}

export function normalizeWorkTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (INVALID_CONTROL.test(value) || /[\r\n\t]/.test(value)) return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized || [...normalized].length > MAX_TITLE_CHARS) return undefined;
  return normalized;
}

export function normalizeWorkDescription(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  if (INVALID_CONTROL.test(value) || /[\r\n]/.test(value)) return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized || [...normalized].length > MAX_DESCRIPTION_CHARS) {
    return undefined;
  }
  return normalized;
}

export function normalizeWorkMoney(value: unknown): WorkMoney | undefined {
  if (!isRecord(value)) return undefined;
  if (!isSafeNonNegativeInteger(value.amount)) return undefined;
  if (typeof value.currency !== "string") return undefined;
  const currency = value.currency.trim().toUpperCase();
  if (!CURRENCY_PATTERN.test(currency)) return undefined;
  const unit =
    typeof value.unit === "string" ? value.unit.trim().toLowerCase() : "";
  if (!unit || [...unit].length > 64 || INVALID_CONTROL.test(unit)) {
    return undefined;
  }
  return { amount: value.amount, currency, unit };
}

export function workMoneyEquals(
  left: WorkMoney,
  right: WorkMoney,
): boolean {
  return (
    left.amount === right.amount &&
    left.currency === right.currency &&
    left.unit === right.unit
  );
}

export function normalizeWorkRoleStamp(
  value: unknown,
): WorkRoleStamp | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.roleId)) return undefined;
  if (!isSafeNonNegativeInteger(value.activationEpoch)) return undefined;
  if (!isSafeNonNegativeInteger(value.profileRevision)) return undefined;
  if (
    value.runtimeNonce !== undefined &&
    !isValidWorkId(value.runtimeNonce)
  ) {
    return undefined;
  }
  return {
    roleId: value.roleId,
    activationEpoch: value.activationEpoch,
    profileRevision: value.profileRevision,
    ...(value.runtimeNonce !== undefined
      ? { runtimeNonce: value.runtimeNonce }
      : {}),
  };
}

export function workRoleStampEquals(
  left: WorkRoleStamp | undefined,
  right: WorkRoleStamp | undefined,
): boolean {
  return Boolean(
    left &&
      right &&
      left.roleId === right.roleId &&
      left.activationEpoch === right.activationEpoch &&
      left.profileRevision === right.profileRevision &&
      (left.runtimeNonce ?? undefined) === (right.runtimeNonce ?? undefined),
  );
}

export function normalizeWorkStringSet(
  value: unknown,
  maxItems: number,
): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const items: string[] = [];
  for (const raw of value) {
    if (
      typeof raw !== "string" ||
      !raw.trim() ||
      raw.trim().length > 128 ||
      INVALID_CONTROL.test(raw)
    ) {
      return undefined;
    }
    const item = raw.trim();
    if (!items.includes(item)) items.push(item);
  }
  return items.sort();
}

function utf8Bytes(value: string): number[] {
  const bytes: number[] = [];
  for (const char of value) {
    const codePoint = char.codePointAt(0)!;
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return bytes;
}

const SHA256_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256Hex(value: string): string {
  const bytes = utf8Bytes(value);
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const high = Math.floor(bitLength / 0x1_0000_0000);
  const low = bitLength >>> 0;
  bytes.push(
    (high >>> 24) & 0xff,
    (high >>> 16) & 0xff,
    (high >>> 8) & 0xff,
    high & 0xff,
    (low >>> 24) & 0xff,
    (low >>> 16) & 0xff,
    (low >>> 8) & 0xff,
    low & 0xff,
  );

  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const words = new Array<number>(64);

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      const base = offset + index * 4;
      words[index] =
        ((bytes[base]! << 24) |
          (bytes[base + 1]! << 16) |
          (bytes[base + 2]! << 8) |
          bytes[base + 3]!) >>>
        0;
    }
    for (let index = 16; index < 64; index += 1) {
      const previous = words[index - 15]!;
      const earlier = words[index - 2]!;
      const sigma0 =
        rotateRight(previous, 7) ^
        rotateRight(previous, 18) ^
        (previous >>> 3);
      const sigma1 =
        rotateRight(earlier, 17) ^
        rotateRight(earlier, 19) ^
        (earlier >>> 10);
      words[index] =
        (words[index - 16]! + sigma0 + words[index - 7]! + sigma1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = hash as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let index = 0; index < 64; index += 1) {
      const sum1 =
        rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 =
        (h + sum1 + choice + SHA256_CONSTANTS[index]! + words[index]!) >>> 0;
      const sum0 =
        rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0]! + a) >>> 0;
    hash[1] = (hash[1]! + b) >>> 0;
    hash[2] = (hash[2]! + c) >>> 0;
    hash[3] = (hash[3]! + d) >>> 0;
    hash[4] = (hash[4]! + e) >>> 0;
    hash[5] = (hash[5]! + f) >>> 0;
    hash[6] = (hash[6]! + g) >>> 0;
    hash[7] = (hash[7]! + h) >>> 0;
  }

  return hash.map((part) => part.toString(16).padStart(8, "0")).join("");
}

function serializeCanonical(value: unknown, depth: number): string {
  if (depth > 32) throw new Error("参数嵌套过深");
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("参数包含非有限数字");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value) || value[index] === undefined) {
        throw new Error("参数包含稀疏数组或 undefined");
      }
      items.push(serializeCanonical(value[index], depth + 1));
    }
    return `[${items.join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => {
        const item = value[key];
        if (item === undefined) throw new Error("参数包含 undefined");
        return `${JSON.stringify(key)}:${serializeCanonical(item, depth + 1)}`;
      })
      .join(",")}}`;
  }
  throw new Error("参数包含不支持的 JSON 类型");
}

export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, 0);
}

export function normalizeWorkParameters(
  value: unknown,
): WorkJsonObject | undefined {
  if (!isRecord(value)) return undefined;
  try {
    const serialized = canonicalJson(value);
    if (serialized.length > MAX_PARAMETER_CHARS) return undefined;
    const parsed = JSON.parse(serialized) as unknown;
    return isRecord(parsed) ? (parsed as WorkJsonObject) : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeWorkTarget(
  value: unknown,
): WorkPlanTarget | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.executorId)) return undefined;
  if (!isValidWorkId(value.connectionId)) return undefined;
  if (!isSafeNonNegativeInteger(value.connectionEpoch)) return undefined;
  return {
    executorId: value.executorId,
    connectionId: value.connectionId,
    connectionEpoch: value.connectionEpoch,
  };
}

export function normalizePlanBudget(
  value: unknown,
): WorkPlanBudget | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "unbounded") return { kind: "unbounded" };
  if (value.kind !== "hard") return undefined;
  if (!isValidWorkId(value.budgetId)) return undefined;
  const maxCost = normalizeWorkMoney(value.maxCost);
  if (!maxCost) return undefined;
  return { kind: "hard", budgetId: value.budgetId, maxCost };
}

export function normalizeWorkDeadline(
  value: unknown,
): number | undefined | null {
  if (value === undefined) return undefined;
  if (!isSafeNonNegativeInteger(value)) return null;
  return value;
}

export function normalizeTaskPlanDraft(
  value: unknown,
): WorkPlanDraft | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.id)) return undefined;
  if (!isSafeNonNegativeInteger(value.revision) || value.revision < 1) {
    return undefined;
  }
  if (!isValidWorkId(value.taskId)) return undefined;
  if (!isValidWorkId(value.ownerRoleId)) return undefined;
  const preparedFrom = normalizeWorkRoleStamp(value.preparedFrom);
  if (!preparedFrom || preparedFrom.roleId !== value.ownerRoleId) {
    return undefined;
  }
  const target = normalizeWorkTarget(value.target);
  if (!target) return undefined;
  const objective = normalizeWorkText(value.objective, MAX_TEXT_CHARS);
  if (!objective) return undefined;
  const parameters = normalizeWorkParameters(value.parameters);
  if (!parameters) return undefined;
  const dataScopes = normalizeWorkStringSet(value.dataScopes, 64);
  if (!dataScopes) return undefined;
  const allowedOperations = normalizeWorkStringSet(
    value.allowedOperations,
    64,
  );
  if (!allowedOperations) return undefined;
  const budget = normalizePlanBudget(value.budget);
  if (!budget) return undefined;
  const deadlineAt = normalizeWorkDeadline(value.deadlineAt);
  if (deadlineAt === null) return undefined;
  return {
    id: value.id,
    revision: value.revision,
    taskId: value.taskId,
    ownerRoleId: value.ownerRoleId,
    preparedFrom,
    target,
    objective,
    parameters,
    dataScopes,
    allowedOperations,
    budget,
    ...(deadlineAt !== undefined ? { deadlineAt } : {}),
  };
}

export function taskPlanBinding(plan: WorkPlanDraft): WorkJsonObject {
  return {
    version: WORK_PLAN_DIGEST_VERSION,
    planId: plan.id,
    revision: plan.revision,
    taskId: plan.taskId,
    ownerRoleId: plan.ownerRoleId,
    preparedFrom: {
      roleId: plan.preparedFrom.roleId,
      activationEpoch: plan.preparedFrom.activationEpoch,
      profileRevision: plan.preparedFrom.profileRevision,
      runtimeNonce: plan.preparedFrom.runtimeNonce ?? null,
    },
    target: {
      executorId: plan.target.executorId,
      connectionId: plan.target.connectionId,
      connectionEpoch: plan.target.connectionEpoch,
    },
    objective: plan.objective,
    parameters: plan.parameters,
    dataScopes: plan.dataScopes,
    allowedOperations: plan.allowedOperations,
    budget:
      plan.budget.kind === "hard"
        ? {
            kind: "hard",
            budgetId: plan.budget.budgetId,
            maxCost: {
              amount: plan.budget.maxCost.amount,
              currency: plan.budget.maxCost.currency,
              unit: plan.budget.maxCost.unit,
            },
          }
        : { kind: "unbounded" },
    deadlineAt: plan.deadlineAt ?? null,
  };
}

export function computeTaskPlanDigest(plan: WorkPlanDraft): string {
  return sha256Hex(canonicalJson(taskPlanBinding(plan)));
}

export function deriveWorkIdempotencyKey(
  planId: string,
  revision: number,
  digest: string,
): string {
  return `lwu-${sha256Hex(
    `lingwu-work-run-v1\0${planId}\0${revision}\0${digest}`,
  ).slice(0, 48)}`;
}

export function normalizeChargeEvidence(
  value: unknown,
): WorkChargeEvidence | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "none") return { kind: "none" };
  if (value.kind === "unknown") return { kind: "unknown" };
  if (value.kind !== "known") return undefined;
  const amount = normalizeWorkMoney(value.amount);
  if (!amount) return undefined;
  return { kind: "known", amount };
}

export function chargeEvidenceEquals(
  left: WorkChargeEvidence | undefined,
  right: WorkChargeEvidence | undefined,
): boolean {
  if (!left || !right) return left === right;
  if (left.kind !== right.kind) return false;
  if (left.kind !== "known" || right.kind !== "known") return true;
  return workMoneyEquals(left.amount, right.amount);
}

export function normalizeWorkReceipt(
  value: unknown,
): WorkReceiptRecord | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.receiptId)) return undefined;
  if (!isValidWorkId(value.runId)) return undefined;
  if (!isValidWorkId(value.idempotencyKey)) return undefined;
  if (!isValidWorkId(value.executorId)) return undefined;
  if (!isValidWorkId(value.connectionId)) return undefined;
  if (!isSafeNonNegativeInteger(value.connectionEpoch)) return undefined;
  if (
    value.source !== "submit" &&
    value.source !== "push" &&
    value.source !== "query" &&
    value.source !== "cancel"
  ) {
    return undefined;
  }
  if (
    value.status !== "accepted" &&
    value.status !== "running" &&
    value.status !== "succeeded" &&
    value.status !== "failed" &&
    value.status !== "cancelled"
  ) {
    return undefined;
  }
  if (!isSafeNonNegativeInteger(value.receivedAt)) return undefined;
  if (value.externalRunId !== undefined && !isValidWorkId(value.externalRunId)) {
    return undefined;
  }
  let charge: WorkChargeEvidence | undefined;
  if (value.charge !== undefined) {
    charge = normalizeChargeEvidence(value.charge);
    if (!charge) return undefined;
    if (
      value.status !== "succeeded" &&
      value.status !== "failed" &&
      value.status !== "cancelled"
    ) {
      return undefined;
    }
  }
  let resultRef: string | undefined;
  if (value.resultRef !== undefined) {
    resultRef = normalizeWorkDescription(value.resultRef);
    if (!resultRef) return undefined;
  }
  return {
    receiptId: value.receiptId,
    runId: value.runId,
    idempotencyKey: value.idempotencyKey,
    executorId: value.executorId,
    connectionId: value.connectionId,
    connectionEpoch: value.connectionEpoch,
    source: value.source,
    status: value.status,
    ...(value.externalRunId !== undefined
      ? { externalRunId: value.externalRunId }
      : {}),
    ...(charge ? { charge } : {}),
    ...(resultRef ? { resultRef } : {}),
    receivedAt: value.receivedAt,
  };
}

export function workReceiptSemanticallyEquals(
  left: WorkReceiptRecord,
  right: WorkReceiptRecord,
): boolean {
  return (
    left.receiptId === right.receiptId &&
    left.runId === right.runId &&
    left.idempotencyKey === right.idempotencyKey &&
    left.executorId === right.executorId &&
    left.connectionId === right.connectionId &&
    left.connectionEpoch === right.connectionEpoch &&
    left.source === right.source &&
    (left.externalRunId ?? undefined) === (right.externalRunId ?? undefined) &&
    left.status === right.status &&
    chargeEvidenceEquals(left.charge, right.charge) &&
    (left.resultRef ?? undefined) === (right.resultRef ?? undefined)
  );
}

function normalizePersistedReceipt(
  value: unknown,
): WorkReceiptRecord | undefined {
  const receipt = normalizeWorkReceipt(value);
  if (!receipt || !receipt.externalRunId) return undefined;
  const terminal =
    receipt.status === "succeeded" ||
    receipt.status === "failed" ||
    receipt.status === "cancelled";
  if (terminal !== (receipt.charge !== undefined)) return undefined;
  return receipt;
}

function parseBudget(value: unknown): WorkBudgetAccount | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.id)) return undefined;
  if (!isValidWorkId(value.ownerRoleId)) return undefined;
  if (!isValidWorkId(value.executorId)) return undefined;
  if (!isValidWorkId(value.connectionId)) return undefined;
  const ownerKey = normalizeWorkDescription(value.ownerKey);
  const cap = normalizeWorkMoney(value.cap);
  if (!ownerKey || !cap) return undefined;
  return {
    id: value.id,
    ownerKey,
    ownerRoleId: value.ownerRoleId,
    executorId: value.executorId,
    connectionId: value.connectionId,
    cap,
  };
}

function parseTask(value: unknown): WorkTask | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.id)) return undefined;
  if (!isValidWorkId(value.ownerRoleId)) return undefined;
  const title = normalizeWorkTitle(value.title);
  if (
    !title ||
    !isSafeNonNegativeInteger(value.createdAt) ||
    !isSafeNonNegativeInteger(value.updatedAt)
  ) {
    return undefined;
  }
  if (value.updatedAt < value.createdAt) return undefined;
  return {
    id: value.id,
    ownerRoleId: value.ownerRoleId,
    title,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function parsePlan(value: unknown): TaskPlan | undefined {
  if (!isRecord(value)) return undefined;
  const draft = normalizeTaskPlanDraft(value);
  if (!draft) return undefined;
  if (!isSafeNonNegativeInteger(value.createdAt)) return undefined;
  if (!isSafeNonNegativeInteger(value.updatedAt)) return undefined;
  if (value.updatedAt < value.createdAt) return undefined;
  if (
    value.status !== "awaiting-confirmation" &&
    value.status !== "confirmed" &&
    value.status !== "rejected" &&
    value.status !== "expired" &&
    value.status !== "superseded"
  ) {
    return undefined;
  }
  if (typeof value.digest !== "string" || !HEX_DIGEST_PATTERN.test(value.digest)) {
    return undefined;
  }
  if (computeTaskPlanDigest(draft) !== value.digest) return undefined;
  if (
    draft.deadlineAt !== undefined &&
    draft.deadlineAt <= value.createdAt
  ) {
    return undefined;
  }
  return {
    ...draft,
    digest: value.digest,
    status: value.status,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function parseConfirmation(
  value: unknown,
): WorkPlanConfirmation | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.planId)) return undefined;
  if (!isSafeNonNegativeInteger(value.revision) || value.revision < 1) {
    return undefined;
  }
  if (
    typeof value.planDigest !== "string" ||
    !HEX_DIGEST_PATTERN.test(value.planDigest)
  ) {
    return undefined;
  }
  if (!isValidWorkId(value.runId)) return undefined;
  const confirmedBy = normalizeWorkRoleStamp(value.confirmedBy);
  if (
    !confirmedBy ||
    !isSafeNonNegativeInteger(value.confirmedAt)
  ) {
    return undefined;
  }
  return {
    planId: value.planId,
    revision: value.revision,
    planDigest: value.planDigest,
    runId: value.runId,
    confirmedBy,
    confirmedAt: value.confirmedAt,
  };
}

const RUN_STATUSES = new Set<WorkRunStatus>([
  "confirmed",
  "sending",
  "accepted",
  "running",
  "cancelling",
  "unknown",
  "succeeded",
  "failed",
  "cancelled",
  "abandoned",
]);

function parseRun(value: unknown): WorkRun | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.id)) return undefined;
  if (!isValidWorkId(value.taskId)) return undefined;
  if (!isValidWorkId(value.planId)) return undefined;
  if (!isSafeNonNegativeInteger(value.planRevision) || value.planRevision < 1) {
    return undefined;
  }
  if (
    typeof value.planDigest !== "string" ||
    !HEX_DIGEST_PATTERN.test(value.planDigest)
  ) {
    return undefined;
  }
  if (!isValidWorkId(value.ownerRoleId)) return undefined;
  const confirmedBy = normalizeWorkRoleStamp(value.confirmedBy);
  if (
    !confirmedBy ||
    confirmedBy.roleId !== value.ownerRoleId ||
    !isValidWorkId(value.executorId) ||
    !isValidWorkId(value.connectionId) ||
    !isValidWorkId(value.idempotencyKey) ||
    typeof value.status !== "string" ||
    !RUN_STATUSES.has(value.status as WorkRunStatus) ||
    typeof value.reconcileRequired !== "boolean" ||
    !isSafeNonNegativeInteger(value.confirmedAt) ||
    !isSafeNonNegativeInteger(value.updatedAt)
  ) {
    return undefined;
  }
  if (
    value.sendConnectionEpoch !== undefined &&
    !isSafeNonNegativeInteger(value.sendConnectionEpoch)
  ) {
    return undefined;
  }
  if (value.submitStartedAt !== undefined && !isSafeNonNegativeInteger(value.submitStartedAt)) {
    return undefined;
  }
  if (value.externalRunId !== undefined && !isValidWorkId(value.externalRunId)) {
    return undefined;
  }
  if (value.cancelRequestedAt !== undefined && !isSafeNonNegativeInteger(value.cancelRequestedAt)) {
    return undefined;
  }
  if (value.terminalAt !== undefined && !isSafeNonNegativeInteger(value.terminalAt)) {
    return undefined;
  }
  if (value.notSentReason !== undefined && !normalizeWorkDescription(value.notSentReason)) {
    return undefined;
  }
  if (
    value.notSentProof !== undefined &&
    value.notSentProof !== "before-dispatch" &&
    value.notSentProof !== "executor-confirmed"
  ) {
    return undefined;
  }
  if (value.lastProblem !== undefined && !normalizeWorkDescription(value.lastProblem)) {
    return undefined;
  }
  if (value.resultRef !== undefined && !normalizeWorkDescription(value.resultRef)) {
    return undefined;
  }
  if (value.lastReceiptId !== undefined && !isValidWorkId(value.lastReceiptId)) {
    return undefined;
  }
  if (value.reservationId !== undefined && !isValidWorkId(value.reservationId)) {
    return undefined;
  }
  return {
    id: value.id,
    taskId: value.taskId,
    planId: value.planId,
    planRevision: value.planRevision,
    planDigest: value.planDigest,
    ownerRoleId: value.ownerRoleId,
    confirmedBy,
    executorId: value.executorId,
    connectionId: value.connectionId,
    ...(value.sendConnectionEpoch !== undefined
      ? { sendConnectionEpoch: value.sendConnectionEpoch }
      : {}),
    idempotencyKey: value.idempotencyKey,
    status: value.status as WorkRunStatus,
    reconcileRequired: value.reconcileRequired,
    confirmedAt: value.confirmedAt,
    updatedAt: value.updatedAt,
    ...(value.submitStartedAt !== undefined
      ? { submitStartedAt: value.submitStartedAt }
      : {}),
    ...(value.externalRunId !== undefined
      ? { externalRunId: value.externalRunId }
      : {}),
    ...(value.cancelRequestedAt !== undefined
      ? { cancelRequestedAt: value.cancelRequestedAt }
      : {}),
    ...(value.terminalAt !== undefined ? { terminalAt: value.terminalAt } : {}),
    ...(value.notSentReason !== undefined
      ? { notSentReason: normalizeWorkDescription(value.notSentReason) }
      : {}),
    ...(value.notSentProof !== undefined
      ? { notSentProof: value.notSentProof }
      : {}),
    ...(value.lastProblem !== undefined
      ? { lastProblem: normalizeWorkDescription(value.lastProblem) }
      : {}),
    ...(value.resultRef !== undefined
      ? { resultRef: normalizeWorkDescription(value.resultRef) }
      : {}),
    ...(value.lastReceiptId !== undefined
      ? { lastReceiptId: value.lastReceiptId }
      : {}),
    ...(value.reservationId !== undefined
      ? { reservationId: value.reservationId }
      : {}),
  };
}

function parseReservation(value: unknown): WorkReservation | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.id)) return undefined;
  if (!isValidWorkId(value.budgetId)) return undefined;
  if (!isValidWorkId(value.runId)) return undefined;
  if (!isValidWorkId(value.executorId)) return undefined;
  if (!isValidWorkId(value.connectionId)) return undefined;
  const reserved = normalizeWorkMoney(value.reserved);
  if (!reserved) return undefined;
  if (
    value.state !== "held" &&
    value.state !== "settled" &&
    value.state !== "released" &&
    value.state !== "disputed"
  ) {
    return undefined;
  }
  let actual: WorkMoney | undefined;
  if (value.actual !== undefined) {
    actual = normalizeWorkMoney(value.actual);
    if (!actual) return undefined;
  }
  if (
    value.chargeUnresolved !== undefined &&
    typeof value.chargeUnresolved !== "boolean"
  ) {
    return undefined;
  }
  let disputeReason: string | undefined;
  if (value.disputeReason !== undefined) {
    disputeReason = normalizeWorkDescription(value.disputeReason);
    if (!disputeReason) return undefined;
  }
  if (
    !isSafeNonNegativeInteger(value.createdAt) ||
    !isSafeNonNegativeInteger(value.updatedAt)
  ) {
    return undefined;
  }
  if (value.receiptId !== undefined && !isValidWorkId(value.receiptId)) {
    return undefined;
  }
  const sameCurrencyAndUnit = (money: WorkMoney) =>
    money.currency === reserved.currency && money.unit === reserved.unit;
  if (value.state === "held") {
    if (
      actual ||
      disputeReason ||
      value.chargeUnresolved === false
    ) {
      return undefined;
    }
  } else if (value.state === "settled") {
    if (
      !actual ||
      !sameCurrencyAndUnit(actual) ||
      actual.amount > reserved.amount ||
      value.chargeUnresolved === true ||
      disputeReason ||
      !value.receiptId
    ) {
      return undefined;
    }
  } else if (value.state === "released") {
    if (
      (actual &&
        (!sameCurrencyAndUnit(actual) || actual.amount !== 0)) ||
      value.chargeUnresolved === true ||
      disputeReason
    ) {
      return undefined;
    }
  } else if (
    !disputeReason ||
    value.chargeUnresolved !== true ||
    !value.receiptId
  ) {
    return undefined;
  }
  return {
    id: value.id,
    budgetId: value.budgetId,
    runId: value.runId,
    executorId: value.executorId,
    connectionId: value.connectionId,
    reserved,
    state: value.state,
    ...(actual ? { actual } : {}),
    ...(value.chargeUnresolved !== undefined
      ? { chargeUnresolved: value.chargeUnresolved }
      : {}),
    ...(disputeReason ? { disputeReason } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(value.receiptId !== undefined ? { receiptId: value.receiptId } : {}),
  };
}

function reservationMatchesCharge(
  reservation: WorkReservation,
  charge: WorkChargeEvidence,
): boolean {
  if (charge.kind === "none") {
    if (reservation.state !== "released") return false;
    return (
      reservation.actual === undefined ||
      (reservation.actual.amount === 0 &&
        reservation.actual.currency === reservation.reserved.currency &&
        reservation.actual.unit === reservation.reserved.unit)
    );
  }
  if (charge.kind === "unknown") {
    return (
      reservation.state === "held" &&
      reservation.actual === undefined &&
      reservation.chargeUnresolved === true
    );
  }
  const actual = charge.amount;
  if (
    actual.currency !== reservation.reserved.currency ||
    actual.unit !== reservation.reserved.unit ||
    actual.amount > reservation.reserved.amount
  ) {
    return (
      reservation.state === "disputed" &&
      reservation.chargeUnresolved === true &&
      Boolean(reservation.actual) &&
      workMoneyEquals(reservation.actual!, actual)
    );
  }
  return (
    reservation.state === "settled" &&
    reservation.chargeUnresolved !== true &&
    Boolean(reservation.actual) &&
    workMoneyEquals(reservation.actual!, actual)
  );
}

function parseChargeAdjustment(
  value: unknown,
): WorkChargeAdjustment | undefined {
  if (!isRecord(value)) return undefined;
  if (!isValidWorkId(value.id) || !isValidWorkId(value.runId)) {
    return undefined;
  }
  const charge = normalizeChargeEvidence(value.charge);
  if (!charge || charge.kind === "unknown") return undefined;
  if (!isSafeNonNegativeInteger(value.at)) return undefined;
  return { id: value.id, runId: value.runId, charge, at: value.at };
}

function validateRelations(
  doc: WorkLedgerDocument,
): WorkLedgerDocument | undefined {
  const taskById = new Map(doc.tasks.map((task) => [task.id, task]));
  const budgetById = new Map(doc.budgets.map((budget) => [budget.id, budget]));
  const planByKey = new Map(
    doc.plans.map((plan) => [`${plan.id}\0${plan.revision}`, plan]),
  );
  const confirmationByKey = new Map(
    doc.confirmations.map((item) => [
      `${item.planId}\0${item.revision}`,
      item,
    ]),
  );
  const runById = new Map(doc.runs.map((run) => [run.id, run]));
  const reservationById = new Map(
    doc.reservations.map((reservation) => [reservation.id, reservation]),
  );
  const receiptById = new Map(
    doc.receipts.map((receipt) => [receipt.receiptId, receipt]),
  );
  const chargeAdjustmentById = new Map(
    doc.chargeAdjustments.map((item) => [item.id, item]),
  );
  const adjustmentByRun = new Map<string, WorkChargeAdjustment>();
  for (const adjustment of doc.chargeAdjustments) {
    if (adjustmentByRun.has(adjustment.runId)) return undefined;
    adjustmentByRun.set(adjustment.runId, adjustment);
  }

  const plansById = new Map<string, TaskPlan[]>();
  for (const plan of doc.plans) {
    const task = taskById.get(plan.taskId);
    if (!task || task.ownerRoleId !== plan.ownerRoleId) return undefined;
    if (
      plan.budget.kind === "hard"
    ) {
      const budget = budgetById.get(plan.budget.budgetId);
      if (
        !budget ||
        budget.ownerRoleId !== plan.ownerRoleId ||
        budget.executorId !== plan.target.executorId ||
        budget.connectionId !== plan.target.connectionId ||
        !workMoneyEquals(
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
        ) ||
        plan.budget.maxCost.amount > budget.cap.amount
      ) {
        return undefined;
      }
    }
    const list = plansById.get(plan.id) ?? [];
    list.push(plan);
    plansById.set(plan.id, list);
  }
  for (const plans of plansById.values()) {
    plans.sort((left, right) => left.revision - right.revision);
    for (let index = 0; index < plans.length; index += 1) {
      if (plans[index]!.revision !== index + 1) return undefined;
      if (
        index < plans.length - 1 &&
        plans[index]!.status === "awaiting-confirmation"
      ) {
        return undefined;
      }
    }
  }

  const runKeys = new Set<string>();
  const idempotencyKeys = new Set<string>();
  const externalRunIds = new Map<string, string>();
  for (const run of doc.runs) {
    const task = taskById.get(run.taskId);
    const plan = planByKey.get(`${run.planId}\0${run.planRevision}`);
    const confirmation = confirmationByKey.get(
      `${run.planId}\0${run.planRevision}`,
    );
    if (
      !task ||
      task.ownerRoleId !== run.ownerRoleId ||
      !plan ||
      plan.status !== "confirmed" ||
      plan.taskId !== run.taskId ||
      plan.ownerRoleId !== run.ownerRoleId ||
      plan.digest !== run.planDigest ||
      !workRoleStampEquals(plan.preparedFrom, run.confirmedBy) ||
      plan.target.executorId !== run.executorId ||
      plan.target.connectionId !== run.connectionId ||
      !confirmation ||
      confirmation.planDigest !== run.planDigest ||
      confirmation.runId !== run.id ||
      !workRoleStampEquals(confirmation.confirmedBy, run.confirmedBy) ||
      confirmation.confirmedAt !== run.confirmedAt ||
      confirmation.confirmedAt < plan.createdAt ||
      run.confirmedAt < plan.createdAt ||
      run.idempotencyKey !==
        deriveWorkIdempotencyKey(run.planId, run.planRevision, run.planDigest)
    ) {
      return undefined;
    }
    const key = `${run.planId}\0${run.planRevision}`;
    if (
      runKeys.has(key) ||
      idempotencyKeys.has(run.idempotencyKey) ||
      !isSafeNonNegativeInteger(run.updatedAt) ||
      run.updatedAt < run.confirmedAt
    ) {
      return undefined;
    }
    runKeys.add(key);
    idempotencyKeys.add(run.idempotencyKey);
    if (run.externalRunId) {
      if (externalRunIds.has(run.externalRunId)) return undefined;
      externalRunIds.set(run.externalRunId, run.id);
    }

    const needsSend = [
      "sending",
      "accepted",
      "running",
      "cancelling",
      "unknown",
      "succeeded",
      "failed",
      "cancelled",
    ].includes(run.status);
    const mayHaveSend = needsSend || run.status === "abandoned";
    if (needsSend) {
      if (
        run.submitStartedAt === undefined ||
        run.sendConnectionEpoch === undefined ||
        run.sendConnectionEpoch !== plan.target.connectionEpoch ||
        run.submitStartedAt < run.confirmedAt ||
        run.updatedAt < run.submitStartedAt
      ) {
        return undefined;
      }
    } else if (
      run.submitStartedAt !== undefined ||
      run.sendConnectionEpoch !== undefined
    ) {
      if (!mayHaveSend) return undefined;
      if (
        run.submitStartedAt === undefined ||
        run.sendConnectionEpoch === undefined ||
        run.sendConnectionEpoch !== plan.target.connectionEpoch ||
        run.submitStartedAt < run.confirmedAt ||
        run.updatedAt < run.submitStartedAt
      ) {
        return undefined;
      }
    }

    const terminal = isTerminalWorkRunStatus(run.status);
    if (terminal) {
      if (
        run.terminalAt === undefined ||
        run.terminalAt < (run.submitStartedAt ?? run.confirmedAt) ||
        run.terminalAt > run.updatedAt ||
        !run.externalRunId ||
        run.reconcileRequired ||
        !run.lastReceiptId
      ) {
        return undefined;
      }
    } else if (
      run.terminalAt !== undefined &&
      run.status !== "abandoned"
    ) {
      return undefined;
    }
    if (run.status === "abandoned") {
      if (
        run.terminalAt === undefined ||
        run.terminalAt < run.confirmedAt ||
        run.terminalAt > run.updatedAt ||
        !run.notSentReason ||
        run.externalRunId ||
        run.reconcileRequired
      ) {
        return undefined;
      }
      if (run.submitStartedAt !== undefined) {
        if (
          run.notSentProof !== "before-dispatch" &&
          run.notSentProof !== "executor-confirmed"
        ) {
          return undefined;
        }
        if (
          run.notSentProof === "before-dispatch" &&
          run.reconcileRequired
        ) {
          return undefined;
        }
      } else if (run.notSentProof !== undefined) {
        return undefined;
      }
    } else if (
      run.notSentReason !== undefined ||
      run.notSentProof !== undefined
    ) {
      return undefined;
    }
    if (
      run.status === "accepted" ||
      run.status === "running" ||
      run.status === "unknown"
    ) {
      if (
        (run.status === "accepted" || run.status === "running") &&
        (!run.externalRunId || !run.lastReceiptId)
      ) {
        return undefined;
      }
    }
    if ((run.externalRunId !== undefined) !== (run.lastReceiptId !== undefined)) {
      return undefined;
    }
    if (
      run.status === "sending" &&
      run.lastReceiptId !== undefined
    ) {
      return undefined;
    }
    if (run.status === "confirmed" && run.cancelRequestedAt !== undefined) {
      return undefined;
    }
    if (
      (run.status === "sending" ||
        run.status === "accepted" ||
        run.status === "running") &&
      run.cancelRequestedAt !== undefined
    ) {
      return undefined;
    }
    if (
      run.status === "cancelling" &&
      run.cancelRequestedAt === undefined
    ) {
      return undefined;
    }
    if (
      run.cancelRequestedAt !== undefined &&
      (run.cancelRequestedAt < run.confirmedAt ||
        run.cancelRequestedAt > run.updatedAt ||
        (run.terminalAt !== undefined &&
          run.cancelRequestedAt > run.terminalAt))
    ) {
      return undefined;
    }
    if (
      run.status === "unknown" &&
      !run.reconcileRequired
    ) {
      return undefined;
    }
    if (
      run.status === "confirmed" &&
      run.reconcileRequired
    ) {
      return undefined;
    }
    if (!terminal && run.resultRef !== undefined) {
      return undefined;
    }

    const planBudget = plan.budget;
    const planHard = planBudget.kind === "hard";
    if (planHard) {
      if (planBudget.kind !== "hard") return undefined;
      if (!run.reservationId) return undefined;
      const reservation = reservationById.get(run.reservationId);
      if (
        !reservation ||
        reservation.runId !== run.id ||
        reservation.budgetId !== planBudget.budgetId ||
        reservation.executorId !== run.executorId ||
        reservation.connectionId !== run.connectionId ||
        !workMoneyEquals(reservation.reserved, planBudget.maxCost)
      ) {
        return undefined;
      }
      if (
        ["confirmed", "sending", "accepted", "running", "cancelling", "unknown"].includes(
          run.status,
        )
      ) {
        if (reservation.state !== "held") return undefined;
      } else if (run.status === "abandoned") {
        if (reservation.state !== "released") return undefined;
      } else if (
        reservation.state === "held" &&
        reservation.chargeUnresolved !== true
      ) {
        return undefined;
      }
    } else if (run.reservationId !== undefined) {
      return undefined;
    }
  }

  for (const plan of doc.plans) {
    const confirmation = confirmationByKey.get(
      `${plan.id}\0${plan.revision}`,
    );
    if (plan.status === "confirmed") {
      if (!confirmation) return undefined;
    } else if (confirmation) {
      return undefined;
    }
  }
  for (const confirmation of doc.confirmations) {
    const run = runById.get(confirmation.runId);
    if (
      !run ||
      run.planId !== confirmation.planId ||
      run.planRevision !== confirmation.revision
    ) {
      return undefined;
    }
  }
  for (const reservation of doc.reservations) {
    const run = runById.get(reservation.runId);
    if (!run || run.reservationId !== reservation.id) return undefined;
    if (run.status === "abandoned") {
      if (reservation.state !== "released" || reservation.receiptId) {
        return undefined;
      }
    } else if (isTerminalWorkRunStatus(run.status)) {
      const adjustment = adjustmentByRun.get(run.id);
      const chargeRef = adjustment?.id ?? run.lastReceiptId;
      const terminalReceipt = run.lastReceiptId
        ? receiptById.get(run.lastReceiptId)
        : undefined;
      const charge = adjustment?.charge ?? terminalReceipt?.charge;
      if (
        !charge ||
        !chargeRef ||
        reservation.receiptId !== chargeRef ||
        !reservationMatchesCharge(reservation, charge) ||
        (adjustment !== undefined &&
          (!terminalReceipt ||
            terminalReceipt.charge?.kind !== "unknown" ||
            adjustment.id === terminalReceipt.receiptId))
      ) {
        return undefined;
      }
      if (adjustment && adjustment.at < (run.terminalAt ?? 0)) {
        return undefined;
      }
    } else if (reservation.state !== "held") {
      return undefined;
    }
  }
  const closedRuns = new Set<string>();
  const runningReceiptRuns = new Set<string>();
  for (const receipt of doc.receipts) {
    const run = runById.get(receipt.runId);
    if (
      !run ||
      run.idempotencyKey !== receipt.idempotencyKey ||
      run.executorId !== receipt.executorId ||
      run.connectionId !== receipt.connectionId ||
      !receiptById.has(receipt.receiptId) ||
      closedRuns.has(run.id)
    ) {
      return undefined;
    }
    if (receipt.source === "submit" && receipt.status !== "accepted") {
      return undefined;
    }
    if (
      !receipt.externalRunId ||
      receipt.externalRunId !== run.externalRunId ||
      run.submitStartedAt === undefined ||
      run.status === "confirmed" ||
      run.status === "abandoned" ||
      receipt.receivedAt < run.submitStartedAt
    ) {
      return undefined;
    }
    const receiptIsTerminal =
      receipt.status === "succeeded" ||
      receipt.status === "failed" ||
      receipt.status === "cancelled";
    if (receiptIsTerminal) {
      if (
        !isTerminalWorkRunStatus(run.status) ||
        receipt.receiptId !== run.lastReceiptId ||
        receipt.status !== run.status ||
        receipt.receivedAt !== run.terminalAt ||
        receipt.externalRunId !== run.externalRunId
      ) {
        return undefined;
      }
      closedRuns.add(run.id);
    } else if (
      isTerminalWorkRunStatus(run.status) &&
      receipt.receivedAt > (run.terminalAt ?? 0)
    ) {
      return undefined;
    }
    if (run.sendConnectionEpoch !== undefined) {
      if (
        (receipt.source === "submit" || receipt.source === "push") &&
        receipt.connectionEpoch !== run.sendConnectionEpoch
      ) {
        return undefined;
      }
      if (
        (receipt.source === "query" || receipt.source === "cancel") &&
        receipt.connectionEpoch < run.sendConnectionEpoch
      ) {
        return undefined;
      }
    }
    if (
      receipt.status === "accepted" &&
      runningReceiptRuns.has(run.id)
    ) {
      return undefined;
    }
    if (receipt.status === "running") {
      runningReceiptRuns.add(run.id);
    }
    const lastReceipt = run.lastReceiptId
      ? receiptById.get(run.lastReceiptId)
      : undefined;
    if (
      lastReceipt &&
      receipt.receiptId !== lastReceipt.receiptId &&
      receipt.receivedAt > lastReceipt.receivedAt
    ) {
      return undefined;
    }
  }
  for (const adjustment of doc.chargeAdjustments) {
    const run = runById.get(adjustment.runId);
    if (
      !run ||
      !isTerminalWorkRunStatus(run.status) ||
      !run.reservationId ||
      adjustment.charge.kind === "unknown" ||
      adjustment.at < (run.terminalAt ?? 0) ||
      receiptById.has(adjustment.id) ||
      !reservationById.has(run.reservationId)
    ) {
      return undefined;
    }
  }
  for (const run of doc.runs) {
    const lastReceipt = run.lastReceiptId
      ? receiptById.get(run.lastReceiptId)
      : undefined;
    if (run.lastReceiptId) {
      if (!lastReceipt || lastReceipt.runId !== run.id) return undefined;
      if (run.updatedAt < lastReceipt.receivedAt) return undefined;
    }
    if (isTerminalWorkRunStatus(run.status)) {
      if (
        !lastReceipt ||
        lastReceipt.status !== run.status ||
        lastReceipt.receivedAt !== run.terminalAt ||
        lastReceipt.externalRunId !== run.externalRunId ||
        (lastReceipt.resultRef ?? undefined) !==
          (run.resultRef ?? undefined)
      ) {
        return undefined;
      }
    } else if (run.status === "accepted" && lastReceipt?.status !== "accepted") {
      return undefined;
    } else if (run.status === "running" && lastReceipt?.status !== "running") {
      return undefined;
    } else if (run.status === "sending" && lastReceipt) {
      return undefined;
    } else if (
      (["sending", "cancelling", "unknown"] as WorkRunStatus[]).includes(
        run.status,
      ) &&
      lastReceipt &&
      lastReceipt.status !== "accepted" &&
      lastReceipt.status !== "running"
    ) {
      return undefined;
    } else if (
      (run.status === "confirmed" || run.status === "abandoned") &&
      run.lastReceiptId
    ) {
      return undefined;
    }
  }

  const heldByBudget = new Map<string, number>();
  const settledByBudget = new Map<string, number>();
  for (const reservation of doc.reservations) {
    if (reservation.state === "held" || reservation.state === "disputed") {
      heldByBudget.set(
        reservation.budgetId,
        (heldByBudget.get(reservation.budgetId) ?? 0) +
          reservation.reserved.amount,
      );
    } else if (reservation.state === "settled") {
      settledByBudget.set(
        reservation.budgetId,
        (settledByBudget.get(reservation.budgetId) ?? 0) +
          (reservation.actual?.amount ?? reservation.reserved.amount),
      );
    }
  }
  for (const budget of doc.budgets) {
    if (
      (heldByBudget.get(budget.id) ?? 0) +
        (settledByBudget.get(budget.id) ?? 0) >
        budget.cap.amount
    ) {
      return undefined;
    }
  }
  return doc;
}

export function parseWorkLedgerDocument(
  value: unknown,
): WorkLedgerDocument | undefined {
  if (!isRecord(value)) return undefined;
  if (value.schema !== WORK_LEDGER_SCHEMA) return undefined;
  if (!isSafeNonNegativeInteger(value.revision)) return undefined;
  if (
    !Array.isArray(value.tasks) ||
    !Array.isArray(value.budgets) ||
    !Array.isArray(value.plans) ||
    !Array.isArray(value.confirmations) ||
    !Array.isArray(value.runs) ||
    !Array.isArray(value.reservations) ||
    !Array.isArray(value.receipts) ||
    !Array.isArray(value.chargeAdjustments)
  ) {
    return undefined;
  }
  const tasks: WorkTask[] = [];
  const budgets: WorkBudgetAccount[] = [];
  const plans: TaskPlan[] = [];
  const confirmations: WorkPlanConfirmation[] = [];
  const runs: WorkRun[] = [];
  const reservations: WorkReservation[] = [];
  const receipts: WorkReceiptRecord[] = [];
  const chargeAdjustments: WorkChargeAdjustment[] = [];
  const taskIds = new Set<string>();
  const budgetIds = new Set<string>();
  const confirmationKeys = new Set<string>();
  const runIds = new Set<string>();
  const reservationIds = new Set<string>();
  const receiptIds = new Set<string>();
  const adjustmentIds = new Set<string>();

  for (const raw of value.tasks) {
    const task = parseTask(raw);
    if (!task || taskIds.has(task.id)) return undefined;
    taskIds.add(task.id);
    tasks.push(task);
  }
  for (const raw of value.budgets) {
    const budget = parseBudget(raw);
    if (!budget || budgetIds.has(budget.id)) return undefined;
    budgetIds.add(budget.id);
    budgets.push(budget);
  }
  const planKeys = new Set<string>();
  for (const raw of value.plans) {
    const plan = parsePlan(raw);
    if (!plan) return undefined;
    const key = `${plan.id}\0${plan.revision}`;
    if (planKeys.has(key)) return undefined;
    planKeys.add(key);
    plans.push(plan);
  }
  for (const raw of value.confirmations) {
    const confirmation = parseConfirmation(raw);
    if (!confirmation) return undefined;
    const key = `${confirmation.planId}\0${confirmation.revision}`;
    if (confirmationKeys.has(key)) return undefined;
    confirmationKeys.add(key);
    confirmations.push(confirmation);
  }
  for (const raw of value.runs) {
    const run = parseRun(raw);
    if (!run || runIds.has(run.id)) return undefined;
    runIds.add(run.id);
    runs.push(run);
  }
  for (const raw of value.reservations) {
    const reservation = parseReservation(raw);
    if (!reservation || reservationIds.has(reservation.id)) return undefined;
    reservationIds.add(reservation.id);
    reservations.push(reservation);
  }
  for (const raw of value.receipts) {
    const receipt = normalizePersistedReceipt(raw);
    if (!receipt || receiptIds.has(receipt.receiptId)) return undefined;
    receiptIds.add(receipt.receiptId);
    receipts.push(receipt);
  }
  for (const raw of value.chargeAdjustments) {
    const adjustment = parseChargeAdjustment(raw);
    if (!adjustment || adjustmentIds.has(adjustment.id)) return undefined;
    adjustmentIds.add(adjustment.id);
    chargeAdjustments.push(adjustment);
  }

  return validateRelations({
    schema: WORK_LEDGER_SCHEMA,
    revision: value.revision,
    tasks,
    budgets,
    plans,
    confirmations,
    runs,
    reservations,
    receipts,
    chargeAdjustments,
  });
}

export function workBudgetAvailability(
  doc: WorkLedgerDocument,
  budgetId: string,
): WorkBudgetAvailability | undefined {
  const budget = doc.budgets.find((item) => item.id === budgetId);
  if (!budget) return undefined;
  let held = 0;
  let settled = 0;
  let disputed = false;
  for (const reservation of doc.reservations) {
    if (reservation.budgetId !== budgetId) continue;
    if (reservation.state === "held") {
      held += reservation.reserved.amount;
    } else if (reservation.state === "settled") {
      settled += reservation.actual?.amount ?? reservation.reserved.amount;
    } else if (reservation.state === "disputed") {
      disputed = true;
      held += reservation.reserved.amount;
    }
  }
  const consumed = held + settled;
  return {
    cap: { ...budget.cap },
    held,
    settled,
    consumed,
    available: disputed ? 0 : Math.max(0, budget.cap.amount - consumed),
    disputed,
  };
}

export function projectWorkForRole(
  doc: WorkLedgerDocument,
  roleId: string,
): WorkRoleProjection {
  const cloned = cloneWorkLedger(doc);
  const tasks = cloned.tasks.filter((task) => task.ownerRoleId === roleId);
  const plans = cloned.plans.filter((plan) => plan.ownerRoleId === roleId);
  const runs = cloned.runs.filter((run) => run.ownerRoleId === roleId);
  const runIds = new Set(runs.map((run) => run.id));
  const reservations = cloned.reservations.filter((reservation) =>
    runIds.has(reservation.runId),
  );
  const globalActiveRuns = cloned.runs.filter((run) =>
    ["confirmed", "sending", "accepted", "running", "cancelling", "unknown"].includes(
      run.status,
    ),
  ).length;
  return { roleId, tasks, plans, runs, reservations, globalActiveRuns };
}
