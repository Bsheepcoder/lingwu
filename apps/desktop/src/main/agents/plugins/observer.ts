/**
 * 按需安装到灵坞本机的只读观察插件。
 *
 * 默认不安装；用户连接对应 Agent 时由统一生命周期写入安装账本。插件本身
 * 只把适配器运行态翻译成统一状态，不写 Agent 的任何文件。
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
  const actions = opts.actions ?? ["link", "unlink", "uninstall"];
  return {
    descriptor: {
      kind: "observer",
      summary: opts.summary,
      observePath: opts.observePath,
      actions,
      ...(opts.actionLabels ? { actionLabels: opts.actionLabels } : {}),
    },
    inspect: (runtime: AgentPluginRuntimeInfo): AgentPluginInspection => ({
      installed: runtime.running,
      connected: runtime.running,
      ...(runtime.detail ? { status: runtime.detail } : {}),
      ...(runtime.lastError ? { error: runtime.lastError } : {}),
    }),
    prepare: async (): Promise<AgentCommandResult> => ({
      ok: true,
      message: "只读观察插件已准备安装",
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
