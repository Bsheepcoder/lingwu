import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BUILTIN_ACTIONS,
  buildModelPromptContext,
  createPersonaProfile,
} from "@desktop-pet/core";

import { OpenAiCompatibleModelAdapter } from "../dist/main/model-adapter.js";

const SECRET = "sk-adapter-very-secret";
const TARGET = {
  config: {
    adapterId: "openai-compatible",
    baseUrl: "https://model.example.test/v1",
    model: "vision-model",
  },
  credential: SECRET,
};

function completion(content) {
  return JSON.stringify({
    id: "chatcmpl-test",
    choices: [{ index: 0, message: { role: "assistant", content } }],
  });
}

function response(text, { status = 200, headers = {} } = {}) {
  const body = Buffer.from(text, "utf8");
  const map = new Map(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => map.get(String(name).toLowerCase()) ?? null,
    },
    text: async () => text,
    body: null,
  };
}

function captureFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return handler(url, init, calls.length);
  };
  return { fetchImpl, calls };
}

test("OpenAI-compatible 适配器只发送固定协议，文本检查不依赖工具", async () => {
  const { fetchImpl, calls } = captureFetch(() =>
    Promise.resolve(response(completion("LINGWU_OK"))),
  );
  const adapter = new OpenAiCompatibleModelAdapter(fetchImpl);

  const result = await adapter.probe("text", TARGET);

  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.url, "https://model.example.test/v1/chat/completions");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "error");
  assert.equal(call.init.headers.Authorization, `Bearer ${SECRET}`);
  assert.equal(call.body.model, "vision-model");
  assert.equal(call.body.stream, false);
  assert.equal("tools" in call.body, false);
  assert.equal("tool_choice" in call.body, false);
});

test("结构化和视觉能力分别检查，视觉只使用传入的测试图", async () => {
  const durable = `{"schema":"lingwu.model-probe/1","ok":true,"kind":"structured"}`;
  const visual = `{"schema":"lingwu.model-probe/1","ok":true,"kind":"vision"}`;
  const { fetchImpl, calls } = captureFetch((_url, _init, index) =>
    Promise.resolve(response(completion(index === 1 ? durable : visual))),
  );
  const adapter = new OpenAiCompatibleModelAdapter(fetchImpl);

  assert.deepEqual(await adapter.probe("structured", TARGET), { ok: true });
  const image = {
    mimeType: "image/png",
    dataBase64: Buffer.from("fake-png").toString("base64"),
  };
  assert.deepEqual(await adapter.probe("vision", TARGET, image), { ok: true });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
  assert.equal(typeof calls[0].body.messages[1].content, "string");
  const parts = calls[1].body.messages[1].content;
  assert.ok(Array.isArray(parts));
  assert.equal(parts[1].type, "image_url");
  assert.equal(
    parts[1].image_url.url,
    `data:image/png;base64,${image.dataBase64}`,
  );
  assert.equal(calls[1].body.messages[0].content.includes(SECRET), false);
});

test("能力检查拒绝 Markdown 包裹或额外字段", async () => {
  const { fetchImpl } = captureFetch(() =>
    Promise.resolve(
      response(completion('```json\n{"schema":"lingwu.model-probe/1","ok":true,"kind":"structured"}\n```')),
    ),
  );
  const adapter = new OpenAiCompatibleModelAdapter(fetchImpl);
  const result = await adapter.probe("structured", TARGET);
  assert.equal(result.ok, false);
  assert.equal(result.code, "invalid_response");
  assert.equal(result.message.includes(SECRET), false);
});

test("模型列表走 GET /models、带 Bearer 且去重排序", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response(
      JSON.stringify({
        data: [{ id: "z-model" }, { id: "a-model" }, { id: "z-model" }, { id: "" }],
      }),
    );
  };
  const adapter = new OpenAiCompatibleModelAdapter(fetchImpl);
  const result = await adapter.listModels(TARGET);
  assert.deepEqual(result, { ok: true, models: ["a-model", "z-model"] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://model.example.test/v1/models");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`);
  assert.equal(calls[0].init.redirect, "error");
});

test("文本与结构化响应会带回 usage，且不把凭据混进用量", async () => {
  const fetchImpl = async () =>
    response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "LINGWU_OK" } }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      }),
    );
  const adapter = new OpenAiCompatibleModelAdapter(fetchImpl);
  const result = await adapter.complete([{ role: "user", content: "hi" }], TARGET);
  assert.equal(result.ok, true);
  assert.deepEqual(result.usage, { promptTokens: 12, completionTokens: 4, totalTokens: 16 });
});

test("带画面的角色对话只把图片附在当前用户消息上，不发送工具字段", async () => {
  const { fetchImpl, calls } = captureFetch(() =>
    Promise.resolve(response(completion("我看到页面了"))),
  );
  const adapter = new OpenAiCompatibleModelAdapter(fetchImpl);
  const image = {
    mimeType: "image/png",
    dataBase64: Buffer.from("fake-png").toString("base64"),
  };
  const result = await adapter.complete(
    [
      { role: "system", content: "系统说明" },
      { role: "user", content: "之前的问题" },
      { role: "assistant", content: "之前的回答" },
      { role: "user", content: "现在看这个页面" },
    ],
    TARGET,
    undefined,
    image,
  );
  assert.equal(result.ok, true);
  const body = calls[0].body;
  assert.equal("tools" in body, false);
  assert.equal("tool_choice" in body, false);
  assert.equal(typeof body.messages[1].content, "string");
  assert.equal(typeof body.messages[2].content, "string");
  assert.ok(Array.isArray(body.messages[3].content));
  assert.equal(body.messages[3].content[0].text, "现在看这个页面");
  assert.equal(body.messages[3].content[1].type, "image_url");
  assert.equal(
    body.messages[3].content[1].image_url.url,
    `data:image/png;base64,${image.dataBase64}`,
  );
});

