/**
 * Agent 适配器 SPI（L1）。
 *
 * 每个 Agent 一个实现；它只做「把该 Agent 的观测翻译成统一的 AgentEvent」。
 * 不 import electron、不碰窗口、不碰素材——这是 B 层永远不认识具体 Agent 的前提。
 * 新增 Agent = 新增一个本接口的实现 + 在 registry 注册，不改编排层与表现层。
 */

import type { AgentConfidence, AgentEvent, UnifiedState } from "@desktop-pet/core";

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
  /** 探测该 Agent 是否可用（路径/进程等），不产生副作用。 */
  probe(): Promise<AdapterProbe>;
  start(ctx: AdapterContext): Promise<void>;
  stop(): Promise<void>;
  status(): AdapterRuntimeStatus;
}
