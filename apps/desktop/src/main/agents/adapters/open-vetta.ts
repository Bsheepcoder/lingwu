/**
 * open-vetta 适配器：灵坞侧监听 ingest、插件推送状态。
 *
 * 适配器持 IngestServer 生命周期，把外部事件归一化成 `AgentEvent`（lingwu-agent/1）；
 * 别名（waiting_input→waiting、success→done）在这里兜底，8 态之外的整条丢弃。
 */

import {
  AGENT_SCHEMA,
  isAgentConfidence,
  isUnifiedState,
  type AgentConfidence,
  type AgentEvent,
  type UnifiedState,
} from "@desktop-pet/core";

import type { AgentPairing } from "../../../shared/ipc";
import { IngestServer, type IngestHello } from "../ingest-server";
import { OpenVettaLogObserver, type ObservedSession } from "../open-vetta-observer";
import { INGEST_PORTS, generatePairingCode, removeBridgeFile, writeBridgeFile } from "../pairing";
import type {
  AdapterContext,
  AdapterProbe,
  AdapterRuntimeStatus,
  AdapterSessionStatus,
  AgentAdapter,
} from "../types";

const ALIASES: Readonly<Record<string, UnifiedState>> = {
  waiting_input: "waiting",
  success: "done",
};

function normalizeState(value: unknown): UnifiedState | undefined {
  if (typeof value !== "string") return undefined;
  const alias = ALIASES[value];
  if (alias) return alias;
  return isUnifiedState(value) ? value : undefined;
}

function str(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text.slice(0, max) : undefined;
}

function basenameOf(dir: string): string | undefined {
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}

export interface OpenVettaAdapterOptions {
  bridgeFile?: string;
  ports?: readonly number[];
  code?: string;
  appVersion?: string;
  now?: () => number;
  onChange?: () => void;
  /** 是否开启零协作日志观察（默认开；不装插件也能工作）。 */
  observe?: boolean;
  observeRoots?: string[];
  observerIntervalMs?: number;
}

export class OpenVettaAdapter implements AgentAdapter {
  readonly id = "open-vetta";
  readonly displayName = "open-vetta";

  private readonly ports: readonly number[];
  private readonly bridgeFile: string | undefined;
  private readonly appVersion: string;
  private readonly now: () => number;
  private readonly onChange: () => void;
  private readonly observer: OpenVettaLogObserver | undefined;
  private code: string;
  private server: IngestServer | undefined;
  private ctx: AdapterContext | undefined;
  private running = false;
  private lastError: string | undefined;
  /** 插件最近一次通信时间；超过 45s 视为断开，回落到日志观察。 */
  private lastSeenAt = 0;
  private pluginVersion: string | undefined;
  private boundPort: number | undefined;
  private readonly sessions = new Map<string, AdapterSessionStatus>();
  private readonly observedSessions = new Set<string>();

  constructor(opts: OpenVettaAdapterOptions = {}) {
    this.ports = opts.ports ?? INGEST_PORTS;
    this.bridgeFile = opts.bridgeFile;
    this.appVersion = opts.appVersion ?? "0.0.0";
    this.code = opts.code && /^lw_[A-Za-z0-9_-]{32}$/.test(opts.code) ? opts.code : generatePairingCode();
    this.now = opts.now ?? (() => Date.now());
    this.onChange = opts.onChange ?? (() => {});
    if (opts.observe !== false) {
      this.observer = new OpenVettaLogObserver({
        ...(opts.observeRoots ? { roots: opts.observeRoots } : {}),
        ...(opts.observerIntervalMs !== undefined ? { intervalMs: opts.observerIntervalMs } : {}),
        now: this.now,
        onSession: (session) => this.emitObserved(session),
        onError: (message) => {
          this.lastError = message;
        },
      });
    }
  }

  private isConnected(): boolean {
    return this.lastSeenAt > 0 && this.now() - this.lastSeenAt <= 45_000;
  }

