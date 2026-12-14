/**
 * 会话表（L4 编排层的纯逻辑部分，不碰 IO/时钟，便于单测）。
 *
 * 一个 Agent 可产多个会话，多个 Agent 并行；表里每条是一个会话的最新观测。
 * 「哪个会话上屏」由此处的 `focus()` 决定：活跃窗口内按优先级取最高，平手取最新。
 */

import { STATE_PRIORITY, type AgentConfidence, type UnifiedState } from "@desktop-pet/core";

export interface SessionRecord {
  /** 全局唯一（`adapterId:session`）。 */
  key: string;
  adapterId: string;
  label?: string;
  cwd?: string;
  state: UnifiedState;
  confidence: AgentConfidence;
  /** 最近一次观测时间（epoch ms）。 */
  updatedAt: number;
  seq?: number;
  evidence?: string;
}

export class SessionStore {
  private readonly map = new Map<string, SessionRecord>();

  upsert(next: SessionRecord): void {
    this.map.set(next.key, next);
  }

  remove(key: string): void {
    this.map.delete(key);
  }

  /** 清空全部会话（关闭 Agent 接入时用）。 */
  clear(): void {
    this.map.clear();
  }

  get(key: string): SessionRecord | undefined {
    return this.map.get(key);
  }

  all(): SessionRecord[] {
    return [...this.map.values()];
  }

  /** 只保留 updatedAt >= cutoff 的会话；返回被剔除的 key。 */
  prune(cutoff: number): string[] {
    const removed: string[] = [];
    for (const [key, rec] of this.map) {
      if (rec.updatedAt < cutoff) {
        this.map.delete(key);
        removed.push(key);
      }
    }
    return removed;
  }

  /** 活跃窗口内优先级最高的会话；平手取最近更新的。 */
  focus(cutoff: number): SessionRecord | undefined {
    let best: SessionRecord | undefined;
    for (const rec of this.map.values()) {
      if (rec.updatedAt < cutoff) continue;
      if (!best) {
        best = rec;
        continue;
      }
      const d = STATE_PRIORITY[rec.state] - STATE_PRIORITY[best.state];
      if (d > 0 || (d === 0 && rec.updatedAt > best.updatedAt)) best = rec;
    }
    return best;
  }
}
