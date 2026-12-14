/**
 * lingwu-plugin-dsh 本机桥接客户端。
 *
 * 插件把 127.0.0.1 随机端口与随机 token 写到
 * `<DSH_HOME>/storages/lingwu-plugin-dsh/bridge.json`；这里只读该文件并轮询
 * `GET /state`，不直接碰 dsh 文件。未安装/未启动插件时静默返回 connected: false，
 * 现有 projcache 观察器继续兜底。
 */

import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";

import type { UnifiedState } from "@desktop-pet/core";

import type {
  AgentBridgeActivity,
  AgentBridgeApproval,
  AgentBridgeSession,
  AgentBridgeStatus,
} from "../../shared/ipc";
import { dshHomeDir } from "./dsh-plugin";

const BRIDGE_SCHEMA = "lingwu-dsh-plugin/1";
const UNIFIED: readonly UnifiedState[] = [
  "offline",
  "idle",
  "thinking",
  "working",
  "waiting",
  "done",
  "paused",
  "error",
];

export function dshBridgeDiscoveryFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(dshHomeDir(env), "storages", "lingwu-plugin-dsh", "bridge.json");
}

interface Discovery {
  schema?: string;
  name?: string;
  version?: string;
  pid?: number;
  port?: number;
  token?: string;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text.slice(0, max) : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sanitizeActivity(raw: unknown): AgentBridgeActivity | undefined {
  if (!isObj(raw)) return undefined;
  const out: AgentBridgeActivity = {};
  if (typeof raw.kind === "string") out.kind = raw.kind.slice(0, 32);
  if (typeof raw.label === "string") out.label = raw.label.slice(0, 200);
  if (typeof raw.detail === "string") out.detail = raw.detail.slice(0, 200);
  if (typeof raw.reason === "string") out.reason = raw.reason.slice(0, 500);
  if (typeof raw.toolName === "string") out.toolName = raw.toolName.slice(0, 60);
  if (typeof raw.outcome === "string") out.outcome = raw.outcome.slice(0, 40);
  if (typeof raw.preview === "string") out.preview = raw.preview.slice(0, 200);
  const at = num(raw.at);
  if (at !== undefined) out.at = at;
  return Object.keys(out).length ? out : undefined;
}

function sanitizeSession(raw: unknown): AgentBridgeSession | undefined {
  if (!isObj(raw)) return undefined;
  const id = str(raw.id, 200);
  if (!id) return undefined;
  const stateRaw = typeof raw.state === "string" ? raw.state : "idle";
  const state = (UNIFIED as readonly string[]).includes(stateRaw) ? (stateRaw as UnifiedState) : "idle";
  const out: AgentBridgeSession = {
    id,
    live: raw.live === true,
    status: typeof raw.status === "string" ? raw.status.slice(0, 24) : "idle",
    state,
    confidence: "observed",
    turn: num(raw.turn) ?? 0,
    step: num(raw.step) ?? 0,
    pendingTools: num(raw.pendingTools) ?? 0,
    updatedAt: num(raw.updatedAt) ?? Date.now(),
    lastSeq: num(raw.lastSeq) ?? -1,
  };
  const title = str(raw.title, 120);
  if (title) out.title = title;
  const cwd = str(raw.cwd, 2048);
  if (cwd) out.cwd = cwd;
  const label = str(raw.label, 120);
  if (label) out.label = label;
  const activity = sanitizeActivity(raw.activity);
  if (activity) out.activity = activity;
  const lastReply = str(raw.lastReply, 200);
  if (lastReply) out.lastReply = lastReply;
  if (Array.isArray(raw.approvalIds)) {
    out.approvalIds = raw.approvalIds.filter((x): x is string => typeof x === "string").slice(0, 16);
  }
  return out;
}

function sanitizeApproval(raw: unknown): AgentBridgeApproval | undefined {
  if (!isObj(raw)) return undefined;
  const id = str(raw.id, 200);
  const sessionId = str(raw.sessionId, 200);
  if (!id || !sessionId) return undefined;
  const out: AgentBridgeApproval = {
    id,
    sessionId,
    toolName: str(raw.toolName, 60) ?? "tool",
    askedAt: num(raw.askedAt) ?? Date.now(),
  };
  const detail = str(raw.detail, 300);
  if (detail) out.detail = detail;
  const reason = str(raw.reason, 500);
  if (reason) out.reason = reason;
  const title = str(raw.title, 120);
  if (title) out.title = title;
  const cwd = str(raw.cwd, 2048);
  if (cwd) out.cwd = cwd;
  return out;
}

function localRequest(opts: {
  port: number;
  token: string;
  method: "GET" | "POST";
  path: string;
  body?: string;
  timeoutMs: number;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: opts.port,
        path: opts.path,
        method: opts.method,
        headers: {
          Authorization: `Bearer ${opts.token}`,
          ...(opts.body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(opts.body) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 512 * 1024) {
            req.destroy(new Error("bridge response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.setTimeout(opts.timeoutMs, () => req.destroy(new Error("bridge timeout")));
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

export class DshBridgeClient {
  private snap: AgentBridgeStatus = { connected: false, approvals: [], sessions: [] };
  private readonly listeners = new Set<(snap: AgentBridgeStatus) => void>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly file: () => string;

  constructor(opts: { file?: () => string; intervalMs?: number; timeoutMs?: number } = {}) {
    this.file = opts.file ?? (() => dshBridgeDiscoveryFile());
    this.intervalMs = opts.intervalMs ?? 700;
    this.timeoutMs = opts.timeoutMs ?? 1200;
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  snapshot(): AgentBridgeStatus {
    return this.snap;
  }

  subscribe(listener: (snap: AgentBridgeStatus) => void): () => void {
    this.listeners.add(listener);
    if (this.snap.connected) listener(this.snap);
    return () => this.listeners.delete(listener);
  }

  private publish(next: AgentBridgeStatus): void {
    // updatedAt 每次轮询都会变；只在数据真的变化时通知订阅者，避免面板每 700ms 空转重渲染。
    const stable = (snap: AgentBridgeStatus): string =>
      JSON.stringify({ ...snap, updatedAt: undefined });
    if (stable(next) === stable(this.snap)) {
      this.snap = { ...this.snap, updatedAt: next.updatedAt };
      return;
    }
    this.snap = next;
    for (const listener of [...this.listeners]) {
      try {
        listener(next);
      } catch {
        /* 单个订阅者失败不影响其他 */
      }
    }
  }

  private async readDiscovery(): Promise<Discovery | undefined> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file(), "utf8"));
      if (!isObj(parsed)) return undefined;
      if (parsed.schema !== BRIDGE_SCHEMA) return undefined;
      if (typeof parsed.port !== "number" || !Number.isFinite(parsed.port) || parsed.port <= 0) return undefined;
      if (typeof parsed.token !== "string" || !parsed.token) return undefined;
      return parsed as Discovery;
    } catch {
      return undefined;
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.publish(await this.fetchState());
    } catch {
      this.publish({ connected: false, approvals: [], sessions: [] });
    } finally {
      this.ticking = false;
    }
  }

  private async fetchState(): Promise<AgentBridgeStatus> {
    const disc = await this.readDiscovery();
    if (!disc) return { connected: false, approvals: [], sessions: [] };
    try {
      const res = await localRequest({
        port: disc.port!,
        token: disc.token!,
        method: "GET",
        path: "/state",
        timeoutMs: this.timeoutMs,
      });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const json: unknown = JSON.parse(res.body);
      if (!isObj(json) || json.schema !== BRIDGE_SCHEMA) throw new Error("桥接返回格式不匹配");
      const sessions = Array.isArray(json.sessions)
        ? json.sessions.map(sanitizeSession).filter((s): s is AgentBridgeSession => Boolean(s))
        : [];
      const approvals = Array.isArray(json.approvals)
        ? json.approvals.map(sanitizeApproval).filter((a): a is AgentBridgeApproval => Boolean(a))
        : [];
      const pluginVersion =
        isObj(json.plugin) && typeof json.plugin.version === "string"
          ? json.plugin.version.slice(0, 32)
          : typeof disc.version === "string"
            ? disc.version.slice(0, 32)
            : undefined;
      return {
        connected: true,
        ...(pluginVersion ? { pluginVersion } : {}),
        updatedAt: Date.now(),
        approvals,
        sessions,
      };
    } catch (error) {
      return {
        connected: false,
        approvals: [],
        sessions: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** 终止某个会话的当前回合；传完整 id 或去掉 `session-` 前缀都行。 */
  async cancel(sessionId: string): Promise<{ ok: boolean; message: string }> {
    const disc = await this.readDiscovery();
    if (!disc) return { ok: false, message: "桥接插件未连接，无法终止会话" };
    const short = sessionId.replace(/^session-/, "");
    const matched = this.snap.sessions.find(
      (s) => s.id === sessionId || s.id.replace(/^session-/, "") === short,
    );
    const targetId = matched?.id ?? sessionId;
    try {
      const res = await localRequest({
        port: disc.port!,
        token: disc.token!,
        method: "POST",
        path: "/control",
        body: JSON.stringify({ action: "cancel", sessionId: targetId }),
        timeoutMs: Math.max(this.timeoutMs, 2500),
      });
      let json: unknown;
      try {
        json = JSON.parse(res.body);
      } catch {
        json = undefined;
      }
      if (res.status === 200 && isObj(json) && json.ok === true) {
        return { ok: true, message: "已终止当前回合" };
      }
      const err =
        isObj(json) && typeof json.error === "string"
          ? json.error === "session-not-live"
            ? "会话已不在运行"
            : json.error
          : `HTTP ${res.status}`;
      return { ok: false, message: `终止失败：${err}` };
    } catch (error) {
      return { ok: false, message: `终止失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }
}
