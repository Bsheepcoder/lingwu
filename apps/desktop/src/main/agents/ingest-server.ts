/**
 * open-vetta 桥接的 HTTP ingest（transport，不认识具体 Agent）。
 *
 * 绑定 127.0.0.1 固定端口段，只接受带 `X-Lingwu-Bridge: 1` 的本机桥接插件请求；
 * 拒绝带 Origin 或网页 Fetch Metadata 的浏览器请求。无配对码、无 token。
 * 限流 20/s（突发 60）；请求体上限 64KB；只认 `lingwu-ingest/1`。
 * 请求体读取与停机都有超时，避免半开连接长期占住端口或阻塞关闭。
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

export const INGEST_SCHEMA = "lingwu-ingest/1";
export const INGEST_PORTS: readonly number[] = [18731, 18732, 18733, 18734, 18735, 18736, 18737, 18738, 18739, 18740];
export const BRIDGE_HEADER = "x-lingwu-bridge";

/** 只允许回环 Host（可带端口）；空 Host 也拒绝。 */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const raw = host.trim().toLowerCase();
  let name: string;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end === -1) return false;
    name = raw.slice(1, end);
  } else {
    name = raw.split(":")[0] ?? "";
  }
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_EVENTS_PER_BATCH = 200;
export const RATE_LIMIT_PER_SEC = 20;
export const RATE_LIMIT_BURST = 60;
export const DEFAULT_BODY_TIMEOUT_MS = 5_000;
export const DEFAULT_STOP_TIMEOUT_MS = 1_500;

export interface IngestHello {
  plugin?: { id?: string; version?: string };
}

export interface IngestServerOptions {
  appVersion: string;
  ports: readonly number[];
  /** 接收一批事件；返回被接受（进入适配器）的条数，其余计入 dropped。 */
  onEvents: (events: unknown[], meta: IngestHello) => number;
  onHello?: (meta: IngestHello) => void;
  onActivity?: () => void;
  now?: () => number;
  /** 单个请求读取完整 body 的最长时间，超时返回 408。 */
  bodyTimeoutMs?: number;
  /** stop() 等待活跃连接自行结束的宽限期，到期后强制关闭 socket。 */
  stopTimeoutMs?: number;
}

export class IngestServer {
  private server: ReturnType<typeof createServer> | undefined;
  private boundPort: number | undefined;
  private lastEventAt: number | undefined;
  private readonly now: () => number;
  private readonly bodyTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly sockets = new Set<Socket>();
  private allowedTokens = RATE_LIMIT_BURST;
  private lastRefill = 0;

  constructor(private readonly opts: IngestServerOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.bodyTimeoutMs = Math.max(1, opts.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS);
    this.stopTimeoutMs = Math.max(1, opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
  }

  port(): number | undefined {
    return this.boundPort;
  }

  lastEventTime(): number | undefined {
    return this.lastEventAt;
  }

  async start(): Promise<number> {
    if (this.boundPort !== undefined) return this.boundPort;
    let lastError: unknown;
    for (const port of this.opts.ports) {
      try {
        await this.listenOn(port);
        this.boundPort = port;
        return port;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("所有端口都不可用");
  }

  private listenOn(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => void this.handle(req, res));
      server.on("connection", (socket) => {
        this.sockets.add(socket);
        socket.on("close", () => this.sockets.delete(socket));
      });
      server.once("error", (error) => reject(error));
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        this.server = server;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.boundPort = undefined;
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    const force = setTimeout(() => {
      server.closeAllConnections();
      for (const socket of this.sockets) socket.destroy();
    }, this.stopTimeoutMs);
    force.unref?.();
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  }

  private refill(now: number): void {
    if (this.lastRefill === 0) {
      this.lastRefill = now;
      return;
    }
    const elapsed = Math.max(0, now - this.lastRefill);
    if (elapsed <= 0) return;
    this.allowedTokens = Math.min(RATE_LIMIT_BURST, this.allowedTokens + (elapsed / 1000) * RATE_LIMIT_PER_SEC);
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
    });
    res.end(text);
  }

