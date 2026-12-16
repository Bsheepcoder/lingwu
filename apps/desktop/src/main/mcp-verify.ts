/**
 * MCP 配置验证：只做连通测试、协议握手与只读能力发现。
 *
 * - 优先使用当前无状态协议的 server/discover；不支持时在同一适配器内回退旧协议握手。
 * - 不注册工具、不调用工具、不读取资源正文，发现结果不进入模型上下文。
 * - stdio 配置只登记，不在这里启动任何本机命令。
 */

import type { McpServerConfigView, McpVerificationResult } from "../shared/ipc";

export const MCP_STATELESS_PROTOCOL = "2026-07-28";
const LEGACY_PROTOCOL = "2025-06-18";
const DEFAULT_TIMEOUT_MS = 6000;
const MAX_RESPONSE_CHARS = 512 * 1024;

type FetchLike = typeof fetch;

interface RpcError {
  code?: number;
  message: string;
}

interface RpcResponse {
  result?: unknown;
  error?: RpcError;
}

interface RpcRequestResult {
  result: unknown;
  sessionId?: string;
}

class McpProtocolError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "McpProtocolError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

const textOf = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text.slice(0, 120) : undefined;
};

const countOf = (value: unknown): number | undefined =>
  Array.isArray(value) ? value.length : undefined;

const isLoopback = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
};

function readResponseError(value: Record<string, unknown>): RpcError | undefined {
  if (!isRecord(value.error)) return undefined;
  const raw = value.error;
  const code = typeof raw.code === "number" ? raw.code : undefined;
  const message = textOf(raw.message) ?? "未知协议错误";
  return { ...(code !== undefined ? { code } : {}), message };
}

function parseRpcPayload(body: string, expectedId?: number): RpcResponse {
  const text = body.trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new McpProtocolError("服务返回的不是有效 JSON");
  }
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of candidates) {
    if (!isRecord(item)) continue;
    if (expectedId !== undefined && item.id !== expectedId) continue;
    const error = readResponseError(item);
    if (error) return { error };
    if ("result" in item) return { result: item.result };
  }
  if (expectedId !== undefined) {
    throw new McpProtocolError("服务返回缺少匹配的 JSON-RPC 响应");
  }
  return {};
}

function parseSsePayload(body: string, expectedId: number): RpcResponse {
  const events = body.split(/\r?\n\r?\n/);
  for (const event of events) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    const parsed = parseRpcPayload(data, expectedId);
    if (parsed.result !== undefined || parsed.error) return parsed;
  }
  throw new McpProtocolError("事件流里没有找到 MCP 响应");
}

class McpHttpSession {
  protocolVersion = MCP_STATELESS_PROTOCOL;
  private sessionId: string | undefined;
  private nextId = 1;

  constructor(
    private readonly endpoint: string,
    private readonly fetchImpl: FetchLike,
    private readonly timeoutMs: number,
  ) {}

  async request(method: string, params: Record<string, unknown>): Promise<RpcRequestResult> {
    const id = this.nextId++;
    const response = await this.post(
      { jsonrpc: "2.0", id, method, params },
      id,
      true,
    );
    return response;
  }

  async notify(method: string, params: Record<string, unknown>): Promise<void> {
    await this.post({ jsonrpc: "2.0", method, params }, undefined, false);
  }

  private async post(
    payload: Record<string, unknown>,
    expectedId: number | undefined,
    requireBody: boolean,
  ): Promise<RpcRequestResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": this.protocolVersion,
          ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal,
      });
      const sessionId = response.headers.get("mcp-session-id") ?? undefined;
      if (sessionId) this.sessionId = sessionId;
      const body = await response.text();
      if (body.length > MAX_RESPONSE_CHARS) {
        throw new McpProtocolError("服务响应过大，已停止读取");
      }
      const contentType = response.headers.get("content-type") ?? "";
      let parsed: RpcResponse = {};
      if (body.trim()) {
        parsed =
          contentType.includes("text/event-stream") && expectedId !== undefined
            ? parseSsePayload(body, expectedId)
            : parseRpcPayload(body, expectedId);
      }
      if (parsed.error) {
        throw new McpProtocolError(parsed.error.message, parsed.error.code);
      }
      if (!response.ok) {
        throw new McpProtocolError(`服务返回 HTTP ${response.status}`);
      }
      if (requireBody && parsed.result === undefined) {
        throw new McpProtocolError("服务返回缺少 result");
      }
      return { result: parsed.result, ...(sessionId ? { sessionId } : {}) };
    } finally {
      clearTimeout(timer);
    }
  }
}

interface Discovery {
  protocolVersion: string;
  serverName?: string;
  serverVersion?: string;
  tools?: number;
  resources?: number;
  prompts?: number;
}

async function listCount(
  session: McpHttpSession,
  method: string,
  field: string,
): Promise<number | undefined> {
  try {
    const { result } = await session.request(method, {});
    if (!isRecord(result)) return undefined;
    return countOf(result[field]);
  } catch {
    return undefined;
  }
}

