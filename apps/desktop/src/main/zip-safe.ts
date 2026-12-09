/**
 * 带上限的 zip 读取。
 *
 * `fflate.unzipSync` 会先把条目解出来，再让调用方检查大小——zip 炸弹在
 * 检查之前就已经占满内存。这里先用 central directory 的 `originalSize`
 * 做一次“只读元数据、不解压”的预检，确认没超限后再真正解压。
 */

import { unzipSync, type UnzipFileInfo } from "fflate";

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
): Record<string, Uint8Array> {
  let entries = 0;
  let total = 0;

  try {
    unzipSync(bytes, {
      filter: (file: UnzipFileInfo): boolean => {
        // 目录条目不算文件；返回 false 表示“只读元数据，不要解压”
        if (file.name.endsWith("/")) return false;

        entries += 1;
        if (entries > limits.maxEntries) {
          throw new ZipLimitError(`包内条目过多（${entries} > ${limits.maxEntries}）`);
        }
        if (file.originalSize > limits.maxFileBytes) {
          throw new ZipLimitError(`单个文件过大：${file.name}`);
        }
        total += file.originalSize;
        if (total > limits.maxTotalBytes) {
          throw new ZipLimitError("包解压后过大（> 200MB）");
        }
        return false;
      },
    });
  } catch (e) {
    if (e instanceof ZipLimitError) throw e;
    throw new ZipLimitError("不是有效的 zip 文件");
  }

  if (
    total > 20 * 1024 * 1024 &&
    bytes.byteLength > 0 &&
    total / bytes.byteLength > limits.maxRatio
  ) {
    throw new ZipLimitError("压缩比异常，疑似 zip 炸弹");
  }

  try {
    return unzipSync(bytes);
  } catch {
    throw new ZipLimitError("不是有效的 zip 文件");
  }
}
