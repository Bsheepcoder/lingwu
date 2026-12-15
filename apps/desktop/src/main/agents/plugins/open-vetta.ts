/**
 * open-vetta 的连接插件（lingwu-plugin-vetta）。
 *
 * 插件由 open-vetta 侧安装并主动上报；这里只做版本检查、安装包下载与安装引导。
 * 替换 open-vetta 的插件实现时，只换这个连接插件，不改适配器和面板。
 */

import type {
  AgentCommandResult,
  AgentPluginActionId,
} from "../../../shared/ipc";
import type {
  AdapterHandshake,
  PluginVettaService,
} from "../plugin-vetta";
import type {
  AgentConnectionPlugin,
  AgentPluginActionPayload,
  AgentPluginInspection,
} from "../types";

export interface OpenVettaPluginOptions {
  /** 插件 Release 检查与下载服务；没有时退化为只声明连接方式。 */
  service?: PluginVettaService;
  /** 从 open-vetta 适配器读取握手信息，只信插件自己上报的版本。 */
  handshake?: () => AdapterHandshake;
  /** 由宿主提供的「打开安装包目录」动作；失败时抛错。 */
  openFolder?: (folder: string) => Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createOpenVettaPlugin(opts: OpenVettaPluginOptions = {}): AgentConnectionPlugin {
  const actions: AgentPluginActionId[] = ["link", "unlink", "uninstall"];
  if (opts.service) actions.push("check", "install");
  if (opts.service && opts.openFolder) actions.push("open-folder");

  const readStatus = () =>
    opts.service?.status(
      opts.handshake?.() ?? {
        connected: false,
      },
    );

  const inspect = (runtime: {
    available: boolean;
    running: boolean;
    detail?: string;
    lastError?: string;
  }): AgentPluginInspection => {
    const p = readStatus();
    if (!p) {
      return {
        installed: false,
        connected: false,
        ...(runtime.detail ? { status: runtime.detail } : {}),
        ...(runtime.lastError ? { error: runtime.lastError } : {}),
      };
    }
    const status = p.connected
      ? `已连接${p.boundPort ? ` · 端口 ${p.boundPort}` : ""}${
          p.installedVersion ? ` · 插件 v${p.installedVersion}` : ""
        }`
      : p.downloadedPath
        ? "安装包已下载并校验 · 等待在 Vetta Desktop 安装并链接"
        : "尚未安装连接插件";
    return {
      status,
      installed: Boolean(p.downloadedPath || p.connected),
      connected: p.connected,
      ...(p.installedVersion ? { version: p.installedVersion } : {}),
      ...(p.latestVersion ? { latestVersion: p.latestVersion } : {}),
      updateAvailable: p.updateAvailable,
      ...(p.downloadedPath && !p.connected ? { externalInstallRequired: true } : {}),
      ...(p.error ? { error: p.error } : runtime.lastError ? { error: runtime.lastError } : {}),
    };
  };

  const preparePackage = async (): Promise<AgentCommandResult> => {
    if (!opts.service) return { ok: false, message: "未配置 open-vetta 插件服务" };
    const existing = readStatus();
    if (existing?.connected) {
      return { ok: true, message: "Vetta 连接插件已连接" };
    }
    if (existing?.downloadedPath && !existing.error) {
      return {
        ok: true,
        message: "安装包已下载并校验，等待在 Vetta Desktop 安装",
      };
    }
    await opts.service.check();
    await opts.service.download();
    const state = readStatus();
    if (state?.error) return { ok: false, message: state.error };
    if (state?.connected) {
      return { ok: true, message: "Vetta 连接插件已连接" };
    }
    if (state?.downloadedPath) {
      return {
        ok: true,
        message: "安装包已下载并校验，等待在 Vetta Desktop 安装",
      };
    }
    return { ok: false, message: "没有获取到可用的 Vetta 插件安装包" };
  };

  const installPackage = async (): Promise<AgentCommandResult> => {
    if (!opts.service) return { ok: false, message: "未配置 open-vetta 插件服务" };
    await opts.service.download();
    const state = readStatus();
    return {
      ok: !state?.error,
      message:
        state?.error ??
        (state?.downloadedPath
          ? "安装包已下载并校验，等待在 Vetta Desktop 安装"
          : "安装包下载完成"),
    };
  };

  const execute = async (
    action: AgentPluginActionId,
    _payload?: AgentPluginActionPayload,
  ): Promise<AgentCommandResult> => {
    if (!opts.service) {
      return { ok: false, message: "未配置 open-vetta 插件服务" };
    }
    if (action === "check") {
      await opts.service.check();
      const state = readStatus();
      return {
        ok: !state?.error,
        message: state?.error ?? `最新插件 v${state?.latestVersion ?? "未知"}`,
      };
    }
    if (action === "install") {
      return installPackage();
    }
    if (action === "open-folder") {
      if (!opts.openFolder) return { ok: false, message: "未配置打开文件夹的方式" };
      try {
        await opts.openFolder(opts.service.folder());
        return { ok: true, message: "已打开插件安装包所在文件夹" };
      } catch (error) {
        return { ok: false, message: `打开文件夹失败：${errorText(error)}` };
      }
    }
    return { ok: false, message: `open-vetta 不支持动作：${action}` };
  };

  return {
    descriptor: {
      kind: "reporter",
      summary: "由 Vetta 侧安装 lingwu-plugin-vetta，通过它自己的桥接协议主动上报会话与状态。",
      installSteps: [
        "下载 lingwu-plugin-vetta 安装包",
        "在 Vetta Desktop → 设置 → 插件 → 选择本地 .vettapkg 安装并授权",
        "回到灵坞链接本插件；插件会自动发现本机端口，无需配对码或令牌",
      ],
      actions,
      actionLabels: {
        check: "检查插件更新",
        install: "下载安装包",
        "open-folder": "打开所在文件夹",
      },
    },
    inspect,
    prepare: preparePackage,
    execute,
    uninstall: async () => {
      if (!opts.service) return { ok: true, message: "本机连接插件已卸载" };
      try {
        await opts.service.removeDownload();
        return { ok: true, message: "已卸载连接插件并清理本机安装包" };
      } catch (error) {
        return { ok: false, message: `卸载插件失败：${errorText(error)}` };
      }
    },
  };
}
