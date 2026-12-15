/**
 * 无 Agent 时的自动流转（AutoDirector）。
 *
 * 只在状态机停在 idle / offline 时工作：先按 Vetta 的时段权重抽一个基础场景，
 * 再在场景里挑一段可循环动作，停留 autoDuration（或场景缺省）后换下一段。
 * 它只改“动作覆盖”，不改状态机状态、不写状态日志；Agent 一变忙立即让位。
 *
 * 时钟与随机数均可注入，调度逻辑可脱离 Electron 单测。
 */

import type { UnifiedState } from "@desktop-pet/core";

export type AutoSceneGroup = "idle" | "work" | "rest" | "alert";

export interface AutoAction {
  id: string;
  name: string;
  group: string;
  loop: boolean;
  autoDuration?: readonly [number, number];
}

export interface AutoWeight {
  group: AutoSceneGroup;
  weight: number;
}

export interface AutoEnv {
  state: UnifiedState;
  autoPlay: boolean;
  visible: boolean;
  locked: boolean;
  /** 从指定基础组里挑一段可循环动作；currentId 仅用于避开刚播过的那段。 */
  pick: (group: AutoSceneGroup, currentId: string | undefined) => AutoAction | undefined;
}

export interface AutoDirectorOptions {
  now?: () => number;
  random?: () => number;
  onApply?: (action: AutoAction, sceneKey: AutoSceneGroup, since: number) => void;
  onClear?: () => void;
}

/** 与 Vetta 相同的时段划分与权重。 */
export function getAutoActionPeriod(hour: number): "overnight" | "workday" | "evening" | "night" {
  if (hour < 7) return "overnight";
  if (hour >= 9 && hour < 18) return "workday";
  if (hour >= 18 && hour < 23) return "evening";
  return "night";
}

export const AUTO_ACTION_WEIGHTS: Readonly<Record<string, readonly AutoWeight[]>> = {
  overnight: [
    { group: "rest", weight: 4 },
    { group: "idle", weight: 1 },
  ],
  workday: [
    { group: "work", weight: 4 },
    { group: "rest", weight: 2 },
    { group: "idle", weight: 1 },
    { group: "alert", weight: 1 },
  ],
  evening: [
    { group: "rest", weight: 3 },
    { group: "idle", weight: 2 },
    { group: "alert", weight: 1 },
    { group: "work", weight: 1 },
  ],
  night: [
    { group: "rest", weight: 4 },
    { group: "idle", weight: 1 },
    { group: "alert", weight: 1 },
  ],
};

export function getAutoActionWeightsForHour(hour: number): readonly AutoWeight[] {
  return AUTO_ACTION_WEIGHTS[getAutoActionPeriod(hour)] ?? AUTO_ACTION_WEIGHTS.workday!;
}

/** 每组缺省停留区间（毫秒），来自 Vetta 各动作 autoDuration 的并集。 */
export const AUTO_DEFAULT_DURATION: Readonly<Record<AutoSceneGroup, [number, number]>> = {
  idle: [30_000, 70_000],
  work: [90_000, 180_000],
  rest: [60_000, 180_000],
  alert: [20_000, 60_000],
};

export function durationFor(action: Pick<AutoAction, "group" | "autoDuration">): [number, number] {
  if (action.autoDuration && action.autoDuration.length === 2) return [action.autoDuration[0], action.autoDuration[1]];
  const group = (["idle", "work", "rest", "alert"] as const).includes(action.group as AutoSceneGroup)
    ? (action.group as AutoSceneGroup)
    : "idle";
  return AUTO_DEFAULT_DURATION[group];
}

/** 状态回到 idle/offline 后延迟恢复自动流转的毫秒数。 */
export const RESUME_DELAY_MS = 10_000;

export class AutoDirector {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly onApply?: (action: AutoAction, sceneKey: AutoSceneGroup, since: number) => void;
  private readonly onClear?: () => void;

