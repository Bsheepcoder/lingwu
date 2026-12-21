/**
 * DeepSeek Harness 适配器（L3）。
 *
 * 只做一件事：把 dsh 的 `session_projcache` 快照翻译成统一的 AgentEvent。
 * 复用 L2 的 JsonSnapshotWatcher，本身不写任何 dsh 文件（纯只读观察）。
 *
 * 连接时按需安装灵坞本机观察插件；dsh 自带明文状态快照，不需要在 Harness 里
 * 改配置或加钩子。
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { AGENT_SCHEMA, type UnifiedState } from "@desktop-pet/core";

import { DEEPSEEK_HARNESS_ICON } from "../../../shared/agent-icons";
import { deriveHarnessState, type HarnessRows } from "./deepseek-harness.derive";
import type { DshBridgeClient } from "../dsh-bridge";
import type { DshPluginService } from "../dsh-plugin";
import { createDeepSeekHarnessPlugin } from "../plugins/deepseek-harness";
import { JsonSnapshotWatcher } from "../transports/json-snapshot-watcher";
import type {
  AdapterContext,
  AdapterProbe,
  AdapterRuntimeStatus,
  AdapterSessionStatus,
  AgentAdapter,
  AgentConnectionPlugin,
} from "../types";

const PROJCACHE_DIR = (): string =>
  path.join(homedir(), ".dsh", "storages", "session_projcache", "sessions");

interface ProjCache {
  record?: {
    identity?: { cwd?: string };
    rows?: HarnessRows;
  };
}

/** 插件会话 id 是 `session-<uuid>`，projcache 文件名去掉过前缀；两边统一成短 id。 */
function shortSessionId(id: string): string {
  return id.replace(/^session-/, "");
}

function basenameOf(dir: string): string | undefined {
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}

