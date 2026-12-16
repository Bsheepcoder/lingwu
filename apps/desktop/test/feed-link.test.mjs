import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchFeedPageMeta, parsePageMeta } from "../dist/main/feed-link.js";

test("页面元信息解析：标题、描述、og 回退与实体清理", () => {
  const meta = parsePageMeta(`<!doctype html><html><head>
    <title>  灵坞 &amp; Lumi 文档  </title>
    <meta name="description" content="一份 &quot;桌面角色&quot; 的使用说明">
  </head><body>noise</body></html>`);
  assert.deepEqual(meta, {
    title: "灵坞 & Lumi 文档",
    description: '一份 "桌面角色" 的使用说明',
  });

  const og = parsePageMeta(
    `<html><head><meta property="og:title" content="工具站"><meta property="og:description" content="在线工具"></head></html>`,
  );
  assert.deepEqual(og, { title: "工具站", description: "在线工具" });
  assert.deepEqual(parsePageMeta("<html><body>没有头信息</body></html>"), {});
});

test("抓取页面元信息：带超时与大小限制，失败静默返回空对象", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "<html><head><title>示例页面</title></head></html>",
      body: null,
    };
  };
  const meta = await fetchFeedPageMeta("https://example.com/a", fetchImpl);
  assert.equal(meta.title, "示例页面");
  assert.equal(calls[0].url, "https://example.com/a");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.redirect, "follow");

  const failed = await fetchFeedPageMeta("https://example.com/b", async () => ({
    ok: false,
    status: 500,
    headers: { get: () => null },
    text: async () => "",
    body: null,
  }));
  assert.deepEqual(failed, {});

  const threw = await fetchFeedPageMeta("https://example.com/c", async () => {
    throw new Error("network down");
  });
  assert.deepEqual(threw, {});
});
