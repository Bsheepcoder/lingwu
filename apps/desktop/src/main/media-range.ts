/**
 * `pet-media://` 的两条纯逻辑：Range 解析与路径白名单。
 *
 * 单独拆出来不是为了好看，而是因为 `media-protocol.ts` 顶层 import 了 electron，
 * 在普通 Node 单测里根本加载不了——而这两条恰好是"能不能读到白名单外文件"的闸门，
 * 最需要边界用例。这里不 import electron，主进程模块只做接线。
 */

import path from "node:path";

export interface ByteRange {
  start: number;
  end: number;
}

/**
 * 解析单段 `Range` 头。不认识、越界、反向都返回 undefined（调用方回 416）。
 * 只支持单段：媒体播放器不会发多段，多段解析错的代价比不支持更高。
 */
export function parseByteRange(header: string, size: number): ByteRange | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return undefined;
  const [, rawStart, rawEnd] = m;

  if (rawStart === "" && rawEnd === "") return undefined;

  if (rawStart === "") {
    // bytes=-N：最后 N 字节
    const n = Number(rawEnd);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return { start: Math.max(0, size - n), end: size - 1 };
  }

  const start = Number(rawStart);
  const end = rawEnd === "" ? size - 1 : Number(rawEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return undefined;
  }
  return { start, end: Math.min(end, size - 1) };
}

/**
 * 判断 target 是否在 root 之内。
 *
 * 用 `relative` + `isAbsolute`，而不是 `startsWith`：后者会把 `/a/bc`
 * 误判成在 `/a/b` 之内。root 自身算"之内"（随后 stat 会拒绝目录）。
 */
export function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isPathAllowed(roots: Iterable<string>, target: string): boolean {
  for (const root of roots) {
    if (isPathInside(root, target)) return true;
  }
  return false;
}