  /**
   * 桥接头校验 + 浏览器页面请求拒绝。
   * 缺头、带 Origin、或 Sec-Fetch-Site 不是 `none` 的请求按 403，不区分原因。
   * open-vetta 0.6.53 的插件网络栈会附带 `Sec-Fetch-Site: none` 及 Mode/Dest；
   * 网页内发起的请求则是 same-origin / same-site / cross-site。桥接头与无 Origin
   * 仍是硬性前提，因此允许 `none` 不会放开普通网页访问。
   */
  private bridgeAllowed(req: IncomingMessage): boolean {
    const header = req.headers[BRIDGE_HEADER];
    if (header !== "1") return false;
    if (req.headers.origin !== undefined) return false;
    const fetchSite = req.headers["sec-fetch-site"];
    if (fetchSite !== undefined && fetchSite !== "none") return false;
    // 绑定 127.0.0.1 只能挡住远程连接，挡不住 DNS rebinding：攻击者域名可以解析到
    // 回环地址。要求 Host 本身就是回环名，网页与外部主机就进不来。
    if (!isLoopbackHost(req.headers.host)) return false;
    return true;
  }

  private readBody(
    req: IncomingMessage,
  ): Promise<{ ok: true; text: string } | { ok: false; code: 413 | 400 | 408 }> {
    return new Promise((resolve) => {
      const declared = Number(req.headers["content-length"]);
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (result: { ok: true; text: string } | { ok: false; code: 413 | 400 | 408 }): void => {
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
      req.on("end", () => {
        finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") });
      });
      req.on("error", () => {
        finish({ ok: false, code: 400 });
      });
      req.on("aborted", () => {
        finish({ ok: false, code: 400 });
      });
    });
  }

  private parseMeta(value: unknown): IngestHello {
    if (!value || typeof value !== "object") return {};
    const pluginRaw = (value as Record<string, unknown>).plugin;
    if (!pluginRaw || typeof pluginRaw !== "object") return {};
    const p = pluginRaw as Record<string, unknown>;
    const id = typeof p.id === "string" ? p.id.trim().slice(0, 64) : undefined;
    const version = typeof p.version === "string" ? p.version.trim().slice(0, 32) : undefined;
    return { plugin: { ...(id ? { id } : {}), ...(version ? { version } : {}) } };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!this.bridgeAllowed(req)) {
        this.json(res, 403, { ok: false, error: "bridge-header-required" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/selftest") {
        this.json(res, 200, {
          ok: true,
          schema: INGEST_SCHEMA,
          appVersion: this.opts.appVersion,
          protocol: INGEST_SCHEMA,
          ports: this.boundPort ? [this.boundPort] : [],
          lastEventAt: this.lastEventAt ?? null,
        });
        return;
      }
      if (req.method !== "POST" || (url.pathname !== "/v1/events" && url.pathname !== "/v1/hello")) {
        this.json(res, 404, { ok: false, error: "not-found" });
        return;
      }
      if (!this.allowed(this.now())) {
        this.json(res, 429, { ok: false, error: "rate-limited" });
        return;
      }
      const body = await this.readBody(req);
      if (!body.ok) {
        if (body.code === 413) {
          res.shouldKeepAlive = false;
          this.json(res, 413, { ok: false, error: "payload-too-large" });
        } else if (body.code === 408) {
          res.shouldKeepAlive = false;
          this.json(res, 408, { ok: false, error: "request-timeout" });
        } else res.destroy();
        return;
      }
      let parsed: unknown;
      try {
        parsed = body.text ? JSON.parse(body.text) : {};
      } catch {
        this.json(res, 400, { ok: false, error: "bad-json" });
        return;
      }
      if (url.pathname === "/v1/hello") {
        const meta = this.parseMeta(parsed);
        this.opts.onHello?.(meta);
        this.opts.onActivity?.();
        this.json(res, 200, {
          ok: true,
          appVersion: this.opts.appVersion,
          protocol: INGEST_SCHEMA,
          ports: this.boundPort ? [this.boundPort] : [],
        });
        return;
      }
      if (!parsed || typeof parsed !== "object" || (parsed as Record<string, unknown>).schema !== INGEST_SCHEMA) {
        this.json(res, 400, { ok: false, error: "schema-mismatch" });
        return;
      }
      const record = parsed as Record<string, unknown>;
      const eventsRaw = Array.isArray(record.events) ? record.events : [record.events].filter(Boolean);
      if (eventsRaw.length > MAX_EVENTS_PER_BATCH) {
        this.json(res, 413, { ok: false, error: "too-many-events" });
        return;
      }
      const meta = this.parseMeta(record);
      const accepted = Math.max(0, Math.min(eventsRaw.length, this.opts.onEvents(eventsRaw, meta)));
      if (accepted > 0) {
        this.lastEventAt = this.now();
        this.opts.onActivity?.();
      }
      this.json(res, 200, { ok: true, dropped: eventsRaw.length - accepted });
    } catch {
      if (!res.headersSent) this.json(res, 500, { ok: false, error: "internal" });
      else res.destroy();
    }
  }
}
