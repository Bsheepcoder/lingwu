/**
 * 内置系统事实：时间、空闲、刚回到桌面。
 *
 * 三条纪律：
 *  - 只读。这里不采集窗口标题、内容、键鼠事件或截图；
 *  - 每份事实都有 `observedAt` 与 `expiresAt`，过期就不再出现在 `refs()` 里；
 *  - `revision` 随事实值变化，晚到的方案会因身份不匹配被裁决层丢弃。
 *
 * 这个模块不 import electron：`idleSeconds` 由调用方注入，纯逻辑可直接单测。
 */

import type { FactRef } from "@desktop-pet/core";

export type SystemFactKind = "time" | "idle" | "returned";

export interface SystemFact {
  id: string;
  kind: SystemFactKind;
  revision: string;
  observedAt: number;
  expiresAt: number;
  /** 给模型看的一句话；只描述系统状态，不含窗口内容与用户输入。 */
  summary: string;
}

export interface SystemFactsOptions {
  now?: () => number;
  /** 系统空闲秒数；缺省视为一直活跃（0）。 */
  idleSeconds?: () => number;
  /** 空闲多少秒算“离开”。 */
  idleThresholdSeconds?: number;
  /** “刚回来”事实的有效期。 */
  returnedTtlMs?: number;
  idleTtlMs?: number;
}

const TIME_BUCKET_MS = 5 * 60_000;
const DEFAULT_IDLE_THRESHOLD_SECONDS = 5 * 60;
const DEFAULT_RETURNED_TTL_MS = 2 * 60_000;
const RETURN_MERGE_MS = 5_000;
const DEFAULT_IDLE_TTL_MS = 60_000;

const PERIODS: readonly { untilHour: number; label: string }[] = [
  { untilHour: 6, label: "深夜" },
  { untilHour: 9, label: "早晨" },
  { untilHour: 12, label: "上午" },
  { untilHour: 14, label: "中午" },
  { untilHour: 18, label: "下午" },
  { untilHour: 23, label: "晚上" },
  { untilHour: 24, label: "深夜" },
];

export class SystemFacts {
  private readonly now: () => number;
  private readonly idleSeconds: () => number;
  private readonly idleThresholdSeconds: number;
  private readonly returnedTtlMs: number;
  private readonly idleTtlMs: number;
  private returnedAt: number | undefined;

  constructor(options: SystemFactsOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.idleSeconds = options.idleSeconds ?? (() => 0);
    this.idleThresholdSeconds = Math.max(1, options.idleThresholdSeconds ?? DEFAULT_IDLE_THRESHOLD_SECONDS);
    this.returnedTtlMs = Math.max(1, options.returnedTtlMs ?? DEFAULT_RETURNED_TTL_MS);
    this.idleTtlMs = Math.max(1, options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS);
  }

  /** 锁屏解除 / 休眠恢复时调用；“刚回来”只在短期有效。 */
  markReturned(at = this.now()): boolean {
    if (this.returnedAt !== undefined && at >= this.returnedAt &&
        at - this.returnedAt < Math.min(RETURN_MERGE_MS, this.returnedTtlMs)) return false;
    this.returnedAt = at;
    return true;
  }

  /** 当前仍然有效的事实，按 id 排序，方便身份比较稳定。 */
  snapshot(): SystemFact[] {
    const now = this.now();
    const facts: SystemFact[] = [timeFact(now)];
    const idle = this.idleFact(now);
    if (idle) facts.push(idle);
    if (this.returnedAt !== undefined && this.returnedAt + this.returnedTtlMs > now) {
      facts.push({
        id: "system.returned",
        kind: "returned",
        revision: `returned-${this.returnedAt}`,
        observedAt: this.returnedAt,
        expiresAt: this.returnedAt + this.returnedTtlMs,
        summary: "你刚回到桌面",
      });
    }
    return facts.filter((fact) => fact.expiresAt > now).sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 裁决只需要身份与有效期，不把摘要带进决策层。 */
  refs(): FactRef[] {
    return this.snapshot().map(({ id, revision, expiresAt }) => ({ id, revision, expiresAt }));
  }

  private idleFact(now: number): SystemFact | undefined {
    const seconds = Math.max(0, Math.floor(this.idleSeconds()));
    if (seconds < this.idleThresholdSeconds) return undefined;
    const minutes = Math.floor(seconds / 60);
    return {
      id: "system.idle",
      kind: "idle",
      revision: `idle-${minutes}`,
      observedAt: now - seconds * 1000,
      expiresAt: now + this.idleTtlMs,
      summary: `你已经离开 ${minutes} 分钟`,
    };
  }
}

function timeFact(now: number): SystemFact {
  const date = new Date(now);
  const period = PERIODS.find((item) => date.getHours() < item.untilHour)?.label ?? "深夜";
  const bucket = Math.floor(now / TIME_BUCKET_MS) * TIME_BUCKET_MS;
  const bucketDate = new Date(bucket);
  const stamp = [
    bucketDate.getFullYear(),
    pad(bucketDate.getMonth() + 1),
    pad(bucketDate.getDate()),
    pad(bucketDate.getHours()),
    pad(bucketDate.getMinutes()),
  ].join("");
  return {
    id: "system.time",
    kind: "time",
    revision: `time-${stamp}`,
    observedAt: bucket,
    expiresAt: bucket + TIME_BUCKET_MS,
    summary: `现在是${period}`,
  };
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}
