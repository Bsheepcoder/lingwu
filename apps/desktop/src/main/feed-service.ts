/**
 * 投喂服务：按当前数字人收藏文字、链接、文件和图片，供小记事本与藏宝箱使用。
 *
 * 纪律：
 *  - 桌面投喂在本机完成分类和保存；面板整理在模型不可用时退回本地分类；
 *  - 图片/文件字节落在 userData/feed-assets/，索引落在 userData/feed.json；
 *    列表只回摘要级元数据，正文与原图按需读取；
 *  - 模型看不到本机路径或凭据，只看到受限上下文（见 core/feed.ts）。
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import {
  FEED_DESTINATIONS,
  FEED_KINDS,
  parseFeedAnalysis,
  type FeedAnalysis,
  type FeedAnalysisContext,
  type FeedDestination,
  type FeedKind,
} from "@desktop-pet/core";

import {
  FEED_IMAGE_MIME_TYPES,
  FEED_MAX_FILE_BYTES,
  FEED_MAX_IMAGE_BYTES,
  FEED_MAX_TEXT_CHARS,
  FEED_MAX_URL_CHARS,
  type FeedAddResult,
  type FeedItemDetail,
  type FeedItemView,
  type FeedMemorySource,
  type FeedMemoryPurpose,
  type FeedSourceView,
} from "../shared/feed";
import { writeFileAtomic } from "./atomic-file";
import type { FeedPageMeta } from "./feed-link";

const FEED_FORMAT = "lingwu-feed";
const FEED_VERSION = 1;
const MAX_STORED_FILE_TEXT = 4_000;
const TEXT_FILE_EXTENSIONS = new Set([
  "txt", "md", "markdown", "json", "csv", "tsv", "yaml", "yml", "log", "ini", "toml",
  "xml", "html", "htm", "css", "js", "ts", "tsx", "jsx", "py", "go", "rs", "java",
  "kt", "swift", "c", "h", "cpp", "hpp", "sh", "sql", "vue", "svelte",
]);
const TEXT_FILE_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-yaml",
  "application/yaml",
]);
const MODEL_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

export interface FeedAnalyzer {
  analyze(input: {
    context: FeedAnalysisContext;
    image?: { mimeType: "image/png" | "image/jpeg" | "image/webp"; dataBase64: string };
  }, isCurrent?: () => boolean): Promise<
    | { ok: true; analysis: FeedAnalysis; model?: string }
    | { ok: false; message: string }
  >;
}

export interface FeedServiceEvent {
  type: "added" | "removed" | "error";
  message?: string;
  kind?: FeedKind;
  destination?: FeedDestination;
  analyzedBy?: "ai" | "local";
}

export interface FeedServiceOptions {
  /** userData 目录；索引写 feed.json，附件写 feed-assets/。 */
  userData: string;
  analyzer?: FeedAnalyzer;
  fetchPage?: (url: string, isCurrent?: () => boolean) => Promise<FeedPageMeta>;
  /** 把图片字节生成小缩略图 data URL；不提供则不保存缩略图。 */
  thumbnail?: (bytes: Uint8Array, mime: string) => string | undefined;
  now?: () => number;
  newId?: () => string;
  onEvent?: (event: FeedServiceEvent) => void;
}

export type { FeedMemorySource } from "../shared/feed";

interface FeedRecord {
  id: string;
  roleId: string;
  kind: FeedKind;
  destination: FeedDestination;
  category: string;
  title: string;
  summary: string;
  tags: string[];
  content?: string;
  source: FeedSourceView;
  assetFile?: string;
  thumbDataUrl?: string;
  createdAt: number;
  analysis: { by: "ai" | "local"; model?: string; note?: string };
  memoryPurpose: FeedMemoryPurpose;
  memoryRevision: number;
  memoryModelTarget?: string;
}

interface PreparedFeed {
  kind: FeedKind;
  source: FeedSourceView;
  content?: string;
  bytes?: Uint8Array;
  assetMime?: string;
  imageForModel?: { mimeType: "image/png" | "image/jpeg" | "image/webp"; dataBase64: string };
  thumbDataUrl?: string;
  context: FeedAnalysisContext;
  titleHint?: string;
}

