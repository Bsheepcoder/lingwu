import type {
  TaskPlan,
  WorkChargeEvidence,
  WorkJsonObject,
  WorkReceiptStatus,
  WorkRoleStamp,
  WorkRun,
} from "@desktop-pet/core";

export interface WorkExecutorDescriptor {
  executorId: string;
  connectionId: string;
  connectionEpoch: number;
  supportsIdempotency: boolean;
  supportsQuery: boolean;
  supportsCancel: boolean;
  supportsHardBudget: boolean;
  supportsCrossEpochReconciliation: boolean;
}

export interface WorkSubmitRequest {
  runId: string;
  idempotencyKey: string;
  planId: string;
  planRevision: number;
  planDigest: string;
  objective: string;
  parameters: WorkJsonObject;
  dataScopes: string[];
  allowedOperations: string[];
  budget?: {
    amount: number;
    currency: string;
    unit: string;
  };
  deadlineAt?: number;
}

export interface WorkQueryRequest {
  runId: string;
  idempotencyKey: string;
  externalRunId?: string;
  planId: string;
  planRevision: number;
  planDigest: string;
}

export interface WorkCancelRequest extends WorkQueryRequest {
  requestedAt: number;
}

export interface WorkExecutorReceipt {
  receiptId: string;
  externalRunId: string;
  status: WorkReceiptStatus;
  charge?: WorkChargeEvidence;
  resultRef?: string;
}

export type WorkSubmitOutcome =
  | {
      kind: "accepted";
      externalRunId: string;
      receiptId?: string;
      resultRef?: string;
    }
  | {
      kind: "not-received";
      definite: true;
      noFutureEffect: true;
    }
  | { kind: "unknown"; reason?: string };

export type WorkQueryOutcome =
  | { kind: "found"; receipt: WorkExecutorReceipt }
  | {
      kind: "not-received";
      definite: true;
      noFutureEffect: true;
    }
  | { kind: "unknown"; reason?: string }
  | { kind: "not-supported" };

export type WorkCancelOutcome =
  | { kind: "requested" }
  | { kind: "terminal"; receipt: WorkExecutorReceipt }
  | { kind: "unknown"; reason?: string }
  | { kind: "not-supported" };

export interface WorkExecutor {
  describe(): WorkExecutorDescriptor | undefined;
  submit(request: WorkSubmitRequest): Promise<WorkSubmitOutcome>;
  query(request: WorkQueryRequest): Promise<WorkQueryOutcome>;
  cancel(request: WorkCancelRequest): Promise<WorkCancelOutcome>;
}

export interface WorkAuthorizationRequest {
  plan: TaskPlan;
  run?: WorkRun;
}

export type WorkAuthorizationDecision =
  | { ok: true }
  | { ok: false; reason: string };

export interface WorkExecutionGuard {
  currentRole(): WorkRoleStamp | undefined;
  authorize(request: WorkAuthorizationRequest): WorkAuthorizationDecision;
}
