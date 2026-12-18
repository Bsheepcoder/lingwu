/**
 * 随应用维护的 Agent 产品目录与实时本机事实叠加。
 *
 * 目录只保存已核对的产品声明；安装、链接与连接状态每轮从 AgentHost / 插件视图读取。
 * 当前没有可信的产品安装探测，因此 productInstalled 始终是 unknown。
 */

import {
  buildAgentCatalogSnapshot,
  parseAgentCatalog,
  recommendAgents,
  type AgentCatalogEntry,
  type AgentCatalogItem,
  type AgentCatalogSnapshot,
  type AgentLocalFact,
  type AgentPlatform,
  type AgentRecommendationRequest,
  type AgentRecommendationResult,
} from "@desktop-pet/core";

import type { AgentPluginView, AgentStatus } from "../../shared/ipc";
import { BUILTIN_AGENT_CATALOG_RAW } from "../../shared/agent-catalog-data";

export function agentPlatformForNode(platform: NodeJS.Platform): AgentPlatform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

export function builtinAgentCatalogEntries(
  now: number,
  raw: readonly unknown[] = BUILTIN_AGENT_CATALOG_RAW,
): AgentCatalogEntry[] {
  return parseAgentCatalog(raw, now);
}

export function buildAgentLocalFacts(options: {
  entries: readonly AgentCatalogEntry[];
  status: AgentStatus;
  plugins: readonly AgentPluginView[];
  now: number;
  pluginsObservedAt?: number;
}): AgentLocalFact[] {
  const pluginById = new Map(options.plugins.map((plugin) => [plugin.id, plugin]));
  const adapterById = new Map(options.status.adapters.map((adapter) => [adapter.id, adapter]));
  const enabled = options.status.enabled === true;
  return options.entries.map((entry) => {
    const plugin = pluginById.get(entry.id);
    const adapter = adapterById.get(entry.id);
    const connectorSupported = Boolean(plugin || adapter);
    const linked = enabled && options.status.linkedAdapterId === entry.id;
    const connected = linked && (plugin ? plugin.connected === true : adapter?.running === true);
    return {
      catalogId: entry.id,
      connectorSupported,
      connectorInstalled: plugin?.installed === true,
      linked,
      connected,
      productInstalled: "unknown",
      observedAt: plugin ? options.pluginsObservedAt ?? options.now : options.now,
    };
  });
}

export function buildHostAgentCatalogSnapshot(options: {
  now: number;
  platform: AgentPlatform;
  status: AgentStatus;
  plugins: readonly AgentPluginView[];
  entries?: readonly AgentCatalogEntry[];
  pluginsObservedAt?: number;
}): AgentCatalogSnapshot {
  const entries = options.entries ?? builtinAgentCatalogEntries(options.now);
  return buildAgentCatalogSnapshot({
    entries,
    facts: buildAgentLocalFacts({
      entries,
      status: options.status,
      plugins: options.plugins,
      now: options.now,
      pluginsObservedAt: options.pluginsObservedAt,
    }),
    now: options.now,
    platform: options.platform,
  });
}

export function recommendHostAgents(options: {
  request: AgentRecommendationRequest;
  now: number;
  platform: AgentPlatform;
  status: AgentStatus;
  plugins: readonly AgentPluginView[];
  entries?: readonly AgentCatalogEntry[];
  pluginsObservedAt?: number;
}): AgentRecommendationResult {
  const snapshot = buildHostAgentCatalogSnapshot(options);
  return recommendAgents(options.request, {
    items: snapshot.items,
    now: options.now,
    platform: options.platform,
  });
}

export function catalogItemFor(
  snapshot: AgentCatalogSnapshot,
  catalogId: string,
): AgentCatalogItem | undefined {
  return snapshot.items.find((item) => item.entry.id === catalogId);
}
