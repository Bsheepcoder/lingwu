/**
 * Agent 编排层（L4）。
 *
 * 职责只有四件，且都不涉及具体 Agent：
 *  1. 注册/启停适配器（通过 L1 SPI，不认识它们的内部）；
 *  2. 收适配器上报的 `AgentEvent`，维护会话表；
 *  3. 跨会话/跨 Agent 仲裁出**唯一**上屏焦点（优先级最高，平手取最新）；
 *  4. 把焦点状态喂给现有的 StateHost（唯一写入口），并在有活跃会话时打开心跳衰减。
 *
 * 新增 Agent 只改 registry，不动这里。
 */

import {
  parseAgentEvent,
  type AgentEvent,
  type UnifiedState,
} from "@desktop-pet/core";

import type { AgentSettings, AgentStatus } from "../../shared/ipc";
import type { AgentFacts } from "../../shared/perception";
import { SessionStore, type SessionRecord } from "./session-store";
import type { AdapterContext, AgentAdapter } from "./types";

/** 编排层只依赖 StateHost 的这两个能力，便于单测用假对象。 */
export interface AgentSink {
  apply(state: UnifiedState, source?: string): void;
  setAgentActive(active: boolean): void;
  /** 焦点丢失/停用/总闸关闭时强制复位到 idle（waiting 不衰减，不重置会卡住）。 */
  resetAgent?(): void;
}

export interface AgentHostOptions {
  sink: AgentSink;
  settings: () => AgentSettings;
  onChange?: () => void;
  /** 会话变化时把活跃会话投影为感知层的 AgentFacts（单一真相在这里）。 */
  onSessions?: (facts: AgentFacts[]) => void;
  now?: () => number;
  /** 会话活跃窗口；超过未更新即不参与焦点仲裁（默认 90s，与心跳降级一致）。 */
  activeWindowMs?: number;
  /** 清理陈旧会话的周期（默认 30s）。 */
  sweepMs?: number;
}

interface AdapterRuntime {
  adapter: AgentAdapter;
  available: boolean;
  running: boolean;
  lastError?: string;
}

