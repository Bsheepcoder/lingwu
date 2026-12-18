/**
 * 只读 Agent 目录与手动交接说明（阶段④）。
 *
 * 这里只做确定性筛选、排序和文案生成：不调用模型、不连接 Agent、不写运行账本，
 * 也不承诺自动执行。目录声明与费用、数据去向必须带核对时间；陈旧声明按未知处理。
 */

export const AGENT_CATALOG_SCHEMA = 1;
export const AGENT_CATALOG_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
export const AGENT_TASK_MAX_CHARS = 2000;
export const AGENT_BRIEF_MAX_CHARS = 12000;

export const AGENT_PLATFORMS = ["macos", "windows", "linux"] as const;
export type AgentPlatform = (typeof AGENT_PLATFORMS)[number];

export const AGENT_DATA_SCOPES = ["local-only", "external-allowed", "unspecified"] as const;
export type AgentDataScope = (typeof AGENT_DATA_SCOPES)[number];

export const AGENT_HANDOFF_MODES = ["learn-only", "manual-handoff", "automatic"] as const;
export type AgentHandoffMode = (typeof AGENT_HANDOFF_MODES)[number];

export type AgentRecommendationLevel = Exclude<AgentHandoffMode, "automatic">;

export interface AgentCatalogSource {
  label: string;
  url?: string;
}

export type AgentDataPolicy =
  | { kind: "local-only"; note?: string }
  | { kind: "provider-dependent"; note?: string }
  | { kind: "unknown"; note?: string };

export type AgentCost =
  | { kind: "unknown"; note?: string }
  | {
      kind: "verified";
      model: "free" | "paid";
      amount?: number;
      currency?: string;
      unit?: string;
      note?: string;
    };

export interface AgentCapability {
  id: string;
  label: string;
}

export interface AgentCatalogEntry {
  id: string;
  name: string;
  summary: string;
  source: AgentCatalogSource;
  checkedAt: number;
  platforms: AgentPlatform[];
  capabilities: AgentCapability[];
  dataPolicy: AgentDataPolicy;
  cost: AgentCost;
  limitations: string[];
}

export interface AgentLocalFact {
  catalogId: string;
  connectorSupported: boolean;
  connectorInstalled: boolean;
  linked: boolean;
  connected: boolean;
  productInstalled: "yes" | "no" | "unknown";
  observedAt: number;
}

export interface AgentCatalogItem {
  entry: AgentCatalogEntry;
  local: AgentLocalFact;
  stale: boolean;
}

export interface AgentCatalogSnapshot {
  schema: typeof AGENT_CATALOG_SCHEMA;
  revision: string;
  platform: AgentPlatform;
  generatedAt: number;
  items: AgentCatalogItem[];
}

export interface AgentBudget {
  max: number;
  currency: string;
  unit: string;
}

export interface AgentRecommendationRequest {
  task: string;
  requiredCapabilities: string[];
  dataScope: AgentDataScope;
  handoff: AgentHandoffMode;
  budget?: AgentBudget;
}

export interface AgentRecommendationCandidate {
  item: AgentCatalogItem;
  level: AgentRecommendationLevel;
  reasons: string[];
  limitations: string[];
  taskBrief: string;
}

export interface AgentRecommendationExclusion {
  catalogId: string;
  name: string;
  reasons: string[];
}

export interface AgentRecommendationResult {
  generatedAt: number;
  platform: AgentPlatform;
  request: AgentRecommendationRequest;
  candidates: AgentRecommendationCandidate[];
  excluded: AgentRecommendationExclusion[];
  missingRequirements: string[];
}

export interface RecommendAgentsOptions {
  items: readonly AgentCatalogItem[];
  now: number;
  platform: AgentPlatform;
}

const DATA_POLICY_KINDS = new Set(["local-only", "provider-dependent", "unknown"]);
const COST_KINDS = new Set(["unknown", "verified"]);
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanLine(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  const chars = [...cleaned];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : cleaned;
}

function cleanTask(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
  if (!normalized) return undefined;
  const chars = [...normalized];
  return chars.length > AGENT_TASK_MAX_CHARS
    ? `${chars.slice(0, AGENT_TASK_MAX_CHARS - 1).join("")}…`
    : normalized;
}