  async probe(): Promise<AdapterProbe> {
    return { available: true };
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.ctx = ctx;
    const server = new IngestServer({
      token: this.code,
      appVersion: this.appVersion,
      ports: this.ports,
      now: this.now,
      onHello: (meta) => this.noteHello(meta),
      onEvents: (events, meta) => this.handleEvents(events, meta),
      onActivity: () => this.onChange(),
    });
    const port = await server.start();
    this.server = server;
    this.boundPort = port;
    this.running = true;
    this.lastError = undefined;
    this.observer?.start();
    if (this.bridgeFile) {
      await writeBridgeFile(this.bridgeFile, {
        schema: "lingwu-ingest/1",
        port,
        token: this.code,
        pid: process.pid,
        appVersion: this.appVersion,
        updatedAt: this.now(),
      }).catch(() => {});
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.lastSeenAt = 0;
    this.observedSessions.clear();
    this.sessions.clear();
    this.observer?.stop();
    this.ctx = undefined;
    const server = this.server;
    this.server = undefined;
    this.boundPort = undefined;
    if (server) await server.stop().catch(() => {});
    if (this.bridgeFile) await removeBridgeFile(this.bridgeFile);
  }

  /** 重置配对码：旧码立即失效，服务器用新码重启。 */
  async resetPairing(): Promise<AgentPairing> {
    const wasRunning = this.running;
    const ctx = this.ctx;
    if (wasRunning) await this.stop();
    this.code = generatePairingCode();
    this.lastSeenAt = 0;
    this.pluginVersion = undefined;
    if (wasRunning && ctx) await this.start(ctx);
    return this.pairing();
  }

  pairing(): AgentPairing {
    return {
      adapterId: this.id,
      code: this.code,
      ports: [...this.ports],
      ...(this.boundPort !== undefined ? { boundPort: this.boundPort } : {}),
      connected: this.isConnected(),
    };
  }

  status(): AdapterRuntimeStatus {
    const connected = this.isConnected();
    const detail = [
      connected
        ? this.pluginVersion
          ? `插件 v${this.pluginVersion} · 已连接`
          : "插件已连接"
        : this.running
          ? "仅观察 · 未连接桥接插件"
          : undefined,
      this.boundPort !== undefined ? String(this.boundPort) : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      id: this.id,
      displayName: this.displayName,
      available: true,
      running: this.running,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(detail ? { detail } : {}),
      sessions: [...this.sessions.values()],
    };
  }

  private noteHello(meta: IngestHello): void {
    this.lastSeenAt = this.now();
    if (meta.plugin?.version) this.pluginVersion = meta.plugin.version;
  }

  private handleEvents(events: unknown[], meta: IngestHello): number {
    const ctx = this.ctx;
    if (!ctx) return 0;
    if (!this.isConnected() || meta.plugin?.version) this.noteHello(meta);
    let accepted = 0;
    for (const raw of events) {
      if (this.ingestOne(ctx, raw)) accepted += 1;
    }
    return accepted;
  }

  /** 日志观察到的会话：插件在线时让位（插件是 observed，观察是 inferred）。 */
  private emitObserved(observed: ObservedSession): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (this.isConnected()) return;
    const key = `${this.id}:${observed.session}`;
    const evidence = {
      kind: observed.evidence.kind,
      ...(observed.evidence.raw ? { raw: observed.evidence.raw.slice(0, 200) } : {}),
      ...(observed.evidence.src ? { src: observed.evidence.src.slice(0, 80) } : {}),
    };
    this.sessions.set(observed.session, {
      key,
      adapterId: this.id,
      ...(observed.label ? { label: observed.label } : {}),
      ...(observed.cwd ? { cwd: observed.cwd } : {}),
      state: observed.state,
      confidence: observed.confidence,
      updatedAt: observed.ts,
      ...(observed.seq !== undefined ? { seq: observed.seq } : {}),
      ...(evidence.raw ? { evidence: evidence.raw } : {}),
    });
    this.observedSessions.add(observed.session);
    ctx.emit({
      schema: AGENT_SCHEMA,
      adapterId: this.id,
      agent: {
        key,
        session: observed.session,
        ...(observed.cwd ? { cwd: observed.cwd } : {}),
        ...(observed.label ? { label: observed.label } : {}),
      },
      state: observed.state,
      confidence: observed.confidence,
      evidence,
      ts: observed.ts,
      ...(observed.seq !== undefined ? { seq: observed.seq } : {}),
    });
  }

  private ingestOne(ctx: AdapterContext, raw: unknown): boolean {
    if (!raw || typeof raw !== "object") return false;
    const o = raw as Record<string, unknown>;
    const session = str(o.session, 200);
    const state = normalizeState(o.state);
    if (!session || !state) return false;
    const confidence: AgentConfidence = isAgentConfidence(o.confidence) ? o.confidence : "observed";
    const cwd = str(o.cwd, 2048);
    const label = str(o.label, 120) ?? (cwd ? basenameOf(cwd) : undefined);
    const ts = typeof o.ts === "number" && Number.isFinite(o.ts) && o.ts > 0 ? o.ts : this.now();
    const seq = typeof o.seq === "number" && Number.isFinite(o.seq) ? o.seq : undefined;
    let evidence: AgentEvent["evidence"];
    if (o.evidence && typeof o.evidence === "object") {
      const e = o.evidence as Record<string, unknown>;
      const kind = str(e.kind, 40);
      if (kind) {
        evidence = {
          kind,
          ...(str(e.raw, 200) ? { raw: str(e.raw, 200) } : {}),
          ...(str(e.src, 80) ? { src: str(e.src, 80) } : {}),
        };
      }
    }
    const key = `${this.id}:${session}`;
    this.sessions.set(session, {
      key,
      adapterId: this.id,
      ...(label ? { label } : {}),
      ...(cwd ? { cwd } : {}),
      state,
      confidence,
      updatedAt: ts,
      ...(seq !== undefined ? { seq } : {}),
      ...(evidence?.raw ? { evidence: evidence.raw } : {}),
    });
    ctx.emit({
      schema: AGENT_SCHEMA,
      adapterId: this.id,
      agent: {
        key,
        session,
        ...(cwd ? { cwd } : {}),
        ...(label ? { label } : {}),
      },
      state,
      confidence,
      ...(evidence ? { evidence } : {}),
      ts,
      ...(seq !== undefined ? { seq } : {}),
    });
    return true;
  }
}