class FeedInputError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanInline(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return undefined;
  const chars = [...normalized];
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : normalized;
}

function parseMemoryPurpose(value: unknown): FeedMemoryPurpose | undefined {
  return value === "collection" || value === "chat" || value === "proactive" ? value : undefined;
}

function memoryText(value: string): string {
  return value
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|data:)[^\s<>"'`，。！？）】]+/gi, "")
    .replace(/(?:^|\s)(?:[a-z]:[\\/]|\\\\)[^\s<>"'`，。！？）】]+/gi, " ")
    .replace(/(?:^|\s)\/(?:[^\s<>"'`，。！？）】/]+\/)*[^\s<>"'`，。！？）】/]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanName(value: unknown, fallback: string): string {
  const base = typeof value === "string" ? value.trim().split(/[\\/]/).pop() ?? "" : "";
  const cleaned = cleanInline(base, 160);
  return cleaned || fallback;
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index + 1).toLowerCase() : "";
}

export function guessFeedMime(name: string): string | undefined {
  switch (extensionOf(name)) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "md":
    case "markdown":
      return "text/markdown";
    case "txt":
    case "log":
      return "text/plain";
    case "json":
      return "application/json";
    case "csv":
      return "text/csv";
    default:
      return undefined;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function decodeBase64(raw: string, maxBytes: number, label: string): Uint8Array {
  const cleaned = raw
    .replace(/^data:[^;,]+(?:;[^,]*)?;base64,/i, "")
    .replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new FeedInputError(`${label}内容编码无效`);
  }
  // 先按 base64 长度拦截明显超限的输入，避免为大文件分配无谓内存。
  if (cleaned.length > Math.ceil(maxBytes * (4 / 3)) + 8) {
    throw new FeedInputError(`${label}太大了，最多 ${formatBytes(maxBytes)}`);
  }
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.byteLength <= 0) throw new FeedInputError(`${label}内容为空`);
  if (bytes.byteLength > maxBytes) {
    throw new FeedInputError(`${label}太大了，最多 ${formatBytes(maxBytes)}`);
  }
  return new Uint8Array(bytes);
}

/** 从文本类文件里提取一段可读预览，供 AI 整理与详情展示。 */
export function extractFeedTextPreview(
  name: string,
  mime: string,
  bytes: Uint8Array,
): string | undefined {
  const ext = extensionOf(name);
  const textLike =
    mime.startsWith("text/") ||
    TEXT_FILE_MIMES.has(mime) ||
    (mime === "application/octet-stream" && TEXT_FILE_EXTENSIONS.has(ext));
  if (!textLike) return undefined;
  const sample = bytes.subarray(0, Math.min(bytes.byteLength, 24_000));
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(sample);
  if (decoded.includes("\u0000")) return undefined;
  const normalized = decoded.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return undefined;
  const chars = [...normalized];
  return chars.length > MAX_STORED_FILE_TEXT
    ? `${chars.slice(0, MAX_STORED_FILE_TEXT - 1).join("")}…`
    : normalized;
}

/** 本地兜底：模型不可用或返回不合规时，按来源给出可用的分类与摘要。 */
export function fallbackFeedAnalysis(
  context: FeedAnalysisContext,
  hints: { titleHint?: string } = {},
): FeedAnalysis {
  if (context.kind === "link") {
    let host = "网页";
    try {
      host = new URL(context.url ?? "").hostname.replace(/^www\./, "") || "网页";
    } catch {
      /* 无效 URL 已经在 prepare 阶段被拒绝，这里只做兜底 */
    }
    const title =
      cleanInline(context.pageTitle, 28) ??
      cleanInline(hints.titleHint, 28) ??
      cleanInline(host, 24) ??
      "网页链接";
    const description = cleanInline(context.pageDescription, 90);
    return {
      title,
      summary: description ?? `来自 ${host} 的链接`,
      destination: "treasure",
      category: "网页",
      tags: [],
    };
  }
  if (context.kind === "image") {
    const base = context.fileName?.replace(/\.[^.]+$/, "") ?? "";
    const title = cleanInline(base, 24) ?? "一张图片";
    const detail = context.mime?.split("/")[1]?.toUpperCase();
    const size = formatBytes(context.sizeBytes ?? 0);
    return {
      title,
      summary: ["图片", detail, size].filter(Boolean).join(" · "),
      destination: "treasure",
      category: "图片",
      tags: [],
    };
  }
  if (context.kind === "file") {
    const title = cleanInline(context.fileName, 28) ?? "一个文件";
    const ext = extensionOf(context.fileName ?? "");
    const size = formatBytes(context.sizeBytes ?? 0);
    return {
      title,
      summary: [ext ? ext.toUpperCase() : "文件", size].filter(Boolean).join(" · "),
      destination: "treasure",
      category: "文件",
      tags: [],
    };
  }
  const text = (context.text ?? "").trim();
  const firstLine =
    text.split(/\r?\n/).map((line) => line.replace(/^[#>\-*\s]+/, "").trim()).find(Boolean) ?? "";
  const title = cleanInline(firstLine, 24) ?? "一段文字";
  const summary = cleanInline(text, 80) ?? "";
  return {
    title,
    summary,
    destination: "notebook",
    category: "摘录",
    tags: [],
  };
}

function toView(record: FeedRecord): FeedItemView {
  return {
    id: record.id,
    roleId: record.roleId,
    kind: record.kind,
    destination: record.destination,
    category: record.category,
    title: record.title,
    summary: record.summary,
    tags: [...record.tags],
    source: { ...record.source },
    createdAt: record.createdAt,
    memoryPurpose: record.memoryPurpose,
    memoryRevision: record.memoryRevision,
    ...(record.memoryModelTarget ? { memoryModelTarget: record.memoryModelTarget } : {}),
    analyzedBy: record.analysis.by,
    ...(record.analysis.model ? { analysisModel: record.analysis.model } : {}),
    ...(record.analysis.note ? { analysisNote: record.analysis.note } : {}),
    hasContent: Boolean(record.content),
    hasAsset: Boolean(record.assetFile),
    ...(record.thumbDataUrl ? { thumbnailDataUrl: record.thumbDataUrl } : {}),
  };
}

function parseStoredRecord(value: unknown): FeedRecord | undefined {
  if (!isRecord(value)) return undefined;
  const id = typeof value.id === "string" && /^[A-Za-z0-9_-]{4,80}$/.test(value.id) ? value.id : "";
  const roleId = typeof value.roleId === "string" && value.roleId.trim() ? value.roleId : "";
  const kind =
    typeof value.kind === "string" && (FEED_KINDS as readonly string[]).includes(value.kind)
      ? (value.kind as FeedKind)
      : undefined;
  const destination =
    typeof value.destination === "string" &&
    (FEED_DESTINATIONS as readonly string[]).includes(value.destination)
      ? (value.destination as FeedDestination)
      : undefined;
  const title = cleanInline(value.title, 64);
  if (!id || !roleId || !kind || !destination || !title) return undefined;

  const rawSource = isRecord(value.source) ? value.source : {};
  const source: FeedSourceView = {};
  if (typeof rawSource.url === "string" && rawSource.url.length <= FEED_MAX_URL_CHARS) {
    source.url = rawSource.url;
  }
  const sourceName = cleanInline(rawSource.name, 160);
  if (sourceName) source.name = sourceName;
  const sourceMime = cleanInline(rawSource.mime, 80);
  if (sourceMime) source.mime = sourceMime;
  if (typeof rawSource.size === "number" && Number.isFinite(rawSource.size) && rawSource.size >= 0) {
    source.size = Math.round(rawSource.size);
  }

  const rawAnalysis = isRecord(value.analysis) ? value.analysis : {};
  const by = rawAnalysis.by === "ai" ? "ai" : "local";
  const model = cleanInline(rawAnalysis.model, 120);
  const note = cleanInline(rawAnalysis.note, 160);
  const assetFile =
    typeof value.assetFile === "string" && /^[A-Za-z0-9._-]{4,80}$/.test(value.assetFile)
      ? value.assetFile
      : undefined;
  const content =
    typeof value.content === "string" && value.content.length > 0
      ? value.content.slice(0, FEED_MAX_TEXT_CHARS)
      : undefined;
  const thumbDataUrl =
    typeof value.thumbDataUrl === "string" &&
    value.thumbDataUrl.startsWith("data:image/") &&
    value.thumbDataUrl.length <= 300_000
      ? value.thumbDataUrl
      : undefined;
  const tags = Array.isArray(value.tags)
    ? value.tags
        .map((tag) => cleanInline(tag, 12))
        .filter((tag): tag is string => Boolean(tag))
        .slice(0, 4)
    : [];

  return {
    id,
    roleId,
    kind,
    destination,
    category: cleanInline(value.category, 12) ?? "其他",
    title,
    summary: cleanInline(value.summary, 160) ?? "",
    tags,
    ...(content ? { content } : {}),
    source,
    ...(assetFile ? { assetFile } : {}),
    ...(thumbDataUrl ? { thumbDataUrl } : {}),
    createdAt:
      typeof value.createdAt === "number" && Number.isFinite(value.createdAt)
        ? value.createdAt
        : Date.now(),
    analysis: { by, ...(model ? { model } : {}), ...(note ? { note } : {}) },
    memoryPurpose: parseMemoryPurpose(value.memoryPurpose) ?? "collection",
    memoryRevision: typeof value.memoryRevision === "number" && Number.isSafeInteger(value.memoryRevision) &&
      value.memoryRevision >= 0 ? value.memoryRevision : 0,
    ...(typeof value.memoryModelTarget === "string" && value.memoryModelTarget.trim()
      ? { memoryModelTarget: value.memoryModelTarget.trim() }
      : {}),
  };
}

export class FeedService {
  private readonly file: string;
  private readonly assetsDir: string;
  private readonly now: () => number;
  private readonly newId: () => string;
  private records: FeedRecord[] = [];
  private loaded: Promise<void> | undefined;
  private analysisTail: Promise<unknown> = Promise.resolve();
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: FeedServiceOptions) {
    this.file = path.join(options.userData, "feed.json");
    this.assetsDir = path.join(options.userData, "feed-assets");
    this.now = options.now ?? (() => Date.now());
    this.newId = options.newId ?? (() => `feed-${randomUUID()}`);
  }

  private emit(event: FeedServiceEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      /* 观察回调不能影响投喂本身 */
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loaded) this.loaded = this.load();
    return this.loaded;
  }

  private async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.records = [];
        return;
      }
      this.records = [];
      this.emit({ type: "error", message: "读取投喂记录失败" });
      return;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        !isRecord(parsed) ||
        parsed.format !== FEED_FORMAT ||
        parsed.version !== FEED_VERSION ||
        !Array.isArray(parsed.items)
      ) {
        throw new Error("unsupported feed store format");
      }
      this.records = parsed.items
        .map(parseStoredRecord)
        .filter((record): record is FeedRecord => record !== undefined);
    } catch {
      const backup = `${this.file}.corrupt-${this.now()}`;
      await rename(this.file, backup).catch(() => undefined);
      this.records = [];
      this.emit({ type: "error", message: "投喂记录文件损坏，已备份并重新开始" });
    }
  }

  private async persist(items = this.records): Promise<void> {
    await writeFileAtomic(
      this.file,
      `${JSON.stringify(
        { format: FEED_FORMAT, version: FEED_VERSION, items },
        null,
        2,
      )}\n`,
    );
  }

  /** 首次读取状态前等索引加载完成，避免重启后被当成空列表。 */
  async ready(): Promise<void> {
    await this.ensureLoaded();
  }

  list(roleId: string): FeedItemView[] {
    return this.records
      .filter((record) => record.roleId === roleId)
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map(toView);
  }

  memorySources(roleId: string, modelTarget?: string): FeedMemorySource[] {
    const target = modelTarget?.trim();
    if (!target) return [];
    const sources: FeedMemorySource[] = [];
    for (const record of this.records) {
      if (record.roleId !== roleId || record.memoryPurpose === "collection" || record.memoryModelTarget !== target) continue;
      sources.push({
        id: record.id,
        roleId: record.roleId,
        title: memoryText(record.title) || "一条收藏",
        summary: memoryText(record.summary),
        tags: record.tags.map(memoryText).filter(Boolean),
        memoryPurpose: record.memoryPurpose,
        createdAt: record.createdAt,
        revision: record.memoryRevision,
      });
    }
    return sources;
  }

  async setMemoryPurpose(
    roleId: string,
    id: string,
    rawPurpose: unknown,
    isCurrent?: () => boolean,
    modelTarget?: string,
  ): Promise<boolean> {
    const memoryPurpose = parseMemoryPurpose(rawPurpose);
    if (!memoryPurpose) return false;
    const target = modelTarget?.trim();
    if (memoryPurpose !== "collection" && !target) return false;
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (isCurrent && !isCurrent()) return false;
      const index = this.records.findIndex((record) => record.id === id && record.roleId === roleId);
      const record = this.records[index];
      if (!record) return false;
      const nextModelTarget = memoryPurpose === "collection" ? undefined : target;
      if (record.memoryPurpose === memoryPurpose && record.memoryModelTarget === nextModelTarget) return true;
      const next = [...this.records];
      next[index] = {
        ...record,
        memoryPurpose,
        memoryRevision: record.memoryRevision + 1,
        memoryModelTarget: nextModelTarget,
      };
      await this.persist(next);
      this.records = next;
      return true;
    });
  }

  async detail(roleId: string, id: string): Promise<FeedItemDetail | undefined> {
    await this.ensureLoaded();
    const record = this.records.find((item) => item.id === id && item.roleId === roleId);
    if (!record) return undefined;
    const view: FeedItemDetail = { ...toView(record) };
    if (record.content) view.content = record.content;
    if (record.kind === "image" && record.assetFile) {
      try {
        const bytes = await readFile(path.join(this.assetsDir, record.assetFile));
        const mime = record.source.mime ?? "image/png";
        view.assetDataUrl = `data:${mime};base64,${bytes.toString("base64")}`;
      } catch {
        /* 附件丢失时仍然返回元数据，不伪造原图 */
      }
    }
    return view;
  }

  async linkOf(roleId: string, id: string): Promise<string | undefined> {
    await this.ensureLoaded();
    const record = this.records.find((item) => item.id === id && item.roleId === roleId);
    if (!record || record.kind !== "link") return undefined;
    const url = record.source.url;
    if (!url || url.length > FEED_MAX_URL_CHARS) return undefined;
    try {
      const parsed = new URL(url);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : undefined;
    } catch {
      return undefined;
    }
  }

  async remove(roleId: string, id: string, isCurrent?: () => boolean): Promise<boolean> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (isCurrent && !isCurrent()) return false;
      const index = this.records.findIndex((item) => item.id === id && item.roleId === roleId);
      if (index < 0) return false;
      const removed = this.records[index];
      const candidate = this.records.filter((_, position) => position !== index);
      await this.persist(candidate);
      this.records = candidate;
      if (removed?.assetFile) {
        await rm(path.join(this.assetsDir, removed.assetFile), { force: true }).catch(() => undefined);
      }
      this.emit({
        type: "removed",
        ...(removed ? { kind: removed.kind, destination: removed.destination } : {}),
      });
      return true;
    });
  }

  async add(roleId: string, rawInput: unknown, isCurrent?: () => boolean): Promise<FeedAddResult> {
    const result = this.analysisTail.then(() => this.save(roleId, rawInput, "enrich", isCurrent));
    this.analysisTail = result.catch(() => undefined);
    return result;
  }

  async addLocal(roleId: string, rawInput: unknown, isCurrent?: () => boolean): Promise<FeedAddResult> {
    return this.save(roleId, rawInput, "local", isCurrent);
  }

  private async save(
    roleId: string,
    rawInput: unknown,
    mode: "local" | "enrich",
    isCurrent?: () => boolean,
  ): Promise<FeedAddResult> {
    const check = () => {
      if (isCurrent && !isCurrent()) throw new FeedInputError("当前数字人已切换，请重新操作");
    };
    try {
      check();
      await this.ensureLoaded();
      check();
      const prepared = await this.prepare(rawInput, mode, isCurrent);
      check();
      const analyzed = mode === "local"
        ? this.fallback(prepared, "已在本机整理")
        : await this.analyze(prepared, isCurrent);
      return await this.enqueue(async () => {
        check();
        const id = this.newId();
        const assetFile = prepared.bytes ? id : undefined;
        const record: FeedRecord = {
          id,
          roleId,
          kind: prepared.kind,
          destination: analyzed.analysis.destination,
          category: analyzed.analysis.category,
          title: analyzed.analysis.title,
          summary: analyzed.analysis.summary,
          tags: [...analyzed.analysis.tags],
          ...(prepared.content ? { content: prepared.content } : {}),
          source: { ...prepared.source },
          ...(assetFile ? { assetFile } : {}),
          ...(prepared.thumbDataUrl ? { thumbDataUrl: prepared.thumbDataUrl } : {}),
          createdAt: this.now(),
          memoryPurpose: "collection",
          memoryRevision: 0,
          analysis: {
            by: analyzed.by,
            ...(("model" in analyzed && analyzed.model) ? { model: analyzed.model } : {}),
            ...(analyzed.note ? { note: analyzed.note } : {}),
          },
        };

        if (prepared.bytes && assetFile) {
          await mkdir(this.assetsDir, { recursive: true });
          check();
          await writeFileAtomic(path.join(this.assetsDir, assetFile), prepared.bytes);
        }
        try {
          check();
          const next = [...this.records, record];
          await this.persist(next);
          this.records = next;
        } catch (error) {
          if (assetFile) {
            await rm(path.join(this.assetsDir, assetFile), { force: true }).catch(() => undefined);
          }
          throw error;
        }
        this.emit({
          type: "added",
          kind: record.kind,
          destination: record.destination,
          analyzedBy: record.analysis.by,
        });
        const destination = record.destination === "notebook" ? "小记事本" : "藏宝箱";
        const message = mode === "enrich" && analyzed.by === "local"
          ? `已按来源收进${destination} · ${record.category}（AI 暂未整理）`
          : `已收进${destination} · ${record.category}`;
        return {
          ok: true,
          message,
          item: toView(record),
          usedAi: analyzed.by === "ai",
        };
      });
    } catch (error) {
      if (error instanceof FeedInputError) return { ok: false, message: error.message };
      const message = "投喂失败，请稍后重试";
      this.emit({ type: "error", message });
      return { ok: false, message };
    }
  }

  private async prepare(
    raw: unknown,
    mode: "local" | "enrich",
    isCurrent?: () => boolean,
  ): Promise<PreparedFeed> {
    if (!isRecord(raw)) throw new FeedInputError("投喂内容格式无效");
    const kind = raw.kind;
    if (kind === "text") {
      if (typeof raw.text !== "string") throw new FeedInputError("请先输入要投喂的文字");
      const text = raw.text.replace(/\u0000/g, "").trim();
      if (!text) throw new FeedInputError("请先输入要投喂的文字");
      if ([...text].length > FEED_MAX_TEXT_CHARS) {
        throw new FeedInputError(`文字太长了，最多 ${FEED_MAX_TEXT_CHARS} 个字符`);
      }
      return {
        kind: "text",
        source: {},
        content: text,
        context: { kind: "text", text },
      };
    }
    if (kind === "link") {
      const rawUrl = typeof raw.url === "string" ? raw.url.trim() : "";
      if (!rawUrl) throw new FeedInputError("请输入网页链接");
      if (rawUrl.length > FEED_MAX_URL_CHARS) throw new FeedInputError("链接太长了");
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new FeedInputError("请输入有效的网页链接（http 或 https）");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new FeedInputError("只支持 http 或 https 网页链接");
      }
      const url = parsed.toString();
      const titleHint = cleanInline(raw.titleHint, 160);
      let meta: FeedPageMeta = {};
      if (mode === "enrich" && this.options.fetchPage) {
        try {
          meta = await this.options.fetchPage(url, isCurrent);
        } catch {
          meta = {};
        }
      }
      return {
        kind: "link",
        source: { url },
        content: url,
        context: {
          kind: "link",
          url,
          ...(meta.title ?? titleHint ? { pageTitle: meta.title ?? titleHint } : {}),
          ...(meta.description ? { pageDescription: meta.description } : {}),
        },
        ...(titleHint ? { titleHint } : {}),
      };
    }
    if (kind === "image") {
      const name = cleanName(raw.name, "图片");
      const typedMime = typeof raw.mime === "string" ? raw.mime.trim().toLowerCase() : "";
      const mime = typedMime || guessFeedMime(name) || "";
      if (!(FEED_IMAGE_MIME_TYPES as readonly string[]).includes(mime)) {
        throw new FeedInputError("只支持 PNG、JPEG、WebP 或 GIF 图片");
      }
      if (typeof raw.dataBase64 !== "string") throw new FeedInputError("图片内容为空");
      const bytes = decodeBase64(raw.dataBase64, FEED_MAX_IMAGE_BYTES, "图片");
      const modelMime = mode === "enrich" && MODEL_IMAGE_MIMES.has(mime)
        ? (mime as "image/png" | "image/jpeg" | "image/webp")
        : undefined;
      let thumbDataUrl: string | undefined;
      if (this.options.thumbnail) {
        try {
          const thumb = this.options.thumbnail(bytes, mime);
          if (thumb && thumb.startsWith("data:image/") && thumb.length <= 300_000) {
            thumbDataUrl = thumb;
          }
        } catch {
          thumbDataUrl = undefined;
        }
      }
      return {
        kind: "image",
        source: { name, mime, size: bytes.byteLength },
        bytes,
        assetMime: mime,
        ...(modelMime
          ? {
              imageForModel: {
                mimeType: modelMime,
                dataBase64: Buffer.from(bytes).toString("base64"),
              },
            }
          : {}),
        ...(thumbDataUrl ? { thumbDataUrl } : {}),
        context: {
          kind: "image",
          fileName: name,
          mime,
          sizeBytes: bytes.byteLength,
          hasImage: Boolean(modelMime),
        },
      };
    }
    if (kind === "file") {
      const name = cleanName(raw.name, "文件");
      const typedMime = typeof raw.mime === "string" ? raw.mime.trim().toLowerCase() : "";
      const mime = typedMime || guessFeedMime(name) || "application/octet-stream";
      if (typeof raw.dataBase64 !== "string") throw new FeedInputError("文件内容为空");
      const bytes = decodeBase64(raw.dataBase64, FEED_MAX_FILE_BYTES, "文件");
      const fileText = extractFeedTextPreview(name, mime, bytes);
      return {
        kind: "file",
        source: { name, mime, size: bytes.byteLength },
        bytes,
        assetMime: mime,
        ...(fileText ? { content: fileText } : {}),
        context: {
          kind: "file",
          fileName: name,
          mime,
          sizeBytes: bytes.byteLength,
          ...(fileText ? { fileText } : {}),
        },
      };
    }
    throw new FeedInputError("不支持的投喂类型");
  }

  private async analyze(prepared: PreparedFeed, isCurrent?: () => boolean): Promise<{
    analysis: FeedAnalysis;
    by: "ai" | "local";
    model?: string;
    note?: string;
  }> {
    // GIF 等不支持看图请求的图片只按来源整理，不让纯文本模型凭空编造画面。
    if (prepared.kind === "image" && !prepared.imageForModel) {
      return this.fallback(prepared, "这张图片格式暂不支持 AI 看图，先按来源整理");
    }
    if (this.options.analyzer) {
      try {
        const result = await this.options.analyzer.analyze({
          context: prepared.context,
          ...(prepared.imageForModel ? { image: prepared.imageForModel } : {}),
        }, isCurrent);
        if (result.ok) {
          const safe = parseFeedAnalysis(result.analysis);
          if (safe) {
            return {
              analysis: safe,
              by: "ai",
              ...(result.model ? { model: result.model } : {}),
            };
          }
          return this.fallback(prepared, "AI 返回的结果不合规");
        }
        return this.fallback(prepared, result.message);
      } catch {
        return this.fallback(prepared, "AI 整理暂时不可用");
      }
    }
    return this.fallback(prepared, "AI 整理未配置");
  }

  private fallback(
    prepared: PreparedFeed,
    note: string,
  ): { analysis: FeedAnalysis; by: "local"; note: string } {
    return {
      analysis: fallbackFeedAnalysis(prepared.context, {
        ...(prepared.titleHint ? { titleHint: prepared.titleHint } : {}),
      }),
      by: "local",
      note: cleanInline(note, 120) ?? "AI 整理未完成",
    };
  }
}
