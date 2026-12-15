/**
 * open-vetta 的连接插件（lingwu-plugin-vetta）。
 *
 * 插件由 open-vetta 侧安装并主动上报；灵坞只提供可复制的安装提示词，交给对应 Agent
 * 自行下载安装，不在本机下载或写入插件包。替换 open-vetta 的插件实现时，只换这个
 * 连接插件，不改适配器和面板。
 */

import type {
  AgentCommandResult,
  AgentPluginActionId,
} from "../../../shared/ipc";
import {
  VETTA_PLUGIN_ID,
  VETTA_PLUGIN_REPO,
  type AdapterHandshake,
  type PluginVettaService,
} from "../plugin-vetta";
import type {
  AgentConnectionPlugin,
  AgentPluginActionPayload,
  AgentPluginInspection,
} from "../types";

export const OPEN_VETTA_INSTALL_PROMPT = [
  `请为本机的灵坞安装 open-vetta 主动上报插件 ${VETTA_PLUGIN_ID}：`,
  `1. 打开 https://github.com/${VETTA_PLUGIN_REPO} 并阅读当前安装说明。`,
  "2. 获取最新 Release 的 latest.json，确认 id 为 lingwu-plugin-vetta，按 minHostVersion 检查 open-vetta 版本，再下载 asset.url 指向的 .vettapkg，并校验文件大小与 asset.sha256。",
  "3. 使用 open-vetta 支持的插件安装方式安装并授权启用；若支持本地包导入，可在 open-vetta 的「设置 → 插件」中导入该 .vettapkg。",
  "4. 插件只向本机 127.0.0.1:18731–18740 上报会话状态，不需要配对码或 token。",
  "完成后请回复已安装的插件版本与连接结果，并保持灵坞的 open-vetta 接入处于启用状态。",
].join("\n");

export interface OpenVettaPluginOptions {
  /** 插件 Release 检查服务；没有时退化为只声明连接方式。 */
  service?: PluginVettaService;
  /** 从 open-vetta 适配器读取握手信息，只信插件自己上报的版本。 */
  handshake?: () => AdapterHandshake;
  /** 把安装提示词写入系统剪贴板；由宿主注入，插件本身不依赖 Electron。 */
  copyText?: (text: string) => void | Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createOpenVettaPlugin(opts: OpenVettaPluginOptions = {}): AgentConnectionPlugin {
  const actions: AgentPluginActionId[] = ["link", "unlink", "copy-prompt"];
  if (opts.service) actions.push("check");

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
    const handshake = opts.handshake?.() ?? { connected: false };
    const p = opts.service?.status(handshake);
    const connected = p?.connected ?? handshake.connected;
    if (connected) {
      const installedVersion = p?.installedVersion ?? handshake.installedVersion;
      const boundPort = p?.boundPort ?? handshake.boundPort;
      return {
        status: `已连接${boundPort ? ` · 端口 ${boundPort}` : ""}${
          installedVersion ? ` · 插件 v${installedVersion}` : ""
        }`,
        installed: true,
        connected: true,
        ...(installedVersion ? { version: installedVersion } : {}),
        ...(p?.latestVersion ? { latestVersion: p.latestVersion } : {}),
        updateAvailable: p?.updateAvailable === true,
        ...(p?.error ? { error: p.error } : runtime.lastError ? { error: runtime.lastError } : {}),
      };
    }
    const latest = p?.latestVersion ? ` · 最新 v${p.latestVersion}` : "";
    return {
      status: `等待 Agent 安装并连接 ${VETTA_PLUGIN_ID}${latest} · 可复制安装提示词`,
      installed: false,
      connected: false,
      ...(p?.latestVersion ? { latestVersion: p.latestVersion } : {}),
      ...(p?.error ? { error: p.error } : runtime.lastError ? { error: runtime.lastError } : {}),
    };
  };

  const execute = async (
    action: AgentPluginActionId,
    _payload?: AgentPluginActionPayload,
  ): Promise<AgentCommandResult> => {
    if (action === "copy-prompt") {
      if (!opts.copyText) return { ok: false, message: "未配置剪贴板，无法复制安装提示词" };
      try {
        await opts.copyText(OPEN_VETTA_INSTALL_PROMPT);
      } catch (error) {
        return { ok: false, message: `复制安装提示词失败：${errorText(error)}` };
      }
      const state = readStatus();
      const updateHint =
        state?.updateAvailable && state.latestVersion ? `（最新 v${state.latestVersion}）` : "";
      return {
        ok: true,
        message: `已复制安装提示词${updateHint}，请粘贴给 open-vetta Agent 完成安装或更新`,
      };
    }
    if (action === "check") {
      if (!opts.service) return { ok: false, message: "未配置 open-vetta 插件服务" };
      await opts.service.check();
      const state = readStatus();
      return {
        ok: !state?.error,
        message: state?.error ?? `最新插件 v${state?.latestVersion ?? "未知"}`,
      };
    }
    return { ok: false, message: `open-vetta 不支持动作：${action}` };
  };

  return {
    descriptor: {
      kind: "reporter",
      installMode: "prompt",
      installPrompt: OPEN_VETTA_INSTALL_PROMPT,
      summary: "由 open-vetta 侧安装 lingwu-plugin-vetta 并主动上报；灵坞只提供可复制的安装提示词，不在本机下载插件包。",
      installSteps: [
        "点击「复制安装提示词」，把完整提示词粘贴给 open-vetta Agent",
        "由 Agent 按仓库说明下载并校验 lingwu-plugin-vetta 安装包，在 open-vetta 中安装并授权",
        "插件握手成功后灵坞会自动连接，无需配对码或令牌",
      ],
      actions,
      actionLabels: {
        check: "检查插件更新",
        "copy-prompt": "复制安装提示词",
      },
    },
    inspect,
    execute,
  };
}
