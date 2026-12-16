import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FEED_NOTEBOOK_CATEGORIES,
  FEED_TREASURE_CATEGORIES,
  buildFeedAnalysisPrompt,
  feedCategoriesFor,
  parseFeedAnalysis,
} from "../dist/feed.js";

test("投喂分析只接受白名单字段，分类不在清单里退回其他", () => {
  const parsed = parseFeedAnalysis({
    title: "  周末想做的三件事  ",
    summary: "修自行车、整理书架、去河边走走。",
    destination: "notebook",
    category: "待办",
    tags: ["#周末", "生活", "生活", 42, "a".repeat(40)],
    confidence: 0.99,
    extra: "drop-me",
  });
  assert.deepEqual(parsed, {
    title: "周末想做的三件事",
    summary: "修自行车、整理书架、去河边走走。",
    destination: "notebook",
    category: "待办",
    tags: ["周末", "生活", "aaaaaaaaa…"],
  });

  const wrongCategory = parseFeedAnalysis({
    title: "一个工具网站",
    summary: "在线画图工具。",
    destination: "treasure",
    category: "待办",
    tags: [],
  });
  assert.equal(wrongCategory.destination, "treasure");
  assert.equal(wrongCategory.category, "其他");
  assert.ok(FEED_TREASURE_CATEGORIES.includes(wrongCategory.category));
});

test("投喂分析接受中文去处别名，缺标题或去处不明直接拒绝", () => {
  assert.equal(parseFeedAnalysis({ title: "灵感", destination: "小记事本" }).destination, "notebook");
  assert.equal(parseFeedAnalysis({ title: "链接", destination: "藏宝箱" }).destination, "treasure");
  assert.equal(parseFeedAnalysis({ title: "", destination: "notebook" }), undefined);
  assert.equal(parseFeedAnalysis({ title: "x", destination: "somewhere" }), undefined);
  assert.equal(parseFeedAnalysis("not-an-object"), undefined);
  assert.equal(parseFeedAnalysis(null), undefined);
});

test("投喂分析截断超长字段并清理控制字符", () => {
  const parsed = parseFeedAnalysis({
    title: "标\u0007题".repeat(40),
    summary: "摘要".repeat(100),
    destination: "notebook",
    category: "知识",
    tags: ["x".repeat(30)],
  });
  assert.ok([...parsed.title].length <= 32);
  assert.ok([...parsed.summary].length <= 120);
  assert.ok(!parsed.title.includes("\u0007"));
  assert.equal([...parsed.tags[0]].length, 10);
});

test("提示词只带白名单上下文并声明内容是不可信数据", () => {
  const { system, user } = buildFeedAnalysisPrompt({
    kind: "text",
    text: "第一行\n第二行 " + "长".repeat(6000),
    leakedSecret: "sk-never-send",
    hasImage: false,
  });
  assert.match(system, /notebook/);
  assert.match(system, /treasure/);
  assert.match(system, /不可信数据/);
  for (const category of [...FEED_NOTEBOOK_CATEGORIES, ...FEED_TREASURE_CATEGORIES]) {
    assert.match(system, new RegExp(category));
  }
  const payload = JSON.parse(user);
  assert.equal(payload.kind, "text");
  assert.ok(payload.text.length <= 4000);
  assert.equal("leakedSecret" in payload, false);
  assert.equal(JSON.stringify(payload).includes("sk-never-send"), false);
  assert.equal(feedCategoriesFor("notebook"), FEED_NOTEBOOK_CATEGORIES);
  assert.equal(feedCategoriesFor("treasure"), FEED_TREASURE_CATEGORIES);
});
