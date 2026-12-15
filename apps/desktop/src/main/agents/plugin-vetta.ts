/**
 * open-vetta 桥接插件（lingwu-plugin-vetta）的检查与下载。
 *
 * 只负责：拉 latest.json、比较版本、下载 .vettapkg 并校验 size/sha256。
 * 不写 open-vetta 的 ~/.vetta/plugins 目录——安装由用户在 Vetta Desktop 的
 * 插件设置里选择本地 .vettapkg 完成（走宿主权限确认）。
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { OpenVettaPluginStatus } from "../../shared/ipc";
import { compareSemver, type FetchLike } from "../remote-update";

export const VETTA_PLUGIN_REPO = "Bsheepcoder/lingwu-plugin-vetta";
export const VETTA_PLUGIN_ID = "lingwu-plugin-vetta";
/** 首选 Release 最新的 latest.json 资产；失败时回退 raw main。 */
export const VETTA_PLUGIN_MANIFEST_URL = `https://github.com/${VETTA_PLUGIN_REPO}/releases/latest/download/latest.json`;
export const VETTA_PLUGIN_MANIFEST_FALLBACK = `https://raw.githubusercontent.com/${VETTA_PLUGIN_REPO}/main/latest.json`;

const RELEASE_SCHEMA = "lingwu-plugin-release/1";
const DOWNLOAD_SCHEMA = "lingwu-plugin-download/1";
const DOWNLOAD_META_FILE = ".download.json";
const SHA256_RE = /^[0-9a-f]{64}$/i;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const PACKAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.vettapkg$/;

export interface PluginReleaseAsset {
  name: string;
  url: string;
  size?: number;
  sha256: string;
}

export interface PluginReleaseManifest {
  schema: string;
  id: string;
  version: string;
  pluginApiVersion?: string;
  minHostVersion?: string;
  releasedAt?: string;
  notes?: string[];
  asset: PluginReleaseAsset;
}

export interface AdapterHandshake {
  connected: boolean;
  installedVersion?: string;
  boundPort?: number;
  hostVersion?: string;
}

export interface PluginVettaServiceOptions {
  fetchImpl: FetchLike;
  downloadDir: string;
  manifestUrl?: string;
  now?: () => number;
  timeoutMs?: number;
}