test("方案请求使用性格上下文与严格 JSON 校验，不把凭据送入模型正文", async () => {
  const context = buildModelPromptContext({
    persona: createPersonaProfile("ENFP"),
    now: 100_000,
    situation: "用户刚回到桌面。",
    facts: [
      {
        id: "fact-return",
        revision: "r1",
        observedAt: 99_000,
        expiresAt: 110_000,
        summary: "角色回到桌面",
      },
    ],
    actions: BUILTIN_ACTIONS,
    constraints: ["只提出允许的动作", "拿不准就不行动"],
  });
  const proposal = {
    schema: 1,
    action: "bubble.say",
    params: { text: "回来啦。" },
    factIds: ["fact-return"],
    reason: "轻轻打个招呼",
  };
  const { fetchImpl, calls } = captureFetch(() =>
    Promise.resolve(response(completion(JSON.stringify(proposal)))),
  );
  const adapter = new OpenAiCompatibleModelAdapter(fetchImpl);

  const result = await adapter.propose(context, TARGET);

  assert.equal(result.ok, true);
  assert.deepEqual(result.proposal, proposal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.messages[0].content, context.system);
  assert.equal(calls[0].body.messages[1].content, context.user);
  assert.equal(calls[0].init.body.includes(SECRET), false);
  assert.equal("tools" in calls[0].body, false);
  assert.ok(calls[0].body.messages[0].content.includes("性格"));
  assert.ok(calls[0].body.messages[1].content.includes("fact-return"));
});

test("模型方案带未知字段时整份拒绝，不自动重试或换服务", async () => {
  const context = buildModelPromptContext({
    persona: createPersonaProfile("ISTJ"),
    now: 100_000,
    facts: [],
    actions: BUILTIN_ACTIONS,
    constraints: ["拿不准就不行动"],
  });
  const { fetchImpl, calls } = captureFetch(() =>
    Promise.resolve(
      response(
        completion(
          JSON.stringify({
            schema: 1,
            action: "no_action",
            confidence: 0.99,
          }),
        ),
      ),
    ),
  );
  const adapter = new OpenAiCompatibleModelAdapter(fetchImpl);
  const result = await adapter.propose(context, TARGET);
  assert.equal(result.ok, false);
  assert.equal(result.code, "invalid_proposal");
  assert.equal(calls.length, 1);
});

test("错误信息不回显凭据，响应过大和超时都有固定失败原因", async () => {
  const denied = captureFetch(() =>
    Promise.resolve(response("provider body with sk-adapter-very-secret", { status: 401 })),
  );
  const deniedAdapter = new OpenAiCompatibleModelAdapter(denied.fetchImpl);
  const deniedResult = await deniedAdapter.probe("text", TARGET);
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.message.includes(SECRET), false);
  assert.match(deniedResult.message, /凭据/);

  const thrown = captureFetch(() => Promise.reject(new Error(`upstream echoed ${SECRET}`)));
  const thrownAdapter = new OpenAiCompatibleModelAdapter(thrown.fetchImpl);
  const thrownResult = await thrownAdapter.probe("text", TARGET);
  assert.equal(thrownResult.code, "unavailable");
  assert.equal(thrownResult.message.includes(SECRET), false);
  assert.match(thrownResult.message, /不会自动切换/);

  const large = captureFetch(() => Promise.resolve(response("x".repeat(256))));
  const largeAdapter = new OpenAiCompatibleModelAdapter(large.fetchImpl, 1_000, 32);
  const largeResult = await largeAdapter.probe("text", TARGET);
  assert.equal(largeResult.code, "too_large");

  const timed = new OpenAiCompatibleModelAdapter(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      }),
    20,
  );
  const timedResult = await timed.probe("text", TARGET);
  assert.equal(timedResult.code, "timeout");
});

test("投喂整理只返回白名单字段，图片作为 image_url 附带且不泄露凭据", async () => {
  const answer = JSON.stringify({
    title: "一篇工具文章",
    summary: "介绍在线画图工具。",
    destination: "treasure",
    category: "工具",
    tags: ["画图"],
    confidence: 0.9,
  });
  const { fetchImpl, calls } = captureFetch(() => Promise.resolve(response(completion(answer))));
  const adapter = new OpenAiCompatibleModelAdapter(fetchImpl);
  const image = { mimeType: "image/png", dataBase64: Buffer.from("fake-image").toString("base64") };

  const result = await adapter.analyzeFeed(
    { kind: "link", url: "https://example.com/tool", pageTitle: "工具文章" },
    image,
    TARGET,
  );
  assert.equal(result.ok, true);
  assert.equal(result.analysis.destination, "treasure");
  assert.equal(result.analysis.category, "工具");
  assert.deepEqual(result.analysis.tags, ["画图"]);
  assert.equal(JSON.stringify(result.analysis).includes("confidence"), false);

  assert.equal(calls.length, 1);
  const body = calls[0].body;
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.messages[0].content.includes("投喂整理助手"), true);
  const parts = body.messages[1].content;
  assert.ok(Array.isArray(parts));
  assert.equal(parts[1].type, "image_url");
  assert.equal(parts[1].image_url.url, `data:image/png;base64,${image.dataBase64}`);
  assert.equal(JSON.stringify(body).includes(SECRET), false);

  const bad = captureFetch(() => Promise.resolve(response(completion("not json"))));
  const badResult = await new OpenAiCompatibleModelAdapter(bad.fetchImpl).analyzeFeed(
    { kind: "text", text: "x" },
    undefined,
    TARGET,
  );
  assert.equal(badResult.ok, false);
  assert.equal(badResult.code, "invalid_response");
});
