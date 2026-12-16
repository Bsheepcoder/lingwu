import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { McpConfigStore } from "../dist/main/mcp-config-store.js";

async function withTmp(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-mcp-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("自定义 MCP 配置可新增、停用、修改与删除并持久化", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "mcp-servers.json");
    const store = new McpConfigStore(file);
    await store.load();
    const added = await store.add({
      name: "本地文档",
      transport: "http",
      endpoint: "https://example.com/mcp",
    });
    assert.equal(added.state, "configured");
    assert.equal(store.list().length, 1);

    await store.update(added.id, { enabled: false });
    assert.equal(store.list()[0].state, "disabled");
    await store.update(added.id, { name: "文档检索", endpoint: "http://127.0.0.1:9000/mcp" });
    assert.equal(store.list()[0].name, "文档检索");
    assert.equal(store.list()[0].endpoint, "http://127.0.0.1:9000/mcp");

    const reopened = new McpConfigStore(file);
    await reopened.load();
    assert.equal(reopened.list().length, 1);
    assert.equal(reopened.list()[0].name, "文档检索");
    assert.equal(reopened.list()[0].enabled, false);

    const doc = JSON.parse(await readFile(file, "utf8"));
    assert.equal(doc.format, "lingwu-mcp-config");
    assert.equal(doc.version, 1);

    await reopened.remove(added.id);
    assert.equal(reopened.list().length, 0);
  });
});

test("自定义 MCP 配置拒绝非法地址和空名称，失败不改坏已有文件", async () => {
  await withTmp(async (dir) => {
    const file = path.join(dir, "mcp-servers.json");
    const store = new McpConfigStore(file);
    await store.load();
    await store.add({
      name: "stdio 服务",
      transport: "stdio",
      endpoint: "node ./server.js",
    });
    const before = await readFile(file, "utf8");

    await assert.rejects(
      store.add({ name: "坏地址", transport: "http", endpoint: "file:///tmp/a" }),
      /http:\/\/|https:\/\//,
    );
    await assert.rejects(
      store.add({ name: "   ", transport: "stdio", endpoint: "node a.js" }),
      /名称/,
    );
    await assert.rejects(
      store.add({ name: "超长命令", transport: "stdio", endpoint: "\u0000" }),
      /地址或启动命令/,
    );
    assert.equal(await readFile(file, "utf8"), before);

    const corrupt = path.join(dir, "broken.json");
    await writeFile(corrupt, "{broken");
    const recovered = new McpConfigStore(corrupt);
    await recovered.load();
    assert.deepEqual(recovered.list(), []);
  });
});
