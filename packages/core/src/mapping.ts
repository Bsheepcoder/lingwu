/**
 * 状态到动作组的映射。
 *
 * 刻意做成**数据**：新增 Agent、换一套素材，都只改这张表，不改代码。
 * 上层（适配器）永远不知道"alert"这个组名存在。
 */

import type { UnifiedState } from "./state";

/** 状态 → 优先尝试的组名，按顺序回落。 */
export type GroupMapping = Readonly<Record<UnifiedState, readonly string[]>>;

export const DEFAULT_GROUP_MAPPING: GroupMapping = {
  offline: ["idle"],
  idle: ["idle"],
  // 只让四个基础场景参与默认映射：think / done / error 三个隐式组名已移除。
  // 细状态用动作 states 标签，扩展场景用 binds 显式声明。
  thinking: ["work", "idle"],
  working: ["work", "idle"],
  waiting: ["alert", "work", "idle"],
  done: ["alert", "idle"],
  paused: ["rest", "idle"],
  error: ["alert", "idle"],
};

/** 四个基础场景对应的 core 组名，顺序固定。 */
export const BASE_GROUPS = ["idle", "work", "rest", "alert"] as const;

/**
 * 某个基础组「直接负责」的状态：映射链首选就是该组的状态。
 * 例如 work 负责 thinking + working；alert 负责 waiting + done + error。
 * 回落链上的其他组不算——否则 waiting 也会被算进 work。
 */
export function baseStatesOfGroup(group: string, mapping: GroupMapping = DEFAULT_GROUP_MAPPING): UnifiedState[] {
  return (Object.keys(mapping) as UnifiedState[]).filter((state) => mapping[state]?.[0] === group);
}

/** 最后一道保底：连 idle 都没有时，就把第一帧冻住。 */
export const LAST_RESORT_GROUP = "idle";

/**
 * 在"包里实际有哪些组"的前提下，挑出第一个可用的组。
 *
 * 返回 `undefined` 表示完全没匹配上——调用方应冻结首帧，而不是显示错误框。
 */
export function pickGroup(
  state: UnifiedState,
  availableGroups: ReadonlySet<string>,
  mapping: GroupMapping = DEFAULT_GROUP_MAPPING,
): string | undefined {
  for (const group of mapping[state] ?? []) {
    if (availableGroups.has(group)) return group;
  }
  return undefined;
}

/**
 * 与 `pickGroup` 同义，但把回落路径也返回，供诊断面板显示"为什么播的是这个"。
 */
export function explainGroup(
  state: UnifiedState,
  availableGroups: ReadonlySet<string>,
  mapping: GroupMapping = DEFAULT_GROUP_MAPPING,
): { group: string | undefined; tried: string[]; fellBack: boolean } {
  const tried: string[] = [];
  const chain = mapping[state] ?? [];
  for (const group of chain) {
    tried.push(group);
    if (availableGroups.has(group)) {
      return { group, tried, fellBack: group !== chain[0] };
    }
  }
  return { group: undefined, tried, fellBack: true };
}
