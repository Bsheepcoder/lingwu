import type { WorkReservation, WorkRoleProjection } from "@desktop-pet/core";
import type { RoleStamp, WorkHistoryResult, WorkHistoryRunView } from "../../shared/ipc";

const HISTORY_LIMIT = 50;

function chargeStatus(reservation?: WorkReservation): WorkHistoryRunView["chargeStatus"] {
  if (reservation?.state === "held") return reservation.chargeUnresolved ? "pending" : undefined;
  return reservation?.state;
}

export function buildWorkHistory(roleStamp: RoleStamp, projection: WorkRoleProjection): WorkHistoryResult {
  const titles = new Map(projection.tasks.map((task) => [task.id, task.title]));
  const reservations = new Map(projection.reservations.map((reservation) => [reservation.runId, reservation]));
  const recent = [...projection.runs]
    .sort((left, right) => right.updatedAt - left.updatedAt || right.confirmedAt - left.confirmedAt)
    .slice(0, HISTORY_LIMIT);
  return {
    kind: "ready",
    roleStamp,
    runs: recent.map((run) => {
      const charge = chargeStatus(reservations.get(run.id));
      return {
        title: titles.get(run.taskId) ?? "未命名任务",
        status: run.status,
        updatedAt: run.updatedAt,
        reconcileRequired: run.reconcileRequired,
        ...(charge ? { chargeStatus: charge } : {}),
      };
    }),
    totalRuns: projection.runs.length,
    globalActiveRuns: projection.globalActiveRuns,
  };
}
