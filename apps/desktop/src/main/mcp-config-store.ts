/**
 * 自定义 MCP 服务器配置。
 *
 * 这里只登记连接参数，不执行命令，也不保存密钥。后续由统一 MCP 网关读取这份
 * 配置并建立连接；渲染层只能看到脱敏后的地址、传输方式和启停状态。
 */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import type {
  McpServerConfigView,
  McpServerInput,
  McpServerPatch,
  McpServerTransport,
} from "../shared/ipc";
import { writeFileAtomic } from "./atomic-file";

const FORMAT = "lingwu-mcp-config";
const VERSION = 1;
const MAX_NAME = 40;
const MAX_ENDPOINT = 500;

interface StoredMcpServer extends McpServerConfigView {}

interface McpDoc {
  format: typeof FORMAT;
  version: typeof VERSION;
  servers: StoredMcpServer[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

function clean(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return text ? [...text].slice(0, max).join("") : undefined;
}

function isTransport(value: unknown): value is McpServerTransport {
  return value === "http" || value === "stdio";
}

function validateEndpoint(transport: McpServerTransport, raw: string): string {
  const endpoint = clean(raw, MAX_ENDPOINT);
  if (!endpoint) throw new Error("请填写 MCP 服务地址或启动命令");
  if (transport === "http") {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new Error("HTTP MCP 地址格式不正确");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("HTTP MCP 只支持 http:// 或 https:// 地址");
    }
  }
  return endpoint;
}

function normalizeServer(value: unknown): StoredMcpServer | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim()) return undefined;
  if (!isTransport(value.transport)) return undefined;
  const name = clean(value.name, MAX_NAME);
  if (!name) return undefined;
  let endpoint: string;
  try {
    endpoint = validateEndpoint(value.transport, String(value.endpoint ?? ""));
  } catch {
    return undefined;
  }
  const createdAt =
    typeof value.createdAt === "number" && Number.isFinite(value.createdAt)
      ? value.createdAt
      : Date.now();
  const enabled = value.enabled !== false;
  return {
    id: value.id.trim(),
    name,
    transport: value.transport,
    endpoint,
    enabled,
    state: enabled ? "configured" : "disabled",
    createdAt,
    updatedAt:
      typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
        ? value.updatedAt
        : createdAt,
  };
}

export class McpConfigStore {
  private servers: StoredMcpServer[] = [];
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file, "utf8"));
      if (!isRecord(parsed) || parsed.format !== FORMAT || parsed.version !== VERSION) {
        this.servers = [];
        return;
      }
      if (!Array.isArray(parsed.servers)) {
        this.servers = [];
        return;
      }
      const seen = new Set<string>();
      this.servers = [];
      for (const item of parsed.servers) {
        const server = normalizeServer(item);
        if (!server || seen.has(server.id)) continue;
        seen.add(server.id);
        this.servers.push(server);
      }
    } catch {
      this.servers = [];
    }
  }

  list(): McpServerConfigView[] {
    return this.servers.map((server) => ({ ...server }));
  }

  async add(input: McpServerInput): Promise<McpServerConfigView> {
    const name = clean(input.name, MAX_NAME);
    if (!name) throw new Error("请填写 MCP 名称");
    if (!isTransport(input.transport)) throw new Error("不支持的 MCP 传输方式");
    const endpoint = validateEndpoint(input.transport, input.endpoint);
    const now = this.now();
    const enabled = input.enabled !== false;
    const server: StoredMcpServer = {
      id: `mcp-${randomUUID()}`,
      name,
      transport: input.transport,
      endpoint,
      enabled,
      state: enabled ? "configured" : "disabled",
      createdAt: now,
      updatedAt: now,
    };
    return this.mutate(() => {
      this.servers.push(server);
      return { ...server };
    });
  }

  async update(id: string, patch: McpServerPatch): Promise<McpServerConfigView> {
    return this.mutate(() => {
      const server = this.servers.find((item) => item.id === id);
      if (!server) throw new Error("MCP 配置不存在");
      if (patch.name !== undefined) {
        const name = clean(patch.name, MAX_NAME);
        if (!name) throw new Error("请填写 MCP 名称");
        server.name = name;
      }
      if (patch.transport !== undefined) {
        if (!isTransport(patch.transport)) throw new Error("不支持的 MCP 传输方式");
        server.transport = patch.transport;
      }
      if (patch.endpoint !== undefined) {
        server.endpoint = validateEndpoint(server.transport, patch.endpoint);
      } else if (patch.transport !== undefined) {
        server.endpoint = validateEndpoint(server.transport, server.endpoint);
      }
      if (patch.enabled !== undefined) {
        server.enabled = patch.enabled;
        server.state = patch.enabled ? "configured" : "disabled";
      }
      server.updatedAt = this.now();
      return { ...server };
    });
  }

  async remove(id: string): Promise<void> {
    return this.mutate(() => {
      const before = this.servers.length;
      this.servers = this.servers.filter((item) => item.id !== id);
      if (this.servers.length === before) throw new Error("MCP 配置不存在");
      return undefined;
    });
  }

  private mutate<T>(fn: () => T): Promise<T> {
    const run = this.writeChain.then(async () => {
      const before = this.servers.map((server) => ({ ...server }));
      try {
        const result = fn();
        await writeFileAtomic(
          this.file,
          `${JSON.stringify(
            { format: FORMAT, version: VERSION, servers: this.servers } satisfies McpDoc,
            null,
            2,
          )}\n`,
        );
        return result;
      } catch (error) {
        this.servers = before;
        throw error;
      }
    });
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
