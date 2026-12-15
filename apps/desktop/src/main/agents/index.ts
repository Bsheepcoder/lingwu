/**
 * Agent 接入的唯一装配点。
 *
 * 新增内置 Agent 只在这里 `register` 一个适配器；编排层与表现层都不用改。
 */

import type { PanelSettings } from "../../shared/ipc";
import type { AgentFacts } from "../../shared/perception";
import type { StateHost } from "../state-host";
import { AgentHost } from "./agent-host";
import { CodexAdapter } from "./adapters/codex";
import { DeepSeekHarnessAdapter } from "./adapters/deepseek-harness";
import {
  OpenVettaAdapter,
  type OpenVettaAdapterOptions,
} from "./adapters/open-vetta";
import type { DshBridgeClient } from "./dsh-bridge";
import type { DshPluginService } from "./dsh-plugin";
import type { AgentConnectionPlugin } from "./types";
import { normalizeAgents } from "../settings";

export { AgentHost } from "./agent-host";

export type BuiltinAgentId = "deepseek-harness" | "codex" | "open-vetta";

export interface CreateAgentHostOptions {
  host: StateHost;
  settings: () => PanelSettings;
  onChange?: () => void;
  /** 会话投影给感知层（AgentFacts）；感知服务晚于本函数创建时用闭包读取。 */
  onSessions?: (facts: AgentFacts[]) => void;
  /** 本机插件安装账本；未安装的 Agent 即使配置里残留链接也不会启动。 */
  isPluginInstalled?: (id: string) => boolean;
  /** lingwu-plugin-dsh 的本机桥接；没装插件时为空连接，projcache 观察器兜底。 */
  dshBridge?: DshBridgeClient;
  /** lingwu-plugin-dsh 的检查/安装服务；由适配器自己的连接插件持有。 */
  dshPluginService?: DshPluginService;
  /** 由宿主注入的「打开 DeepSeek Harness」动作。 */
  openDsh?: () => Promise<void>;
  /** open-vetta 适配器选项；main 注入它自己的插件服务与打开目录能力。 */
  openVetta?: Omit<OpenVettaAdapterOptions, "plugin">;
  /**
   * 按 Agent id 替换连接插件；适配器、编排层、IPC 与面板保持不变。
   * 替换后的插件自动进入统一目录与动作分发。
   */
  plugins?: Readonly<Partial<Record<BuiltinAgentId, AgentConnectionPlugin>>>;
}

export function createAgentHost(opts: CreateAgentHostOptions): AgentHost {
  const agents = new AgentHost({
    sink: opts.host,
    settings: () => normalizeAgents(opts.settings().agents),
    onChange: opts.onChange,
    onSessions: opts.onSessions,
    isPluginInstalled: opts.isPluginInstalled,
  });
  const dshPlugin = opts.plugins?.["deepseek-harness"];
  const codexPlugin = opts.plugins?.codex;
  const openVettaPlugin = opts.plugins?.["open-vetta"];

  agents.register(
    new DeepSeekHarnessAdapter({
      bridge: opts.dshBridge,
      pluginService: opts.dshPluginService,
      openAgent: opts.openDsh,
      ...(dshPlugin ? { plugin: dshPlugin } : {}),
    }),
  );
  agents.register(new CodexAdapter(codexPlugin ? { plugin: codexPlugin } : {}));
  agents.register(
    new OpenVettaAdapter({
      ...opts.openVetta,
      onChange: opts.openVetta?.onChange ?? opts.onChange ?? (() => {}),
      ...(openVettaPlugin ? { plugin: openVettaPlugin } : {}),
    }),
  );
  return agents;
}

