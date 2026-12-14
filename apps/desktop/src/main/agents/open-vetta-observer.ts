/**
 * open-vetta 的零协作观察器：只读它的会话落盘 JSONL，不要求装插件。
 *
 * 默认路径（兼容优先）：即使 Vetta 没装 lingwu-pet-bridge，也能把回合推进翻译成
 * 8 态——精度是 inferred、延迟约 0.5–1s；插件连接时由适配器决定优先级（插件更准）。
 *
 * 落盘位置（Vetta Desktop）：
 *   ~/.vetta/agent/sessions/<project>/<uuid>.conversation.jsonl
 *   ~/.vetta/conversation/.vetta/sessions/<uuid>.conversation.jsonl
 * 只读，不改 Vetta 任何文件。
 */

import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { AgentConfidence, UnifiedState } from "@desktop-pet/core";

export interface ObservedSession {
  session: string;
  cwd?: string;
  label?: string;
  state: UnifiedState;
  confidence: AgentConfidence;
  evidence: { kind: string; raw?: string; src?: string };
  ts: number;
  seq?: number;
}

export interface OpenVettaObserverOptions {
  roots?: string[];
  intervalMs?: number;
  now?: () => number;
  onSession: (session: ObservedSession) => void;
  onError?: (message: string) => void;
}

export interface DerivedConversation {
  session?: string;
  cwd?: string;
  state: UnifiedState;
  evidence: { kind: string; raw?: string; src?: string };
  ts?: number;
  seq?: number;
}

const TAIL_BYTES = 256 * 1024;
const FRESH_MS = 10 * 60 * 1000;
const HEADER_BYTES = 8 * 1024;

export function defaultObserverRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.VETTA_HOME?.trim() ? path.resolve(env.VETTA_HOME) : path.join(homedir(), ".vetta");
  return [path.join(home, "agent", "sessions"), path.join(home, "conversation", ".vetta", "sessions")];
}

function basenameOf(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : undefined;
}

function contentKinds(message: Record<string, unknown>): { role?: string; hasToolCall: boolean; toolName?: string; hasText: boolean } {
  const role = typeof message.role === "string" ? message.role : undefined;
  const content = message.content;
  let hasToolCall = false;
  let toolName: string | undefined;
  let hasText = false;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (p.type === "toolCall") {
        hasToolCall = true;
        if (!toolName) toolName = text(p.name ?? p.toolName, 60);
      } else if (p.type === "text") {
        hasText = true;
      }
    }
  } else if (typeof content === "string" && content.trim()) {
    hasText = true;
  }
  return { role, hasToolCall, toolName, hasText };
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function errorText(value: unknown): string | undefined {
  if (typeof value === "string") return text(value, 160);
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return text(o.message ?? o.error ?? o.reason, 160);
  }
  return undefined;
}

/**
 * 从一段 JSONL 文本（可以是文件尾部）推导会话状态。
 * 事件来自 Vetta 的 conversation.event 记录；遇到未知事件忽略，不猜。
 */
export function deriveConversationState(linesText: string): DerivedConversation | undefined {
  let result: DerivedConversation | undefined;
  let session: string | undefined;
  let cwd: string | undefined;
  let turnActive = false;

  for (const line of linesText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue; // 半截行/坏行：跳过
    }
    if (!record || typeof record !== "object") continue;
    const o = record as Record<string, unknown>;
    const recordType = typeof o.recordType === "string" ? o.recordType : "";
    if (recordType === "conversation.header") {
      session = text(o.sessionId, 120) ?? session;
      cwd = text(o.cwd, 2048) ?? cwd;
      continue;
    }
    if (recordType !== "conversation.event") continue;
    const event = o.event && typeof o.event === "object" ? (o.event as Record<string, unknown>) : undefined;
    if (!event) continue;
    const type = typeof event.type === "string" ? event.type : "";
    const ts = num(event.timestamp);
    const seq = num(o.sequence);
    session = text(event.sessionId, 120) ?? session;

    const push = (state: UnifiedState, evidence: { kind: string; raw?: string; src?: string }): void => {
      result = {
        ...(session ? { session } : {}),
        ...(cwd ? { cwd } : {}),
        state,
        evidence,
        ...(ts !== undefined ? { ts } : {}),
        ...(seq !== undefined ? { seq } : {}),
      };
    };

    if (type === "turn.started") {
      turnActive = true;
      push("thinking", { kind: "conversation-log", raw: "turn.started", src: "open-vetta" });
    } else if (type === "turn.completed") {
      const stopReason = text(event.stopReason, 40);
      turnActive = false;
      if (stopReason === "aborted") {
        push("paused", { kind: "conversation-log", raw: "turn.completed aborted", src: "open-vetta" });
      } else if (stopReason === "error") {
        push("error", { kind: "conversation-log", raw: "turn.completed error", src: "open-vetta" });
      } else {
        push("done", { kind: "conversation-log", raw: "turn.completed", src: "open-vetta" });
      }
    } else if (type === "turn.cancelled") {
      turnActive = false;
      push("paused", { kind: "conversation-log", raw: "turn.cancelled", src: "open-vetta" });
    } else if (type === "turn.failed") {
      turnActive = false;
      push("error", {
        kind: "conversation-log",
        raw: errorText(event.error) ?? "turn.failed",
        src: "open-vetta",
      });
    } else if (type === "context.compacted") {
      push("thinking", { kind: "conversation-log", raw: "context.compacted", src: "open-vetta" });
    } else if (type === "message.appended") {
      const message = event.message && typeof event.message === "object" ? (event.message as Record<string, unknown>) : undefined;
      if (!message) continue;
      const info = contentKinds(message);
      if (info.role === "toolResult") {
        // 工具结果落盘：工具已结束，模型继续；若回合尚未开始则视为进行中。
        turnActive = true;
        push("thinking", { kind: "conversation-log", raw: "toolResult", src: "open-vetta" });
      } else if (info.role === "assistant") {
        turnActive = true;
        if (info.hasToolCall) {
          push("working", {
            kind: "tool",
            ...(info.toolName ? { raw: info.toolName } : {}),
            src: "open-vetta",
          });
        } else {
          push("thinking", { kind: "conversation-log", raw: "assistant", src: "open-vetta" });
        }
      } else if (info.role === "user") {
        turnActive = true;
        push("thinking", { kind: "conversation-log", raw: "user", src: "open-vetta" });
      }
    }
  }
  // 若尾部只有上下文追加等无关事件，保留最近一次推导结果；
  // turnActive 只是给未来的扩展留位，不参与当前状态输出。
  void turnActive;
  return result;
}

