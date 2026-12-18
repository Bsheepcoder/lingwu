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
  revision: number;
  eventId?: string;
  seq?: number;
  evidence?: string;
  evidenceKind?: string;
  evidenceSource?: string;
}

export class SessionStore {
  private readonly map = new Map<string, SessionRecord>();
  private revision = 0;

  upsert(next: Omit<SessionRecord, "revision">): boolean {
    if (this.isStale(next)) return false;
    const previous = this.map.get(next.key);
    const unchanged = previous &&
      previous.adapterId === next.adapterId &&
      previous.state === next.state &&
      previous.eventId === next.eventId &&
      previous.evidence === next.evidence &&
      previous.label === next.label &&
      previous.cwd === next.cwd;
    const revision = unchanged ? previous.revision : ++this.revision;
    this.map.set(next.key, { ...next, revision });
    return true;
  }

  remove(key: string): void {
    this.map.delete(key);
  }

  /** 删除某个适配器名下的全部会话（停用/停止适配器时用）。返回被删除的 key。 */
  removeByAdapter(adapterId: string): string[] {
    const removed: string[] = [];
    for (const [key, rec] of this.map) {
      if (rec.adapterId === adapterId) {
        this.map.delete(key);
        removed.push(key);
      }
    }
    return removed;
  }

  /**
   * 丢弃过期快照：同一会话收到更小的 `seq` 时保留旧记录。
   *
   * mtime 变化不保证内容更新（编辑器回写、轮询读到旧副本都会出现），
   * 所以 `seq` 只要给了就必须参与比较。
   */
  isStale(rec: Omit<SessionRecord, "revision">): boolean {
    const prev = this.map.get(rec.key);
    if (!prev || prev.evidenceSource !== rec.evidenceSource ||
        rec.seq === undefined || prev.seq === undefined) return false;
    return rec.seq < prev.seq;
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
