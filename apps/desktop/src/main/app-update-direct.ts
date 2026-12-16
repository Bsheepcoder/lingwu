/**
 * 不能自动安装的平台（macOS 未签名）直接下载 GitHub Release 安装包。
 *
 * 走 GitHub API 找当前架构的 dmg（没有则 zip），流式写入用户的“下载”目录；
 * 先写 .download 临时文件，完整写完再改名，失败不留半截文件。
 */

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
  digest?: string;
}

export interface DirectDownloadOptions {
  repo: string;
  version?: string;
  platform: NodeJS.Platform;
  arch: string;
  dir: string;
  fetchImpl: typeof fetch;
  onProgress?: (percent: number) => void;
  userAgent?: string;
  /** 最多尝试次数（含首次），仅网络错误、超时、408、429、5xx 会重试。 */
  attempts?: number;
  retryBaseMs?: number;
  releaseTimeoutMs?: number;
  downloadTimeoutMs?: number;
  /** 测试注入：覆盖重试等待。 */
  sleep?: (ms: number) => Promise<void>;
  /**
   * 只有旧 Release 没有摘要时才显式允许跳过校验。
   * 发布侧（签名/公证就绪）应始终要求 GitHub asset 的 sha256 digest。
   */
  allowMissingDigest?: boolean;
}

export function pickReleaseAsset(
  assets: readonly ReleaseAsset[],
  platform: NodeJS.Platform,
  arch: string,
): ReleaseAsset | undefined {
  const lower = assets.map((a) => ({ asset: a, name: a.name.toLowerCase() }));
  const pick = (test: (name: string) => boolean): ReleaseAsset | undefined =>
    lower.find((entry) => test(entry.name))?.asset;
  if (platform === "darwin") {
    return (
      pick((n) => n.includes(`mac-${arch}.dmg`)) ??
      pick((n) => n.includes(`mac-${arch}.zip`))
    );
  }
  if (platform === "win32") {
    return pick((n) => n.includes(`win-${arch}.exe`));
  }
  return undefined;
}

function expectedSha256(digest: string | undefined): string | undefined {
  if (!digest) return undefined;
  const match = digest.trim().match(/^sha256:([0-9a-f]{64})$/i);
  if (!match?.[1]) throw new Error("安装包摘要格式不合法");
  return match[1].toLowerCase();
}

class RetryableDownloadError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

const LOCAL_FS_CODES = new Set([
  "EACCES",
  "EBUSY",
  "EDQUOT",
  "EEXIST",
  "EIO",
  "EISDIR",
  "EMFILE",
  "ENFILE",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "ENOTEMPTY",
  "EPERM",
  "EROFS",
]);

function isLocalFilesystemError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code && LOCAL_FS_CODES.has(code)) return true;
  return error instanceof AggregateError && error.errors.some(isLocalFilesystemError);
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), 30_000);
  return undefined;
}

async function withRetries<T>(opts: DirectDownloadOptions, run: () => Promise<T>): Promise<T> {
  const attempts = Math.max(1, Math.floor(opts.attempts ?? 3));
  const baseMs = Math.max(0, opts.retryBaseMs ?? 500);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof RetryableDownloadError) || attempt >= attempts) throw error;
      const delay =
        error.retryAfterMs !== undefined
          ? error.retryAfterMs
          : Math.min(baseMs * 2 ** (attempt - 1), 30_000);
      if (delay > 0) await (opts.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(delay);
    }
  }
}

