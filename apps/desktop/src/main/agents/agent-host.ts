/**
 * Agent 编排层（L4）。
 *
 * 职责只有四件，且都不涉及具体 Agent：
 *  1. 注册/启停适配器（通过 L1 SPI，不认识它们的内部）；
 *  2. 收适配器上报的 `AgentEvent`，维护会话表；
 *  3. 跨会话仲裁出**唯一**上屏焦点（优先级最高，平手取最新）；
 *  4. 把焦点状态喂给现有的 StateHost（唯一写入口），并在有活跃会话时打开心跳衰减。
 *
 * 同一时间只链接一个 Agent 适配器（linkedAdapterId 单选互斥）；
 * 同一个 Agent 的多会话仍全部进入会话表参与仲裁。
 */

import {
  parseAgentEvent,
  type AgentEvent,
  type UnifiedState,
} from "@desktop-pet/core";

import type { AgentFocusFact } from "../../shared/bubble";
import type { AgentSettings, AgentStatus } from "../../shared/ipc";
import type { AgentFacts } from "../../shared/perception";
import { SessionStore, type SessionRecord } from "./session-store";
import type { AdapterContext, AdapterProbe, AgentAdapter, AgentPluginDefinition } from "./types";

/** 编排层只依赖 StateHost 的这两个能力，便于单测用假对象。 */
export interface AgentSink {
  apply(state: UnifiedState, source?: string, focus?: AgentFocusFact): void;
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
  /** 首次连接失败后的退避基数（默认 1s）。 */
  reconnectBaseMs?: number;
  /** 指数退避上限（默认 30s）。 */
  reconnectMaxMs?: number;
  probeTimeoutMs?: number;
  /** 插件安装态门槛；默认放行，生产路径由本机安装账本提供。 */
  isPluginInstalled?: (id: string) => boolean;
}

interface AdapterRuntime {
  adapter: AgentAdapter;
  available: boolean;
  running: boolean;
  connectionEpoch?: number;
  probeEpoch?: number;
  lastError?: string;
}

export class AgentHost {
  private readonly store = new SessionStore();
  private readonly runtimes = new Map<string, AdapterRuntime>();
  private readonly now: () => number;
  private readonly activeWindowMs: number;
  private readonly sweepMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private focusKey: string | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectAttempts = 0;
  private started = false;
  private applyChain: Promise<void> = Promise.resolve();
  private activeLink: string | undefined;
  private activeEnabled: boolean | undefined;
  private connectionEpoch = 0;

  constructor(private readonly opts: AgentHostOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.activeWindowMs = opts.activeWindowMs ?? 90_000;
    this.sweepMs = opts.sweepMs ?? 30_000;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 30_000;
  }

  register(adapter: AgentAdapter): void {
    this.runtimes.set(adapter.id, {
      adapter,
      available: false,
      running: false,
    });
  }

  private linkedId(): string | undefined {
    const s = this.opts.settings();
    const id = s.linkedAdapterId ?? undefined;
    if (typeof id !== "string" || !id.trim()) return undefined;
    const clean = id.trim();
    const installMode = this.runtimes.get(clean)?.adapter.pluginConnection?.descriptor.installMode;
    if (installMode === "prompt") return clean;
    return (this.opts.isPluginInstalled?.(clean) ?? true) ? clean : undefined;
  }

  private isEnabled(id: string): boolean {
    const s = this.opts.settings();
    if (!s.enabled) return false;
    return this.linkedId() === id;
  }

  private contextFor(rt: AdapterRuntime, epoch: number): AdapterContext {
    const current = () => epoch === this.connectionEpoch && rt.connectionEpoch === epoch &&
      this.runtimes.get(rt.adapter.id) === rt && this.isEnabled(rt.adapter.id);
    return {
      emit: (event: AgentEvent) => {
        if (!current() || event.adapterId !== rt.adapter.id) return;
        this.ingest(event);
      },
      reportError: (message: string) => {
        if (!current()) return;
        rt.lastError = message;
        this.opts.onChange?.();
      },
      now: () => this.now(),
    };
  }

  private invalidateConnection(): void {
    this.connectionEpoch += 1;
    this.clearReconnect();
    this.store.clear();
    this.emitSessions();
    this.emitFocus(undefined, false);
  }

  private async stopRuntime(rt: AdapterRuntime): Promise<void> {
    if (rt.connectionEpoch === undefined) return;
    rt.connectionEpoch = undefined;
    rt.running = false;
    try {
      await rt.adapter.stop();
    } catch (error) {
      rt.lastError = message(error);
    }
  }

