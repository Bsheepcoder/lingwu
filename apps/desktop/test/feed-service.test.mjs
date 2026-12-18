import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  FeedService,
  extractFeedTextPreview,
  fallbackFeedAnalysis,
  guessFeedMime,
} from "../dist/main/feed-service.js";
import { FEED_MAX_IMAGE_BYTES, FEED_MAX_TEXT_CHARS } from "../dist/shared/feed.js";

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-feed-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function aiAnalyzer(calls = []) {
  return {
    analyze: async (input) => {
      calls.push(input);
      return {
        ok: true,
        model: "test-model",
        analysis: {
          title: "周末计划",
          summary: "修车、整理书架、去河边走走。",
          destination: "notebook",
          category: "待办",
          tags: ["周末"],
        },
      };
    },
  };
}

test("切换期间已失效的投喂不会继续请求模型或发布记录", async () => {
  await withTempDir(async dir => {
    const calls = [];
    let valid = true;
    const service = new FeedService({
      userData: dir,
      analyzer: aiAnalyzer(calls),
      fetchPage: async () => { valid = false; return {}; },
    });
    const result = await service.add("first", { kind: "link", url: "https://example.com" }, () => valid);
    assert.equal(result.ok, false);
    assert.equal(calls.length, 0);
    assert.deepEqual(service.list("first"), []);
  });
});

test("直接投喂只在本机保存，旧记录默认仅收藏，记忆用途按模型绑定并逐版撤回", async () => {
  await withTempDir(async dir => {
    let fetched = 0;
    let analyzed = 0;
    let sequence = 0;
    const service = new FeedService({
      userData: dir,
      newId: () => `local-feed-${++sequence}`,
      fetchPage: async () => { fetched += 1; return { title: "外部标题" }; },
      analyzer: { analyze: async () => { analyzed += 1; return aiAnalyzer().analyze({ kind: "text" }); } },
    });
    const text = await service.addLocal("role-a", { kind: "text", text: "先在本机收下项目约定" });
    const link = await service.addLocal("role-a", { kind: "link", url: "https://example.com/private?q=secret" });
    assert.equal(text.ok, true);
    assert.equal(text.item.memoryPurpose, "collection");
    assert.equal(link.ok, true);
    assert.equal(link.item.title, "example.com");
    assert.equal(fetched, 0);
    assert.equal(analyzed, 0);

    await writeFile(path.join(dir, "feed.json"), JSON.stringify({
      format: "lingwu-feed", version: 1, items: [{
        id: "legacy-feed-1", roleId: "role-a", kind: "text", destination: "notebook",
        category: "摘录", title: "旧笔记", summary: "兼容旧记录", tags: [], createdAt: 1,
        source: {}, analysis: { by: "local" },
      }],
    }));
    const migrated = new FeedService({ userData: dir });
    await migrated.ready();
    assert.equal(migrated.list("role-a")[0].memoryPurpose, "collection");

    assert.equal(await migrated.setMemoryPurpose("role-a", "legacy-feed-1", "chat"), false);
    assert.equal(await migrated.setMemoryPurpose("role-a", "legacy-feed-1", "chat", undefined, "model-a"), true);
    assert.equal(migrated.memorySources("role-a").length, 0);
    const selected = migrated.memorySources("role-a", "model-a");
    assert.deepEqual(selected.map(item => [item.id, item.roleId, item.memoryPurpose, item.revision]),
      [["legacy-feed-1", "role-a", "chat", 1]]);
    assert.equal(JSON.stringify(selected).includes("source"), false);
    assert.equal(JSON.stringify(selected).includes("secret"), false);
    assert.equal(migrated.memorySources("role-b", "model-a").length, 0);

    assert.equal(await migrated.setMemoryPurpose("role-a", "legacy-feed-1", "collection", undefined, "model-a"), true);
    assert.equal(migrated.memorySources("role-a", "model-a").length, 0);
    const restarted = new FeedService({ userData: dir });
    await restarted.ready();
    assert.equal(restarted.list("role-a")[0].memoryPurpose, "collection");
    assert.equal(restarted.memorySources("role-a", "model-a").length, 0);
  });
});