function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function parsePlatforms(value: unknown): AgentPlatform[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const platforms: AgentPlatform[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !AGENT_PLATFORMS.includes(item as AgentPlatform)) return undefined;
    const platform = item as AgentPlatform;
    if (!platforms.includes(platform)) platforms.push(platform);
  }
  return platforms.length > 0 ? platforms : undefined;
}

function parseCapabilities(value: unknown): AgentCapability[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const capabilities: AgentCapability[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) return undefined;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const label = cleanLine(raw.label, 32);
    if (!SLUG.test(id) || !label) return undefined;
    if (capabilities.some((item) => item.id === id)) return undefined;
    capabilities.push({ id, label });
    if (capabilities.length > 12) return undefined;
  }
  return capabilities.length > 0 ? capabilities : undefined;
}

function parseDataPolicy(value: unknown): AgentDataPolicy | undefined {
  if (!isRecord(value) || typeof value.kind !== "string" || !DATA_POLICY_KINDS.has(value.kind)) {
    return undefined;
  }
  const note = cleanLine(value.note, 160);
  return {
    kind: value.kind as AgentDataPolicy["kind"],
    ...(note ? { note } : {}),
  };
}

function parseCost(value: unknown): AgentCost | undefined {
  if (!isRecord(value) || typeof value.kind !== "string" || !COST_KINDS.has(value.kind)) {
    return undefined;
  }
  const note = cleanLine(value.note, 160);
  if (value.kind === "unknown") {
    return { kind: "unknown", ...(note ? { note } : {}) };
  }
  if (value.model !== "free" && value.model !== "paid") return undefined;
  if (value.model === "free") {
    return { kind: "verified", model: "free", ...(note ? { note } : {}) };
  }
  const amount = value.amount;
  const currency = typeof value.currency === "string" ? value.currency.trim().toUpperCase() : "";
  const unit = cleanLine(value.unit, 48);
  if (
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount < 0 ||
    !/^[A-Z]{3}$/.test(currency) ||
    !unit
  ) {
    return undefined;
  }
  return {
    kind: "verified",
    model: "paid",
    amount,
    currency,
    unit,
    ...(note ? { note } : {}),
  };
}

function parseLimitations(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const limitations: string[] = [];
  for (const item of value) {
    const line = cleanLine(item, 160);
    if (!line) return undefined;
    if (!limitations.includes(line)) limitations.push(line);
    if (limitations.length > 8) return undefined;
  }
  return limitations;
}

export function parseAgentCatalogEntry(
  raw: unknown,
  now: number,
): AgentCatalogEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const name = cleanLine(raw.name, 64);
  const summary = cleanLine(raw.summary, 240);
  const sourceRaw = isRecord(raw.source) ? raw.source : undefined;
  const sourceLabel = cleanLine(sourceRaw?.label, 96);
  if (!SLUG.test(id) || !name || !summary || !sourceLabel) return undefined;
  const sourceUrl = safeUrl(sourceRaw?.url);
  if (sourceRaw?.url !== undefined && !sourceUrl) return undefined;
  const checkedAt = raw.checkedAt;
  if (
    typeof checkedAt !== "number" ||
    !Number.isFinite(checkedAt) ||
    checkedAt <= 0 ||
    checkedAt > now + 24 * 60 * 60 * 1000
  ) {
    return undefined;
  }
  const platforms = parsePlatforms(raw.platforms);
  const capabilities = parseCapabilities(raw.capabilities);
  const dataPolicy = parseDataPolicy(raw.dataPolicy);
  const cost = parseCost(raw.cost);
  const limitations = parseLimitations(raw.limitations);
  if (!platforms || !capabilities || !dataPolicy || !cost || !limitations) return undefined;
  return {
    id,
    name,
    summary,
    source: { label: sourceLabel, ...(sourceUrl ? { url: sourceUrl } : {}) },
    checkedAt,
    platforms,
    capabilities,
    dataPolicy,
    cost,
    limitations,
  };
}

