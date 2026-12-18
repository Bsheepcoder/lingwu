import { workRoleStampEquals } from "@desktop-pet/core";
import type { DebugBridge, RoleStamp, WorkHistoryRunView } from "../../shared/ipc";
import { badge, button, card, h } from "./components";

const RUN_STATUS: Record<WorkHistoryRunView["status"], [string, Parameters<typeof badge>[1]]> = {
  confirmed: ["已确认", "default"],
  sending: ["提交中", "accent"],
  accepted: ["已受理", "accent"],
  running: ["运行中", "accent"],
  cancelling: ["取消中", "warning"],
  unknown: ["结果待核对", "warning"],
  succeeded: ["已完成", "default"],
  failed: ["失败", "warning"],
  cancelled: ["已取消", "muted"],
  abandoned: ["未启动", "muted"],
};

const CHARGE_STATUS: Record<NonNullable<WorkHistoryRunView["chargeStatus"]>, string> = {
  pending: "费用待核对",
  disputed: "费用有争议",
  settled: "费用已结算",
  released: "预留已释放",
};

const UPDATED_AT = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

function runCard(run: WorkHistoryRunView): HTMLElement {
  const updated = new Date(run.updatedAt);
  const dateTime = Number.isNaN(updated.getTime()) ? "时间未知" : UPDATED_AT.format(updated);
  const details = [dateTime];
  if (run.reconcileRequired && run.status !== "unknown") details.push("回执待核对");
  if (run.chargeStatus) details.push(CHARGE_STATUS[run.chargeStatus]);
  return h(
    "li",
    { class: "agent-session-card", dataset: { workRun: run.status } },
    h(
      "div",
      { class: "agent-session-title-row" },
      h("h3", { class: "agent-session-title", text: run.title }),
      badge(...RUN_STATUS[run.status]),
    ),
    h("p", { class: "agent-recommend-help", text: details.join(" · ") }),
  );
}

type HistoryState = "idle" | "loading" | "empty" | "ready" | "unavailable" | "error" | "role-changed";

export function createWorkHistoryView(bridge: DebugBridge, openRecommendation: () => void) {
  const el = h("div", { class: "agent-pane", dataset: { agentPane: "work", state: "idle" }, hidden: true });
  const body = h("div", { class: "view-scroll plugin-body work-history-body" });
  const handoff = button({ label: "去帮我选", variant: "field", onClick: openRecommendation });
  handoff.dataset.workHandoff = "";
  const availability = card(
    "work-history-availability",
    h(
      "div",
      { class: "setting-copy" },
      h("h2", { id: "work-history-availability", class: "setting-title", text: "当前没有可用的任务执行器" }),
      h("p", { class: "setting-sub", text: "可以复制任务说明，手动交给 Agent。" }),
    ),
    handoff,
  );
  const status = h("p", { id: "work-history-status", class: "agent-session-empty", role: "status", hidden: true });
  const list = h("ul", { class: "agent-session-list work-history-list", ariaLabel: "当前数字人的委托记录", hidden: true });
  body.append(availability, status, list);
  el.append(body);

  let active = false;
  let currentRole: RoleStamp | undefined;
  let requestSequence = 0;

  const render = (state: HistoryState, message = "", runs: WorkHistoryRunView[] = []): void => {
    status.textContent = message;
    status.hidden = !message;
    list.replaceChildren(...runs.map(runCard));
    list.hidden = runs.length === 0;
    el.dataset.state = state;
  };

  const refresh = async (): Promise<void> => {
    if (!active) return;
    const sequence = ++requestSequence;
    const expected = currentRole;
    if (typeof bridge.getWorkHistory !== "function") {
      render("unavailable", "当前版本暂无法查看委托记录。");
      return;
    }
    if (!expected) {
      render("role-changed", "请选择一位数字人查看委托记录。");
      return;
    }
    render("loading", "正在读取委托记录…");
    try {
      const result = await bridge.getWorkHistory(expected);
      if (sequence !== requestSequence) return;
      if (result.kind === "error") {
        render("error", "委托记录读取失败，请刷新重试。");
        return;
      }
      if (result.kind === "role-changed" || !workRoleStampEquals(result.roleStamp, expected)) {
        render("role-changed", "当前数字人或设定已变化，请刷新重试。");
        return;
      }
      const summary: string[] = [];
      if (!result.runs.length) summary.push("当前数字人还没有委托记录。");
      if (result.totalRuns > result.runs.length) {
        summary.push(`当前数字人共有 ${result.totalRuns} 条记录，显示最近 ${result.runs.length} 条。`);
      }
      if (result.globalActiveRuns > 0) summary.push(`全局有 ${result.globalActiveRuns} 项委托尚未结束。`);
      render(result.runs.length ? "ready" : "empty", summary.join(" "), result.runs);
    } catch {
      if (sequence === requestSequence) render("error", "委托记录读取失败，请刷新重试。");
    }
  };

  return {
    el,
    refresh,
    setActive(value: boolean): void {
      if (active === value) return;
      active = value;
      if (value) {
        void refresh();
      } else {
        requestSequence += 1;
        render("idle");
      }
    },
    update(stamp: RoleStamp | undefined): void {
      const nextRole = stamp?.runtimeNonce ? stamp : undefined;
      if (currentRole === nextRole || workRoleStampEquals(currentRole, nextRole)) return;
      currentRole = nextRole;
      if (active) void refresh();
    },
  };
}
