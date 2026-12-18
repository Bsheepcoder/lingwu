/**
 * 投喂功能的面板 ↔ 主进程共享契约。
 *
 * 列表状态（FeedStatus）只带摘要级字段，随 DebugStatus 推送；正文、链接与
 * 原图通过 getFeedDetail 按需读取，避免每次状态推送都带着大段文本或图片。
 */

import type { FeedDestination, FeedKind } from "@desktop-pet/core";

export type { FeedDestination, FeedKind } from "@desktop-pet/core";
export const FEED_MAX_TEXT_CHARS = 20_000;
export const FEED_MAX_URL_CHARS = 2048;
export const FEED_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const FEED_MAX_FILE_BYTES = 12 * 1024 * 1024;
export const FEED_MAX_DROP_ITEMS = 8;
export const FEED_MAX_DROP_BYTES = 24 * 1024 * 1024;
export const FEED_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export type FeedImageMime = (typeof FEED_IMAGE_MIME_TYPES)[number];
export type FeedMemoryPurpose = "collection" | "chat" | "proactive";
export interface FeedMemorySource {
  id: string;
  roleId: string;
  title: string;
  summary: string;
  tags: readonly string[];
  memoryPurpose: Exclude<FeedMemoryPurpose, "collection">;
  createdAt: number;
  revision: number;
}

/** 渲染层投喂给主进程的一条输入。文件/图片以 base64 传输，大小由两侧共同校验。 */
export type FeedAddInput =
  | { kind: "text"; text: string }
  | { kind: "link"; url: string; titleHint?: string }
  | { kind: "file"; name: string; mime?: string; dataBase64: string }
  | { kind: "image"; name?: string; mime: string; dataBase64: string };

export interface FeedSourceView {
  url?: string;
  name?: string;
  mime?: string;
  size?: number;
}

export interface FeedItemView {
  id: string;
  roleId: string;
  kind: FeedKind;
  destination: FeedDestination;
  category: string;
  title: string;
  summary: string;
  tags: string[];
  source: FeedSourceView;
  createdAt: number;
  analyzedBy: "ai" | "local";
  analysisModel?: string;
  /** 走本地兜底时的简短原因，便于面板解释为什么不是 AI 整理。 */
  analysisNote?: string;
  hasContent: boolean;
  hasAsset: boolean;
  /** 图片缩略图；只在内存里生成后随记录保存的小图，不是原图。 */
  thumbnailDataUrl?: string;
  memoryPurpose?: FeedMemoryPurpose;
  memoryModelTarget?: string;
  memoryRevision?: number;
}

export interface FeedStatus {
  roleId?: string;
  notebook: FeedItemView[];
  treasure: FeedItemView[];
  aiReady: boolean;
  visionReady: boolean;
  memoryRevision?: number;
  modelName?: string;
}

export interface FeedItemDetail extends FeedItemView {
  /** 文字正文；链接为 URL；文件为可提取时的文本摘录。 */
  content?: string;
  /** 图片原图或已存文件内容（图片为 data URL；文件为 data URL 仅在明确请求时返回）。 */
  assetDataUrl?: string;
}

export interface FeedAddResult {
  ok: boolean;
  message: string;
  item?: FeedItemView;
  usedAi?: boolean;
}

export interface FeedPickResult {
  ok: boolean;
  cancelled?: boolean;
  message?: string;
  added: FeedItemView[];
  failed: { name: string; message: string }[];
}

export interface FeedReadClipboardResult {
  ok: boolean;
  kind?: "text" | "image";
  text?: string;
  name?: string;
  mime?: string;
  dataBase64?: string;
  message?: string;
}
