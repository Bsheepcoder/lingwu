import assert from "node:assert/strict";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { test } from "node:test";

import { ChatHttpServer, CHAT_HTTP_PROTOCOL } from "../dist/main/chat-http-server.js";

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const H = { "content-type": "application/json", "x-lingwu-bridge": "1" };

function request(port, pathname, options = {}) {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: options.method ?? "GET",
        headers: { host: `127.0.0.1:${port}`, ...(options.headers ?? H) },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            body = undefined;
          }
          resolve({ status: res.statusCode, text, body, headers: res.headers });
        });
      },
    );
    req.on("error", () => resolve({ status: 0, text: "", body: undefined }));
    if (options.partial) {
      req.write(options.partial);
    } else if (options.body !== undefined) {
      req.end(options.body);
    } else {
      req.end();
    }
  });
}

async function withServer(overrides, fn) {
  let messages = [];
  let cleared = 0;
  let sent = [];
  const chatView = {
    messages: [...messages],
    modelReady: true,
    personaName: "小肥",
  };
  const server = new ChatHttpServer({
    appVersion: "0.9.0",
    ports: [await freePort()],
    getChat: async () => ({ ...chatView, messages: [...messages] }),
    sendChat: async (text, signal, options) => {
      if (overrides.sendChat) return overrides.sendChat(text, signal, options);
      sent.push(text);
      const reply = { id: "r1", role: "assistant", text: "我在呢。", at: 2 };
      messages = [
        { id: "u1", role: "user", text, at: 1 },
        reply,
      ];
      return { ok: true, reply, chat: { ...chatView, messages: [...messages] } };
    },
    clearChat: async () => {
      cleared += 1;
      messages = [];
      return { ...chatView, messages: [] };
    },
    ...overrides.options,
  });
  const port = await server.start();
  try {
    await fn({ server, port, sent, getCleared: () => cleared, getMessages: () => messages });
  } finally {
    await server.stop();
  }
}

test("健康检查与对话 API 只接受带桥接头的回环请求", async () => {
  await withServer({}, async ({ port }) => {
    assert.equal((await request(port, "/health", { headers: {} })).status, 403);
    assert.equal(
      (await request(port, "/health", { headers: { ...H, origin: "http://evil.example" } }))
        .status,
      403,
    );
    for (const site of ["same-origin", "same-site", "cross-site"]) {
      assert.equal(
        (await request(port, "/health", { headers: { ...H, "sec-fetch-site": site } })).status,
        403,
      );
    }
    assert.equal(
      (await request(port, "/health", { headers: { ...H, host: `evil.example:${port}` } }))
        .status,
      403,
    );
    const ok = await request(port, "/health");
    assert.equal(ok.status, 200);
    assert.equal(ok.headers["cache-control"], "no-store");
    assert.equal(ok.headers["x-content-type-options"], "nosniff");
    assert.deepEqual(ok.body, {
      ok: true,
      protocol: CHAT_HTTP_PROTOCOL,
      appVersion: "0.9.0",
      capabilities: { chat: true, tools: false, screenCapture: false },
    });
    assert.equal(
      (await request(port, "/health", { headers: { ...H, "sec-fetch-site": "none" } })).status,
      200,
    );
  });
});

test("查询、发送和清空对应用当前文字对话", async () => {
  await withServer({}, async ({ port, sent, getCleared }) => {
    const initial = await request(port, "/v1/chat");
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body, {
      ok: true,
      chat: { messages: [], modelReady: true, personaName: "小肥" },
    });

    const sentRes = await request(port, "/v1/chat/send", {
      method: "POST",
      body: JSON.stringify({ text: "  你好  " }),
    });
    assert.equal(sentRes.status, 200);
    assert.equal(sentRes.body.ok, true);
    assert.equal(sentRes.body.reply.text, "我在呢。");
    assert.deepEqual(sent, ["你好"]);

    const after = await request(port, "/v1/chat");
    assert.equal(after.body.chat.messages.length, 2);
    const started = after.body.chat.messages[0];
    assert.equal(started.role, "user");
    assert.equal(started.text, "你好");

    const cleared = await request(port, "/v1/chat/clear", { method: "POST", body: "{}" });
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.body.chat.messages, []);
    assert.equal(getCleared(), 1);
  });
});

test("只暴露显式对话能力：未知路径、工具和任意目标参数都被拒绝", async () => {
  await withServer({}, async ({ port, sent }) => {
    for (const pathname of [
      "/v1/observe",
      "/v1/screenshot",
      "/v1/tools",
      "/v1/chat/tools",
      "/v1/chat/send/extra",
    ]) {
      const res = await request(port, pathname, {
        method: "POST",
        body: JSON.stringify({ text: "你好" }),
      });
      assert.equal(res.status, 404, pathname);
    }
    assert.equal((await request(port, "/health", { method: "POST" })).status, 404);
    assert.equal(
      (
        await request(port, "/v1/chat/send", {
          method: "POST",
          body: JSON.stringify({
            text: "你好",
            tool: "window.observe",
            authorizationId: "auth-1",
          }),
        })
      ).status,
      400,
    );
    assert.equal(sent.length, 0);
  });
});

