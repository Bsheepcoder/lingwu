/**
 * 带上限的 zip 读取。
 *
 * `fflate.unzipSync` 会先把条目解出来，再让调用方检查大小——zip 炸弹在
 * 检查之前就已经占满内存。这里先用 central directory 的 `originalSize`
 * 做一次“只读元数据、不解压”的预检，确认没超限后再真正解压。
 */

import { unzip, type UnzipFileInfo } from "fflate";

export interface ZipLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  /** 解压后 / 压缩后 的比值上限；只对大于 20MB 的包生效。 */
  maxRatio: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 2000,
  maxTotalBytes: 200 * 1024 * 1024,
  maxFileBytes: 50 * 1024 * 1024,
  maxRatio: 200,
};

export class ZipLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipLimitError";
  }
}

/**
 * 先预检，再解压。抛出的错误文案已经是给用户看的。
 */
export function readZipSafely(
  bytes: Uint8Array,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): Promise<Record<string, Uint8Array>> {
  return unzipAsyncSafely(bytes, limits);
}

/**
 * 异步解压：fflate 在 Node 下走 worker 线程，主进程事件循环不会被大包解码卡住。
 *
 * 仍用 `filter` 先做一轮只读元数据的预检（不解压正文），超限直接终止。
 */
function unzipAsyncSafely(
  bytes: Uint8Array,
  limits: ZipLimits,
): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    let entries = 0;
    let total = 0;
    let rejected: ZipLimitError | undefined;
    const filter = (file: UnzipFileInfo): boolean => {
      // 目录条目不需要：让 fflate 跳过，不解压任何字节
      if (file.name.endsWith("/")) return false;
      entries += 1;
      if (entries > limits.maxEntries) {
        rejected = new ZipLimitError(`条目过多（${entries} > ${limits.maxEntries}）`);
        return false;
      }
      if (file.originalSize > limits.maxFileBytes) {
        rejected = new ZipLimitError(`单个文件过大：${file.name}`);
        return false;
      }
      total += file.originalSize;
      if (total > limits.maxTotalBytes) {
        rejected = new ZipLimitError("解压后总大小超过上限（200MB）");
        return false;
      }
      return true;
    };
    try {
      unzip(bytes, { filter }, (error, files) => {
        if (rejected) {
          reject(rejected);
          return;
        }
        if (error) {
          reject(new ZipLimitError("不是有效的 zip 文件"));
          return;
        }
        if (
          total > 20 * 1024 * 1024 &&
          bytes.byteLength > 0 &&
          total / bytes.byteLength > limits.maxRatio
        ) {
          reject(new ZipLimitError("压缩比异常，疑似 zip 炸弹"));
          return;
        }
        resolve(files as Record<string, Uint8Array>);
      });
    } catch {
      reject(new ZipLimitError("不是有效的 zip 文件"));
    }
  });
}