async function discoverStateless(session: McpHttpSession): Promise<Discovery> {
  const { result } = await session.request("server/discover", {
    protocolVersion: MCP_STATELESS_PROTOCOL,
    capabilities: {},
  });
  if (!isRecord(result)) throw new McpProtocolError("server/discover 返回格式不正确");
  const serverInfo = isRecord(result.serverInfo) ? result.serverInfo : {};
  const capabilities = isRecord(result.capabilities) ? result.capabilities : {};
  const tools = countOf(result.tools);
  const resources = countOf(result.resources);
  const prompts = countOf(result.prompts);
  const protocolVersion =
    textOf(result.protocolVersion) ?? session.protocolVersion;
  return {
    protocolVersion,
    serverName: textOf(serverInfo.name) ?? textOf(result.name),
    serverVersion: textOf(serverInfo.version) ?? textOf(result.version),
    ...(tools !== undefined
      ? { tools }
      : capabilities.tools
        ? { tools: await listCount(session, "tools/list", "tools") }
        : {}),
    ...(resources !== undefined
      ? { resources }
      : capabilities.resources || capabilities.resourceTemplates
        ? { resources: await listCount(session, "resources/list", "resources") }
        : {}),
    ...(prompts !== undefined
      ? { prompts }
      : capabilities.prompts
        ? { prompts: await listCount(session, "prompts/list", "prompts") }
        : {}),
  };
}

async function discoverLegacy(session: McpHttpSession): Promise<Discovery> {
  session.protocolVersion = LEGACY_PROTOCOL;
  const { result } = await session.request("initialize", {
    protocolVersion: LEGACY_PROTOCOL,
    capabilities: {},
    clientInfo: { name: "lingwu", version: "0.6.0" },
  });
  if (!isRecord(result)) throw new McpProtocolError("initialize 返回格式不正确");
  const serverInfo = isRecord(result.serverInfo) ? result.serverInfo : {};
  const capabilities = isRecord(result.capabilities) ? result.capabilities : {};
  try {
    await session.notify("notifications/initialized", {});
  } catch {
    // 部分无状态桥接服务忽略该通知；握手本身已成功，继续只读发现。
  }
  return {
    protocolVersion: textOf(result.protocolVersion) ?? LEGACY_PROTOCOL,
    serverName: textOf(serverInfo.name),
    serverVersion: textOf(serverInfo.version),
    ...(capabilities.tools
      ? { tools: await listCount(session, "tools/list", "tools") }
      : {}),
    ...(capabilities.resources || capabilities.resourceTemplates
      ? { resources: await listCount(session, "resources/list", "resources") }
      : {}),
    ...(capabilities.prompts
      ? { prompts: await listCount(session, "prompts/list", "prompts") }
      : {}),
  };
}

const supportsLegacyFallback = (error: unknown): boolean => {
  if (!(error instanceof McpProtocolError)) return false;
  if (error.code === -32601 || error.code === -32602) return true;
  return /method not found|unknown method|unsupported method|invalid method/i.test(error.message);
};

const foundSummary = (discovery: Discovery): string => {
  const parts: string[] = [];
  if (discovery.tools !== undefined) parts.push(`${discovery.tools} 个工具`);
  if (discovery.resources !== undefined) parts.push(`${discovery.resources} 个资源`);
  if (discovery.prompts !== undefined) parts.push(`${discovery.prompts} 个提示模板`);
  if (parts.length === 0) {
    return "握手成功；服务器未声明工具、资源或提示模板，仅验证了连通与协议。";
  }
  return `握手成功；只读发现 ${parts.join("、")}。发现结果不会自动注册，也不会进入模型上下文或执行。`;
};

export async function verifyMcpServer(
  server: Pick<McpServerConfigView, "transport" | "endpoint">,
  options: { fetchImpl?: FetchLike; timeoutMs?: number; now?: () => number } = {},
): Promise<McpVerificationResult> {
  const checkedAt = (options.now ?? Date.now)();
  if (server.transport === "stdio") {
    return {
      ok: false,
      code: "stdio_not_runnable",
      message: "当前版本只验证 HTTP(S) MCP；stdio 配置仅登记，不会启动本机命令。",
      checkedAt,
    };
  }
  let url: URL;
  try {
    url = new URL(server.endpoint);
  } catch {
    return {
      ok: false,
      code: "invalid_endpoint",
      message: "MCP 地址格式不正确。",
      checkedAt,
    };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return {
      ok: false,
      code: "invalid_endpoint",
      message: "HTTP MCP 只支持 http:// 或 https:// 地址。",
      checkedAt,
    };
  }
  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    return {
      ok: false,
      code: "insecure_endpoint",
      message: "远程 MCP 地址需要 HTTPS；只有本机 localhost 允许使用 http://。",
      checkedAt,
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const session = new McpHttpSession(url.toString(), fetchImpl, timeoutMs);
  let discovery: Discovery;
  try {
    try {
      discovery = await discoverStateless(session);
    } catch (error) {
      if (!supportsLegacyFallback(error)) throw error;
      discovery = await discoverLegacy(session);
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return {
        ok: false,
        code: "timeout",
        message: `连接超时：${Math.round(timeoutMs / 1000)} 秒内没有完成 MCP 握手。`,
        checkedAt,
      };
    }
    if (error instanceof McpProtocolError) {
      return {
        ok: false,
        code: "protocol",
        message: `MCP 握手失败：${error.message}`,
        checkedAt,
      };
    }
    return {
      ok: false,
      code: "network",
      message: "无法连接 MCP 服务，请检查地址、网络与证书。",
      checkedAt,
    };
  }

  const base = {
    ok: true,
    checkedAt,
    protocolVersion: discovery.protocolVersion,
    ...(discovery.serverName ? { serverName: discovery.serverName } : {}),
    ...(discovery.serverVersion ? { serverVersion: discovery.serverVersion } : {}),
    ...(discovery.tools !== undefined ? { tools: discovery.tools } : {}),
    ...(discovery.resources !== undefined ? { resources: discovery.resources } : {}),
    ...(discovery.prompts !== undefined ? { prompts: discovery.prompts } : {}),
  };
  return { ...base, message: foundSummary(discovery) };
}
