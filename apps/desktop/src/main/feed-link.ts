/**
 * 投喂链接的轻量元信息抓取。
 *
 * 只读取用户主动投喂的 http(s) 页面标题与描述，帮助 AI 分类；不跟随脚本、
 * 不解析正文、不保存页面内容。响应大小和超时都有上限，失败静默返回空对象，
 * 不影响链接照常入箱。
 */

export interface FeedPageMeta {
  title?: string;
  description?: string;
}

export interface FeedFetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel?(reason?: unknown): Promise<void>;
    };
  } | null;
  text(): Promise<string>;
}

export type FeedFetch = (
  url: string,
  init: {
    method: "GET";
    headers: Record<string, string>;
    signal: AbortSignal;
    redirect: "follow" | "error";
  },
) => Promise<FeedFetchResponse>;

const MAX_BYTES = 200_000;
const DEFAULT_TIMEOUT_MS = 5_000;

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function clean(value: string, maxChars: number): string | undefined {
  const normalized = decodeEntities(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return undefined;
  const chars = [...normalized];
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : normalized;
}

/** 解析 `<title>`、meta description 与 og 标题/描述；纯函数，便于单测。 */
export function parsePageMeta(html: string): FeedPageMeta {
  const head = html.slice(0, 120_000);
  let title: string | undefined;
  let description: string | undefined;

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  if (titleMatch?.[1]) title = clean(titleMatch[1], 160);

  for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const attrs = new Map<string, string>();
    for (const attr of tag.matchAll(
      /\b(name|property|content)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    )) {
      const key = attr[1]!.toLowerCase();
      const value = attr[2] ?? attr[3] ?? attr[4] ?? "";
      if (!attrs.has(key)) attrs.set(key, value);
    }
    const key = (attrs.get("name") ?? attrs.get("property") ?? "").toLowerCase();
    const content = attrs.get("content");
    if (!content) continue;
    if (!description && (key === "description" || key === "og:description")) {
      description = clean(content, 600);
    } else if (!title && key === "og:title") {
      title = clean(content, 160);
    }
  }

  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}

async function readLimitedText(response: FeedFetchResponse): Promise<string | undefined> {
  const declared = Number(response.headers?.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) return undefined;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (!part.value || part.value.byteLength === 0) continue;
      total += part.value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel?.().catch(() => undefined);
        return undefined;
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  }
  const text = await response.text();
  return text.length * 4 > MAX_BYTES * 2 ? text.slice(0, MAX_BYTES) : text;
}

export async function fetchFeedPageMeta(
  url: string,
  fetchImpl: FeedFetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<FeedPageMeta> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        "User-Agent": "Lumi/0.8 (feed meta)",
      },
      signal: controller.signal,
      redirect: "follow",
    });
    if (!response.ok) return {};
    const html = await readLimitedText(response);
    return html ? parsePageMeta(html) : {};
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}