test("本地投喂解析和模型增强并发运行，不被网路等待阻塞", async () => {
  await withTempDir(async dir => {
    let release;
    const networkPending = new Promise(resolve => { release = resolve; });
    const service = new FeedService({
      userData: dir,
      fetchPage: async () => networkPending,
    });
    const panel = service.add("role", { kind: "link", url: "https://example.com" });
    const desktop = service.addLocal("role", { kind: "text", text: "桌面即时投喂" });
    const result = await Promise.race([
      desktop,
      new Promise((_, reject) => setTimeout(() => reject(new Error("本地投喂被网络等待阻塞")), 250)),
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.item.title, "桌面即时投喂");
    release({ title: "Example Domain" });
    assert.equal((await panel).ok, true);
  });
});

test("可记忆摘要不含附件路径；绑定与用途撤回会使上一版召回作废", async () => {
  await withTempDir(async dir => {
    const service = new FeedService({
      userData: dir,
      newId: () => "memory-safe-1",
      analyzer: {
        analyze: async () => ({
          ok: true,
          analysis: {
            title: "本机文件 D:\\Private\\reference.md",
            summary: "请见 /Users/example/Private/reference.md 或 https://secret.example/private?token=abc",
            destination: "notebook",
            category: "知识",
            tags: ["/tmp/local-secret"],
          },
        }),
      },
    });
    const added = await service.add("role-a", { kind: "text", text: "归档" });
    assert.equal(added.ok, true);
    assert.equal(await service.setMemoryPurpose("role-a", added.item.id, "chat", undefined, "model-a"), true);
    const first = service.memorySources("role-a", "model-a")[0];
    assert.equal(first.revision, 1);
    assert.doesNotMatch(JSON.stringify(first), /D:\\|\/Users|\/tmp|https:\/\/|token=abc/);
    assert.equal(service.memorySources("role-a", "model-b").length, 0);
    assert.equal(await service.setMemoryPurpose("role-a", added.item.id, "chat", undefined, "model-b"), true);
    const second = service.memorySources("role-a", "model-b")[0];
    assert.equal(second.revision, 2);
    assert.notEqual(second.revision, first.revision);
    assert.equal(await service.setMemoryPurpose("role-a", added.item.id, "collection"), true);
    assert.equal(service.memorySources("role-a", "model-b").length, 0);
    assert.equal(service.memorySources("role-a", "model-a").length, 0);
  });
});

test("AI 整理成功后写入小记事本：列表只带摘要，详情才读正文", async () => {
  await withTempDir(async (dir) => {
    const calls = [];
    let id = 0;
    const service = new FeedService({
      userData: dir,
      analyzer: aiAnalyzer(calls),
      now: () => 10_000,
      newId: () => `feed-test-${String(++id).padStart(4, "0")}`,
    });
    const result = await service.add("role-a", {
      kind: "text",
      text: "周末要修车、整理书架，再去河边走走。",
    });
    assert.equal(result.ok, true);
    assert.equal(result.usedAi, true);
    assert.equal(result.item.destination, "notebook");
    assert.equal(result.item.category, "待办");
    assert.equal(result.item.analyzedBy, "ai");
    assert.equal(result.item.analysisModel, "test-model");
    assert.equal(result.item.hasContent, true);
    assert.equal("content" in result.item, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].context.kind, "text");
    assert.match(calls[0].context.text, /周末要修车/);

    assert.equal(service.list("role-a").length, 1);
    assert.equal(service.list("role-b").length, 0);
    const detail = await service.detail("role-a", result.item.id);
    assert.equal(detail.content, "周末要修车、整理书架，再去河边走走。");
    assert.equal(await service.detail("role-b", result.item.id), undefined);

    const saved = JSON.parse(await readFile(path.join(dir, "feed.json"), "utf8"));
    assert.equal(saved.format, "lingwu-feed");
    assert.equal(saved.version, 1);
    assert.equal(saved.items.length, 1);

    const reloaded = new FeedService({ userData: dir });
    await reloaded.ready();
    assert.equal(reloaded.list("role-a")[0].title, "周末计划");
    assert.equal(reloaded.list("role-a")[0].category, "待办");
  });
});

