import assert from "node:assert/strict";
import { test } from "node:test";

import { verifyMcpServer } from "../dist/main/mcp-verify.js";

const json = (body, headers = {}, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

test("无状态 server/discover 成功时读取服务器信息与能力数量", async () => {
  const calls = [];
  const result = await verifyMcpServer(
    { transport: "http", endpoint: "https://mcp.example.com/mcp" },
    {
      now: () => 1000,
      fetchImpl: async (url, init) => {
        const payload = JSON.parse(init.body);
        calls.push({ url, headers: init.headers, payload, init });
        return json({
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            protocolVersion: "2026-07-28",
            serverInfo: { name: "docs-mcp", version: "2.1.0" },
            capabilities: { tools: {} },
            tools: [{ name: "search" }, { name: "fetch" }],
            resources: [{ uri: "docs://index" }],
          },
        });
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.protocolVersion, "2026-07-28");
  assert.equal(result.serverName, "docs-mcp");
  assert.equal(result.serverVersion, "2.1.0");
  assert.equal(result.tools, 2);
  assert.equal(result.resources, 1);
  assert.equal(result.prompts, undefined);
  assert.equal(result.checkedAt, 1000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.method, "server/discover");
  assert.equal(calls[0].headers["MCP-Protocol-Version"], "2026-07-28");
  assert.equal(calls[0].init.redirect, "error");
  assert.match(result.message, /握手成功/);
  assert.match(result.message, /不会自动注册/);
});

test("server/discover 只声明能力时继续只读列举工具与资源", async () => {
  const methods = [];
  const result = await verifyMcpServer(
    { transport: "http", endpoint: "https://mcp.example.com/mcp" },
    {
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(init.body);
        methods.push(payload.method);
        if (payload.method === "server/discover") {
          return json({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              protocolVersion: "2026-07-28",
              serverInfo: { name: "docs" },
              capabilities: { tools: {}, resources: {}, resourceTemplates: {}, prompts: {} },
            },
          });
        }
        if (payload.method === "tools/list") {
          return json({ jsonrpc: "2.0", id: payload.id, result: { tools: [{}, {}, {}] } });
        }
        if (payload.method === "resources/list") {
          return json({ jsonrpc: "2.0", id: payload.id, result: { resources: [{}] } });
        }
        if (payload.method === "prompts/list") {
          return json({ jsonrpc: "2.0", id: payload.id, result: { prompts: [] } });
        }
        throw new Error(`unexpected ${payload.method}`);
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.tools, 3);
  assert.equal(result.resources, 1);
  assert.equal(result.prompts, 0);
  assert.deepEqual(methods, [
    "server/discover",
    "tools/list",
    "resources/list",
    "prompts/list",
  ]);
});

test("不支持 server/discover 时回退旧握手并携带会话 id", async () => {
  const calls = [];
  const result = await verifyMcpServer(
    { transport: "http", endpoint: "https://legacy.example.com/mcp" },
    {
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(init.body);
        calls.push({ payload, headers: init.headers });
        if (payload.method === "server/discover") {
          return json({
            jsonrpc: "2.0",
            id: payload.id,
            error: { code: -32601, message: "Method not found" },
          });
        }
        if (payload.method === "initialize") {
          return json(
            {
              jsonrpc: "2.0",
              id: payload.id,
              result: {
                protocolVersion: "2025-06-18",
                serverInfo: { name: "legacy-mcp", version: "1.0.0" },
                capabilities: { tools: {}, resources: {} },
              },
            },
            { "mcp-session-id": "session-1" },
          );
        }
        if (payload.method === "notifications/initialized") {
          return new Response("", { status: 202 });
        }
        if (payload.method === "tools/list") {
          return json({ jsonrpc: "2.0", id: payload.id, result: { tools: [{ name: "read" }] } });
        }
        if (payload.method === "resources/list") {
          return json({ jsonrpc: "2.0", id: payload.id, result: { resources: [] } });
        }
        throw new Error(`unexpected ${payload.method}`);
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.protocolVersion, "2025-06-18");
  assert.equal(result.serverName, "legacy-mcp");
  assert.equal(result.tools, 1);
  assert.equal(result.resources, 0);
  assert.deepEqual(
    calls.map((item) => item.payload.method),
    ["server/discover", "initialize", "notifications/initialized", "tools/list", "resources/list"],
  );
  assert.equal(calls.find((item) => item.payload.method === "tools/list").headers["Mcp-Session-Id"], "session-1");
});

test("支持 text/event-stream 形式的 JSON-RPC 响应", async () => {
  const result = await verifyMcpServer(
    { transport: "http", endpoint: "https://sse.example.com/mcp" },
    {
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(init.body);
        const body = [
          'event: message',
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              protocolVersion: "2026-07-28",
              serverInfo: { name: "sse-mcp" },
              tools: [],
            },
          })}`,
          "",
          "",
        ].join("\n");
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.serverName, "sse-mcp");
  assert.equal(result.tools, 0);
});

test("握手超时返回 timeout，不继续重试", async () => {
  const result = await verifyMcpServer(
    { transport: "http", endpoint: "https://slow.example.com/mcp" },
    {
      timeoutMs: 20,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, "timeout");
  assert.match(result.message, /超时/);
});

test("stdio 不执行命令，远程明文 HTTP 与非 http 协议被拒绝", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error("should not fetch");
  };
  const stdio = await verifyMcpServer(
    { transport: "stdio", endpoint: "node ./server.js" },
    { fetchImpl },
  );
  assert.equal(stdio.ok, false);
  assert.equal(stdio.code, "stdio_not_runnable");

  const insecure = await verifyMcpServer(
    { transport: "http", endpoint: "http://192.168.1.5/mcp" },
    { fetchImpl },
  );
  assert.equal(insecure.code, "insecure_endpoint");

  const invalid = await verifyMcpServer(
    { transport: "http", endpoint: "ftp://example.com/mcp" },
    { fetchImpl },
  );
  assert.equal(invalid.code, "invalid_endpoint");

  const local = await verifyMcpServer(
    { transport: "http", endpoint: "http://127.0.0.1:9123/mcp" },
    {
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(init.body);
        return json({
          jsonrpc: "2.0",
          id: payload.id,
          result: { protocolVersion: "2026-07-28", tools: [] },
        });
      },
    },
  );
  assert.equal(local.ok, true);
  assert.equal(called, false);
});

test("网络失败与协议错误分类返回", async () => {
  const network = await verifyMcpServer(
    { transport: "http", endpoint: "https://down.example.com/mcp" },
    {
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  );
  assert.equal(network.ok, false);
  assert.equal(network.code, "network");

  const protocol = await verifyMcpServer(
    { transport: "http", endpoint: "https://bad.example.com/mcp" },
    {
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(init.body);
        return json({
          jsonrpc: "2.0",
          id: payload.id,
          error: { code: -32600, message: "Invalid Request" },
        });
      },
    },
  );
  assert.equal(protocol.ok, false);
  assert.equal(protocol.code, "protocol");
  assert.match(protocol.message, /Invalid Request/);
});
