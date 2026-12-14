/**
 * open-vetta 桥接的配对：配对码生成、常量时间比较、userData/bridge.json 原子写。
 * 配对码格式固定为 `lw_` + 32 个 base64url 字符（24 字节随机）。
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const PAIRING_PREFIX = "lw_";
export const PAIRING_RE = /^lw_[A-Za-z0-9_-]{32}$/;
/** 固定端口段：插件按序探测，端口变化不需要重新配对。 */
export const INGEST_PORTS: readonly number[] = [18731, 18732, 18733, 18734, 18735, 18736, 18737, 18738, 18739, 18740];

export function generatePairingCode(): string {
  return `${PAIRING_PREFIX}${randomBytes(24).toString("base64url")}`;
}

export function isPairingCode(value: unknown): value is string {
  return typeof value === "string" && PAIRING_RE.test(value);
}

/** 定长常数时间比较；长度不等时直接 false（不泄露更多信息）。 */
export function pairingCodeMatches(expected: string, candidate: unknown): boolean {
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface BridgeDiscovery {
  schema: "lingwu-ingest/1";
  port: number;
  token: string;
  pid: number;
  appVersion: string;
  updatedAt: number;
}

export async function writeBridgeFile(file: string, data: BridgeDiscovery): Promise<void> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.bridge-${process.pid}-${Date.now()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tmp, file);
  // POSIX 上确保 0600；Windows 依赖用户目录 ACL（chmod 不保证等价语义，忽略失败）。
  await chmod(file, 0o600).catch(() => {});
}

export async function removeBridgeFile(file: string): Promise<void> {
  await unlink(file).catch(() => {});
}