  /** 启停与当前设置对齐；多次快速调用串行执行，避免 stop/start 交错。 */
  applySettings(): Promise<void> {
    const enabled = this.opts.settings().enabled === true;
    const link = enabled ? this.linkedId() : undefined;
    if (link !== this.activeLink || enabled !== this.activeEnabled) {
      this.activeLink = link;
      this.activeEnabled = enabled;
      this.reconnectAttempts = 0;
      this.invalidateConnection();
    }
    const epoch = this.connectionEpoch;
    const run = this.applyChain.then(() => this.applySettingsNow(epoch));
    this.applyChain = run.catch(() => {});
    return run;
  }

  private async applySettingsNow(epoch: number): Promise<void> {
    if (epoch !== this.connectionEpoch) return;
    const nextLink = this.activeLink;
    for (const rt of this.runtimes.values()) {
      if (rt.connectionEpoch === undefined || rt.connectionEpoch === epoch) continue;
      await this.stopRuntime(rt);
      if (epoch !== this.connectionEpoch) return;
    }

    const linkedRuntime = nextLink ? this.runtimes.get(nextLink) : undefined;
    if (linkedRuntime && !linkedRuntime.running) {
      await this.probe(linkedRuntime, epoch);
      if (epoch !== this.connectionEpoch) return;
      if (linkedRuntime.available) {
        linkedRuntime.connectionEpoch = epoch;
        try {
          await linkedRuntime.adapter.start(this.contextFor(linkedRuntime, epoch));
          if (epoch !== this.connectionEpoch) return;
          linkedRuntime.running = true;
          this.reconnectAttempts = 0;
        } catch (error) {
          if (epoch !== this.connectionEpoch) return;
          linkedRuntime.lastError = message(error);
          this.invalidateConnection();
          epoch = this.connectionEpoch;
          await this.stopRuntime(linkedRuntime);
          if (epoch !== this.connectionEpoch) return;
        }
      }
    }

    if (this.started && nextLink && linkedRuntime && !linkedRuntime.running) {
      this.scheduleReconnect(nextLink);
    } else {
      this.clearReconnect();
    }

    this.emitSessions();
    this.emitFocus(this.store.focus(this.now() - this.activeWindowMs), false);

    for (const rt of this.runtimes.values()) {
      if (rt !== linkedRuntime) void this.probe(rt, epoch);
    }
    this.opts.onChange?.();
  }

  private async probe(rt: AdapterRuntime, epoch: number): Promise<void> {
    if (rt.probeEpoch === epoch) return;
    rt.probeEpoch = epoch;
    let timer: NodeJS.Timeout | undefined;
    let probe: AdapterProbe;
    try {
      probe = await Promise.race([
        rt.adapter.probe(),
        new Promise<AdapterProbe>((resolve) => {
          timer = setTimeout(() => resolve({ available: false, reason: "连接探测超时" }), this.opts.probeTimeoutMs ?? 500);
        }),
      ]);
    } catch (error) {
      probe = { available: false, reason: message(error) };
    } finally {
      if (timer) clearTimeout(timer);
      if (rt.probeEpoch === epoch) rt.probeEpoch = undefined;
    }
    if (epoch !== this.connectionEpoch) return;
    const error = probe.available ? undefined : probe.reason;
    const changed = rt.available !== probe.available || rt.lastError !== error;
    rt.available = probe.available;
    rt.lastError = error;
    if (changed && rt.adapter.id !== this.activeLink) this.opts.onChange?.();
  }

