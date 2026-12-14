/**
 * 角色远程更新。
 *
 * 边界：
 *  - 只处理"角色包"更新；应用本体仍走本地热更新。
 *  - 网络只在这里出现，且只走 HTTPS；下载强制 sha256，签名可选但会校验。
 *  - 真正落盘复用 character-store 的原子安装，失败保留旧版。
 *
 * 这个文件不 import electron，网络实现由调用方注入（主进程传 net.fetch），
 * 因此单测可以直接喂假的 fetch。
 */

import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  CharacterSummary,
  CharacterUpdateBehavior,
  CharacterUpdateEntry,
  CharacterUpdateStatus,
  ImportResult,
  PanelSettings,
} from "../shared/ipc";
import type { ImportedCharacter } from "./character-store";
import { PackError } from "./character-store";

export interface FetchResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
    signal?: AbortSignal;
  },
) => Promise<FetchResponse>;

export interface UpdateAsset {
  url: string;
  size?: number;
  sha256: string;
  signature?: string;
}

export interface UpdateManifest {
  schema: string;
  id: string;
  version: string;
  channel?: string;
  minApp?: string;
  releasedAt?: string;
  notes: string[];
  asset: UpdateAsset;
}

export class UpdateError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "UpdateError";
  }
}

const HASH_RE = /^[0-9a-f]{64}$/i;
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** 只接受 HTTPS；`file:`/`http:` 一律拒绝。 */
export function assertHttps(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UpdateError(`更新地址不合法：${url}`, "BAD_URL");
  }
  if (u.protocol !== "https:") {
    throw new UpdateError("更新地址必须是 HTTPS", "BAD_URL");
  }
  return u.toString();
}

function parseSemver(v: string): { core: number[]; pre: string[] } | undefined {
  // 核心段数不设上限：cleanVersion 允许 4 段（如 1.2.3.4），比较时不能把它当 0.0.0。
  const m = /^v?([0-9]+(?:\.[0-9]+)*)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  if (!m) return undefined;
  return {
    core: m[1]!.split(".").map(Number),
    pre: m[2] ? m[2].split(".") : [],
  };
}

/** 标准 semver 比较；不合法的一方按 0 处理。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a) ?? { core: [0, 0, 0], pre: [] };
  const pb = parseSemver(b) ?? { core: [0, 0, 0], pre: [] };
  const coreLen = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < coreLen; i += 1) {
    const d = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  // 有预发布标识的比正式版小
  if (pa.pre.length && !pb.pre.length) return -1;
  if (!pa.pre.length && pb.pre.length) return 1;
  const n = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < n; i += 1) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d > 0 ? 1 : -1;
    } else if (nx !== ny) {
      return nx ? -1 : 1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

/** 校验一份角色更新清单；错误码给面板/CLI 用。 */
export function parseUpdateManifest(json: unknown): UpdateManifest {
  if (!json || typeof json !== "object") {
    throw new UpdateError("更新清单不是对象", "BAD_MANIFEST");
  }
  const m = json as Record<string, unknown>;
  const schema = String(m.schema ?? "");
  if (!schema.startsWith("homeport-update/")) {
    throw new UpdateError(`不认识的更新清单格式 ${JSON.stringify(schema)}`, "BAD_MANIFEST");
  }
  const id = String(m.id ?? "").trim();
  if (!ID_RE.test(id)) throw new UpdateError("更新清单缺少合法 id", "BAD_MANIFEST");
  const version = String(m.version ?? "").trim();
  if (!parseSemver(version)) throw new UpdateError("更新清单缺少合法 version", "BAD_MANIFEST");

  const assetRaw = m.asset;
  if (!assetRaw || typeof assetRaw !== "object") {
    throw new UpdateError("更新清单缺少 asset", "BAD_MANIFEST");
  }
  const a = assetRaw as Record<string, unknown>;
  const url = assertHttps(String(a.url ?? ""));
  const sha256 = String(a.sha256 ?? "").trim();
  if (!HASH_RE.test(sha256)) {
    throw new UpdateError("更新清单缺少合法的 sha256", "BAD_MANIFEST");
  }
  const size = typeof a.size === "number" && Number.isFinite(a.size) && a.size > 0 ? a.size : undefined;
  const signature = typeof a.signature === "string" ? a.signature.trim() : undefined;

  return {
    schema,
    id,
    version,
    channel: typeof m.channel === "string" ? m.channel.slice(0, 32) : undefined,
    minApp: typeof m.minApp === "string" ? m.minApp : undefined,
    releasedAt: typeof m.releasedAt === "string" ? m.releasedAt.slice(0, 32) : undefined,
    notes: Array.isArray(m.notes)
      ? m.notes.map((n) => String(n).slice(0, 200)).slice(0, 8)
      : [],
    asset: { url, sha256: sha256.toLowerCase(), size, signature },
  };
}

