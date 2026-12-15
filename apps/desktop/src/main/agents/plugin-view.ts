/**
 * 接入插件视图组装。
 *
 * 插件元数据、状态与动作都由各 Agent 自己的 `pluginConnection` 提供；这里只把它们
 * 翻译成面板统一消费的 `AgentPluginView`，不出现任何具体 Agent 的分支。
 */

import type {
  AgentPluginActionId,
  AgentPluginView,
  AgentSessionSummary,
  AgentStatus,
} from "../../shared/ipc";
import type {
  AgentPluginDefinition,
  AgentPluginInspection,
  AgentPluginRuntimeInfo,
} from "./types";

export interface PluginViewInput {
  agents: AgentStatus;
  definitions: AgentPluginDefinition[];
}

/** 会话按“活跃优先、其次最近更新”排序，详情页直接展示这个顺序。 */
function sortSessions(list: AgentSessionSummary[]): AgentSessionSummary[] {
  return [...list].sort(
    (a, b) => Number(b.active) - Number(a.active) || b.updatedAt - a.updatedAt,
  );
}

function sessionsOf(agents: AgentStatus, id: string): AgentSessionSummary[] {
  return sortSessions(agents.sessions.filter((s) => s.adapterId === id));
}

function stripUnavailable(
  actions: readonly AgentPluginActionId[],
  allowed: boolean,
): AgentPluginActionId[] {
  return actions.filter((action) => allowed || (action !== "link" && action !== "unlink"));
}

function fallbackStatus(
  kind: AgentPluginView["kind"],
  adapter: AgentStatus["adapters"][number] | undefined,
): string {
  if (adapter?.detail) return adapter.detail;
  if (adapter?.running) return kind === "observer" ? "只读观察" : "运行中";
  if (adapter?.available) return kind === "observer" ? "只读观察 · 可用" : "可用";
  return "未探测";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pluginView(
  def: AgentPluginDefinition,
  input: PluginViewInput,
): Promise<AgentPluginView> {
  const descriptor = def.plugin.descriptor;
  const adapter = input.agents.adapters.find((a) => a.id === def.id);
  const linked = adapter?.enabled === true && input.agents.linkedAdapterId === def.id;
  const runtime: AgentPluginRuntimeInfo = {
    available: adapter?.available ?? false,
    running: adapter?.running ?? false,
    ...(adapter?.detail ? { detail: adapter.detail } : {}),
    ...(adapter?.lastError ? { lastError: adapter.lastError } : {}),
  };
  let inspected: AgentPluginInspection = {};
  try {
    inspected = (await def.plugin.inspect(runtime)) ?? {};
  } catch (error) {
    inspected = { error: errorText(error) };
  }

  const status = inspected.status ?? fallbackStatus(descriptor.kind, adapter);
  const error = inspected.error ?? adapter?.lastError;
  const supportsApprovals = descriptor.capabilities?.includes("approvals") === true;
  const supportsCancel = descriptor.capabilities?.includes("cancel-session") === true;
  return {
    id: def.id,
    name: def.name,
    kind: descriptor.kind,
    summary: descriptor.summary,
    ...(descriptor.observePath ? { location: descriptor.observePath } : {}),
    install: descriptor.installSteps?.length
      ? { type: "bridge", steps: [...descriptor.installSteps] }
      : { type: "bundled" },
    linked,
    available: adapter?.available ?? false,
    running: adapter?.running ?? false,
    status,
    ...(inspected.version ? { version: inspected.version } : {}),
    ...(inspected.latestVersion ? { latestVersion: inspected.latestVersion } : {}),
    updateAvailable: inspected.updateAvailable === true,
    ...(error ? { error } : {}),
    sessions: sessionsOf(input.agents, def.id),
    ...(supportsApprovals && inspected.approvals ? { approvals: inspected.approvals } : {}),
    ...(supportsCancel && inspected.canCancelSessions === true
      ? { canCancelSessions: true }
      : {}),
    ...(descriptor.actionLabels ? { actionLabels: descriptor.actionLabels } : {}),
    actions: stripUnavailable(descriptor.actions, input.agents.enabled),
  };
}

export async function buildAgentPlugins(input: PluginViewInput): Promise<AgentPluginView[]> {
  return Promise.all(input.definitions.map((def) => pluginView(def, input)));
}