export function parseAgentCatalog(raw: unknown, now: number): AgentCatalogEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: AgentCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const entry = parseAgentCatalogEntry(item, now);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries;
}

export function isAgentCatalogEntryStale(entry: AgentCatalogEntry, now: number): boolean {
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(entry.checkedAt) ||
    entry.checkedAt <= 0 ||
    entry.checkedAt > now + 24 * 60 * 60 * 1000
  ) {
    return true;
  }
  return now - entry.checkedAt > AGENT_CATALOG_MAX_AGE_MS;
}

export function normalizeAgentRecommendationRequest(
  raw: unknown,
): AgentRecommendationRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const task = cleanTask(raw.task);
  if (!task) return undefined;
  if (
    typeof raw.dataScope !== "string" ||
    !AGENT_DATA_SCOPES.includes(raw.dataScope as AgentDataScope) ||
    typeof raw.handoff !== "string" ||
    !AGENT_HANDOFF_MODES.includes(raw.handoff as AgentHandoffMode)
  ) {
    return undefined;
  }
  const requiredCapabilities: string[] = [];
  if (raw.requiredCapabilities !== undefined) {
    if (!Array.isArray(raw.requiredCapabilities)) return undefined;
    for (const value of raw.requiredCapabilities) {
      if (typeof value !== "string" || !SLUG.test(value.trim())) return undefined;
      const id = value.trim();
      if (!requiredCapabilities.includes(id)) requiredCapabilities.push(id);
      if (requiredCapabilities.length > 8) return undefined;
    }
  }
  let budget: AgentBudget | undefined;
  if (raw.budget !== undefined) {
    if (!isRecord(raw.budget)) return undefined;
    const max = raw.budget.max;
    const currency = typeof raw.budget.currency === "string" ? raw.budget.currency.trim().toUpperCase() : "";
    const unit = cleanLine(raw.budget.unit, 48);
    if (
      typeof max !== "number" ||
      !Number.isFinite(max) ||
      max < 0 ||
      !/^[A-Z]{3}$/.test(currency) ||
      !unit
    ) {
      return undefined;
    }
    budget = { max, currency, unit };
  }
  return {
    task,
    requiredCapabilities,
    dataScope: raw.dataScope as AgentDataScope,
    handoff: raw.handoff as AgentHandoffMode,
    ...(budget ? { budget } : {}),
  };
}

function costDescription(cost: AgentCost): string {
  if (cost.kind === "unknown") return cost.note ?? "费用未知";
  if (cost.model === "free") return cost.note ? `已核实免费 · ${cost.note}` : "已核实免费";
  return `${cost.amount} ${cost.currency} / ${cost.unit}${cost.note ? ` · ${cost.note}` : ""}`;
}

function effectiveDataPolicy(item: AgentCatalogItem): AgentDataPolicy {
  return item.stale ? { kind: "unknown", note: "目录声明已过期" } : item.entry.dataPolicy;
}

function effectiveCost(item: AgentCatalogItem): AgentCost {
  return item.stale ? { kind: "unknown", note: "目录费用声明已过期" } : item.entry.cost;
}

function budgetFailure(item: AgentCatalogItem, budget: AgentBudget | undefined): string | undefined {
  if (!budget) return undefined;
  const cost = effectiveCost(item);
  if (cost.kind !== "verified") return "费用未知或声明已过期，无法确认是否在预算内";
  if (cost.model === "free") return undefined;
  if (cost.currency !== budget.currency) {
    return "币种无法与预算比较";
  }
  if (
    cost.amount === undefined ||
    !cost.unit ||
    cost.unit.toLocaleLowerCase() !== budget.unit.toLocaleLowerCase()
  ) {
    return "计价单位无法与预算比较";
  }
  if (cost.amount > budget.max) return "预计费用超过预算上限";
  return undefined;
}

function localScore(local: AgentLocalFact): number {
  if (local.linked && local.connected) return 0;
  if (local.linked) return 1;
  if (local.connectorInstalled) return 2;
  if (local.connectorSupported) return 3;
  if (local.productInstalled === "yes") return 4;
  return 5;
}

