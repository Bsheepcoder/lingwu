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
  const lookupHost = async () => [{ address: "93.184.216.34", family: 4 }];
  const meta = await fetchFeedPageMeta("https://example.com/a", fetchImpl, undefined, lookupHost);
  assert.equal(meta.title, "示例页面");
  assert.equal(calls[0].url, "https://example.com/a");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.redirect, "manual");

  const failed = await fetchFeedPageMeta("https://example.com/b", async () => ({
    ok: false,
    status: 500,
    headers: { get: () => null },
    text: async () => "",
    body: null,
  }), undefined, lookupHost);
  assert.deepEqual(failed, {});

  const threw = await fetchFeedPageMeta("https://example.com/c", async () => {
    throw new Error("network down");
  }, undefined, lookupHost);
  assert.deepEqual(threw, {});
});

test("私有、回环、链路本地和特殊地址不会发起请求", async () => {
  const urls = [
    "http://127.0.0.1/admin",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[ff02::1]/",
  ];
  for (const url of urls) {
    let called = false;
    const result = await fetchFeedPageMeta(url, async () => {
      called = true;
      throw new Error("must not fetch");
    });
    assert.deepEqual(result, {}, url);
    assert.equal(called, false, url);
  }
});

test("凭据和非 http(s) 目标不会发起请求", async () => {
  for (const url of ["https://user:pass@example.com/path", "file:///etc/passwd", "ftp://example.com/"]) {
    let called = false;
    assert.deepEqual(await fetchFeedPageMeta(url, async () => {
      called = true;
      throw new Error("must not fetch");
    }), {});
    assert.equal(called, false);
  }
});

test("域名解析到私网地址时不发起请求", async () => {
  let called = false;
  const result = await fetchFeedPageMeta(
    "https://metadata.example.com/",
    async () => {
      called = true;
      throw new Error("must not fetch");
    },
    undefined,
    async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.2", family: 4 },
    ],
  );
  assert.deepEqual(result, {});
  assert.equal(called, false);
});

test("公开链接重定向后逐跳检查并解析相对地址", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) {
      return {
        ok: false,
        status: 302,
        headers: { get: (name) => name.toLowerCase() === "location" ? "/final" : null },
        text: async () => "",
        body: null,
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "<title>redirected</title>",
      body: null,
    };
  };
  const result = await fetchFeedPageMeta(
    "https://example.com/start",
    fetchImpl,
    undefined,
    async () => [{ address: "93.184.216.34", family: 4 }],
  );
  assert.deepEqual(result, { title: "redirected" });
  assert.deepEqual(calls.map(({ url }) => url), ["https://example.com/start", "https://example.com/final"]);
  assert.ok(calls.every(({ init }) => init.redirect === "manual"));
});

test("公开链接跳转私网目标时停止且不请求私网", async () => {
  const calls = [];
  const result = await fetchFeedPageMeta(
    "https://example.com/redirect",
    async (url) => {
      calls.push(url);
      return {
        ok: false,
        status: 302,
        headers: { get: (name) => name.toLowerCase() === "location" ? "http://127.0.0.1/admin" : null },
        text: async () => "",
        body: null,
      };
    },
    undefined,
    async () => [{ address: "93.184.216.34", family: 4 }],
  );
  assert.deepEqual(result, {});
  assert.deepEqual(calls, ["https://example.com/redirect"]);
});
