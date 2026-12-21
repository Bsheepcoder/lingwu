/**
 * Codex 适配器（L3）：只读观察 Codex 的会话日志（`~/.codex/sessions` 下的 rollout-*.jsonl）。
 *
 * 不需要在 Codex 侧装插件、加钩子或改配置——会话日志是 Codex 自己的恢复功能，
 * 灵坞只在用户连接时按需安装本机只读观察插件，然后跟着日志读。
 *
 * 状态精度：`thinking` / `working` 来自日志里的 reasoning 与 tool 记录，属于
 * `observed`；但"等你批准"这类事件日志里没有，所以不会伪装成 `waiting`。
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { AGENT_SCHEMA } from "@desktop-pet/core";

import { CODEX_ICON } from "../../../shared/agent-icons";
import { deriveCodexLine, sessionIdFromFile, type CodexLine } from "./codex.derive";
import { JsonlTail } from "../transports/jsonl-tail";
import { createObserverPlugin } from "../plugins/observer";
import type {
  AdapterContext,
  AdapterProbe,
  AdapterRuntimeStatus,
  AdapterSessionStatus,
  AgentAdapter,
  AgentConnectionPlugin,
} from "../types";

export function codexSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.CODEX_HOME?.trim();
  const home = custom ? path.resolve(custom) : path.join(homedir(), ".codex");
  return path.join(home, "sessions");
}

export interface CodexAdapterOptions {
  /** 测试用：覆盖 sessions 根目录。 */
  dir?: () => string;
  pollMs?: number;
  maxFiles?: number;
  /** 默认只读观察；需要换连接插件时在装配处替换。 */
  plugin?: AgentConnectionPlugin;
}

export class CodexAdapter implements AgentAdapter {
  readonly id = "codex";
  readonly displayName = "Codex";
  readonly icon = CODEX_ICON;
  readonly pluginConnection: AgentConnectionPlugin;

  private tail: JsonlTail<CodexLine> | undefined;
  private running = false;
  private lastError: string | undefined;
  private lastEventAt = 0;
  private readonly sessions = new Map<string, AdapterSessionStatus>();
  private readonly cwdBySession = new Map<string, string>();

  constructor(private readonly opts: CodexAdapterOptions = {}) {
    this.pluginConnection =
      opts.plugin ??
      createObserverPlugin({
        summary:
          "连接时按需安装本机观察插件，只读 Codex 的会话日志（rollout-*.jsonl），不修改 Codex 配置。",
        observePath: "~/.codex/sessions",
      });
  }

  private dir(): string {
    return this.opts.dir ? this.opts.dir() : codexSessionsDir();
  }

  async probe(): Promise<AdapterProbe> {
    const dir = this.dir();
    if (!existsSync(dir)) return { available: false, reason: `未找到 ${dir}` };
    return { available: true };
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.running = true;
    const tail = new JsonlTail<CodexLine>({
      dir: this.dir(),
      match: (name) => /^rollout-.*\.jsonl$/i.test(name),
      parse: (line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          return parsed && typeof parsed === "object" ? (parsed as CodexLine) : undefined;
        } catch {
          return undefined; // 半行/坏行：不是我们的问题，跳过
        }
      },
      onEvent: (line, file) => this.handle(ctx, line, file),
      ...(this.opts.pollMs !== undefined ? { pollMs: this.opts.pollMs } : {}),
      ...(this.opts.maxFiles !== undefined ? { maxFiles: this.opts.maxFiles } : {}),
      onError: (e) => {
        this.lastError = e instanceof Error ? e.message : String(e);
      },
    });
    this.tail = tail;
    await tail.start();
  }

  private handle(ctx: AdapterContext, line: CodexLine, file: string): void {
    const d = deriveCodexLine(line);
    const session = d.session ?? sessionIdFromFile(file);
    if (!session) return;
    if (d.cwd) this.cwdBySession.set(session, d.cwd);
    const cwd = this.cwdBySession.get(session);
    // 只刷心跳、不改变状态的记录（token_count、回合上下文等）在推导层已经返回无 state。
    if (!d.state) return;

    const at = d.at && d.at > 0 ? d.at : Date.now();
    if (at > this.lastEventAt) this.lastEventAt = at;
    const key = `${this.id}:${session}`;
    const label = cwd ? path.basename(cwd) : undefined;

    this.sessions.set(session, {
      key,
      adapterId: this.id,
      ...(label ? { label } : {}),
      ...(cwd ? { cwd } : {}),
      state: d.state,
      confidence: d.confidence,
      updatedAt: at,
      ...(d.evidence ? { evidence: d.evidence } : {}),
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
      state: d.state,
      confidence: d.confidence,
      ...(d.evidence ? { evidence: { kind: "jsonl", raw: d.evidence, src: "codex-session" } } : {}),
      ts: at,
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.sessions.clear();
    this.cwdBySession.clear();
    const tail = this.tail;
    this.tail = undefined;
    if (tail) await tail.stop();
  }

  status(): AdapterRuntimeStatus {
    const dir = this.dir();
    const available = existsSync(dir);
    const detail = infoText({
      available,
      running: this.running,
      lastEventAt: this.lastEventAt,
      dir,
      error: this.lastError,
    });
    return {
      id: this.id,
      displayName: this.displayName,
      available,
      running: this.running,
      connected: this.running,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      detail,
      sessions: [...this.sessions.values()],
    };
  }
}

function infoText(info: {
  available: boolean;
  running: boolean;
  lastEventAt: number;
  dir: string;
  error: string | undefined;
}): string {
  if (!info.available) return `未找到 ${info.dir}`;
  if (info.error) return `只读观察 · ${info.error}`;
  if (!info.running) return "只读观察 · 未启动";
  if (!info.lastEventAt) return "只读观察 · 等待 Codex 会话";
  const seconds = Math.max(0, Math.round((Date.now() - info.lastEventAt) / 1000));
  return `只读观察 · 最近事件 ${seconds}s 前`;
}
