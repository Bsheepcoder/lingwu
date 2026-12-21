/**
 * Agent 适配器 SPI（L1）。
 *
 * 每个 Agent 一个实现；它只做「把该 Agent 的观测翻译成统一的 AgentEvent」。
 * 不 import electron、不碰窗口、不碰素材——这是 B 层永远不认识具体 Agent 的前提。
 * 新增 Agent = 新增一个本接口的实现 + 在 registry 注册，不改编排层与表现层。
 */

import type { AgentConfidence, AgentEvent, UnifiedState } from "@desktop-pet/core";
import type {
  AgentBridgeApproval,
  AgentCommandResult,
  AgentPluginActionId,
  AgentPluginKind,
} from "../../shared/ipc";
import type { AgentIconDataUrl } from "../../shared/agent-icons";

/** 插件可向面板暴露的能力；具体内容由该插件自己的 inspect 填充。 */
export type AgentPluginCapability = "approvals" | "cancel-session";

/** 每个 Agent 自己声明的连接插件元数据；灵坞只消费这份统一描述。 */
export interface AgentPluginDescriptor {
  kind: AgentPluginKind;
  summary: string;
  /** 只读观察器的落盘位置说明。 */
  observePath?: string;
  /** local：灵坞本机按需安装；prompt：复制提示词，由对应 Agent 自行安装。 */
  installMode?: "local" | "prompt";
  /** 交给对应 Agent 的安装提示词；每个 Agent 自己维护，不做跨 Agent 统一文案。 */
  installPrompt?: string;
  /** Agent 侧插件的安装步骤；灵坞本机观察插件为空。 */
  installSteps?: readonly string[];
  actions: readonly AgentPluginActionId[];
  /** 各动作的展示文案；没写时由渲染层用默认文案。 */
  actionLabels?: Partial<Record<AgentPluginActionId, string>>;
  /** 该 Agent 的桥接能力；由统一插件动作分发器解释。 */
  capabilities?: readonly AgentPluginCapability[];
}

export interface AgentPluginActionPayload {
  sessionId?: string;
}

/** 适配器当前的运行态；插件读取状态时只需要这几项，不反向依赖编排层。 */
export interface AgentPluginRuntimeInfo {
  available: boolean;
  running: boolean;
  detail?: string;
  lastError?: string;
}

/** 插件按统一结构返回状态；渲染层不再认识任何具体 Agent。 */
export interface AgentPluginInspection {
  status?: string;
  /** 自定义插件没有外部安装账本时，可用它声明自己是否已安装。 */
  installed?: boolean;
  /** 是否已建立真实数据通道；观察器通常等于运行态，上报插件等于握手成功。 */
  connected?: boolean;
  version?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  restartRequired?: boolean;
  error?: string;
  approvals?: AgentBridgeApproval[];
  canCancelSessions?: boolean;
}

/**
 * 每个 Agent 唯一的连接插件接口。
 *
 * 元数据、状态读取、动作执行都归插件自己；替换某个 Agent 的插件时，只要换掉
 * 这个实现，编排层、IPC 与面板都不需要改。
 */
export interface AgentConnectionPlugin {
  readonly descriptor: AgentPluginDescriptor;
  inspect(runtime: AgentPluginRuntimeInfo): Promise<AgentPluginInspection> | AgentPluginInspection;
  /**
   * 首次连接、安装账本里还没有该插件时调用。
   * 仅灵坞本机安装的观察器使用；prompt 模式由对应 Agent 自己安装。
   */
  prepare?(): Promise<AgentCommandResult>;
  execute(
    action: AgentPluginActionId,
    payload?: AgentPluginActionPayload,
  ): Promise<AgentCommandResult>;
  /** 卸载本机插件资源；缺失时由编排层只删除安装账本并断开连接。 */
  uninstall?(): Promise<AgentCommandResult>;
}

/** 编排层汇总后的统一条目：适配器提供身份，插件提供连接能力。 */
export interface AgentPluginDefinition {
  id: string;
  name: string;
  icon?: AgentIconDataUrl;
  plugin: AgentConnectionPlugin;
}

/** 探测结果：可用与否 + 原因（用于诊断面板）。 */
export interface AdapterProbe {
  available: boolean;
  reason?: string;
}

/** 适配器视角下某个会话的实时状态（诊断用）。 */
export interface AdapterSessionStatus {
  key: string;
  adapterId: string;
  label?: string;
  cwd?: string;
  state: UnifiedState;
  confidence: AgentConfidence;
  updatedAt: number;
  seq?: number;
  evidence?: string;
}

export interface AdapterRuntimeStatus {
  id: string;
  displayName: string;
  available: boolean;
  running: boolean;
  connected?: boolean;
  lastError?: string;
  /** 给人看的一行状态（如 "插件 v0.1.0 · 已连接 · 18731"）。 */
  detail?: string;
  sessions: AdapterSessionStatus[];
}

/** 编排层注入给适配器的最小能力，避免适配器反过来依赖编排层。 */
export interface AdapterContext {
  /** 上报一个归一化事件；编排层负责校验、节流、仲裁。 */
  emit(event: AgentEvent): void;
  /** 非致命错误（记到诊断，不影响其他适配器）。 */
  reportError(message: string): void;
  /** 统一时钟（便于测试注入）。 */
  now(): number;
}

export interface AgentAdapter {
  /** 稳定 id，如 `deepseek-harness`。 */
  readonly id: string;
  readonly displayName: string;
  /** 该 Agent 自己的视觉标识，替换连接插件时保持不变。 */
  readonly icon: AgentIconDataUrl;
  /** 这个 Agent 唯一的连接插件；由适配器持有，可在装配时替换实现。 */
  readonly pluginConnection: AgentConnectionPlugin;
  /** 探测该 Agent 是否可用（路径/进程等），不产生副作用。 */
  probe(): Promise<AdapterProbe>;
  start(ctx: AdapterContext): Promise<void>;
  stop(): Promise<void>;
  status(): AdapterRuntimeStatus;
}
