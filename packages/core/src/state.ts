/**
 * 统一状态模型。
 *
 * 这个文件是整个项目唯一的"状态真相"：适配器、面板、渲染层都只认这 8 个值。
 * 加状态 = 改这个文件 + 改 mapping.ts 的默认表，其余代码不该动。
 */

export const UNIFIED_STATES = [
  "offline",
  "idle",
  "thinking",
  "working",
  "waiting",
  "done",
  "paused",
  "error",
] as const;

export type UnifiedState = (typeof UNIFIED_STATES)[number];

/**
 * 优先级：数字越大越"该被看见"。
 *
 * `waiting` 最高——它是唯一需要人类立刻行动的态，被别的态盖住就等于没有。
 * `error` 次之。`offline` 最低，因为它表示"什么都没发生"。
 */
export const STATE_PRIORITY: Readonly<Record<UnifiedState, number>> = {
  waiting: 7,
  error: 6,
  working: 5,
  thinking: 4,
  done: 3,
  paused: 2,
  idle: 1,
  offline: 0,
};

/** 8 态按优先级从高到低；与 STATE_PRIORITY 保持同一真相。 */
export const STATE_ORDER: readonly UnifiedState[] = [
  "waiting",
  "error",
  "working",
  "thinking",
  "done",
  "paused",
  "idle",
  "offline",
];

/** 终态：到点后自动回 `idle`。`waiting` 不是终态——它不消退。 */
export const TERMINAL_STATES: readonly UnifiedState[] = ["done", "error", "paused"];

export function isTerminal(state: UnifiedState): boolean {
  return TERMINAL_STATES.includes(state);
}

/** 最小驻留：状态级 400ms，终态 3000ms。 */
export const MIN_DWELL_MS = 400;
export const TERMINAL_DWELL_MS = 3000;

export function dwellFor(state: UnifiedState): number {
  return isTerminal(state) ? TERMINAL_DWELL_MS : MIN_DWELL_MS;
}

/** 时间语义：90s 无心跳 → idle；5min → offline。`waiting` 永不衰减。 */
export const IDLE_AFTER_MS = 90_000;
export const OFFLINE_AFTER_MS = 300_000;

export function isUnifiedState(value: unknown): value is UnifiedState {
  return typeof value === "string" && (UNIFIED_STATES as readonly string[]).includes(value);
}