test("AI 不可用时按来源兜底：链接抓标题、图片存附件与缩略图", async () => {
  await withTempDir(async (dir) => {
    const analyzer = {
      analyze: async () => ({ ok: false, message: "文本能力尚未通过检查，先按来源整理" }),
    };
    let id = 0;
    const service = new FeedService({
      userData: dir,
      analyzer,
      fetchPage: async () => ({ title: "Example Domain", description: "示例站点说明" }),
      thumbnail: (_bytes, mime) => `data:${mime};base64,dGh1bWI=`,
      now: () => 20_000,
      newId: () => `feed-fallback-${++id}`,
    });

    const link = await service.add("role-a", {
      kind: "link",
      url: "https://example.com/docs",
    });
    assert.equal(link.ok, true);
    assert.equal(link.usedAi, false);
    assert.equal(link.item.kind, "link");
    assert.equal(link.item.destination, "treasure");
    assert.equal(link.item.category, "网页");
    assert.equal(link.item.title, "Example Domain");
    assert.equal(link.item.summary, "示例站点说明");
    assert.equal(link.item.analyzedBy, "local");
    assert.match(link.item.analysisNote, /先按来源整理/);
    assert.equal(link.item.source.url, "https://example.com/docs");

    const bytes = Buffer.from("fake-png-bytes");
    const image = await service.add("role-a", {
      kind: "image",
      name: "小截图.png",
      mime: "image/png",
      dataBase64: bytes.toString("base64"),
    });
    assert.equal(image.ok, true);
    assert.equal(image.item.kind, "image");
    assert.equal(image.item.destination, "treasure");
    assert.equal(image.item.category, "图片");
    assert.equal(image.item.title, "小截图");
    assert.equal(image.item.hasAsset, true);
    assert.equal(image.item.thumbnailDataUrl, "data:image/png;base64,dGh1bWI=");
    assert.equal("content" in image.item, false);

    const assetPath = path.join(dir, "feed-assets", image.item.id);
    assert.deepEqual(await readFile(assetPath), bytes);
    const detail = await service.detail("role-a", image.item.id);
    assert.equal(detail.assetDataUrl, `data:image/png;base64,${bytes.toString("base64")}`);
    assert.equal(link.item.id.startsWith("feed-fallback-"), true);
  });
});

test("文本文件提取预览、发送受限上下文，删除时清理附件", async () => {
  await withTempDir(async (dir) => {
    const calls = [];
    const service = new FeedService({
      userData: dir,
      analyzer: aiAnalyzer(calls),
      now: () => 30_000,
      newId: () => "feed-file-0001",
    });
    const content = "# 读书笔记\n\n第一段内容";
    const result = await service.add("role-a", {
      kind: "file",
      name: "notes.md",
      mime: "text/markdown",
      dataBase64: Buffer.from(content).toString("base64"),
    });
    assert.equal(result.ok, true);
    assert.equal(calls[0].context.kind, "file");
    assert.equal(calls[0].context.fileName, "notes.md");
    assert.match(calls[0].context.fileText, /读书笔记/);
    const assetPath = path.join(dir, "feed-assets", result.item.id);
    assert.equal((await stat(assetPath)).isFile(), true);
    assert.equal((await service.detail("role-a", result.item.id)).content, content);

    assert.equal(await service.remove("role-b", result.item.id), false);
    assert.equal(await service.remove("role-a", result.item.id), true);
    assert.equal(service.list("role-a").length, 0);
    await assert.rejects(() => stat(assetPath), /ENOENT/);
  });
});