function localReason(local: AgentLocalFact): string {
  if (local.linked && local.connected) return "当前已链接且已连接；是否执行仍由你在 Agent 中确认";
  if (local.linked) return "当前已启用灵坞接入，正在等待数据通道连接";
  if (local.connectorInstalled) return "灵坞接入插件已安装，当前未连接";
  if (local.connectorSupported) return "支持灵坞接入，连接时将按需准备插件；连接后可在 Lumi 查看只读进度";
  if (local.productInstalled === "yes") return "目录声明本机已安装，尚无灵坞观察通道";
  return "尚无灵坞观察通道；本次只能手动复制说明";
}

function policyReason(policy: AgentDataPolicy, requested: AgentDataScope): string {
  if (policy.kind === "local-only") {
    return policy.note
      ? `数据范围已核实为仅本机处理：${policy.note}`
      : "数据范围已核实为仅本机处理";
  }
  if (policy.kind === "provider-dependent") {
    return requested === "external-allowed"
      ? policy.note ?? "你允许线上处理；实际去向仍取决于 Agent 配置，提交前需核对"
      : policy.note ?? "数据去向取决于 Agent 配置，Lumi 不会代为发送";
  }
  return policy.note ?? "数据去向尚未核实，Lumi 不会代为发送";
}

function briefText(entry: AgentCatalogEntry, request: AgentRecommendationRequest): string {
  const policy = request.dataScope === "local-only"
    ? "仅本机，不交给线上服务"
    : request.dataScope === "external-allowed"
      ? "允许交给线上 Agent 处理"
      : "未限定；提交前请自行核对数据去向";
  const budget = request.budget
    ? `预算上限 ${request.budget.max} ${request.budget.currency} / ${request.budget.unit}。`
    : "未设置预算。";
  const cost = entry.cost.kind === "unknown"
    ? "费用未知不代表免费。"
    : `目录费用：${costDescription(entry.cost)}。`;
  const limits = entry.limitations.length
    ? entry.limitations.map((item) => `  - ${item}`)
    : ["  - 无额外已登记限制；仍需核对目标 Agent 当前配置与权限。"];
  const lines = [
    `目标 Agent：${entry.name}`,
    "",
    "任务：",
    request.task,
    "",
    "范围与限制：",
    `- 本次只生成说明，由你手动复制并交给目标 Agent；Lumi 不会提交、启动、批准、取消或跟踪执行。`,
    `- 数据范围：${policy}。`,
    `- ${budget}`,
    `- ${cost}`,
    `- 目录说明：${entry.summary}`,
    "- 已知限制：",
    ...limits,
    "- 开始前请由你在目标 Agent 中确认任务、数据、费用和权限。",
  ];
  const text = lines.join("\n");
  if ([...text].length <= AGENT_BRIEF_MAX_CHARS) return text;
  return [...text].slice(0, AGENT_BRIEF_MAX_CHARS - 1).join("") + "…";
}

function uniqueLimits(values: readonly string[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    const cleaned = cleanLine(value, 200);
    if (cleaned && !result.includes(cleaned)) result.push(cleaned);
    if (result.length >= 10) break;
  }
  return result;
}