interface FileCursor {
  size: number;
  mtimeMs: number;
  session?: string;
  cwd?: string;
  derived?: DerivedConversation;
  lastState?: UnifiedState;
}

async function collectFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function scan(dir: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) await scan(abs, depth - 1);
      } else if (entry.isFile() && entry.name.endsWith(".conversation.jsonl")) {
        out.push(abs);
      }
    }
  }
  await scan(root, 2);
  return out;
}

async function readTail(file: string, size: number): Promise<string> {
  return openFileSlice(file, Math.max(0, size - TAIL_BYTES), Math.min(size, TAIL_BYTES));
}

async function openFileSlice(file: string, start: number, length: number): Promise<string> {
  // 只读要求的区间，避免把整份大日志读进内存
  if (length <= 0) return "";
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close().catch(() => {});
  }
}

async function readHeader(file: string): Promise<{ session?: string; cwd?: string }> {
  try {
    const text = await openFileSlice(file, 0, HEADER_BYTES);
    const first = text.split(/\r?\n/)[0] ?? "";
    const parsed = JSON.parse(first) as Record<string, unknown>;
    if (parsed.recordType !== "conversation.header") return {};
    return {
      ...(typeof parsed.sessionId === "string" ? { session: parsed.sessionId } : {}),
      ...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
    };
  } catch {
    return {};
  }
}

export class OpenVettaLogObserver {
  private readonly roots: string[];
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly onSession: (session: ObservedSession) => void;
  private readonly onError?: (message: string) => void;
  private readonly cursors = new Map<string, FileCursor>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private running = false;

  constructor(opts: OpenVettaObserverOptions) {
    this.roots = opts.roots ?? defaultObserverRoots();
    this.intervalMs = opts.intervalMs ?? 700;
    this.now = opts.now ?? (() => Date.now());
    this.onSession = opts.onSession;
    this.onError = opts.onError;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 测试友好：执行一次扫描。 */
  async pollOnce(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      const files: string[] = [];
      for (const root of this.roots) files.push(...(await collectFiles(root)));
      const seen = new Set(files);
      for (const file of files) {
        await this.scanFile(file, now);
      }
      for (const file of [...this.cursors.keys()]) {
        if (!seen.has(file)) this.cursors.delete(file);
      }
    } catch (error) {
      this.onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      this.ticking = false;
    }
  }

  private async scanFile(file: string, now: number): Promise<void> {
    let st;
    try {
      st = await stat(file);
    } catch {
      return;
    }
    if (!st.isFile()) return;
    if (now - st.mtimeMs > FRESH_MS) return;
    let cursor = this.cursors.get(file);
    if (cursor && cursor.size === st.size && cursor.mtimeMs === st.mtimeMs) return;

    const fresh = !cursor;
    if (!cursor) {
      cursor = { size: st.size, mtimeMs: st.mtimeMs };
      this.cursors.set(file, cursor);
    } else {
      cursor.size = st.size;
      cursor.mtimeMs = st.mtimeMs;
    }

    if (!cursor.session || !cursor.cwd) {
      const header = await readHeader(file);
      cursor.session = header.session ?? cursor.session;
      cursor.cwd = header.cwd ?? cursor.cwd;
    }

    const text = await readTail(file, st.size);
    let derived = deriveConversationState(text);
    if (!derived) {
      // 尾部没找到可判定事件（可能只追加了无关记录）：沿用上次结果
      if (!cursor.derived) return;
      derived = cursor.derived;
    }
    if (!derived.session) derived.session = cursor.session;
    if (!derived.cwd) derived.cwd = cursor.cwd;
    const session = derived.session ?? path.basename(file, ".conversation.jsonl");
    cursor.session = session;
    cursor.cwd = derived.cwd;
    cursor.derived = derived;

    // 同一文件状态未变且不是首次观察：不重复上报（避免心跳/终态被重发）
    if (!fresh && cursor.lastState === derived.state) return;
    cursor.lastState = derived.state;

    const ts = derived.ts && derived.ts > 0 ? derived.ts : st.mtimeMs;
    // 太旧的会话不喂给编排层（避免刚启动时把 10 分钟前的终态刷到宠物脸上）
    if (ts < now - 5 * 60 * 1000) return;

    this.onSession({
      session,
      ...(derived.cwd ? { cwd: derived.cwd } : {}),
      ...(basenameOf(derived.cwd) ? { label: basenameOf(derived.cwd)! } : {}),
      state: derived.state,
      confidence: "inferred",
      evidence: derived.evidence,
      ts,
      ...(derived.seq !== undefined ? { seq: derived.seq } : {}),
    });
  }
}
