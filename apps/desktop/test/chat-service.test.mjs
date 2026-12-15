import assert from "node:assert/strict";
import { test } from "node:test";

import { createPersonaProfile } from "@desktop-pet/core";

import { ChatService } from "../dist/main/chat-service.js";

function actor(over = {}) {
  return {
    characterId: "role-1",
    personaId: "persona-1",
    persona: createPersonaProfile("ENFP"),
    name: "大肥鱼",
    identity: { name: "小助手", title: "桌面搭子", description: "住在桌角。", style: "简短。" },
    ...over,
  };
}

function setup(over = {}) {
  let now = 1_000;
  const requests = [];
  const model = {
    async chat(messages) {
      requests.push(messages);
      if (over.failure) return { ok: false, code: over.failure.code, message: over.failure.message };
      return { ok: true, text: over.reply ?? "我在呢。" };
    },
  };
  const replies = [];
  const service = new ChatService({
    model,
    now: () => now,
    maxMessages: over.maxMessages ?? 6,
    maxInputChars: over.maxInputChars ?? 20,
    onReply: (reply) => replies.push(reply),
  });
  return {
    service,
    requests,
    replies,
    setNow: (value) => {
      now = value;
    },
  };
}

test("对话只带性格说明与最近历史，不接工具，成功后成对入历史", async () => {
  const env = setup();
  const first = await env.service.send("在吗", actor());
  assert.equal(first.ok, true);
  assert.equal(first.reply.text, "我在呢。");
  assert.equal(env.replies.length, 1);
  assert.equal(env.replies[0].text, "我在呢。");
  assert.equal(env.requests.length, 1);
  assert.equal(env.requests[0][0].role, "system");
  assert.match(env.requests[0][0].content, /对话/);
  assert.match(env.requests[0][0].content, /没有工具/);
  assert.match(env.requests[0][0].content, /小助手/);
  assert.match(env.requests[0][0].content, /住在桌角/);
  assert.equal(env.requests[0].at(-1).content, "在吗");

  env.setNow(2_000);
  const second = await env.service.send("今天怎么样", actor());
  assert.equal(second.ok, true);
  const secondMessages = env.requests[1];
  assert.equal(secondMessages.filter((m) => m.role === "user").length, 2);
  assert.equal(secondMessages.filter((m) => m.role === "assistant").length, 1);

  const view = env.service.snapshot(actor(), true);
  assert.equal(view.messages.length, 4);
  assert.equal(view.messages[0].role, "user");
  assert.equal(view.messages[1].role, "assistant");
  assert.equal(view.modelReady, true);
});

test("空消息、超长消息和模型失败都不写入历史", async () => {
  const env = setup({ failure: { code: "timeout", message: "模型超时" }, maxInputChars: 5 });
  assert.equal((await env.service.send("   ", actor())).code, "empty");
  assert.equal((await env.service.send("这句话超过五个字", actor())).code, "too_long");

  const failed = await env.service.send("在吗", actor());
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "timeout");
  assert.deepEqual(env.service.snapshot(actor(), true).messages, []);
});

test("切换角色或性格会清空历史，清空按钮只清当前会话", async () => {
  const env = setup();
  await env.service.send("在吗", actor());
  assert.equal(env.service.snapshot(actor(), true).messages.length, 2);

  const other = actor({ characterId: "role-2", personaId: "persona-2" });
  assert.deepEqual(env.service.snapshot(other, true).messages, []);
  await env.service.send("你好", other);
  assert.equal(env.service.snapshot(other, true).messages.length, 2);

  env.service.clear(other);
  assert.deepEqual(env.service.snapshot(other, true).messages, []);
  assert.deepEqual(env.service.snapshot(actor(), true).messages, [], "切回旧角色也不会复活上一段会话");
});

test("历史按条数上限裁剪，不无限增长", async () => {
  const env = setup({ maxMessages: 4 });
  for (const text of ["一", "二", "三", "四"]) {
    await env.service.send(text, actor());
  }
  const view = env.service.snapshot(actor(), true);
  assert.equal(view.messages.length, 4);
  assert.equal(view.messages.at(-1).role, "assistant");
});

test("没有角色时返回空会话且不请求模型", async () => {
  const env = setup();
  assert.deepEqual(env.service.snapshot(undefined, false), { messages: [], modelReady: false });
  assert.equal(env.requests.length, 0);
});
