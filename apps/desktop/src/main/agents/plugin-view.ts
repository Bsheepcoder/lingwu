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
import type { AgentIconDataUrl } from "../../shared/agent-icons";
import type {
  AgentPluginDefinition,
  AgentPluginInspection,
  AgentPluginRuntimeInfo,
} from "./types";

export interface PluginViewInput {
  agents: AgentStatus;
  definitions: AgentPluginDefinition[];
  inspectTimeoutMs?: number;
  /** 本机插件安装账本；生产路径传入。未传时由插件 inspect 自己声明。 */
  isPluginInstalled?: (id: string) => boolean;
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

async function inspectPlugin(
  definition: AgentPluginDefinition,
  runtime: AgentPluginRuntimeInfo,
  timeoutMs = 500,
): Promise<AgentPluginInspection> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      definition.plugin.inspect(runtime),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("插件检查超时，请刷新后重试")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function safeAgentIcon(value: unknown): AgentIconDataUrl | undefined {
  if (typeof value !== "string") return undefined;
  const icon = value.trim();
  if (!icon.startsWith("data:image/svg+xml;charset=utf-8,")) return undefined;
  return icon.length > "data:image/svg+xml;charset=utf-8,".length
    ? (icon as AgentIconDataUrl)
    : undefined;
}

async function pluginView(
  def: AgentPluginDefinition,
  input: PluginViewInput,
): Promise<AgentPluginView> {
  const descriptor = def.plugin.descriptor;
  const adapter = input.agents.adapters.find((a) => a.id === def.id);
  const trackedInstall = input.isPluginInstalled?.(def.id);
  const promptMode = descriptor.installMode === "prompt";
  const linked =
    input.agents.enabled &&
    (promptMode || trackedInstall !== false) &&
    adapter?.enabled === true &&
    input.agents.linkedAdapterId === def.id;
  const runtime: AgentPluginRuntimeInfo = {
    available: adapter?.available ?? false,
    running: adapter?.running ?? false,
    ...(adapter?.detail ? { detail: adapter.detail } : {}),
    ...(adapter?.lastError ? { lastError: adapter.lastError } : {}),
  };
  let inspected: AgentPluginInspection = {};
  let inspectionFailure: string | undefined;
  try {
    const result = await inspectPlugin(def, runtime, input.inspectTimeoutMs);
    if (!result) throw new Error("插件检查没有返回状态");
    inspected = result;
  } catch (error) {
    inspectionFailure = errorText(error) || "插件检查失败";
    inspected = { connected: false, error: inspectionFailure };
  }

  const installed = promptMode
    ? (inspected.installed ?? inspected.connected === true)
    : (trackedInstall ?? inspected.installed === true);
  const connected = promptMode
    ? inspected.connected === true
    : installed && (inspected.connected ?? (adapter?.running ?? false));
  const inspectedStatus = inspected.status?.trim();
  const uninstalledStatus =
    inspectedStatus && /^(?:连接插件)?尚未安装|^未安装连接插件/.test(inspectedStatus)
      ? inspectedStatus
      : inspectedStatus
        ? `连接插件尚未安装 · ${inspectedStatus}`
        : adapter?.available
          ? "连接插件尚未安装 · 连接时按需准备"
          : `连接插件尚未安装 · ${adapter?.detail ?? "未检测到对应 Agent"}`;
  const status = promptMode
    ? (inspectedStatus ?? fallbackStatus(descriptor.kind, adapter))
    : installed
      ? (inspectedStatus ?? fallbackStatus(descriptor.kind, adapter))
      : uninstalledStatus;
  const error = promptMode
    ? (inspected.error ?? adapter?.lastError)
    : installed
      ? (inspected.error ?? adapter?.lastError)
      : inspected.error;
  const supportsApprovals = descriptor.capabilities?.includes("approvals") === true;
  const supportsCancel = descriptor.capabilities?.includes("cancel-session") === true;
  const icon = safeAgentIcon(def.icon);
  return {
    id: def.id,
    name: def.name,
    ...(icon ? { icon } : {}),
    kind: descriptor.kind,
    summary: descriptor.summary,
    ...(descriptor.observePath ? { location: descriptor.observePath } : {}),
    install:
      promptMode && descriptor.installPrompt
        ? {
            type: "prompt",
            steps: [...(descriptor.installSteps ?? [])],
            prompt: descriptor.installPrompt,
          }
        : { type: "local" },
    installed,
    connected,
    linked,
    available: adapter?.available ?? false,
    running: adapter?.running ?? false,
    status: inspectionFailure ?? status,
    ...(inspected.version ? { version: inspected.version } : {}),
    ...(inspected.latestVersion ? { latestVersion: inspected.latestVersion } : {}),
    updateAvailable: inspected.updateAvailable === true,
    ...(inspected.restartRequired ? { restartRequired: true } : {}),
    ...(error ? { error } : {}),
    sessions: sessionsOf(input.agents, def.id),
    ...(linked && connected && supportsApprovals && inspected.approvals ? { approvals: inspected.approvals } : {}),
    ...(linked && connected && supportsCancel && inspected.canCancelSessions === true
      ? { canCancelSessions: true }
      : {}),
    ...(!inspectionFailure && descriptor.actionLabels ? { actionLabels: descriptor.actionLabels } : {}),
    actions: inspectionFailure ? [] : stripUnavailable(descriptor.actions, input.agents.enabled),
  };
}

export async function buildAgentPlugins(input: PluginViewInput): Promise<AgentPluginView[]> {
  return Promise.all(input.definitions.map((def) => pluginView(def, input)));
}