test("投喂输入校验：空文字、超长、非法链接、非法图片与超大文件都明确拒绝", async () => {
  await withTempDir(async (dir) => {
    let id = 0;
    const service = new FeedService({
      userData: dir,
      analyzer: aiAnalyzer(),
      newId: () => `feed-invalid-${++id}`,
    });

    const empty = await service.add("role-a", { kind: "text", text: "   " });
    assert.equal(empty.ok, false);
    assert.match(empty.message, /先输入/);

    const tooLong = await service.add("role-a", {
      kind: "text",
      text: "字".repeat(FEED_MAX_TEXT_CHARS + 1),
    });
    assert.equal(tooLong.ok, false);
    assert.match(tooLong.message, /太长/);

    for (const url of ["ftp://example.com/a", "not a url", "javascript:alert(1)"]) {
      const badLink = await service.add("role-a", { kind: "link", url });
      assert.equal(badLink.ok, false);
    }

    const badMime = await service.add("role-a", {
      kind: "image",
      name: "x.bmp",
      mime: "image/bmp",
      dataBase64: Buffer.from("x").toString("base64"),
    });
    assert.equal(badMime.ok, false);
    assert.match(badMime.message, /只支持/);

    const badBase64 = await service.add("role-a", {
      kind: "file",
      name: "x.txt",
      mime: "text/plain",
      dataBase64: "not base64 !!!",
    });
    assert.equal(badBase64.ok, false);

    const huge = await service.add("role-a", {
      kind: "image",
      name: "huge.png",
      mime: "image/png",
      dataBase64: "A".repeat(Math.ceil(FEED_MAX_IMAGE_BYTES * (4 / 3)) + 100),
    });
    assert.equal(huge.ok, false);
    assert.match(huge.message, /太大/);

    assert.deepEqual(service.list("role-a"), []);
    assert.deepEqual(await readdir(dir).catch(() => []), []);
  });
});

test("索引损坏时备份原文件并回到空列表；兜底分析与工具函数可用", async () => {
  await withTempDir(async (dir) => {
    await writeFile(path.join(dir, "feed.json"), "{broken", "utf8");
    const events = [];
    const service = new FeedService({
      userData: dir,
      now: () => 40_000,
      onEvent: (event) => events.push(event),
    });
    await service.ready();
    assert.deepEqual(service.list("role-a"), []);
    assert.equal(events.some((event) => event.type === "error"), true);
    const files = await readdir(dir);
    assert.equal(files.some((name) => name.startsWith("feed.json.corrupt-")), true);
  });

  const link = fallbackFeedAnalysis({
    kind: "link",
    url: "https://www.example.com/path",
    pageDescription: "说明",
  });
  assert.deepEqual(link, {
    title: "example.com",
    summary: "说明",
    destination: "treasure",
    category: "网页",
    tags: [],
  });
  const file = fallbackFeedAnalysis({ kind: "file", fileName: "report.pdf", sizeBytes: 2048 });
  assert.equal(file.category, "文件");
  assert.match(file.summary, /PDF/);
  assert.equal(extractFeedTextPreview("a.bin", "application/octet-stream", new Uint8Array([0, 1, 2])), undefined);
  assert.equal(guessFeedMime("A.PNG"), "image/png");
  assert.equal(guessFeedMime("notes.md"), "text/markdown");
});

test("不支持 AI 看图的图片格式不请求模型，直接按来源整理", async () => {
  await withTempDir(async (dir) => {
    let analyzed = 0;
    const service = new FeedService({
      userData: dir,
      analyzer: {
        analyze: async () => {
          analyzed += 1;
          return {
            ok: true,
            analysis: {
              title: "编造的画面",
              summary: "不应出现",
              destination: "treasure",
              category: "图片",
              tags: [],
            },
          };
        },
      },
      newId: () => "feed-gif-0001",
    });
    const result = await service.add("role-a", {
      kind: "image",
      name: "动画.gif",
      mime: "image/gif",
      dataBase64: Buffer.from("GIF89a").toString("base64"),
    });
    assert.equal(result.ok, true);
    assert.equal(result.usedAi, false);
    assert.equal(analyzed, 0);
    assert.equal(result.item.title, "动画");
    assert.equal(result.item.category, "图片");
    assert.match(result.item.analysisNote, /暂不支持 AI 看图/);
  });
});
