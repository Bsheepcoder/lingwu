/**
 * 基础场景表。
 *
 * 一个「场景」是角色包里的一个状态目录。项目认四个基础场景，导入包必备。
 * 这张表是场景 key、中文名、core 组名、主状态的**唯一真相**：
 * character-store 的翻译、导入校验、面板场景页都从这里读，不再各存一份。
 *
 * 为什么有「包 key」和「core 组名」两套名字：
 *  - 包 key 是包作者看到的词（working / resting / feedback）；
 *  - core 组名是状态机内部用的词（work / rest / alert）；
 * 两者在 toCharacterView 之前必须翻译，否则除 idle 外全部回落。
 *
 * 不猜语义：表里没有的 key 一律当自定义场景，不参与必备判断。
 */

import type { UnifiedState } from "./state";

export interface RequiredScene {
  /** 包里的场景 key：idle / working / resting / feedback。 */
  key: string;
  /** 中文名，给界面用。 */
  label: string;
  /** 翻译后的 core 组名。 */
  group: string;
  /** 该场景对应的主状态，给场景页显示翻译链用。 */
  state: UnifiedState;
  /** 与 open-vetta 动作组同名，兼容说明用。 */
  vettaGroup: string;
}

export const REQUIRED_SCENES: readonly RequiredScene[] = [
  { key: "idle", label: "等待", group: "idle", state: "idle", vettaGroup: "idle" },
  { key: "working", label: "工作", group: "work", state: "working", vettaGroup: "working" },
  { key: "resting", label: "休眠", group: "rest", state: "paused", vettaGroup: "resting" },
  { key: "feedback", label: "反馈", group: "alert", state: "waiting", vettaGroup: "feedback" },
];

const BY_KEY = new Map(REQUIRED_SCENES.map((s) => [s.key, s]));

/** 包 key 是不是四个基础场景之一。 */
export function isRequiredSceneKey(key: string): boolean {
  return BY_KEY.has(key);
}

/** 包 key → core 组名。未知 key 返回 undefined，调用方不要猜。 */
export function sceneGroupOf(key: string): string | undefined {
  return BY_KEY.get(key)?.group;
}

/** core 组名 → 主状态（展示用）。未知组返回 undefined。 */
export function stateOfSceneGroup(group: string): UnifiedState | undefined {
  return REQUIRED_SCENES.find((s) => s.group === group)?.state;
}

/**
 * 检查四个基础场景是否齐全。
 * 返回值是缺失的 key 列表，空数组表示齐全——调用方决定是警告还是拒绝。
 */
export function missingRequiredScenes(keys: Iterable<string>): string[] {
  const present = new Set(keys);
  return REQUIRED_SCENES.filter((s) => !present.has(s.key)).map((s) => s.key);
}
