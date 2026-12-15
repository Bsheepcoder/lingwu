/**
 * 自定义媒体协议：pet-media://local/stream?path=<abs>&kind=video
 *
 * 为什么不用 file://
 *  - 打包后路径与 CSP 都别扭；
 *  - Range 行为依赖 Chromium 内部策略，循环播放偶发不 seek。
 * 为什么不用 base64/IPC 全量读
 *  - 一段 8 秒 alpha WebM 就几 MB，多宠物直接翻倍。
 *
 * 必须在 app.ready 之前调用 registerMediaScheme()。
 */

import { app, protocol } from "electron";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { MEDIA_SCHEME } from "./media-url";
import { isPathAllowed, parseByteRange } from "./media-range";

export { MEDIA_SCHEME, mediaUrl } from "./media-url";

const MIME: Record<string, string> = {
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/** 允许被读取的根目录白名单。空集合 = 什么都不给读。 */
const allowedRoots = new Set<string>();

export function allowMediaRoot(dir: string): void {
  allowedRoots.add(path.resolve(dir));
}

/** 必须在 app.ready 之前调用。 */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ]);
}

/** 在 app.ready 之后调用。 */
export function handleMediaProtocol(): void {
  protocol.handle(MEDIA_SCHEME, async (request) => {
    const url = new URL(request.url);
    const raw = url.searchParams.get("path");
    if (!raw) return new Response("missing path", { status: 400 });

    const target = path.resolve(raw);
    if (!isPathAllowed(allowedRoots, target)) return new Response("forbidden", { status: 403 });

    let info;
    try {
      info = await stat(target);
    } catch {
      return new Response("not found", { status: 404 });
    }
    if (!info.isFile()) return new Response("not a file", { status: 404 });

    const type = MIME[path.extname(target).toLowerCase()] ?? "application/octet-stream";
    const range = request.headers.get("Range");

    if (!range) {
      const stream = createReadStream(target);
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        status: 200,
        headers: {
          "Content-Type": type,
          "Content-Length": String(info.size),
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-cache",
        },
      });
    }

    const parsed = parseByteRange(range, info.size);
    if (!parsed) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${info.size}` },
      });
    }

    const { start, end } = parsed;
    const stream = createReadStream(target, { start, end });
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 206,
      headers: {
        "Content-Type": type,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${info.size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
      },
    });
  });
}

export function defaultCharacterRoot(): string {
  return path.join(app.getPath("userData"), "characters");
}
