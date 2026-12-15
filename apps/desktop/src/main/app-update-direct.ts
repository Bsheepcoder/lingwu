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

async function fetchRelease(opts: DirectDownloadOptions): Promise<{ assets: ReleaseAsset[] }> {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": opts.userAgent ?? "Lingwu-Updater",
  };
  // 已知目标版本时必须读取同一 tag；回退 latest 可能静默下载另一个版本。
  const url = opts.version
    ? `https://api.github.com/repos/${opts.repo}/releases/tags/v${opts.version.replace(/^v/, "")}`
    : `https://api.github.com/repos/${opts.repo}/releases/latest`;
  let res: Response;
  try {
    res = await opts.fetchImpl(url, { headers });
  } catch (error) {
    throw error instanceof Error ? error : new Error("获取发布信息失败");
  }
  if (!res.ok) throw new Error(`获取发布信息失败（HTTP ${res.status}）`);
  const json = (await res.json()) as { assets?: unknown };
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

  const dir = path.resolve(opts.dir);
  const dest = path.resolve(dir, asset.name);
  if (path.dirname(dest) !== dir) throw new Error("安装包文件名不合法");
  await mkdir(dir, { recursive: true });
  const tmp = `${dest}.download`;
  const res = await opts.fetchImpl(asset.browser_download_url, {
    headers: { "User-Agent": opts.userAgent ?? "Lingwu-Updater" },
  });
  if (!res.ok) throw new Error(`下载安装包失败（HTTP ${res.status}）`);

  const total = Number(res.headers.get("content-length")) || asset.size || 0;
  let received = 0;
  const hash = createHash("sha256");
  try {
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
      const bytes = new Uint8Array(await res.arrayBuffer());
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
      throw new Error(`下载不完整（${received}/${total} 字节）`);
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
    throw error;
  }
}