export class AgentHost {
  private readonly store = new SessionStore();
  private readonly runtimes = new Map<string, AdapterRuntime>();
  private readonly now: () => number;
  private readonly activeWindowMs: number;
  private readonly sweepMs: number;
  private focusKey: string | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: AgentHostOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.activeWindowMs = opts.activeWindowMs ?? 90_000;
    this.sweepMs = opts.sweepMs ?? 30_000;
  }

  register(adapter: AgentAdapter): void {
    this.runtimes.set(adapter.id, {
      adapter,
      available: false,
      running: false,
    });
  }

  private isEnabled(id: string): boolean {
    const s = this.opts.settings();
    if (!s.enabled) return false;
    return s.adapters?.[id]?.enabled !== false;
  }

  private contextFor(rt: AdapterRuntime): AdapterContext {
    return {
      emit: (event: AgentEvent) => this.ingest(event),
      reportError: (message: string) => {
        rt.lastError = message;
        this.opts.onChange?.();
      },
      now: () => this.now(),
    };
  }

  /** 启停与当前设置对齐：新启用的探测并启动，关闭的停止。 */
  async applySettings(): Promise<void> {
    const disabledAdapters: string[] = [];
    for (const rt of this.runtimes.values()) {
      const enabled = this.isEnabled(rt.adapter.id);
      if (enabled && !rt.running) {
        try {
          const probe = await rt.adapter.probe();
          rt.available = probe.available;
          if (probe.available) {
            await rt.adapter.start(this.contextFor(rt));
            rt.running = true;
            rt.lastError = undefined;
          } else {
            rt.lastError = probe.reason;
          }
        } catch (e) {
          rt.lastError = message(e);
        }
      } else if (!enabled && rt.running) {
        try {
          await rt.adapter.stop();
        } catch {
          /* 停止失败不影响其他适配器 */
        }
        rt.running = false;
      }
      // 停用的适配器不该留着旧会话继续参与焦点仲裁与上屏。
      if (!enabled) disabledAdapters.push(rt.adapter.id);
    }
    // 总闸关闭时要清全部；否则只清被停用的那几个。
    if (!this.opts.settings().enabled) {
      this.store.clear();
    } else {
      for (const id of disabledAdapters) this.store.removeByAdapter(id);
    }

    this.emitSessions();
    // 重算焦点：可能换人、也可能一个都不剩（那就要交还心跳衰减）。
    this.emitFocus(this.store.focus(this.now() - this.activeWindowMs), false);

    if (!this.opts.settings().enabled) {
      this.opts.sink.setAgentActive(false);
    }
    this.opts.onChange?.();
  }

  async start(): Promise<void> {
    await this.applySettings();
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), this.sweepMs);
    this.sweepTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const rt of this.runtimes.values()) {
      if (!rt.running) continue;
      try {
        await rt.adapter.stop();
      } catch {
        /* 忽略 */
      }
      rt.running = false;
    }
    const hadFocus = this.focusKey !== undefined;
    this.focusKey = undefined;
    this.opts.sink.setAgentActive(false);
    if (hadFocus) this.opts.sink.resetAgent?.();
  }

  /** 收一条事件：校验 → 更新会话 → 重算焦点。 */
  ingest(event: AgentEvent): void {
    const evt = parseAgentEvent(event);
    if (!evt) return;

    const ts = evt.ts > 0 ? evt.ts : this.now();
    const rec: SessionRecord = {
      key: evt.agent.key,
      adapterId: evt.adapterId,
      state: evt.state,
      confidence: evt.confidence,
      updatedAt: ts,
      ...(evt.agent.label ? { label: evt.agent.label } : {}),
      ...(evt.agent.cwd ? { cwd: evt.agent.cwd } : {}),
      ...(evt.seq !== undefined ? { seq: evt.seq } : {}),
      ...(evt.evidence?.raw ? { evidence: evt.evidence.raw } : {}),
    };
    // 旧快照不覆盖新状态，也不刷新 updatedAt——否则一个陈旧副本就能续命 90 秒。
    if (this.store.isStale(rec)) return;
    this.store.upsert(rec);

    // 同步给感知层（单一真相：会话表）；再刷新焦点与心跳。
    this.emitSessions();
    this.emitFocus(this.store.focus(this.now() - this.activeWindowMs), true);
  }

  private sweep(): void {
    const removed = this.store.prune(this.now() - this.activeWindowMs);
    if (removed.length === 0) return;
    this.emitSessions();
    // 只在焦点变化时 apply；全空则不 apply，交给状态机的 90s/5min 衰减。
    this.emitFocus(this.store.focus(this.now() - this.activeWindowMs), false);
  }

  /**
   * 把活跃会话投影成感知层的 AgentFacts。
   * 只放 basename，不泄露完整路径；最多 8 条，按最近更新排序。
   */
  private emitSessions(): void {
    if (!this.opts.onSessions) return;
    const cutoff = this.now() - this.activeWindowMs;
    const facts: AgentFacts[] = this.store
      .all()
      .filter((rec) => rec.updatedAt >= cutoff)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 8)
      .map((rec) => ({
        id: rec.adapterId,
        session: rec.key,
        ...(rec.label ? { project: rec.label } : {}),
        state: rec.state,
        confidence: rec.confidence,
        at: rec.updatedAt,
      }));
    this.opts.onSessions(facts);
  }

  private emitFocus(rec: SessionRecord | undefined, refreshHeartbeat: boolean): void {
    if (!rec) {
      if (this.focusKey !== undefined) {
        this.focusKey = undefined;
        // 没有活跃会话：交还心跳衰减，并显式复位状态（waiting 永不衰减，不重置会卡住）。
        this.opts.sink.setAgentActive(false);
        this.opts.sink.resetAgent?.();
        this.opts.onChange?.();
      }
      return;
    }
    const changed = rec.key !== this.focusKey;
    this.focusKey = rec.key;
    if (!refreshHeartbeat && !changed) return;
    this.opts.sink.setAgentActive(true);
    this.opts.sink.apply(rec.state, `agent:${rec.adapterId}`);
    this.opts.onChange?.();
  }

  status(): AgentStatus {
    const cutoff = this.now() - this.activeWindowMs;
    return {
      enabled: this.opts.settings().enabled,
      ...(this.focusKey ? { focusKey: this.focusKey } : {}),
      adapters: [...this.runtimes.values()].map((rt) => ({
        id: rt.adapter.id,
        displayName: rt.adapter.displayName,
        enabled: this.isEnabled(rt.adapter.id),
        available: rt.available,
        running: rt.running,
        ...(rt.lastError ? { lastError: rt.lastError } : {}),
        ...(rt.adapter.status().detail ? { detail: rt.adapter.status().detail } : {}),
      })),
      sessions: this.store.all().map((rec) => ({
        key: rec.key,
        adapterId: rec.adapterId,
        ...(rec.label ? { label: rec.label } : {}),
        ...(rec.cwd ? { cwd: rec.cwd } : {}),
        state: rec.state,
        confidence: rec.confidence,
        updatedAt: rec.updatedAt,
        ...(rec.evidence ? { evidence: rec.evidence } : {}),
        active: rec.updatedAt >= cutoff,
      })),
    };
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