  private active = false;
  private current?: AutoAction;
  private sceneKey?: AutoSceneGroup;
  private since = 0;
  private nextAt = 0;
  private resumeAt: number | undefined;
  private manualHold = false;
  /** 之前是否处于 Agent 忙碌态；用于“忙完回到 idle 延迟 10s”。 */
  private wasBusy = false;

  constructor(opts: AutoDirectorOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? Math.random;
    this.onApply = opts.onApply;
    this.onClear = opts.onClear;
  }

  /** 用户手动试播后暂停自动流转，直到下一次真实状态变化或换角色。 */
  noteManual(): void {
    this.manualHold = true;
    this.stop();
  }

  /** 换角色：清空计时与 LRU（LRU 在 StateHost 里另行清），解除手动持有。 */
  reset(): void {
    this.manualHold = false;
    this.wasBusy = false;
    this.resumeAt = undefined;
    this.stop();
  }

  /** 真实状态变化时调用：离开 idle/offline 立即停表；忙完回到 idle/offline 延迟恢复。 */
  notifyState(state: UnifiedState, now = this.now()): void {
    this.manualHold = false;
    if (state !== "idle" && state !== "offline") {
      this.wasBusy = true;
      this.resumeAt = undefined;
      this.stop();
      return;
    }
    if (this.wasBusy) {
      this.wasBusy = false;
      this.resumeAt = now + RESUME_DELAY_MS;
      this.stop();
    }
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.current = undefined;
    this.sceneKey = undefined;
    this.nextAt = 0;
    this.onClear?.();
  }

  status(): { active: boolean; sceneKey?: AutoSceneGroup; actionId?: string; since?: number } {
    return {
      active: this.active,
      ...(this.sceneKey ? { sceneKey: this.sceneKey } : {}),
      ...(this.current ? { actionId: this.current.id } : {}),
      ...(this.active ? { since: this.since } : {}),
    };
  }

  /** 由 StateHost 的 100ms tick 驱动。 */
  tick(env: AutoEnv, now = this.now()): void {
    const allowed =
      env.autoPlay && env.visible && !env.locked && !this.manualHold && (env.state === "idle" || env.state === "offline");
    if (!allowed) {
      this.stop();
      return;
    }
    if (this.resumeAt !== undefined) {
      if (now < this.resumeAt) return;
      this.resumeAt = undefined;
    }
    if (this.active && now < this.nextAt) return;

    const chosen = this.choose(env, now);
    if (!chosen) {
      this.stop();
      return;
    }
    const [, max] = durationFor(chosen.action);
    const [min] = durationFor(chosen.action);
    const span = Math.max(0, max - min);
    const wait = min + span * this.random();
    const changed =
      !this.active || this.current?.id !== chosen.action.id || this.sceneKey !== chosen.sceneKey;
    this.active = true;
    this.current = chosen.action;
    this.sceneKey = chosen.sceneKey;
    this.nextAt = now + Math.round(wait);
    if (changed) {
      this.since = now;
      this.onApply?.(chosen.action, chosen.sceneKey, now);
    }
  }

  private choose(
    env: AutoEnv,
    now: number,
  ): { action: AutoAction; sceneKey: AutoSceneGroup } | undefined {
    const weights = getAutoActionWeightsForHour(new Date(now).getHours());
    const total = weights.reduce((sum, w) => sum + w.weight, 0);
    if (total <= 0) return undefined;
    // 按权重抽一个起点，抽不到可用动作就按顺序试下一个组。
    let roll = this.random() * total;
    let start = 0;
    for (let i = 0; i < weights.length; i += 1) {
      roll -= weights[i]!.weight;
      if (roll <= 0) {
        start = i;
        break;
      }
    }
    for (let offset = 0; offset < weights.length; offset += 1) {
      const group = weights[(start + offset) % weights.length]!.group;
      const action = env.pick(group, this.current?.id);
      if (action && action.loop) return { action, sceneKey: group };
    }
    return undefined;
  }
}
