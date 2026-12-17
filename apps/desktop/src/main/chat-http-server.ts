/**
 * 本地角色对话测试接口。
 *
 * 只绑定 127.0.0.1，并沿用 Agent 桥接的本机来源约束；这里只暴露查询、发送与
 * 清空文字对话，不暴露窗口观察、截图、模型配置或任何工具入口。
 * 页面观察只能由面板或桌宠中用户当前的操作触发，本机 HTTP 接口不会代用户截图。
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import type { ChatSendResult, ChatView } from "../shared/ipc";
import { BRIDGE_HEADER, isLoopbackHost } from "./agents/ingest-server";

export const CHAT_HTTP_PORT = 18741;
export const CHAT_HTTP_PROTOCOL = "lingwu-chat-http/1";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_MESSAGE_CHARS = 2000;
const RATE_LIMIT_PER_SEC = 5;
const RATE_LIMIT_BURST = 10;
const DEFAULT_BODY_TIMEOUT_MS = 5_000;
const DEFAULT_SEND_TIMEOUT_MS = 60_000;
const DEFAULT_STOP_TIMEOUT_MS = 1_500;

export interface ChatHttpServerOptions {
  appVersion: string;
  getChat: () => Promise<ChatView>;
  sendChat: (
    text: string,
    signal: AbortSignal,
    options?: { includeScreen?: boolean },
  ) => Promise<ChatSendResult>;
  clearChat: () => Promise<ChatView>;
  ports?: readonly number[];
  now?: () => number;
  bodyTimeoutMs?: number;
  sendTimeoutMs?: number;
  stopTimeoutMs?: number;
}

export class ChatHttpServer {
  private server: ReturnType<typeof createServer> | undefined;
  private boundPort: number | undefined;
  private readonly now: () => number;
  private readonly bodyTimeoutMs: number;
  private readonly sendTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly sockets = new Set<Socket>();
  private allowedTokens = RATE_LIMIT_BURST;
  private lastRefill = 0;
  private readonly activeSends = new Map<AbortController, Promise<void>>();

  constructor(private readonly opts: ChatHttpServerOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.bodyTimeoutMs = Math.max(1, opts.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS);
    this.sendTimeoutMs = Math.max(1, opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS);
    this.stopTimeoutMs = Math.max(1, opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
  }

  port(): number | undefined {
    return this.boundPort;
  }

  async start(): Promise<number> {
    if (this.boundPort !== undefined) return this.boundPort;
    let lastError: unknown;
    for (const port of this.opts.ports ?? [CHAT_HTTP_PORT]) {
      try {
        await new Promise<void>((resolve, reject) => {
          const server = createServer((req, res) => void this.handle(req, res));
          server.on("connection", (socket) => {
            this.sockets.add(socket);
            socket.on("close", () => this.sockets.delete(socket));
          });
          server.once("error", reject);
          server.listen(port, "127.0.0.1", () => {
            server.removeListener("error", reject);
            this.server = server;
            resolve();
          });
        });
        this.boundPort = port;
        return port;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("对话测试端口不可用");
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.boundPort = undefined;
    const active = [...this.activeSends.entries()];
    for (const [controller] of active) controller.abort();
    this.activeSends.clear();
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    let force: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      const timer = setTimeout(() => {
        server.closeAllConnections();
        for (const socket of this.sockets) socket.destroy();
        resolve("timeout");
      }, this.stopTimeoutMs);
      force = timer;
    });
    force?.unref?.();
    try {
      await Promise.race([Promise.all([closed, ...active.map(([, done]) => done)]), timedOut]);
    } finally {
      if (force) clearTimeout(force);
    }
  }

  private refill(now: number): void {
    if (this.lastRefill === 0) {
      this.lastRefill = now;
      return;
    }
    const elapsed = Math.max(0, now - this.lastRefill);
    if (elapsed <= 0) return;
    this.allowedTokens = Math.min(
      RATE_LIMIT_BURST,
      this.allowedTokens + (elapsed / 1000) * RATE_LIMIT_PER_SEC,
    );
    this.lastRefill = now;
  }

  private allowed(now: number): boolean {
    this.refill(now);
    if (this.allowedTokens < 1) return false;
    this.allowedTokens -= 1;
    return true;
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(text);
  }

  private bridgeAllowed(req: IncomingMessage): boolean {
    if (req.headers[BRIDGE_HEADER] !== "1") return false;
    if (req.headers.origin !== undefined) return false;
    if (req.socket.remoteAddress && !isLoopbackHost(req.socket.remoteAddress)) return false;
    const fetchSite = req.headers["sec-fetch-site"];
    if (fetchSite !== undefined && fetchSite !== "none") return false;
    return isLoopbackHost(req.headers.host);
  }

  private readBody(
    req: IncomingMessage,
  ): Promise<{ ok: true; text: string } | { ok: false; code: 413 | 400 | 408 }> {
    return new Promise((resolve) => {
      const declared = Number(req.headers["content-length"]);
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (
        result: { ok: true; text: string } | { ok: false; code: 413 | 400 | 408 },
      ): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ ok: false, code: 408 }), this.bodyTimeoutMs);
      timer.unref?.();
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        req.resume();
        finish({ ok: false, code: 413 });
        return;
      }
      req.on("data", (chunk: Buffer) => {
        if (done) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          req.resume();
          finish({ ok: false, code: 413 });
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
      req.on("error", () => finish({ ok: false, code: 400 }));
      req.on("aborted", () => finish({ ok: false, code: 400 }));
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!this.bridgeAllowed(req)) {
        this.json(res, 403, { ok: false, error: "bridge-header-required" });
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!this.allowed(this.now())) {
        this.json(res, 429, { ok: false, error: "rate-limited" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/health") {
        this.json(res, 200, {
          ok: true,
          protocol: CHAT_HTTP_PROTOCOL,
          appVersion: this.opts.appVersion,
          capabilities: { chat: true, tools: false, screenCapture: false },
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/chat") {
        this.json(res, 200, { ok: true, chat: await this.opts.getChat() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/clear") {
        const body = await this.readBody(req);
        if (!body.ok) {
          this.bodyFailure(res, body.code);
          return;
        }
        if (body.text.trim()) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(body.text);
          } catch {
            this.json(res, 400, { ok: false, error: "bad-json" });
            return;
          }
          if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
            this.json(res, 400, { ok: false, error: "bad-json" });
            return;
          }
          if (
            parsed !== null &&
            Object.keys(parsed as Record<string, unknown>).some((key) => key !== "text")
          ) {
            this.json(res, 400, { ok: false, error: "unknown-field" });
            return;
          }
        }
        this.json(res, 200, { ok: true, chat: await this.opts.clearChat() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/send") {
        const body = await this.readBody(req);
        if (!body.ok) {
          this.bodyFailure(res, body.code);
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.text);
        } catch {
          this.json(res, 400, { ok: false, error: "bad-json" });
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          this.json(res, 400, { ok: false, error: "invalid-request" });
          return;
        }
        const record = parsed as Record<string, unknown>;
        if (Object.keys(record).some((key) => key !== "text" && key !== "includeScreen")) {
          this.json(res, 400, { ok: false, error: "unknown-field" });
          return;
        }
        if (typeof record.text !== "string") {
          this.json(res, 400, { ok: false, error: "text-required" });
          return;
        }
        const text = record.text.trim();
        if (!text) {
          this.json(res, 400, { ok: false, error: "empty-text" });
          return;
        }
        if ([...text].length > MAX_MESSAGE_CHARS) {
          this.json(res, 413, { ok: false, error: "text-too-long" });
          return;
        }
        if (record.includeScreen !== undefined && typeof record.includeScreen !== "boolean") {
          this.json(res, 400, { ok: false, error: "include-screen-boolean-required" });
          return;
        }
        const controller = new AbortController();
        let finishSend!: () => void;
        const done = new Promise<void>((resolve) => {
          finishSend = resolve;
        });
        this.activeSends.set(controller, done);
        const timer = setTimeout(() => controller.abort(), this.sendTimeoutMs);
        timer.unref?.();
        try {
          const result = await this.opts.sendChat(text, controller.signal, {
            includeScreen: false,
          });
          if (!res.writableEnded && !res.destroyed) {
            this.json(res, 200, result);
          }
        } finally {
          clearTimeout(timer);
          this.activeSends.delete(controller);
          finishSend();
        }
        return;
      }
      this.json(res, 404, { ok: false, error: "not-found" });
    } catch {
      if (!res.headersSent) this.json(res, 500, { ok: false, error: "internal" });
      else res.destroy();
    }
  }

  private bodyFailure(res: ServerResponse, code: 413 | 400 | 408): void {
    if (code === 413) {
      res.shouldKeepAlive = false;
      this.json(res, 413, { ok: false, error: "payload-too-large" });
    } else if (code === 408) {
      res.shouldKeepAlive = false;
      this.json(res, 408, { ok: false, error: "request-timeout" });
    } else res.destroy();
  }
}