function truncate(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export interface DeepSeekHarnessAdapterOptions {
  bridge?: DshBridgeClient;
  /** 可选桥接插件的安装/更新服务；不传时只做只读观察。 */
  pluginService?: DshPluginService;
  /** 由宿主提供的打开动作。 */
  openAgent?: () => Promise<void>;
  /** 显式替换连接插件实现。 */
  plugin?: AgentConnectionPlugin;
}

export class DeepSeekHarnessAdapter implements AgentAdapter {
  readonly id = "deepseek-harness";
  readonly displayName = "DeepSeek Harness";
  readonly icon = DEEPSEEK_HARNESS_ICON;
  readonly pluginConnection: AgentConnectionPlugin;

  private watcher: JsonSnapshotWatcher<ProjCache> | undefined;
  private running = false;
  private lastError: string | undefined;
  private readonly sessions = new Map<string, AdapterSessionStatus>();
  private readonly bridge: DshBridgeClient | undefined;
  private readonly ctxRef: { ctx?: AdapterContext } = {};
  private unsubscribeBridge: (() => void) | undefined;
  private bridgeHeartbeat: NodeJS.Timeout | undefined;

  constructor(opts: DeepSeekHarnessAdapterOptions = {}) {
    this.bridge = opts.bridge;
    this.pluginConnection =
      opts.plugin ??
      createDeepSeekHarnessPlugin({
        service: opts.pluginService,
        bridge: opts.bridge,
        openAgent: opts.openAgent,
      });
  }

  async probe(): Promise<AdapterProbe> {
    const dir = PROJCACHE_DIR();
    if (!existsSync(dir)) {
      return { available: false, reason: `未找到 ${dir}` };
    }
    try {
      if (!statSync(dir).isDirectory()) return { available: false, reason: "projcache 路径不是目录" };
    } catch (e) {
      return { available: false, reason: e instanceof Error ? e.message : String(e) };
    }
    return { available: true };
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.running = true;
    this.ctxRef.ctx = ctx;
    if (this.bridge) {
      this.unsubscribeBridge = this.bridge.subscribe(() => this.emitBridge(ctx));
      this.bridgeHeartbeat = setInterval(() => this.emitBridge(ctx), 30_000);
      this.bridgeHeartbeat.unref?.();
    }
    this.watcher = new JsonSnapshotWatcher<ProjCache>({
      dir: PROJCACHE_DIR(),
      match: (name) => name.endsWith(".json"),
      parse: (text) => {
        try {
          return JSON.parse(text) as ProjCache;
        } catch {
          return undefined; // 正在写入的半截文件：跳过
        }
      },
      onSnapshot: (json, name, mtimeMs) => this.handle(ctx, json, name, mtimeMs),
      onError: (e) => {
        this.lastError = e instanceof Error ? e.message : String(e);
      },
    });
    await this.watcher.start();
  }

  /** 插件桥在管这个会话时，projcache 快照只作兜底，避免旧快照覆盖插件的新状态。 */
  private bridgeOwns(sessionId: string): boolean {
    const snap = this.bridge?.snapshot();
    if (!snap?.connected) return false;
    return snap.sessions.some((session) => shortSessionId(session.id) === sessionId);
  }

  /** 把桥接插件的最新会话过程/审批翻译成统一 AgentEvent。 */
  private emitBridge(ctx: AdapterContext): void {
    if (ctx !== this.ctxRef.ctx) return;
    const snap = this.bridge?.snapshot();
    if (!snap?.connected) return;
    const now = ctx.now();
    for (const s of snap.sessions) {
      const sid = shortSessionId(s.id);
      if (!sid) continue;
      const pending = snap.approvals.find((a) => shortSessionId(a.sessionId) === sid);
      const state: UnifiedState = pending ? "waiting" : s.state;
      let evidence: string;
      if (pending) {
        const detail = pending.detail || pending.toolName;
        evidence = `待审批：${truncate(detail, 80)}${
          pending.reason ? ` · ${truncate(pending.reason, 50)}` : ""
        }`;
      } else if (s.activity?.label) {
        evidence = truncate(s.activity.label, 120);
      } else if (s.activity?.kind) {
        evidence = s.activity.kind;
      } else if (s.title) {
        evidence = truncate(s.title, 120);
      } else {
        evidence = state;
      }
      const label = s.label || (s.cwd ? basenameOf(s.cwd) : undefined);
      const key = `${this.id}:${sid}`;
      const updatedAt = s.live ? now : s.updatedAt || now;
      this.sessions.set(sid, {
        key,
        adapterId: this.id,
        ...(label ? { label } : {}),
        ...(s.cwd ? { cwd: s.cwd } : {}),
        state,
        confidence: "observed",
        updatedAt,
        ...(s.lastSeq >= 0 ? { seq: s.lastSeq } : {}),
        evidence,
      });
      ctx.emit({
        schema: AGENT_SCHEMA,
        adapterId: this.id,
        agent: {
          key,
          session: sid,
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(label ? { label } : {}),
        },
        state,
        confidence: "observed",
        ...(pending ? { eventId: pending.id } : {}),
        evidence: { kind: "plugin", raw: evidence, src: "dsh-plugin" },
        ts: updatedAt,
        ...(s.lastSeq >= 0 ? { seq: s.lastSeq } : {}),
      });
    }
  }

  private handle(ctx: AdapterContext, json: ProjCache, name: string, mtimeMs: number): void {
    if (ctx !== this.ctxRef.ctx) return;
    const rows = json.record?.rows;
    const cwd = json.record?.identity?.cwd;
    const sid = name.replace(/\.json$/i, "").replace(/^session-/, "");
    if (this.bridgeOwns(sid)) return;
    const d = deriveHarnessState(rows);
    const label = cwd ? path.basename(cwd) : undefined;

    this.sessions.set(sid, {
      key: `${this.id}:${sid}`,
      adapterId: this.id,
      ...(label ? { label } : {}),
      ...(cwd ? { cwd } : {}),
      state: d.state,
      confidence: d.confidence,
      updatedAt: mtimeMs,
      ...(d.seq !== undefined ? { seq: d.seq } : {}),
      evidence: d.evidence,
    });

    ctx.emit({
      schema: AGENT_SCHEMA,
      adapterId: this.id,
      agent: {
        key: `${this.id}:${sid}`,
        session: sid,
        ...(cwd ? { cwd } : {}),
        ...(label ? { label } : {}),
      },
      state: d.state,
      confidence: d.confidence,
      evidence: { kind: "snapshot", raw: d.evidence, src: "projcache" },
      ts: mtimeMs,
      ...(d.seq !== undefined ? { seq: d.seq } : {}),
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.ctxRef.ctx = undefined;
    this.sessions.clear();
    if (this.bridgeHeartbeat) clearInterval(this.bridgeHeartbeat);
    this.bridgeHeartbeat = undefined;
    this.unsubscribeBridge?.();
    this.unsubscribeBridge = undefined;
    await this.watcher?.stop();
    this.watcher = undefined;
  }

  status(): AdapterRuntimeStatus {
    return {
      id: this.id,
      displayName: this.displayName,
      available: existsSync(PROJCACHE_DIR()),
      running: this.running,
      connected: this.running,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      sessions: [...this.sessions.values()],
    };
  }
}
