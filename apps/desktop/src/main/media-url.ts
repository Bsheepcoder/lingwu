/**
 * 媒体 URL 构造 —— 刻意不 import electron。
 *
 * 拆出来的原因：character-store 需要拼 URL，但它也应该能在纯 Node 下被单测。
 * 只要 media-protocol 里出现 `import { protocol } from "electron"`，
 * 任何 require 它的文件都会在测试环境里炸。
 */

export const MEDIA_SCHEME = "pet-media";

export function mediaUrl(absPath: string): string {
  return `${MEDIA_SCHEME}://local/stream?path=${encodeURIComponent(absPath)}&kind=video`;
}
