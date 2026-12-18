import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AGENT_CATALOG_MAX_AGE_MS,
  buildAgentCatalogSnapshot,
  normalizeAgentRecommendationRequest,
  parseAgentCatalog,
  recommendAgents,
} from "../dist/agent-recommendation.js";

const NOW = Date.parse("2026-12-18T05:00:00Z");

function entry(overrides = {}) {
  return {
    id: "demo-agent",
    name: "Demo Agent",
    summary: "用于排查构建问题的开发 Agent。",
    source: { label: "官方文档", url: "https://example.com/docs" },
    checkedAt: NOW,
    platforms: ["macos", "windows"],
    capabilities: [{ id: "coding", label: "开发与代码" }],
    dataPolicy: { kind: "provider-dependent", note: "由所选模型服务决定" },
    cost: { kind: "unknown", note: "取决于模型套餐" },
    limitations: ["需要用户自行登录模型服务"],
    ...overrides,
  };
}

function item(overrides = {}, local = {}) {
  return {
    entry: entry(overrides),
    local: {
      catalogId: overrides.id ?? "demo-agent",
      connectorSupported: true,
      connectorInstalled: false,
      linked: false,
      connected: false,
      productInstalled: "unknown",
      observedAt: NOW,
      ...local,
    },
    stale: false,
  };
}

function request(overrides = {}) {
  return {
    task: "排查构建错误并给出修复建议",
    requiredCapabilities: ["coding"],
    dataScope: "unspecified",
    handoff: "manual-handoff",
    ...overrides,
  };
}

test("目录解析拒绝非法来源、未来日期、重复能力与无效费用", () => {
  const parsed = parseAgentCatalog(
    [
      entry(),
      entry(),
      entry({ id: "bad-url", source: { label: "x", url: "javascript:alert(1)" } }),
      entry({ id: "future", checkedAt: NOW + 48 * 60 * 60 * 1000 }),
      entry({ id: "paid", cost: { kind: "verified", model: "paid", amount: 3 } }),
      entry({ id: "bad-platform", platforms: ["ios"] }),
      entry({
        id: "duplicate-capability",
        capabilities: [
          { id: "coding", label: "开发与代码" },
          { id: "coding", label: "重复能力" },
        ],
      }),
    ],
    NOW,
  );
  assert.deepEqual(parsed.map((item) => item.id), ["demo-agent"]);
  assert.equal(parsed[0].source.url, "https://example.com/docs");
  assert.equal(parseAgentCatalog("not-an-array", NOW).length, 0);
});

test("请求校验清理任务文本，并拒绝非法预算和能力", () => {
  const normalized = normalizeAgentRecommendationRequest({
    ...request({ task: " 排查\n构建错误 \u0007 " }),
    expectedRoleStamp: { roleId: "ignored" },
  });
  assert.equal(normalized.task, "排查\n构建错误");
  assert.equal("expectedRoleStamp" in normalized, false);
  assert.equal(
    normalizeAgentRecommendationRequest(request({ requiredCapabilities: ["../bad"] })),
    undefined,
  );
  assert.equal(
    normalizeAgentRecommendationRequest(
      request({ budget: { max: -1, currency: "CNY", unit: "次任务" } }),
    ),
    undefined,
  );
  assert.equal(
    normalizeAgentRecommendationRequest(request({ budget: { max: 10, currency: "CNY" } })),
    undefined,
  );
  assert.equal(normalizeAgentRecommendationRequest(request({ task: "   " })), undefined);
});

test("硬过滤先排除平台与能力不符，并给出缺项", () => {
  const result = recommendAgents(
    request({ requiredCapabilities: ["coding", "terminal"], dataScope: "local-only" }),
    {
      items: [
        item(),
        item(
          {
            id: "linux-only",
            name: "Linux Agent",
            platforms: ["linux"],
            capabilities: [{ id: "coding", label: "开发与代码" }],
          },
          { catalogId: "linux-only" },
        ),
      ],
      now: NOW,
      platform: "macos",
    },
  );
  assert.equal(result.candidates.length, 0);
  assert.ok(result.missingRequirements.some((text) => text.includes("仅本机")));
  assert.ok(result.missingRequirements.some((text) => text.includes("缺少所需能力")));
  assert.ok(result.missingRequirements.some((text) => text.includes("当前平台")));
});

test("仅本机约束不接受未知或依赖模型服务的数据去向", () => {
  const localOnly = item({
    dataPolicy: { kind: "local-only", note: "已在离线环境验证" },
    cost: { kind: "verified", model: "free" },
  });
  const result = recommendAgents(
    request({
      dataScope: "local-only",
      budget: { max: 10, currency: "CNY", unit: "次任务" },
    }),
    {
      items: [item(), localOnly],
      now: NOW,
      platform: "macos",
    },
  );
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].item.entry.id, "demo-agent");
  assert.ok(result.candidates[0].reasons.some((text) => text.includes("仅本机")));
});