  async start(): Promise<void> {
    this.started = true;
    try {
      await this.applySettings();
    } catch (e) {
      this.started = false;
      throw e;
    }
    if (!this.started || this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), this.sweepMs);
    this.sweepTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.activeEnabled = false;
    this.activeLink = undefined;
    this.invalidateConnection();
    this.reconnectAttempts = 0;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    const run = this.applyChain.then(async () => {
      for (const rt of this.runtimes.values()) await this.stopRuntime(rt);
    });
    this.applyChain = run.catch(() => {});
    await run;
  }

  private scheduleReconnect(link: string): void {
    if (!this.started || this.reconnectTimer) return;
    const exponent = Math.min(this.reconnectAttempts, 8);
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** exponent);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.started || this.activeLink !== link) return;
      void this.applySettings().catch(() => {
        /* applySettingsNow 已记录 lastError；下一轮仍会按当前设置重试 */
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  /** 收一条事件：校验 → 丢弃非链接适配器 → 更新会话 → 重算焦点。 */
  ingest(event: AgentEvent): void {
    if (this.activeEnabled === false) return;
    const evt = parseAgentEvent(event);
    if (!evt) return;
    if (!this.isEnabled(evt.adapterId)) return;

    const ts = evt.ts > 0 ? evt.ts : this.now();
    const rec: Omit<SessionRecord, "revision"> = {
      key: evt.agent.key,
      adapterId: evt.adapterId,
      state: evt.state,
      confidence: evt.confidence,
      updatedAt: ts,
      ...(evt.agent.label ? { label: evt.agent.label } : {}),
      ...(evt.agent.cwd ? { cwd: evt.agent.cwd } : {}),
      ...(evt.seq !== undefined ? { seq: evt.seq } : {}),
      ...(evt.eventId ? { eventId: evt.eventId } : {}),
      ...(evt.evidence?.raw ? { evidence: evt.evidence.raw } : {}),
      ...(evt.evidence?.kind ? { evidenceKind: evt.evidence.kind } : {}),
      ...(evt.evidence?.src ? { evidenceSource: evt.evidence.src } : {}),
    };
    // 旧快照不覆盖新状态，也不刷新 updatedAt——否则一个陈旧副本就能续命 90 秒。
    if (!this.store.upsert(rec)) return;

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
    this.opts.sink.apply(rec.state, `agent:${rec.adapterId}`, this.focusView(rec));
    this.opts.onChange?.();
  }

  private focusView(rec: SessionRecord): AgentFocusFact {
    const adapter = this.runtimes.get(rec.adapterId)?.adapter;
    const adapterName = adapter?.displayName;
    return {
      adapterId: rec.adapterId,
      connectionEpoch: this.connectionEpoch,
      revision: rec.revision,
      ...(rec.eventId ? { eventId: rec.eventId } : {}),
      ...(adapterName ? { adapterName } : {}),
      ...(adapter ? { icon: adapter.icon } : {}),
      session: rec.key,
      ...(rec.label ? { label: rec.label } : {}),
      ...(rec.cwd ? { cwd: rec.cwd } : {}),
      ...(rec.evidence ? { evidence: rec.evidence } : {}),
      confidence: rec.confidence,
      state: rec.state,
    };
  }

  status(): AgentStatus {
    const cutoff = this.now() - this.activeWindowMs;
    const linked = this.linkedId();
    return {
      enabled: this.opts.settings().enabled,
      linkedAdapterId: linked ?? null,
      ...(this.focusKey ? { focusKey: this.focusKey } : {}),
      adapters: [...this.runtimes.values()].map((rt) => {
        const runtime = rt.adapter.status();
        return {
          id: rt.adapter.id,
          displayName: rt.adapter.displayName,
          enabled: this.isEnabled(rt.adapter.id),
          available: rt.available,
          running: rt.running,
          ...(runtime.connected !== undefined ? { connected: runtime.connected } : {}),
          ...(rt.lastError ? { lastError: rt.lastError } : {}),
          ...(runtime.detail ? { detail: runtime.detail } : {}),
        };
      }),
      sessions: this.store.all().map((rec) => ({
        key: rec.key,
        adapterId: rec.adapterId,
        ...(rec.label ? { label: rec.label } : {}),
        ...(rec.cwd ? { cwd: rec.cwd } : {}),
        state: rec.state,
        confidence: rec.confidence,
        updatedAt: rec.updatedAt,
        ...(rec.evidence ? { evidence: rec.evidence } : {}),
        ...(rec.evidenceKind ? { evidenceKind: rec.evidenceKind } : {}),
        ...(rec.evidenceSource ? { evidenceSource: rec.evidenceSource } : {}),
        active: rec.updatedAt >= cutoff,
      })),
      // 接入插件列表由 main 组装（需要插件服务状态）；这里先给空数组，
      // 单测与早期调用不会因为缺字段而崩。
      plugins: [],
    };
  }

  /** 各 Agent 自己的连接插件；编排层只做汇总，不替它们决定连接方式。 */
  pluginDefinitions(): AgentPluginDefinition[] {
    return [...this.runtimes.values()].map(({ adapter }) => ({
      id: adapter.id,
      name: adapter.displayName,
      icon: adapter.icon,
      plugin: adapter.pluginConnection,
    }));
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