/** registry：一个 JSON 里列出多个角色的清单地址。 */
export function parseRegistry(json: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!json || typeof json !== "object") return out;
  const chars = (json as { characters?: unknown }).characters;
  if (!chars || typeof chars !== "object") return out;
  for (const [id, v] of Object.entries(chars as Record<string, unknown>)) {
    if (!ID_RE.test(id)) continue;
    const url = typeof v === "string" ? v : v && typeof v === "object" ? (v as { manifest?: unknown }).manifest : undefined;
    if (typeof url === "string") {
      try {
        out.set(id, assertHttps(url));
      } catch {
        /* 跳过非法条目，不整份 registry 失败 */
      }
    }
  }
  return out;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface FetchLimits {
  timeoutMs: number;
  maxBytes: number;
}

export const DEFAULT_FETCH_LIMITS: FetchLimits = {
  timeoutMs: 15_000,
  maxBytes: 100 * 1024 * 1024,
};

/** 角色包动辄数 MB，下载超时不能和清单请求共用 15 秒。 */
export const DEFAULT_DOWNLOAD_LIMITS: FetchLimits = {
  timeoutMs: 60_000,
  maxBytes: 100 * 1024 * 1024,
};

async function readLimited(res: FetchResponse, maxBytes: number): Promise<Uint8Array> {
  const len = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(len) && len > maxBytes) {
    throw new UpdateError("更新包超过大小限制", "TOO_LARGE");
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new UpdateError("更新包超过大小限制", "TOO_LARGE");
  }
  return buf;
}

export async function fetchJson(
  url: string,
  fetchImpl: FetchLike,
  limits: FetchLimits = DEFAULT_FETCH_LIMITS,
): Promise<unknown> {
  const safe = assertHttps(url);
  let res: FetchResponse;
  try {
    res = await fetchImpl(safe, {
      signal: AbortSignal.timeout(limits.timeoutMs),
      headers: { Accept: "application/json" },
    });
  } catch (e) {
    throw new UpdateError(`连接更新地址失败：${message(e)}`, "NETWORK");
  }
  if (!res.ok) throw new UpdateError(`更新地址返回 ${res.status}`, res.status === 404 ? "HTTP_404" : "HTTP_ERROR");
  const bytes = await readLimited(res, Math.min(limits.maxBytes, 2 * 1024 * 1024));
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new UpdateError("更新地址返回的不是合法 JSON", "BAD_MANIFEST");
  }
}

