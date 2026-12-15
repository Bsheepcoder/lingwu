/**
 * DeepSeek Harness 的连接插件。
 *
 * 连接时按需安装灵坞本机的只读观察插件；可选的 lingwu-plugin-dsh 由这里负责检查、
 * 安装、审批与会话控制。适配器只注入桥接客户端与插件服务，灵坞其余层只看到统一
 * 的连接插件接口。
 */

import type {
  AgentCommandResult,
  AgentPluginActionId,
} from "../../../shared/ipc";
import type { DshBridgeClient } from "../dsh-bridge";
import type { DshPluginService } from "../dsh-plugin";
import type {
  AgentConnectionPlugin,
  AgentPluginActionPayload,
  AgentPluginCapability,
  AgentPluginInspection,
  AgentPluginRuntimeInfo,
} from "../types";

export interface DeepSeekHarnessPluginOptions {
  /** 桥接插件的安装/更新服务；没有时退化为纯只读观察。 */
  service?: DshPluginService;
  /** 已安装的 lingwu-plugin-dsh 的实时桥接；用于审批与终止回合。 */
  bridge?: DshBridgeClient;
  /** 由宿主提供的「打开 DeepSeek Harness」动作。 */
  openAgent?: () => Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createDeepSeekHarnessPlugin(
  opts: DeepSeekHarnessPluginOptions = {},
): AgentConnectionPlugin {
  const actions: AgentPluginActionId[] = ["link", "unlink", "uninstall"];
  if (opts.service) actions.push("check", "install");
  if (opts.openAgent) actions.push("open");
  if (opts.bridge) actions.push("cancel-session");
  const capabilities: AgentPluginCapability[] = opts.bridge
    ? ["approvals", "cancel-session"]
    : [];

  const inspect = async (runtime: AgentPluginRuntimeInfo): Promise<AgentPluginInspection> => {
    const bridge = opts.bridge?.snapshot();
    const connected = bridge?.connected === true;
    let state: AgentPluginInspection = {
      installed: runtime.running,
      connected: runtime.running,
      ...(runtime.detail ? { status: runtime.detail } : {}),
      ...(runtime.lastError ? { error: runtime.lastError } : {}),
    };

    if (opts.service) {
      const p = await opts.service.status();
      const parts: string[] = [];
      if (runtime.detail) parts.push(runtime.detail);
      if (!p.profileReady) parts.push("先启动一次 DeepSeek Harness 生成 desktop profile");
      if (!p.installed) parts.push("可选桥接插件未安装");
      else {
        parts.push(`可选桥接插件 v${p.installedVersion ?? "?"}`);
        if (p.updateAvailable) parts.push(`有更新 v${p.latestVersion}`);
        if (!p.enabled) parts.push("未登记到 desktop profile（重装可修复）");
      }
      if (p.restartRequired) parts.push("重启 DSH 后生效");
      state = {
        installed: p.installed || runtime.running,
        connected: runtime.running,
        ...(parts.length ? { status: parts.join(" · ") } : {}),
        ...(p.installedVersion ? { version: p.installedVersion } : {}),
        ...(p.latestVersion ? { latestVersion: p.latestVersion } : {}),
        updateAvailable: p.updateAvailable,
        ...(p.restartRequired ? { restartRequired: true } : {}),
        ...(p.error ? { error: p.error } : runtime.lastError ? { error: runtime.lastError } : {}),
      };
    }

    if (connected && bridge) {
      state.approvals = bridge.approvals;
      state.canCancelSessions = true;
    }
    if (bridge && !bridge.connected && bridge.error) {
      const bridgeIssue = `桥接异常：${bridge.error}`;
      state = {
        ...state,
        status: state.status ? `${state.status} · ${bridgeIssue}` : bridgeIssue,
        error: state.error ? `${state.error}；${bridgeIssue}` : bridgeIssue,
      };
    }
    return state;
  };

  const execute = async (
    action: AgentPluginActionId,
    payload?: AgentPluginActionPayload,
  ): Promise<AgentCommandResult> => {
    if (action === "check") {
      if (!opts.service) return { ok: false, message: "未配置 DeepSeek Harness 插件服务" };
      const result = await opts.service.check();
      return { ok: result.ok, message: result.message };
    }
    if (action === "install") {
      if (!opts.service) return { ok: false, message: "未配置 DeepSeek Harness 插件服务" };
      const result = await opts.service.install();
      return { ok: result.ok, message: result.message };
    }
    if (action === "open") {
      if (!opts.openAgent) return { ok: false, message: "未配置打开 DeepSeek Harness 的方式" };
      try {
        await opts.openAgent();
        return { ok: true, message: "已打开 DeepSeek Harness" };
      } catch (error) {
        return { ok: false, message: `打开 DeepSeek Harness 失败：${errorText(error)}` };
      }
    }
    if (action === "cancel-session") {
      if (!opts.bridge) return { ok: false, message: "桥接插件未连接，无法终止会话" };
      const sessionId = payload?.sessionId?.trim();
      if (!sessionId) return { ok: false, message: "缺少会话 id" };
      return opts.bridge.cancel(sessionId);
    }
    return { ok: false, message: `DeepSeek Harness 不支持动作：${action}` };
  };

  return {
    descriptor: {
      kind: "observer",
      summary:
        "连接时安装本机观察插件，只读会话投影；可另装桥接插件读取审批与过程，并支持终止回合。",
      observePath: "~/.dsh/storages/session_projcache/sessions",
      actions,
      actionLabels: {
        check: "检查插件更新",
        install: "安装桥接插件",
        open: "打开 DeepSeek Harness",
      },
      capabilities,
    },
    inspect,
    prepare: async () => ({
      ok: true,
      message: "只读观察插件已准备安装，可随后读取 DeepSeek Harness 会话投影",
    }),
    execute,
  };
}
