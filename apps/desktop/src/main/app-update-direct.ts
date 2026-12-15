/**
 * 不能自动安装的平台（macOS 未签名）直接下载 GitHub Release 安装包。
 *
 * 走 GitHub API 找当前架构的 dmg（没有则 zip），流式写入用户的“下载”目录；
 * 先写 .download 临时文件，完整写完再改名，失败不留半截文件。
 */

import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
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
      pick((n) => n.includes(`mac-${arch}.zip`)) ??
      pick((n) => n.includes("mac") && n.endsWith(".dmg"))
    );
  }
  if (platform === "win32") {
    return pick((n) => n.includes(`win-${arch}.exe`)) ?? pick((n) => n.includes("win") && n.endsWith(".exe"));
  }
  return undefined;
}

async function fetchRelease(opts: DirectDownloadOptions): Promise<{ assets: ReleaseAsset[] }> {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": opts.userAgent ?? "Lingwu-Updater",
  };
  const urls = [
    ...(opts.version
      ? [`https://api.github.com/repos/${opts.repo}/releases/tags/v${opts.version.replace(/^v/, "")}`]
      : []),
    `https://api.github.com/repos/${opts.repo}/releases/latest`,
  ];
  let lastError: unknown;
  for (const url of urls) {
    try {
      const res = await opts.fetchImpl(url, { headers });
      if (!res.ok) {
        lastError = new Error(`获取发布信息失败（HTTP ${res.status}）`);
        continue;
      }
      const json = (await res.json()) as { assets?: unknown };
      const assets = Array.isArray(json.assets)
        ? json.assets
            .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === "object")
            .map((a) => ({
              name: String(a.name ?? ""),
              browser_download_url: String(a.browser_download_url ?? ""),
              ...(typeof a.size === "number" ? { size: a.size } : {}),
            }))
            .filter((a) => a.name && a.browser_download_url)
        : [];
      if (assets.length > 0) return { assets };
      lastError = new Error("发布里没有可下载的安装包");
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("获取发布信息失败");
}

export async function downloadDirectUpdate(opts: DirectDownloadOptions): Promise<string> {
  const { assets } = await fetchRelease(opts);
  const asset = pickReleaseAsset(assets, opts.platform, opts.arch);
  if (!asset) throw new Error(`没有找到适合当前平台（${opts.platform}-${opts.arch}）的安装包`);
  if (!/^https:\/\//i.test(asset.browser_download_url)) throw new Error("安装包下载地址不是 HTTPS");

  await mkdir(opts.dir, { recursive: true });
  const dest = path.join(opts.dir, asset.name);
  const tmp = `${dest}.download`;
  const res = await opts.fetchImpl(asset.browser_download_url, {
    headers: { "User-Agent": opts.userAgent ?? "Lingwu-Updater" },
  });
  if (!res.ok) throw new Error(`下载安装包失败（HTTP ${res.status}）`);

  const total = Number(res.headers.get("content-length")) || asset.size || 0;
  let received = 0;
  try {
    if (res.body && typeof res.body.getReader === "function") {
      const out = createWriteStream(tmp);
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            received += value.byteLength;
            if (!out.write(value)) {
              await new Promise<void>((resolve) => out.once("drain", () => resolve()));
            }
            if (total > 0) opts.onProgress?.((received / total) * 100);
          }
        }
      } finally {
        reader.releaseLock?.();
        await new Promise<void>((resolve, reject) => {
          out.end((error?: Error | null) => (error ? reject(error) : resolve()));
        });
      }
    } else {
      const bytes = new Uint8Array(await res.arrayBuffer());
      received = bytes.byteLength;
      const out = createWriteStream(tmp);
      await new Promise<void>((resolve, reject) => {
        out.once("error", reject);
        out.end(Buffer.from(bytes), () => resolve());
      });
      if (total > 0) opts.onProgress?.(100);
    }
    if (total > 0 && received !== total) {
      throw new Error(`下载不完整（${received}/${total} 字节）`);
    }
    await rename(tmp, dest);
    opts.onProgress?.(100);
    return dest;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}