export function parsePluginRelease(raw: unknown): PluginReleaseManifest {
  if (!raw || typeof raw !== "object") throw new Error("插件发布清单不是对象");
  const o = raw as Record<string, unknown>;
  if (o.schema !== RELEASE_SCHEMA) throw new Error(`插件发布清单 schema 不匹配（${String(o.schema)}）`);
  if (o.id !== VETTA_PLUGIN_ID) throw new Error(`插件发布清单 id 不匹配（${String(o.id)}）`);
  const version = typeof o.version === "string" ? o.version.trim() : "";
  if (!VERSION_RE.test(version)) throw new Error("插件发布清单缺少合法 version");
  const assetRaw = o.asset;
  if (!assetRaw || typeof assetRaw !== "object") throw new Error("插件发布清单缺少 asset");
  const a = assetRaw as Record<string, unknown>;
  const name = typeof a.name === "string" ? a.name.trim() : "";
  const url = typeof a.url === "string" ? a.url.trim() : "";
  const sha256 = typeof a.sha256 === "string" ? a.sha256.trim() : "";
  if (!name || !PACKAGE_NAME_RE.test(name)) throw new Error("插件安装包名必须是合法的 .vettapkg");
  if (!/^https:\/\//i.test(url)) throw new Error("插件安装包地址必须是 HTTPS");
  if (!SHA256_RE.test(sha256)) throw new Error("插件安装包缺少合法 sha256");
  const size = typeof a.size === "number" && Number.isFinite(a.size) && a.size > 0 ? a.size : undefined;
  const notes = Array.isArray(o.notes) ? o.notes.filter((x): x is string => typeof x === "string").slice(0, 8) : [];
  return {
    schema: RELEASE_SCHEMA,
    id: VETTA_PLUGIN_ID,
    version,
    ...(typeof o.pluginApiVersion === "string" ? { pluginApiVersion: o.pluginApiVersion } : {}),
    ...(typeof o.minHostVersion === "string" ? { minHostVersion: o.minHostVersion } : {}),
    ...(typeof o.releasedAt === "string" ? { releasedAt: o.releasedAt } : {}),
    ...(notes.length ? { notes } : {}),
    asset: { name, url, ...(size !== undefined ? { size } : {}), sha256 },
  };
}

export class PluginVettaService {
  private readonly fetchImpl: FetchLike;
  private readonly downloadDir: string;
  private readonly manifestUrl: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private latest: PluginReleaseManifest | undefined;
  private checkedAt: number | undefined;
  private error: string | undefined;
  private downloading = false;
  private downloadedPath: string | undefined;

  constructor(opts: PluginVettaServiceOptions) {
    this.fetchImpl = opts.fetchImpl;
    this.downloadDir = opts.downloadDir;
    this.manifestUrl = opts.manifestUrl ?? VETTA_PLUGIN_MANIFEST_URL;
    this.now = opts.now ?? (() => Date.now());
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.restoreDownload();
  }

  private metaPath(): string {
    return path.join(this.downloadDir, DOWNLOAD_META_FILE);
  }

  private destinationFor(manifest: PluginReleaseManifest): string {
    const root = path.resolve(this.downloadDir);
    const dest = path.resolve(root, manifest.version, manifest.asset.name);
    if (path.dirname(dest) !== path.join(root, manifest.version)) {
      throw new Error("插件安装包落盘路径不合法");
    }
    return dest;
  }

  /** 从上次成功下载的元数据恢复安装包；损坏或文件丢失时静默忽略。 */
  private restoreDownload(): void {
    try {
      const raw = JSON.parse(readFileSync(this.metaPath(), "utf8")) as unknown;
      if (!raw || typeof raw !== "object") return;
      const record = raw as { schema?: unknown; manifest?: unknown };
      if (record.schema !== DOWNLOAD_SCHEMA) return;
      const manifest = parsePluginRelease(record.manifest);
      const dest = this.destinationFor(manifest);
      const stat = statSync(dest);
      if (!stat.isFile()) return;
      if (manifest.asset.size !== undefined && stat.size !== manifest.asset.size) return;
      const hash = createHash("sha256").update(readFileSync(dest)).digest("hex");
      if (hash !== manifest.asset.sha256.toLowerCase()) return;
      this.latest = manifest;
      this.downloadedPath = dest;
    } catch {
      /* 首次运行、元数据损坏或安装包已被清理：都按没有下载过处理。 */
    }
  }

  private async persistDownload(manifest: PluginReleaseManifest): Promise<void> {
    const meta = this.metaPath();
    const tmp = `${meta}.${process.pid}-${Date.now()}.tmp`;
    try {
      await writeFile(
        tmp,
        `${JSON.stringify({ schema: DOWNLOAD_SCHEMA, manifest }, null, 2)}\n`,
        "utf8",
      );
      await rename(tmp, meta);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  private async removeDownloadedDir(file: string | undefined): Promise<void> {
    if (!file) return;
    const root = path.resolve(this.downloadDir);
    const dir = path.dirname(path.resolve(file));
    if (dir === root || !dir.startsWith(`${root}${path.sep}`)) return;
    await rm(dir, { recursive: true, force: true });
  }

  status(adapter: AdapterHandshake): OpenVettaPluginStatus {
    const installedVersion = adapter.connected ? adapter.installedVersion : undefined;
    const latestVersion = this.latest?.version;
    const updateAvailable = Boolean(
      installedVersion && latestVersion && compareSemver(latestVersion, installedVersion) > 0,
    );
    return {
      repo: VETTA_PLUGIN_REPO,
      connected: adapter.connected,
      ...(adapter.hostVersion ? { hostVersion: adapter.hostVersion } : {}),
      ...(adapter.boundPort !== undefined ? { boundPort: adapter.boundPort } : {}),
      ...(installedVersion ? { installedVersion } : {}),
      ...(latestVersion ? { latestVersion } : {}),
      updateAvailable,
      ...(this.downloading ? { downloading: true } : {}),
      ...(this.downloadedPath ? { downloadedPath: this.downloadedPath } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.checkedAt !== undefined ? { checkedAt: this.checkedAt } : {}),
      ...(this.latest?.notes ? { notes: this.latest.notes } : {}),
    };
  }

  /** 当前已下载的路径（用于打开文件夹）；没有时给下载根目录。 */
  folder(): string {
    return this.downloadedPath ? path.dirname(this.downloadedPath) : this.downloadDir;
  }

  async check(): Promise<void> {
    const urls = [this.manifestUrl, VETTA_PLUGIN_MANIFEST_FALLBACK].filter(
      (u, i, arr) => arr.indexOf(u) === i,
    );
    let lastError: unknown;
    for (const url of urls) {
      try {
        const res = await this.fetchImpl(url, {
          method: "GET",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = JSON.parse(await res.text()) as unknown;
        this.latest = parsePluginRelease(parsed);
        this.error = undefined;
        this.checkedAt = this.now();
        return;
      } catch (e) {
        lastError = e;
      }
    }
    this.error = `检查插件更新失败：${lastError instanceof Error ? lastError.message : String(lastError)}`;
    this.checkedAt = this.now();
  }

  async download(): Promise<void> {
    if (this.downloading) return;
    if (!this.latest) await this.check();
    const manifest = this.latest;
    if (!manifest) {
      if (!this.error) this.error = "还没有可下载的插件版本";
      return;
    }
    this.downloading = true;
    const previous = this.downloadedPath;
    try {
      const res = await this.fetchImpl(manifest.asset.url, {
        method: "GET",
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (manifest.asset.size !== undefined && bytes.byteLength !== manifest.asset.size) {
        throw new Error(`安装包大小不符（${bytes.byteLength}/${manifest.asset.size}）`);
      }
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (hash !== manifest.asset.sha256.toLowerCase()) {
        throw new Error("安装包 sha256 校验失败");
      }
      const dest = this.destinationFor(manifest);
      const dir = path.dirname(dest);
      await mkdir(dir, { recursive: true });
      const tmp = `${dest}.download`;
      await writeFile(tmp, bytes);
      await rename(tmp, dest);
      await this.persistDownload(manifest);
      this.downloadedPath = dest;
      this.latest = manifest;
      this.error = undefined;
      if (previous && path.resolve(previous) !== dest) {
        await this.removeDownloadedDir(previous).catch(() => {});
      }
    } catch (e) {
      this.error = `下载插件失败：${e instanceof Error ? e.message : String(e)}`;
    } finally {
      this.downloading = false;
    }
  }

  /** 移除当前已下载的安装包与恢复元数据；下次连接会重新按需下载。 */
  async removeDownload(): Promise<void> {
    const file = this.downloadedPath;
    await rm(this.metaPath(), { force: true });
    await this.removeDownloadedDir(file);
    this.downloadedPath = undefined;
    this.error = undefined;
  }
}
