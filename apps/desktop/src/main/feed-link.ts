/**
 * 投喂链接的轻量元信息抓取。
 *
 * 只读取用户主动投喂的 http(s) 页面标题与描述，帮助 AI 分类；不跟随脚本、
 * 不解析正文、不保存页面内容。响应大小和超时都有上限，失败静默返回空对象，
 * 不影响链接照常入箱。
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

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
    redirect: "manual" | "error";
  },
) => Promise<FeedFetchResponse>;

export type FeedHostLookup = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const MAX_BYTES = 200_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function ipv4Number(address: string): number | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  let result = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    result = (result * 256 + value) >>> 0;
  }
  return result;
}

function ipv4InRange(address: number, network: string, prefix: number): boolean {
  const base = ipv4Number(network);
  if (base === undefined) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (address & mask) === (base & mask);
}

function isPublicIpv4(value: string): boolean {
  const address = ipv4Number(value);
  if (address === undefined) return false;
  const nonPublicRanges: Array<[string, number]> = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ];
  return !nonPublicRanges.some(([network, prefix]) => ipv4InRange(address, network, prefix));
}

function ipv6Number(value: string): bigint | undefined {
  let address = value.toLowerCase();
  if (address.includes("%")) return undefined;
  const dotted = /(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (dotted) {
    const v4 = ipv4Number(dotted[1]!);
    if (v4 === undefined) return undefined;
    const high = ((v4 >>> 16) & 0xffff).toString(16);
    const low = (v4 & 0xffff).toString(16);
    address = `${address.slice(0, address.length - dotted[1]!.length)}${high}:${low}`;
  }
  if ((address.match(/::/g) ?? []).length > 1) return undefined;
  const [leftPart = "", rightPart] = address.split("::");
  const left = leftPart ? leftPart.split(":") : [];
  const right = rightPart ? rightPart.split(":") : [];
  const groups = rightPart === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return undefined;
  return groups.reduce((result, group) => (result << 16n) | BigInt(`0x${group}`), 0n);
}

function ipv6InRange(address: bigint, network: bigint, prefix: number): boolean {
  const mask = ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
  return (address & mask) === (network & mask);
}

function isPublicIpv6(value: string): boolean {
  const address = ipv6Number(value);
  if (address === undefined) return false;
  const globalUnicast = 0x20000000000000000000000000000000n;
  if (!ipv6InRange(address, globalUnicast, 3)) return false;
  const nonPublicRanges: Array<[bigint, number]> = [
    [0x20010000000000000000000000000000n, 23],
    [0x20010010000000000000000000000000n, 28],
    [0x20010020000000000000000000000000n, 28],
    [0x20010003000000000000000000000000n, 32],
    [0x20010db8000000000000000000000000n, 32],
    [0x20020000000000000000000000000000n, 16],
    [0x3fff0000000000000000000000000000n, 20],
  ];
  if (nonPublicRanges.some(([network, prefix]) => ipv6InRange(address, network, prefix))) return false;
  if (ipv6InRange(address, 0xfc000000000000000000000000000000n, 7)) return false;
  if (ipv6InRange(address, 0xfe800000000000000000000000000000n, 10)) return false;
  if (ipv6InRange(address, 0xfec00000000000000000000000000000n, 10)) return false;
  if (ipv6InRange(address, 0xff000000000000000000000000000000n, 8)) return false;
  return true;
}

function isPublicIp(value: string): boolean {
  const family = isIP(value);
  if (family === 4) return isPublicIpv4(value);
  if (family !== 6) return false;
  const address = ipv6Number(value);
  if (address === undefined) return false;
  if (ipv6InRange(address, 0x00000000000000000000ffff00000000n, 96)) {
    const v4 = Number(address & 0xffffffffn);
    const dotted = [24, 16, 8, 0].map((shift) => (v4 >>> shift) & 0xff).join(".");
    return isPublicIpv4(dotted);
  }
  return isPublicIpv6(value);
}

async function validatePublicUrl(url: URL, lookupHost: FeedHostLookup): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("unsupported protocol");
  if (url.username || url.password) throw new Error("credentials are not allowed");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!hostname) throw new Error("missing hostname");
  const family = isIP(hostname);
  if (family) {
    if (!isPublicIp(hostname)) throw new Error("non-public address");
    return;
  }
  if (!hostname.includes(".")) throw new Error("single-label host is not allowed");
  if (["localhost", "local", "internal", "home", "lan", "test", "invalid"].some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
  )) {
    throw new Error("local hostname is not allowed");
  }
  const records = await lookupHost(hostname);
  if (records.length === 0 || records.some((record) => !isPublicIp(record.address))) {
    throw new Error("hostname resolves to a non-public address");
  }
}

async function validatePublicUrlWithSignal(
  url: URL,
  lookupHost: FeedHostLookup,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new Error("request timed out");
  let abort: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error("request timed out"));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([validatePublicUrl(url, lookupHost), timeout]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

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
  lookupHost: FeedHostLookup = async (hostname) => lookup(hostname, { all: true, verbatim: true }),
): Promise<FeedPageMeta> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = new URL(url);
    for (let redirects = 0; ; redirects += 1) {
      if (controller.signal.aborted) return {};
      await validatePublicUrlWithSignal(current, lookupHost, controller.signal);
      const response = await fetchImpl(current.toString(), {
        method: "GET",
        headers: {
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          "User-Agent": "Lumi/0.8 (feed meta)",
        },
        signal: controller.signal,
        redirect: "manual",
      });
      if (REDIRECT_STATUSES.has(response.status)) {
        if (redirects >= MAX_REDIRECTS) return {};
        const location = response.headers?.get("location");
        if (!location) return {};
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) return {};
      const html = await readLimitedText(response);
      return html ? parsePageMeta(html) : {};
    }
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}