test("本机 HTTP 对话接口不代用户截图，即使传入 includeScreen 也按纯文字处理", async () => {
  let seen;
  await withServer(
    {
      sendChat: async (text, _signal, options) => {
        seen = { text, options };
        return { ok: true, reply: { id: "r", role: "assistant", text: "看到了", at: 1 } };
      },
    },
    async ({ port }) => {
      const plain = await request(port, "/v1/chat/send", {
        method: "POST",
        body: JSON.stringify({ text: "你好" }),
      });
      assert.equal(plain.status, 200);
      assert.equal(seen.options.includeScreen, false);

      const withScreen = await request(port, "/v1/chat/send", {
        method: "POST",
        body: JSON.stringify({ text: "看看页面", includeScreen: true }),
      });
      assert.equal(withScreen.status, 200);
      assert.deepEqual(seen, { text: "看看页面", options: { includeScreen: false } });

      for (const body of [
        { text: "看看", includeScreen: "true" },
        { text: "看看", includeScreen: true, target: "window:1" },
        { text: "看看", includeScreen: true, image: "data:image/png;base64,AAAA" },
      ]) {
        const rejected = await request(port, "/v1/chat/send", {
          method: "POST",
          body: JSON.stringify(body),
        });
        assert.equal(rejected.status, 400);
      }
    },
  );
});

test("严格校验 JSON、消息类型、空内容与长度，且不触发发送", async () => {
  await withServer({}, async ({ port, sent }) => {
    const badCases = [
      ["{not json", 400, "bad-json"],
      ["[]", 400, "invalid-request"],
      ["null", 400, "invalid-request"],
      [JSON.stringify({}), 400, "text-required"],
      [JSON.stringify({ text: 7 }), 400, "text-required"],
      [JSON.stringify({ text: "   " }), 400, "empty-text"],
      [JSON.stringify({ text: "字".repeat(2001) }), 413, "text-too-long"],
    ];
    for (const [body, status, error] of badCases) {
      const res = await request(port, "/v1/chat/send", { method: "POST", body });
      assert.equal(res.status, status, body.slice(0, 80));
      assert.equal(res.body.error, error);
    }
    const clearBad = await request(port, "/v1/chat/clear", { method: "POST", body: "[]" });
    assert.equal(clearBad.status, 400);
    assert.equal(clearBad.body.error, "bad-json");
    const clearUnknown = await request(port, "/v1/chat/clear", {
      method: "POST",
      body: JSON.stringify({ text: "x", extra: true }),
    });
    assert.equal(clearUnknown.status, 400);
    assert.equal(clearUnknown.body.error, "unknown-field");
    assert.equal(sent.length, 0);
  });
});

test("超大请求体和半开请求分别返回 413、408，之后服务仍可用", async () => {
  await withServer(
    { options: { bodyTimeoutMs: 60 } },
    async ({ port }) => {
      const large = await request(port, "/v1/chat/send", {
        method: "POST",
        headers: { ...H, "content-length": String(20 * 1024) },
        partial: "x",
      });
      assert.equal(large.status, 413);
      assert.equal(large.body.error, "payload-too-large");

      const partial = await request(port, "/v1/chat/send", {
        method: "POST",
        headers: { ...H, "transfer-encoding": "chunked" },
        partial: '{"text":"',
      });
      assert.equal(partial.status, 408);
      assert.equal(partial.body.error, "request-timeout");

      assert.equal((await request(port, "/health")).status, 200);
    },
  );
});

test("限流后返回 429，窗口恢复后重新允许请求", async () => {
  let now = 1_000;
  await withServer(
    { options: { now: () => now } },
    async ({ port }) => {
      for (let i = 0; i < 10; i += 1) {
        assert.equal((await request(port, "/health")).status, 200);
      }
      const limited = await request(port, "/health");
      assert.equal(limited.status, 429);
      assert.equal(limited.body.error, "rate-limited");
      now += 1_000;
      assert.equal((await request(port, "/health")).status, 200);
    },
  );
});

test("stop 会中止进行中的发送、等待回执收敛并关闭服务", async () => {
  let aborted = false;
  let finishSend;
  const port = await freePort();
  const server = new ChatHttpServer({
    appVersion: "0.9.0",
    ports: [port],
    getChat: async () => ({ messages: [], modelReady: true }),
    clearChat: async () => ({ messages: [], modelReady: true }),
    sendChat: async (_text, signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise((resolve) => {
        finishSend = () => resolve({ ok: false, code: "cancelled", message: "模型请求已取消" });
      });
    },
    stopTimeoutMs: 500,
    sendTimeoutMs: 5_000,
  });
  const bound = await server.start();
  const pending = request(bound, "/v1/chat/send", {
    method: "POST",
    body: JSON.stringify({ text: "等一会儿" }),
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  let stopped = false;
  const stopping = server.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(aborted, true);
  assert.equal(stopped, false, "stop 应等待已中止的发送完成收敛");
  finishSend();
  await stopping;
  assert.equal(stopped, true);
  assert.equal((await pending).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 30));
});

test("start 幂等；端口被占用时拒绝启动且不泄露半个实例", async () => {
  const port = await freePort();
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(port, "127.0.0.1", resolve));
  const server = new ChatHttpServer({
    appVersion: "0.9.0",
    ports: [port],
    getChat: async () => ({ messages: [], modelReady: true }),
    clearChat: async () => ({ messages: [], modelReady: true }),
    sendChat: async () => ({ ok: false }),
  });
  await assert.rejects(() => server.start());
  assert.equal(server.port(), undefined);
  await new Promise((resolve) => blocker.close(resolve));

  const usable = new ChatHttpServer({
    appVersion: "0.9.0",
    ports: [port],
    getChat: async () => ({ messages: [], modelReady: true }),
    clearChat: async () => ({ messages: [], modelReady: true }),
    sendChat: async () => ({ ok: false }),
  });
  assert.equal(await usable.start(), port);
  assert.equal(await usable.start(), port);
  await usable.stop();
  await usable.stop();
});
