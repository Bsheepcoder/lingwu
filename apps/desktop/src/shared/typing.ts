/**
 * 逐字输出的纯计算。
 *
 * 只回答「此刻应当显示到第几个字符」，不碰计时器与 DOM；
 * 面板对话与桌宠对话框共用同一套节奏，行为才一致、也好单测。
 */

export interface TypingTiming {
  /** 首字之前的停顿：模拟模型"正在想"。 */
  leadMs: number;
  /** 每个字符的基础间隔。 */
  charMs: number;
  /** 标点后的额外停顿，读起来像说话换气。 */
  punctuationMs: number;
  /** 整段最长时长；长回复按比例加速，不让用户干等。 */
  maxMs: number;
}

export const DEFAULT_TYPING: TypingTiming = {
  leadMs: 140,
  charMs: 24,
  punctuationMs: 90,
  maxMs: 3_200,
};

const PAUSE_CHARS = new Set([..."，。！？；：、,.!?;:…—\n"]);

function splitChars(text: string): string[] {
  return Array.from(text);
}

function weightOf(char: string, timing: TypingTiming): number {
  return timing.charMs + (PAUSE_CHARS.has(char) ? timing.punctuationMs : 0);
}

/**
 * 每个字符「完全显示」的时刻（毫秒），最后一项即整段时长。
 *
 * 超出 `maxMs` 时整体等比压缩，标点权重一起压，节奏不变形。
 */
export function typingSchedule(text: string, timing: TypingTiming = DEFAULT_TYPING): number[] {
  const chars = splitChars(text);
  if (chars.length === 0) return [];
  const start = Math.max(0, timing.leadMs);
  const weights = chars.map((char) => weightOf(char, timing));
  const raw = weights.reduce((sum, value) => sum + value, 0);
  const budget = Math.max(
    timing.charMs,
    Math.min(raw, Math.max(start + timing.charMs, timing.maxMs) - start),
  );
  const scale = raw > 0 ? budget / raw : 1;
  let at = start;
  return weights.map((weight) => {
    at += weight * scale;
    return at;
  });
}

/** 整段逐字输出需要多久（毫秒）；空文本为 0。 */
export function typingDuration(text: string, timing: TypingTiming = DEFAULT_TYPING): number {
  const schedule = typingSchedule(text, timing);
  return schedule.length === 0 ? 0 : schedule[schedule.length - 1]!;
}

/** 到 `elapsedMs` 时已经显示了多少个字符（按码点计，不会切开代理对）。 */
export function typingCount(
  text: string,
  elapsedMs: number,
  timing: TypingTiming = DEFAULT_TYPING,
): number {
  const schedule = typingSchedule(text, timing);
  let count = 0;
  for (const at of schedule) {
    if (elapsedMs < at) break;
    count += 1;
  }
  return count;
}

/** 到 `elapsedMs` 时应显示的文本片段。 */
export function typingSlice(
  text: string,
  elapsedMs: number,
  timing: TypingTiming = DEFAULT_TYPING,
): string {
  const chars = splitChars(text);
  return chars.slice(0, typingCount(text, elapsedMs, timing)).join("");
}
