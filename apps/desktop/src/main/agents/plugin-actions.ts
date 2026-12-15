/**
 * 统一的 Agent 插件动作入口。
 *
 * 面板只调用 `runAgentPluginAction(pluginId, action, payload)`；编排层把动作交给该
 * Agent 自己的连接插件执行。替换插件实现不需要改 IPC 或面板。
 */

import type {
  AgentCommandResult,
  AgentPluginActionId,
} from "../../shared/ipc";
import type {
  AgentPluginActionPayload,
  AgentPluginDefinition,
} from "./types";

export type { AgentPluginActionPayload } from "./types";

const ACTIONS: readonly AgentPluginActionId[] = [
  "link",
  "unlink",
  "uninstall",
  "check",
  "install",
  "open",
  "cancel-session",
  "open-folder",
  "copy-prompt",
];

export function isAgentPluginActionId(value: unknown): value is AgentPluginActionId {
  return typeof value === "string" && ACTIONS.includes(value as AgentPluginActionId);
}

export async function dispatchAgentPluginAction(
  definitions: readonly AgentPluginDefinition[],
  pluginId: string,
  action: AgentPluginActionId,
  payload?: AgentPluginActionPayload,
): Promise<AgentCommandResult> {
  if (action === "link" || action === "unlink" || action === "uninstall") {
    return { ok: false, message: "链接切换由 Agent 接入总控处理" };
  }
  const definition = definitions.find((item) => item.id === pluginId);
  if (!definition) return { ok: false, message: `未找到插件 ${pluginId}` };
  if (!definition.plugin.descriptor.actions.includes(action)) {
    return { ok: false, message: `${definition.name} 不支持动作：${action}` };
  }
  try {
    return await definition.plugin.execute(action, payload);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
