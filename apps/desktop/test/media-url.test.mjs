import assert from "node:assert/strict";
import { test } from "node:test";

import { mediaUrl } from "../dist/main/media-url.js";

test("URL 里带协议、路径与编码", () => {
  const url = mediaUrl("C:\\Users\\me\\角色 包\\idle.webm");
  assert.ok(url.startsWith("pet-media://local/stream?"));
  assert.ok(url.includes("kind=video"));
  // 反斜杠与空格必须被编码，否则 Chromium 解析会截断
  assert.ok(url.includes(encodeURIComponent("C:\\Users\\me\\角色 包\\idle.webm")));
});

test("路径里的 & 不会打乱 query", () => {
  const url = mediaUrl("/tmp/a&b=c.webm");
  const query = new URL(url.replace("pet-media://", "http://")).searchParams;
  assert.equal(query.get("path"), "/tmp/a&b=c.webm");
  assert.equal(query.get("kind"), "video");
});