export function recommendAgents(
  request: AgentRecommendationRequest,
  options: RecommendAgentsOptions,
): AgentRecommendationResult {
  const normalized = normalizeAgentRecommendationRequest(request);
  if (!normalized) throw new Error("推荐条件不合法");
  const items = options.items.map((item) => ({
    ...item,
    stale: item.stale || isAgentCatalogEntryStale(item.entry, options.now),
    local: { ...item.local },
  }));
  const automaticBlocked = normalized.handoff === "automatic";
  const candidates: AgentRecommendationCandidate[] = [];
  const excluded: AgentRecommendationExclusion[] = [];

  for (const item of items) {
    const reasons: string[] = [];
    if (!item.entry.platforms.includes(options.platform)) reasons.push("当前平台不在目录声明的支持范围");
    const capabilityLabels = normalized.requiredCapabilities.map((id) =>
      item.entry.capabilities.find((capability) => capability.id === id)?.label ?? id,
    );
    const missingCapabilities = normalized.requiredCapabilities.filter(
      (id) => !item.entry.capabilities.some((capability) => capability.id === id),
    );
    if (missingCapabilities.length > 0) reasons.push(`缺少所需能力：${capabilityLabels.join("、")}`);
    if (normalized.dataScope === "local-only" && effectiveDataPolicy(item).kind !== "local-only") {
      reasons.push("数据去向未核实为仅本机，不能按仅本机推荐");
    }
    const budgetProblem = budgetFailure(item, normalized.budget);
    if (budgetProblem) reasons.push(budgetProblem);
    if (automaticBlocked) reasons.push("尚未接通可核验的执行器，不能自动执行");

    if (reasons.length > 0) {
      excluded.push({ catalogId: item.entry.id, name: item.entry.name, reasons });
      continue;
    }

    const policy = effectiveDataPolicy(item);
    const cost = effectiveCost(item);
    const matchedLabels = capabilityLabels.join("、");
    const entryReasons = [
      ...(matchedLabels ? [`满足所需能力：${matchedLabels}`] : []),
      `目录声明支持当前平台：${options.platform}`,
      localReason(item.local),
      policyReason(policy, normalized.dataScope),
      cost.kind === "unknown" ? "费用未知，不代表免费" : `费用：${costDescription(cost)}`,
      ...(item.stale ? ["目录条目已超过核对有效期，费用与数据范围按未知处理"] : []),
    ];
    const effectiveLimitations = uniqueLimits([
      ...item.entry.limitations,
      ...(item.stale ? ["目录条目已过期，使用前请重新核对"] : []),
    ]);
    const effectiveEntry: AgentCatalogEntry = {
      ...item.entry,
      dataPolicy: policy,
      cost,
      limitations: effectiveLimitations,
    };
    candidates.push({
      item: {
        ...item,
        entry: effectiveEntry,
      },
      level: normalized.handoff === "learn-only" ? "learn-only" : "manual-handoff",
      reasons: entryReasons,
      limitations: effectiveLimitations,
      taskBrief: briefText(effectiveEntry, normalized),
    });
  }

  candidates.sort(
    (left, right) =>
      localScore(left.item.local) - localScore(right.item.local) ||
      left.item.entry.name.localeCompare(right.item.entry.name, "zh-CN") ||
      left.item.entry.id.localeCompare(right.item.entry.id),
  );

  const missingRequirements: string[] = [];
  if (automaticBlocked) missingRequirements.push("阶段④只支持了解或手动复制，尚无已核验的执行器");
  if (candidates.length === 0) {
    for (const exclusion of excluded) {
      for (const reason of exclusion.reasons) {
        if (!missingRequirements.includes(reason)) missingRequirements.push(reason);
      }
    }
    if (missingRequirements.length === 0) missingRequirements.push("目录中没有符合全部条件的 Agent");
  }

  return {
    generatedAt: options.now,
    platform: options.platform,
    request: normalized,
    candidates,
    excluded,
    missingRequirements: missingRequirements.slice(0, 8),
  };
}

export function buildAgentCatalogSnapshot(options: {
  entries: readonly AgentCatalogEntry[];
  facts: readonly AgentLocalFact[];
  now: number;
  platform: AgentPlatform;
}): AgentCatalogSnapshot {
  const byId = new Map(options.facts.map((fact) => [fact.catalogId, fact]));
  const items = options.entries.map((entry) => {
    const fact = byId.get(entry.id);
    const local: AgentLocalFact = fact
      ? { ...fact }
      : {
          catalogId: entry.id,
          connectorSupported: false,
          connectorInstalled: false,
          linked: false,
          connected: false,
          productInstalled: "unknown",
          observedAt: options.now,
        };
    return {
      entry,
      local,
      stale: isAgentCatalogEntryStale(entry, options.now),
    };
  });
  const revision = `${AGENT_CATALOG_SCHEMA}:${items
    .map((item) => `${item.entry.id}@${item.entry.checkedAt}`)
    .join(",")}`;
  return {
    schema: AGENT_CATALOG_SCHEMA,
    revision,
    platform: options.platform,
    generatedAt: options.now,
    items,
  };
}
