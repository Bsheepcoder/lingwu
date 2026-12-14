/**
 * DeepSeek Harness 适配器（L3）。
 *
 * 只做一件事：把 dsh 的 `session_projcache` 快照翻译成统一的 AgentEvent。
 * 复用 L2 的 JsonSnapshotWatcher，本身不写任何 dsh 文件（纯只读观察）。
 *
 * 之所以能"零配置"接入：dsh 自带明文状态快照，不需要在 Harness 里装插件或配钩子。
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { AGENT_SCHEMA } from "@desktop-pet/core";

import { deriveHarnessState, type HarnessRows } from "./deepseek-harness.derive";
import { JsonSnapshotWatcher } from "../transports/json-snapshot-watcher";
import type {
  AdapterContext,
  AdapterProbe,
  AdapterRuntimeStatus,
  AdapterSessionStatus,
  AgentAdapter,
} from "../types";

const PROJCACHE_DIR = (): string =>
  path.join(homedir(), ".dsh", "storages", "session_projcache", "sessions");

interface ProjCache {
  record?: {
    identity?: { cwd?: string };
    rows?: HarnessRows;
  };
}

export class DeepSeekHarnessAdapter implements AgentAdapter {
  readonly id = "deepseek-harness";
  readonly displayName = "DeepSeek Harness";

  private watcher: JsonSnapshotWatcher<ProjCache> | undefined;
  private running = false;
  private lastError: string | undefined;
  private readonly sessions = new Map<string, AdapterSessionStatus>();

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

  private handle(ctx: AdapterContext, json: ProjCache, name: string, mtimeMs: number): void {
    const rows = json.record?.rows;
    const cwd = json.record?.identity?.cwd;
    const sid = name.replace(/\.json$/i, "").replace(/^session-/, "");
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
    await this.watcher?.stop();
    this.watcher = undefined;
  }

  status(): AdapterRuntimeStatus {
    return {
      id: this.id,
      displayName: this.displayName,
      available: existsSync(PROJCACHE_DIR()),
      running: this.running,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      sessions: [...this.sessions.values()],
    };
  }
}