test("预算未知、币种不同或超预算都不进入候选", () => {
  const unknown = recommendAgents(
    request({ budget: { max: 10, currency: "CNY", unit: "次任务" } }),
    { items: [item()], now: NOW, platform: "macos" },
  );
  assert.equal(unknown.candidates.length, 0);
  assert.ok(unknown.missingRequirements.some((text) => text.includes("费用未知")));

  const usd = item({
    cost: {
      kind: "verified",
      model: "paid",
      amount: 1,
      currency: "USD",
      unit: "次任务",
    },
  });
  const currencyMismatch = recommendAgents(
    request({ budget: { max: 10, currency: "CNY", unit: "次任务" } }),
    { items: [usd], now: NOW, platform: "macos" },
  );
  assert.equal(currencyMismatch.candidates.length, 0);
  assert.match(currencyMismatch.missingRequirements.join(" "), /币种/);

  const overBudget = item({
    cost: {
      kind: "verified",
      model: "paid",
      amount: 12,
      currency: "CNY",
      unit: "次任务",
    },
  });
  const tooMuch = recommendAgents(
    request({ budget: { max: 10, currency: "CNY", unit: "次任务" } }),
    { items: [overBudget], now: NOW, platform: "macos" },
  );
  assert.equal(tooMuch.candidates.length, 0);
  assert.match(tooMuch.missingRequirements.join(" "), /超过预算/);

  const perToken = item({
    cost: {
      kind: "verified",
      model: "paid",
      amount: 3,
      currency: "CNY",
      unit: "每百万 token",
    },
  });
  const unitMismatch = recommendAgents(
    request({ budget: { max: 10, currency: "CNY", unit: "次任务" } }),
    { items: [perToken], now: NOW, platform: "macos" },
  );
  assert.equal(unitMismatch.candidates.length, 0);
  assert.match(unitMismatch.missingRequirements.join(" "), /计价单位/);
});

test("自动执行没有执行器时全量拒绝，手动模式只产出可复制说明", () => {
  const result = recommendAgents(request({ handoff: "automatic" }), {
    items: [item()],
    now: NOW,
    platform: "macos",
  });
  assert.equal(result.candidates.length, 0);
  assert.ok(result.missingRequirements.some((text) => text.includes("执行器")));

  const manual = recommendAgents(request(), {
    items: [item()],
    now: NOW,
    platform: "macos",
  });
  assert.equal(manual.candidates[0].level, "manual-handoff");
  assert.match(manual.candidates[0].taskBrief, /Lumi 不会提交、启动、批准、取消或跟踪执行/);
  assert.match(manual.candidates[0].taskBrief, /排查构建错误并给出修复建议/);
  assert.match(manual.candidates[0].taskBrief, /费用未知不代表免费/);
  assert.equal(manual.candidates[0].item.entry.cost.kind, "unknown");

  const verified = recommendAgents(request(), {
    items: [
      item({
        cost: { kind: "verified", model: "free", note: "本地社区版" },
      }),
    ],
    now: NOW,
    platform: "macos",
  });
  assert.match(verified.candidates[0].taskBrief, /已核实免费/);
  assert.doesNotMatch(verified.candidates[0].taskBrief, /费用未知不代表免费/);
});

test("陈旧目录把费用与数据范围降为未知，排序优先当前已连接且稳定", () => {
  const staleAt = NOW - AGENT_CATALOG_MAX_AGE_MS - 1;
  const stale = item(
    {
      dataPolicy: { kind: "local-only" },
      cost: { kind: "verified", model: "free" },
      checkedAt: staleAt,
    },
    { linked: true, connected: true },
  );
  const result = recommendAgents(request({ dataScope: "local-only" }), {
    items: [stale],
    now: NOW,
    platform: "macos",
  });
  assert.equal(result.candidates.length, 0);
  assert.ok(result.missingRequirements.some((text) => text.includes("仅本机")));

  const connected = recommendAgents(request(), {
    items: [
      item({ id: "alpha", name: "Alpha" }, { catalogId: "alpha" }),
      item(
        { id: "zeta", name: "Zeta" },
        { catalogId: "zeta", linked: true, connected: true },
      ),
    ],
    now: NOW,
    platform: "macos",
  });
  assert.deepEqual(connected.candidates.map((candidate) => candidate.item.entry.id), [
    "zeta",
    "alpha",
  ]);
  assert.match(connected.candidates[0].reasons.join(" "), /已链接且已连接/);
});

test("目录快照补齐未知本机事实，且不把观察目录误报为产品已安装", () => {
  const snapshot = buildAgentCatalogSnapshot({
    entries: [entry()],
    facts: [
      {
        catalogId: "demo-agent",
        connectorSupported: true,
        connectorInstalled: true,
        linked: false,
        connected: false,
        productInstalled: "unknown",
        observedAt: 1,
      },
    ],
    now: NOW,
    platform: "windows",
  });
  assert.equal(snapshot.schema, 1);
  assert.equal(snapshot.items[0].local.observedAt, 1);
  assert.equal(snapshot.items[0].local.productInstalled, "unknown");
  assert.match(snapshot.revision, /demo-agent@/);
});

test("非有限核对时间按陈旧处理，推荐保留本机事实的真实观察时间", () => {
  assert.equal(
    buildAgentCatalogSnapshot({
      entries: [entry({ checkedAt: Number.NaN })],
      facts: [],
      now: NOW,
      platform: "macos",
    }).items[0].stale,
    true,
  );

  const observedAt = NOW - 45_000;
  const result = recommendAgents(request(), {
    items: [item({}, { observedAt })],
    now: NOW,
    platform: "macos",
  });
  assert.equal(result.candidates[0].item.local.observedAt, observedAt);
});
