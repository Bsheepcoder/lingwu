/**
 * 状态机：优先级 + 两档最小驻留 + 心跳衰减。
 *
 * 三条规则，缺一条观感就坏：
 *  1. **不抢**：低优先级的新状态必须等当前状态驻留够时间（否则 100 条事件会把画面刷成幻灯片）。
 *  2. **可插队**：高优先级（尤其 waiting）立刻生效，不等驻留——它是唯一需要人立刻看见的态。
 *  3. **只保留最新**：驻留期内来了 5 个新状态，只记住最后一个。
 *
 * 时钟由调用方注入，因此这个类可以在没有 Electron 的环境里被完整测试。
 */

import {
  IDLE_AFTER_MS,
  OFFLINE_AFTER_MS,
  STATE_PRIORITY,
  dwellFor,
  isTerminal,
  type UnifiedState,
} from "./state";

export interface Transition {
  from: UnifiedState;
  to: UnifiedState;
  /** `dwell` = 驻留到期后切换；`preempt` = 高优先级插队；`decay` = 心跳超时；`terminal` = 终态回落；`agent-reset` = Agent 焦点丢失强制复位。 */
  reason: "dwell" | "preempt" | "decay" | "terminal" | "initial" | "agent-reset";
  at: number;
}

export interface MachineSnapshot {
  state: UnifiedState;
  enteredAt: number;
  pending: UnifiedState | undefined;
  lastHeartbeatAt: number;
}

export interface MachineOptions {
  idleAfterMs?: number;
  offlineAfterMs?: number;
  /** 关掉心跳衰减，只按显式请求走（调试面板需要这样）。 */
  disableDecay?: boolean;
}

export class StateMachine {
  private state: UnifiedState;
  private enteredAt: number;
  private pending: UnifiedState | undefined;
  private lastHeartbeatAt: number;
  private readonly idleAfterMs: number;
  private readonly offlineAfterMs: number;
  private disableDecay: boolean;

  constructor(now: number, options: MachineOptions = {}) {
    this.state = "offline";
    this.enteredAt = now;
    this.lastHeartbeatAt = now;
    this.pending = undefined;
    this.idleAfterMs = options.idleAfterMs ?? IDLE_AFTER_MS;
    this.offlineAfterMs = options.offlineAfterMs ?? OFFLINE_AFTER_MS;
    this.disableDecay = options.disableDecay ?? false;
  }

  /** 开关心跳衰减。Agent 接入后需要它：否则会永远卡在 `thinking`。 */
  setDecayEnabled(enabled: boolean): void {
    this.disableDecay = !enabled;
  }

  snapshot(): MachineSnapshot {
    return {
      state: this.state,
      enteredAt: this.enteredAt,
      pending: this.pending,
      lastHeartbeatAt: this.lastHeartbeatAt,
    };
  }

  /**
   * 提交一个目标状态。同一状态重复提交只刷新心跳。
   * 返回同步发生的切换（如果有）；未生效的请求进 pending，等 `tick` 处理。
   */
  apply(next: UnifiedState, now: number): Transition | undefined {
    this.lastHeartbeatAt = now;

    if (next === this.state) {
      // 最新一次提交就是当前态：排队中的旧请求已经过期，不能再放出来。
      // 这对 waiting 尤其重要——它只能由新事件解除，不能被切换前留下的
      // thinking/working 在 400ms 后顶掉。
      this.pending = undefined;
      return undefined;
    }

    const higher = STATE_PRIORITY[next] > STATE_PRIORITY[this.state];
    const held = now - this.enteredAt < dwellFor(this.state);

    if (higher && held) {
      // `waiting` / `error` 这类必须立刻可见，插队。
      return this.switchTo(next, now, "preempt");
    }
    if (!held) {
      return this.switchTo(next, now, "dwell");
    }
    this.pending = next;
    return undefined;
  }

  /**
   * 强制复位到指定状态（供 Agent 焦点丢失/停用/总闸关闭使用）。
   * 绕过驻留与 pending：waiting 不衰减，不强制复位就会让宠物永远举手。
   */
  reset(next: UnifiedState, now: number): Transition | undefined {
    this.lastHeartbeatAt = now;
    if (this.state === next) {
      this.pending = undefined;
      return undefined;
    }
    return this.switchTo(next, now, "agent-reset");
  }

  /** 由定时器驱动（建议 100ms 一次）。返回本次发生的切换。 */
  tick(now: number): Transition[] {
    const out: Transition[] = [];

    const pend = this.pending;
    if (pend !== undefined && now - this.enteredAt >= dwellFor(this.state)) {
      this.pending = undefined;
      out.push(this.switchTo(pend, now, "dwell"));
      return out;
    }

    if (isTerminal(this.state) && now - this.enteredAt >= dwellFor(this.state)) {
      out.push(this.switchTo("idle", now, "terminal"));
      return out;
    }

    if (this.disableDecay || this.state === "waiting" || this.state === "offline") {
      return out;
    }

    const silentFor = now - this.lastHeartbeatAt;
    if (silentFor >= this.offlineAfterMs) {
      out.push(this.switchTo("offline", now, "decay"));
    } else if (silentFor >= this.idleAfterMs) {
      out.push(this.switchTo("idle", now, "decay"));
    }
    return out;
  }

  private switchTo(next: UnifiedState, now: number, reason: Transition["reason"]): Transition {
    const from = this.state;
    this.state = next;
    this.enteredAt = now;
    // 任何切换都会让排队请求失效；尤其是 preempt 插队时，旧 pending
    // 不能在新状态驻留期满后“补播”，否则 waiting 会被低优先级状态盖住。
    this.pending = undefined;
    return { from, to: next, reason, at: now };
  }
}
