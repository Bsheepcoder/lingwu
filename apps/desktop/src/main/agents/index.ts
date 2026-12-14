/**
 * Agent 接入的唯一装配点。
 *
 * 新增内置 Agent 只在这里 `register` 一个适配器；编排层与表现层都不用改。
 */

import type { AgentSettings, PanelSettings } from "../../shared/ipc";
import type { AgentFacts } from "../../shared/perception";
import type { StateHost } from "../state-host";
import { AgentHost } from "./agent-host";
import { DeepSeekHarnessAdapter } from "./adapters/deepseek-harness";
import { OpenVettaAdapter } from "./adapters/open-vetta";
import type { DshBridgeClient } from "./dsh-bridge";

export { AgentHost } from "./agent-host";

export function createAgentHost(opts: {
  host: StateHost;
  settings: () => PanelSettings;
  onChange?: () => void;
  /** 会话投影给感知层（AgentFacts）；感知服务晚于本函数创建时用闭包读取。 */
  onSessions?: (facts: AgentFacts[]) => void;
  /** lingwu-plugin-dsh 的本机桥接；没装插件时为空连接，projcache 观察器兜底。 */
  dshBridge?: DshBridgeClient;
  /** open-vetta 桥接适配器（main 持有以便面板读取配对信息）。 */
  openVetta?: OpenVettaAdapter;
}): AgentHost {
  const agents = new AgentHost({
    sink: opts.host,
    settings: () => normalizeAgents(opts.settings()),
    onChange: opts.onChange,
    onSessions: opts.onSessions,
  });
  agents.register(new DeepSeekHarnessAdapter({ bridge: opts.dshBridge }));
  if (opts.openVetta) agents.register(opts.openVetta);
  return agents;
}

function normalizeAgents(s: PanelSettings): AgentSettings {
  const a = s.agents;
  return { enabled: a?.enabled ?? true, adapters: a?.adapters ?? {} };
}