export async function fetchBytes(
  url: string,
  fetchImpl: FetchLike,
  limits: FetchLimits = DEFAULT_DOWNLOAD_LIMITS,
): Promise<Uint8Array> {
  const safe = assertHttps(url);
  let res: FetchResponse;
  try {
    res = await fetchImpl(safe, { signal: AbortSignal.timeout(limits.timeoutMs) });
  } catch (e) {
    throw new UpdateError(`下载更新包失败：${message(e)}`, "NETWORK");
  }
  if (!res.ok) throw new UpdateError(`下载更新包返回 ${res.status}`, "HTTP_ERROR");
  return readLimited(res, limits.maxBytes);
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 公钥可以是 PEM；签名支持 `ed25519:` 前缀或裸 base64。 */
export function verifySignature(
  bytes: Uint8Array,
  signature: string,
  publicKeys: readonly string[],
): boolean {
  const raw = signature.startsWith("ed25519:") ? signature.slice("ed25519:".length) : signature;
  let sig: Buffer;
  try {
    sig = Buffer.from(raw, "base64");
  } catch {
    return false;
  }
  for (const pem of publicKeys) {
    try {
      if (verify(null, bytes, createPublicKey(pem), sig)) return true;
    } catch {
      /* 换下一把钥匙 */
    }
  }
  return false;
}

export interface CharacterUpdateOptions {
  settings: () => PanelSettings;
  appVersion: string;
  cacheDir: string;
  /** 已安装角色（含 meta）。 */
  installed: () => Promise<CharacterSummary[]>;
  /** 落盘：复用 character-store。targetId 仅内置热更时需要。 */
  install: (bytes: Uint8Array, expectedPackId: string, targetId?: string) => Promise<ImportedCharacter>;
  fetchImpl: FetchLike;
  /** 可选签名公钥（PEM）。没有配置时只校验 sha256。 */
  trustedKeys?: readonly string[];
  notify?: (title: string, body: string) => void;
  /** 安装成功后回调；主进程据此刷新正在使用的角色，避免磁盘已换、画面还是旧资源。 */
  onApplied?: (installed: ImportedCharacter) => void | Promise<void>;
  onChange?: (status: CharacterUpdateStatus) => void;
}

interface PendingUpdate {
  manifest: UpdateManifest;
  entry: CharacterUpdateEntry;
  bytes?: Uint8Array;
}

/**
 * 角色更新服务。
 *
 * 状态只保存在内存里：检查是幂等的，重启后重新检查即可；
 * 真正需要持久化的是"装了什么版本"（在 character-store 的 index.json 里）。
 */
export class CharacterUpdateService {
  private state: CharacterUpdateStatus = {
    enabled: true,
    behavior: "download",
    lastCheckAt: undefined,
    entries: [],
  };
  private pending = new Map<string, PendingUpdate>();
  private checking = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: CharacterUpdateOptions) {
    this.syncSettings();
  }

  private syncSettings(): void {
    const s = this.opts.settings();
    this.state = {
      ...this.state,
      enabled: s.updateCheck,
      behavior: s.updateBehavior,
    };
  }

  status(): CharacterUpdateStatus {
    this.syncSettings();
    return {
      ...this.state,
      entries: this.state.entries.map((e) => ({ ...e, notes: [...e.notes] })),
    };
  }

  start(intervalMs = 6 * 60 * 60 * 1000): void {
    this.stop();
    // 启动时先查一次（延迟 3 秒，别和窗口首帧抢）
    setTimeout(() => void this.check(), 3000);
    this.timer = setInterval(() => void this.check(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private setEntry(entry: CharacterUpdateEntry): void {
    const next = this.state.entries.filter((e) => e.id !== entry.id);
    next.push(entry);
    this.state = { ...this.state, entries: next };
    this.opts.onChange?.(this.status());
  }

  private entryOf(s: CharacterSummary, version: string, notes: string[], sourceUrl: string | undefined): CharacterUpdateEntry {
    return {
      id: s.id,
      name: s.name,
      currentVersion: s.meta.version,
      version,
      phase: "available",
      notes,
      sourceUrl,
    };
  }

  /** 每个角色自己的更新通道：本机覆盖优先，其次包内 `update.url`。 */
  private updateSourceOf(s: CharacterSummary): string | undefined {
    const key = s.meta.packId ?? s.id;
    const override = this.opts.settings().characterUpdateSources?.[key]?.trim();
    return override || s.meta.updateUrl;
  }

  /** 解析某个角色的清单地址；通道可以是单角色清单，也可以是 registry。 */
  private async resolveManifest(
    s: CharacterSummary,
    registryCache: Map<string, Map<string, string> | "manifest">,
    manifestCache: Map<string, UpdateManifest>,
  ): Promise<UpdateManifest | undefined> {
    const packId = s.meta.packId;
    if (!packId) return undefined;

    const source = this.updateSourceOf(s);
    if (!source) return undefined;

    let registry = registryCache.get(source);
    if (!registry) {
      const json = await fetchJson(source, this.opts.fetchImpl);
      const direct = tryManifest(json);
      if (direct) {
        registry = "manifest";
        manifestCache.set(source, direct);
      } else {
        registry = parseRegistry(json);
      }
      registryCache.set(source, registry);
    }

    if (registry === "manifest") {
      const m = manifestCache.get(source);
      return m && m.id === packId ? m : undefined;
    }
    const url = registry.get(packId);
    return url ? this.loadManifest(url, manifestCache) : undefined;
  }

  private async loadManifest(url: string, cache: Map<string, UpdateManifest>): Promise<UpdateManifest> {
    const cached = cache.get(url);
    if (cached) return cached;
    const manifest = parseUpdateManifest(await fetchJson(url, this.opts.fetchImpl));
    cache.set(url, manifest);
    return manifest;
  }

  /** 检查一个角色；没有配置通道或没有新版本时返回 undefined。 */
  private async inspect(
    s: CharacterSummary,
    registryCache: Map<string, Map<string, string> | "manifest">,
    manifestCache: Map<string, UpdateManifest>,
  ): Promise<CharacterUpdateEntry | undefined> {
    const packId = s.meta.packId;
    if (!packId) return undefined;
    try {
      const manifest = await this.resolveManifest(s, registryCache, manifestCache);
      if (!manifest) return undefined;
      if (manifest.id !== packId) {
        throw new UpdateError(`清单 id（${manifest.id}）与角色（${packId}）不一致`, "ID_MISMATCH");
      }
      if (manifest.minApp && compareSemver(this.opts.appVersion, manifest.minApp) < 0) {
        throw new UpdateError(`需要更新应用（≥ ${manifest.minApp}）`, "MIN_APP");
      }
      const current = s.meta.version ?? "0.0.0";
      if (compareSemver(manifest.version, current) <= 0) return undefined;

      const entry = this.entryOf(s, manifest.version, manifest.notes, this.updateSourceOf(s));
      this.pending.set(s.id, { manifest, entry });
      return entry;
    } catch (e) {
      // 单个角色失败不影响其他角色；记在条目上
      return {
        id: s.id,
        name: s.name,
        currentVersion: s.meta.version,
        version: s.meta.version ?? "0.0.0",
        phase: "error",
        notes: [],
        error: message(e),
        sourceUrl: this.updateSourceOf(s),
      };
    }
  }

  async check(force = false): Promise<CharacterUpdateStatus> {
    this.syncSettings();
    // 手动"立即检查"即使关了自动检查也要执行
    if (!force && !this.state.enabled) return this.status();
    if (this.checking) return this.status();
    this.checking = true;
    this.state = { ...this.state, entries: this.state.entries.map((e) => ({ ...e, phase: "checking" })) };
    this.opts.onChange?.(this.status());

    try {
      const installed = await this.opts.installed();
      const registryCache = new Map<string, Map<string, string> | "manifest">();
      const manifestCache = new Map<string, UpdateManifest>();
      const entries: CharacterUpdateEntry[] = [];

      for (const s of installed) {
        const entry = await this.inspect(s, registryCache, manifestCache);
        if (entry) entries.push(entry);
      }

      this.state = { ...this.state, lastCheckAt: Date.now(), entries };
      this.opts.onChange?.(this.status());

      if (entries.some((e) => e.phase === "available")) {
        const first = entries.find((e) => e.phase === "available");
        this.opts.notify?.("发现角色更新", first ? `${first.name} ${first.version} 可用` : "有新的角色版本");
      }

      // 按偏好继续：下载 / 自动应用
      if (this.state.behavior !== "notify") {
        for (const entry of entries) {
          if (entry.phase !== "available") continue;
          await this.download(entry.id).catch(() => undefined);
          if (this.state.behavior === "auto") {
            await this.apply(entry.id).catch(() => undefined);
          }
        }
      }
      return this.status();
    } finally {
      this.checking = false;
      this.opts.onChange?.(this.status());
    }
  }

  /** 只检查一个角色：用于角色卡上的"检查更新"，不触发自动下载。 */
  async checkOne(id: string): Promise<CharacterUpdateStatus> {
    this.syncSettings();
    if (this.checking) return this.status();
    const installed = await this.opts.installed();
    const target = installed.find((s) => s.id === id);
    if (!target) return this.status();
    const others = this.state.entries.filter((e) => e.id !== id);
    if (!target.meta.packId) {
      this.state = {
        ...this.state,
        lastCheckAt: Date.now(),
        entries: [
          ...others,
          {
            id: target.id,
            name: target.name,
            currentVersion: target.meta.version,
            version: target.meta.version ?? "0.0.0",
            phase: "error",
            notes: [],
            error: "这个角色包没有 id/version，无法远程更新；可直接手动导入新版本",
            sourceUrl: this.updateSourceOf(target),
          },
        ],
      };
      this.opts.onChange?.(this.status());
      return this.status();
    }

    this.checking = true;
    this.state = {
      ...this.state,
      entries: this.state.entries.map((e) => (e.id === id ? { ...e, phase: "checking" } : e)),
    };
    this.opts.onChange?.(this.status());
    try {
      const entry = await this.inspect(target, new Map(), new Map());
      const others = this.state.entries.filter((e) => e.id !== id);
      if (entry) {
        this.state = { ...this.state, entries: [...others, entry] };
        if (entry.phase === "available") {
          this.opts.notify?.("发现角色更新", `${entry.name} ${entry.version} 可用`);
        } else if (entry.phase === "error") {
          this.pending.delete(id);
        }
      } else {
        this.pending.delete(id);
        this.state = { ...this.state, entries: others };
      }
      this.state = { ...this.state, lastCheckAt: Date.now() };
      this.opts.onChange?.(this.status());
      return this.status();
    } finally {
      this.checking = false;
      this.opts.onChange?.(this.status());
    }
  }

  private async download(id: string): Promise<void> {
    const pending = this.pending.get(id);
    if (!pending) throw new UpdateError("没有待下载的更新", "NO_PENDING");
    const { manifest, entry } = pending;
    this.setEntry({ ...entry, phase: "downloading" });
    try {
      const bytes = await fetchBytes(manifest.asset.url, this.opts.fetchImpl);
      const hash = sha256Hex(bytes);
      if (hash !== manifest.asset.sha256) {
        throw new UpdateError("更新包校验失败（sha256 不符）", "BAD_HASH");
      }
      if (manifest.asset.signature) {
        if (this.opts.trustedKeys?.length) {
          if (!verifySignature(bytes, manifest.asset.signature, this.opts.trustedKeys)) {
            throw new UpdateError("更新包签名验证失败", "BAD_SIGNATURE");
          }
        }
      } else if (this.opts.trustedKeys?.length) {
        // 配置了受信公钥时必须验签：缺签名等同于不可信，不能因为「没带签名」就放行。
        throw new UpdateError("更新包缺少签名", "NO_SIGNATURE");
      }
      await mkdir(this.opts.cacheDir, { recursive: true });
      await writeFile(this.cacheFile(id, manifest.version), bytes);
      pending.bytes = bytes;
      this.setEntry({ ...entry, phase: "ready" });
    } catch (e) {
      this.setEntry({ ...entry, phase: "error", error: message(e) });
      throw e;
    }
  }

  private cacheFile(id: string, version: string): string {
    return path.join(this.opts.cacheDir, `${id.replace(/[^a-zA-Z0-9._-]/g, "_")}-${version}.petpkg`);
  }

  async apply(id: string): Promise<ImportResult> {
    const pending = this.pending.get(id);
    if (!pending) {
      return { ok: false, code: "NO_PENDING", message: "没有待应用的更新", warnings: [] };
    }
    const { manifest, entry } = pending;
    this.setEntry({ ...entry, phase: "applying" });

    try {
      let bytes = pending.bytes;
      if (!bytes) {
        const file = this.cacheFile(id, manifest.version);
        if (!existsSync(file)) {
          await this.download(id);
          bytes = pending.bytes;
        } else {
          bytes = new Uint8Array(await readFile(file));
        }
      }
      if (!bytes) throw new UpdateError("没有下载好的更新包", "NO_BYTES");
      if (sha256Hex(bytes) !== manifest.asset.sha256) {
        throw new UpdateError("更新包校验失败（sha256 不符）", "BAD_HASH");
      }
      // 缓存文件可能在下载与落盘之间被改动：应用前按配置的公钥再验一次签。
      if (this.opts.trustedKeys?.length) {
        if (!manifest.asset.signature) {
          throw new UpdateError("更新包缺少签名", "NO_SIGNATURE");
        }
        if (!verifySignature(bytes, manifest.asset.signature, this.opts.trustedKeys)) {
          throw new UpdateError("更新包签名验证失败", "BAD_SIGNATURE");
        }
      }

      // 内置角色不能直接改安装目录：走 hot_ 前缀，和现有热更语义一致
      const targetId = id.startsWith("builtin_") ? `hot_${id.slice("builtin_".length)}` : id;
      const installed = await this.opts.install(bytes, manifest.id, targetId);
      try {
        await this.opts.onApplied?.(installed);
      } catch {
        // 刷新界面失败不能把一次已经成功的安装判成失败
      }
      await rm(this.cacheFile(id, manifest.version), { force: true });
      this.pending.delete(id);
      this.state = { ...this.state, entries: this.state.entries.filter((e) => e.id !== id) };
      this.opts.onChange?.(this.status());
      return {
        ok: true,
        code: "UPDATED",
        message: `已更新到 ${manifest.version}`,
        meta: installed.meta,
        warnings: installed.warnings,
        updated: installed.updated,
        previousVersion: installed.previousVersion,
      };
    } catch (e) {
      const result = e instanceof PackError
        ? { ok: false, code: e.code, message: e.message, warnings: [] }
        : {
            ok: false,
            code: e instanceof UpdateError ? e.code : "UPDATE_FAILED",
            message: message(e),
            warnings: [],
          };
      this.setEntry({ ...entry, phase: "error", error: result.message });
      return result;
    }
  }
}

function tryManifest(json: unknown): UpdateManifest | undefined {
  try {
    if (json && typeof json === "object" && "asset" in json) return parseUpdateManifest(json);
  } catch {
    /* 不是单清单就当 registry */
  }
  return undefined;
}
