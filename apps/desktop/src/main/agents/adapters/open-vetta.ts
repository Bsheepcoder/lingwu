/**
 * open-vetta 适配器：灵坞侧监听 ingest、桥接插件推送状态。
 *
 * 统一通过 lingwu-plugin-vetta 桥接插件上报：无配对码、无日志观察回落。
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

import { OPEN_VETTA_ICON } from "../../../shared/agent-icons";
import { INGEST_PORTS, IngestServer, type IngestHello } from "../ingest-server";
import type { PluginVettaService } from "../plugin-vetta";
import { createOpenVettaPlugin } from "../plugins/open-vetta";
import type {
  AdapterContext,
  AdapterProbe,
  AdapterRuntimeStatus,
  AdapterSessionStatus,
  AgentAdapter,
  AgentConnectionPlugin,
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
  ports?: readonly number[];
  appVersion?: string;
  now?: () => number;
  onChange?: () => void;
  /** open-vetta 自己的插件 Release 服务；不传时不提供检查动作。 */
  pluginService?: PluginVettaService;
  /** 由宿主提供的剪贴板写入能力，用来复制安装提示词。 */
  copyText?: (text: string) => void | Promise<void>;
  /** 显式替换连接插件实现。 */
  plugin?: AgentConnectionPlugin;
}

export class OpenVettaAdapter implements AgentAdapter {
  readonly id = "open-vetta";
  readonly displayName = "open-vetta";
  readonly icon = OPEN_VETTA_ICON;
  readonly pluginConnection: AgentConnectionPlugin;

  private readonly ports: readonly number[];
  private readonly appVersion: string;
  private readonly now: () => number;
  private readonly onChange: () => void;
  private server: IngestServer | undefined;
  private ctx: AdapterContext | undefined;
  private running = false;
  private connected = false;
  private generation = 0;
  private activeGeneration = 0;
  private lastError: string | undefined;
  private lastSeenAt = 0;
  private pluginVersion: string | undefined;
  private boundPort: number | undefined;
  private lastHostVersion: string | undefined;
  private readonly sessions = new Map<string, AdapterSessionStatus>();

  constructor(opts: OpenVettaAdapterOptions = {}) {
    this.ports = opts.ports ?? INGEST_PORTS;
    this.appVersion = opts.appVersion ?? "0.0.0";
    this.now = opts.now ?? (() => Date.now());
    this.onChange = opts.onChange ?? (() => {});
    this.pluginConnection =
      opts.plugin ??
      createOpenVettaPlugin({
        service: opts.pluginService,
        handshake: () => {
          const p = this.plugin();
          const hostVersion = this.hostVersionSeen();
          return {
            connected: p.connected,
            ...(p.version ? { installedVersion: p.version } : {}),
            ...(p.port !== undefined ? { boundPort: p.port } : {}),
            ...(hostVersion ? { hostVersion } : {}),
          };
        },
        copyText: opts.copyText,
      });
  }

  isConnected(): boolean {
    return this.connected;
  }

  plugin(): { version?: string; connected: boolean; port?: number } {
    return {
      ...(this.pluginVersion ? { version: this.pluginVersion } : {}),
      connected: this.isConnected(),
      ...(this.boundPort !== undefined ? { port: this.boundPort } : {}),
    };
  }

  /** 宿主通过 hello 响应告诉插件自己的 appVersion；保留最近一次记录用于诊断。 */
  hostVersionSeen(): string | undefined {
    return this.lastHostVersion;
  }

  async probe(): Promise<AdapterProbe> {
    return { available: true };
  }

  async start(ctx: AdapterContext): Promise<void> {
    const generation = ++this.generation;
    this.ctx = ctx;
    const server = new IngestServer({
      appVersion: this.appVersion,
      ports: this.ports,
      now: this.now,
      onHello: (meta) => {
        if (this.isActive(generation)) this.noteHello(meta);
      },
      onEvents: (events, meta) =>
        this.isActive(generation) ? this.handleEvents(events, meta) : 0,
      onActivity: () => {
        if (this.isActive(generation)) this.onChange();
      },
    });
    this.server = server;
    this.running = true;
    this.activeGeneration = generation;
    this.connected = false;
    this.lastSeenAt = 0;
    this.pluginVersion = undefined;
    this.boundPort = undefined;
    this.lastHostVersion = undefined;
    this.lastError = undefined;
    this.sessions.clear();
    try {
      const port = await server.start();
      if (!this.isActive(generation) || this.server !== server) {
        await server.stop().catch(() => {});
        return;
      }
      this.boundPort = port;
      this.lastHostVersion = this.appVersion;
    } catch (error) {
      if (this.server === server) {
        this.server = undefined;
        this.running = false;
        this.activeGeneration = 0;
      }
      await server.stop().catch(() => {});
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.activeGeneration = 0;
    this.generation += 1;
    this.connected = false;
    this.lastSeenAt = 0;
    this.pluginVersion = undefined;
    this.sessions.clear();
    this.ctx = undefined;
    const server = this.server;
    this.server = undefined;
    this.boundPort = undefined;
    if (server) await server.stop().catch(() => {});
  }

  status(): AdapterRuntimeStatus {
    const connected = this.isConnected();
    const detail = connected
      ? `插件 v${this.pluginVersion ?? "?"} · 已连接${this.boundPort !== undefined ? ` · 端口 ${this.boundPort}` : ""}`
      : this.lastError
        ? `等待 lingwu-plugin-vetta 插件连接 · ${this.lastError}`
        : "等待 lingwu-plugin-vetta 插件连接";
    return {
      id: this.id,
      displayName: this.displayName,
      available: true,
      running: this.running,
      connected: connected,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      detail,
      sessions: [...this.sessions.values()],
    };
  }

  private noteHello(meta: IngestHello): void {
    this.connected = true;
    this.lastSeenAt = this.now();
    if (meta.plugin?.version) this.pluginVersion = meta.plugin.version;
  }

  private isActive(generation: number): boolean {
    return this.running && this.activeGeneration === generation && this.server !== undefined;
  }

  private handleEvents(events: unknown[], meta: IngestHello): number {
    const ctx = this.ctx;
    if (!ctx) return 0;
    let accepted = 0;
    for (const raw of events) {
      if (this.ingestOne(ctx, raw)) accepted += 1;
    }
    if (accepted > 0) this.noteHello(meta);
    return accepted;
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
