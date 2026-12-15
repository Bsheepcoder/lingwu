/**
 * 随灵坞内置的只读观察插件。
 *
 * 只负责把适配器的运行态翻译成统一状态；不写 Agent 的任何文件，也没有额外动作。
 */

import type { AgentCommandResult, AgentPluginActionId } from "../../../shared/ipc";
import type {
  AgentConnectionPlugin,
  AgentPluginActionPayload,
  AgentPluginInspection,
  AgentPluginRuntimeInfo,
} from "../types";

export interface ObserverPluginOptions {
  summary: string;
  observePath: string;
  actions?: AgentPluginActionId[];
  actionLabels?: Partial<Record<AgentPluginActionId, string>>;
}

export function createObserverPlugin(opts: ObserverPluginOptions): AgentConnectionPlugin {
  const actions = opts.actions ?? ["link", "unlink"];
  return {
    descriptor: {
      kind: "observer",
      summary: opts.summary,
      observePath: opts.observePath,
      actions,
      ...(opts.actionLabels ? { actionLabels: opts.actionLabels } : {}),
    },
    inspect: (runtime: AgentPluginRuntimeInfo): AgentPluginInspection => ({
      ...(runtime.detail ? { status: runtime.detail } : {}),
      ...(runtime.lastError ? { error: runtime.lastError } : {}),
    }),
    execute: async (
      action: AgentPluginActionId,
      _payload?: AgentPluginActionPayload,
    ): Promise<AgentCommandResult> => ({
      ok: false,
      message: `只读观察插件不支持动作：${action}`,
    }),
  };
}