async function fetchRelease(opts: DirectDownloadOptions): Promise<{ assets: ReleaseAsset[] }> {
  return withRetries(opts, async () => {
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": opts.userAgent ?? "Lumi-Updater",
    };
    // 已知目标版本时必须读取同一 tag；回退 latest 可能静默下载另一个版本。
    const url = opts.version
      ? `https://api.github.com/repos/${opts.repo}/releases/tags/v${opts.version.replace(/^v/, "")}`
      : `https://api.github.com/repos/${opts.repo}/releases/latest`;
    let res: Response;
    try {
      res = await opts.fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(opts.releaseTimeoutMs ?? 15_000),
      });
    } catch (error) {
      throw new RetryableDownloadError(error instanceof Error ? error.message : "获取发布信息失败");
    }
    if (!res.ok) {
      const text = `获取发布信息失败（HTTP ${res.status}）`;
      if (retryableStatus(res.status)) throw new RetryableDownloadError(text, retryAfterMs(res));
      throw new Error(text);
    }
    let json: { assets?: unknown };
    try {
      json = (await res.json()) as { assets?: unknown };
    } catch (error) {
      throw new RetryableDownloadError(
        `读取发布信息失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const assets = Array.isArray(json.assets)
      ? json.assets
          .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === "object")
          .map((a) => ({
            name: String(a.name ?? ""),
            browser_download_url: String(a.browser_download_url ?? ""),
            ...(typeof a.size === "number" ? { size: a.size } : {}),
            ...(typeof a.digest === "string" && a.digest.trim() ? { digest: a.digest.trim() } : {}),
          }))
          .filter((a) => a.name && a.browser_download_url)
      : [];
    if (assets.length === 0) throw new Error("发布里没有可下载的安装包");
    return { assets };
  });
}

export async function downloadDirectUpdate(opts: DirectDownloadOptions): Promise<string> {
  const { assets } = await fetchRelease(opts);
  const asset = pickReleaseAsset(assets, opts.platform, opts.arch);
  if (!asset) throw new Error(`没有找到适合当前平台（${opts.platform}-${opts.arch}）的安装包`);
  if (!/^https:\/\//i.test(asset.browser_download_url)) throw new Error("安装包下载地址不是 HTTPS");
  if (
    !asset.name ||
    asset.name === "." ||
    asset.name === ".." ||
    asset.name !== path.basename(asset.name) ||
    /[\\/]/.test(asset.name)
  ) {
    throw new Error("安装包文件名不合法");
  }
  const expected = expectedSha256(asset.digest);
  if (!expected && opts.allowMissingDigest !== true) {
    throw new Error("安装包缺少 sha256 摘要，已拒绝下载");
  }

  const dir = path.resolve(opts.dir);
  const dest = path.resolve(dir, asset.name);
  if (path.dirname(dest) !== dir) throw new Error("安装包文件名不合法");
  await mkdir(dir, { recursive: true });
  const tmp = `${dest}.download`;
  return withRetries(opts, async () => {
    let res: Response;
    try {
      res = await opts.fetchImpl(asset.browser_download_url, {
        headers: { "User-Agent": opts.userAgent ?? "Lumi-Updater" },
        signal: AbortSignal.timeout(opts.downloadTimeoutMs ?? 10 * 60_000),
      });
    } catch (error) {
      throw new RetryableDownloadError(
        `下载安装包失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!res.ok) {
      const text = `下载安装包失败（HTTP ${res.status}）`;
      if (retryableStatus(res.status)) throw new RetryableDownloadError(text, retryAfterMs(res));
      throw new Error(text);
    }

    const total = Number(res.headers.get("content-length")) || asset.size || 0;
    let received = 0;
    const hash = createHash("sha256");
    try {
      try {
        opts.onProgress?.(0);
      } catch {
        /* 进度回调异常不能影响下载 */
      }
      if (res.body && typeof res.body.getReader === "function") {
        const meter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            received += chunk.byteLength;
            hash.update(chunk);
            if (total > 0) {
              try {
                opts.onProgress?.((received / total) * 100);
              } catch {
                /* 进度回调异常不能中断已开始的下载 */
              }
            }
            callback(null, chunk);
          },
        });
        await pipeline(
          Readable.from(res.body as unknown as AsyncIterable<Uint8Array>),
          meter,
          createWriteStream(tmp),
        );
      } else {
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(await res.arrayBuffer());
        } catch (error) {
          throw new RetryableDownloadError(
            `读取安装包失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        received = bytes.byteLength;
        hash.update(bytes);
        await pipeline(Readable.from([Buffer.from(bytes)]), createWriteStream(tmp));
        if (total > 0) {
          try {
            opts.onProgress?.(100);
          } catch {
            /* 进度回调异常不能中断已完成的下载 */
          }
        }
      }
      if (total > 0 && received !== total) {
        throw new RetryableDownloadError(`下载不完整（${received}/${total} 字节）`);
      }
      if (expected && hash.digest("hex") !== expected) {
        throw new Error("安装包 sha256 校验失败");
      }
      await rename(tmp, dest);
      try {
        opts.onProgress?.(100);
      } catch {
        /* 进度回调异常不能把已落盘的安装包判成失败 */
      }
      return dest;
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      if (error instanceof RetryableDownloadError) throw error;
      if (error instanceof Error && error.message.includes("sha256 校验失败")) throw error;
      if (isLocalFilesystemError(error)) {
        throw new Error(
          `保存安装包失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      throw new RetryableDownloadError(
        `下载安装包失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
}
