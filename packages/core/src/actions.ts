/**
 * 状态 → 动作的选择（纯函数，脱离 Electron 可测）。
 *
 * 规则（实施基线 §5.6）：
 *  1. 扩展场景池：binds 含当前状态、且动作的 states 可用的动作；非空就用它（扩展优先）；
 *  2. 否则沿 DEFAULT_GROUP_MAPPING 的组顺序，找第一个有可用动作的基础场景；
 *  3. 都没有 → undefined（调用方冻结首帧，不弹错）；
 *  4. 当前动作在新 pool 里 → 保留（幂等，心跳不换动作）；
 *  5. 否则取最久没播过的一段（LRU）。
 *
 * 动作的 `states: []` 表示“声明过但全部非法”，不参与自动选择（仍可手动试播）。
 */

import { DEFAULT_GROUP_MAPPING, type GroupMapping } from "./mapping";
import type { UnifiedState } from "./state";

export interface ActionCandidate {
  /** 动作唯一 id（ActionView.id）。 */
  id: string;
  /** 所属场景 key（基础场景 key 或扩展场景 key）。 */
  sceneKey: string;
  /** 所属 core 组名（基础场景的组；扩展场景通常等于 key）。 */
  group: string;
  /** 动作级状态标签；undefined = 未声明，对所属场景的全部有效状态可用。 */
  states?: readonly UnifiedState[];
}

export interface SceneBinding {
  /** 场景 key。 */
  key: string;
  /** 场景对应的组名。 */
  group: string;
  /** base = 四个基础场景；extended = 自定义/扩展场景。 */
  kind: "base" | "extended";
  /** 该场景服务的统一状态（基础场景由默认映射推导，扩展场景来自 binds）。 */
  binds: readonly UnifiedState[];
}

/** 判断动作是否可用于某个状态。 */
export function actionUsableFor(action: Pick<ActionCandidate, "states">, state: UnifiedState): boolean {
  if (action.states === undefined) return true;
  return action.states.includes(state);
}

/**
 * 由场景与动作构造场景绑定；供 StateHost / 状态树 / 单测共用。
 * @param scenes 场景列表（带 key / group / required / binds）
 * @param mapping 默认映射表（可注入测试）
 */
export function buildSceneBindings(
  scenes: readonly { key: string; group: string; required: boolean; binds?: readonly UnifiedState[] }[],
  mapping: GroupMapping = DEFAULT_GROUP_MAPPING,
): SceneBinding[] {
  return scenes.map((scene) => {
    if (scene.required) {
      return {
        key: scene.key,
        group: scene.group,
        kind: "base" as const,
        binds: (Object.keys(mapping) as UnifiedState[]).filter((state) => mapping[state]?.[0] === scene.group),
      };
    }
    const valid = (scene.binds ?? []).filter(Boolean);
    return {
      key: scene.key,
      group: scene.group,
      kind: "extended" as const,
      binds: valid,
    };
  });
}

function pickFromPool(
  pool: readonly ActionCandidate[],
  currentId: string | undefined,
  recent: readonly string[],
): ActionCandidate | undefined {
  if (pool.length === 0) return undefined;
  if (currentId !== undefined) {
    const kept = pool.find((a) => a.id === currentId);
    if (kept) return kept;
  }
  if (pool.length === 1) return pool[0];
  // recent 按“最近播过 → 更早”排序；越靠后越久没播。未出现过的优先。
  const rank = new Map<string, number>();
  recent.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index);
  });
  let best = pool[0]!;
  let bestRank = rank.has(best.id) ? rank.get(best.id)! : Number.POSITIVE_INFINITY;
  for (let i = 1; i < pool.length; i += 1) {
    const candidate = pool[i]!;
    const r = rank.has(candidate.id) ? rank.get(candidate.id)! : Number.POSITIVE_INFINITY;
    if (r > bestRank) {
      best = candidate;
      bestRank = r;
    }
  }
  return best;
}

/** 给定状态，按规则求出候选动作池（不含 current/LRU 选择）。 */
export function poolFor(
  state: UnifiedState,
  scenes: readonly SceneBinding[],
  actions: readonly ActionCandidate[],
  mapping: GroupMapping = DEFAULT_GROUP_MAPPING,
): { pool: ActionCandidate[]; source: "extended" | "base" | "none"; sceneKey?: string; group?: string } {
  // 1. 扩展场景优先：binds 含 state，动作匹配 sceneKey 且对 state 可用。
  const extendedKeys = new Set(
    scenes.filter((s) => s.kind === "extended" && s.binds.includes(state)).map((s) => s.key),
  );
  if (extendedKeys.size > 0) {
    const pool = actions.filter(
      (a) => extendedKeys.has(a.sceneKey) && actionUsableFor(a, state),
    );
    if (pool.length > 0) {
      const first = scenes.find((s) => s.key === pool[0]!.sceneKey);
      return { pool, source: "extended", sceneKey: pool[0]!.sceneKey, group: first?.group };
    }
  }

  // 2. 基础回落链：按组顺序找第一个有可用动作的基础场景。
  const chain = mapping[state] ?? [];
  for (const group of chain) {
    const baseScenes = scenes.filter((s) => s.kind === "base" && s.group === group);
    if (baseScenes.length === 0) continue;
    const keys = new Set(baseScenes.map((s) => s.key));
    const pool = actions.filter((a) => keys.has(a.sceneKey) && actionUsableFor(a, state));
    if (pool.length > 0) {
      const scene = baseScenes.find((s) => s.key === pool[0]!.sceneKey) ?? baseScenes[0]!;
      return { pool, source: "base", sceneKey: scene.key, group };
    }
  }
  return { pool: [], source: "none" };
}

/**
 * 选择当前应播的动作。
 * @param recent 最近播过的动作 id（最近在前）；可省略。
 */
export function resolveAction(
  state: UnifiedState,
  scenes: readonly SceneBinding[],
  actions: readonly ActionCandidate[],
  currentId: string | undefined,
  recent: readonly string[] = [],
  mapping: GroupMapping = DEFAULT_GROUP_MAPPING,
): ActionCandidate | undefined {
  const { pool } = poolFor(state, scenes, actions, mapping);
  return pickFromPool(pool, currentId, recent);
}

/** 基础场景组名 → action group 的辅助：判断给定场景是否基础。 */
export function isBaseGroup(group: string): boolean {
  return (Object.keys(DEFAULT_GROUP_MAPPING) as UnifiedState[]).some((state) => {
    const chain = DEFAULT_GROUP_MAPPING[state];
    return chain.length > 0 && chain[0] === group;
  });
}
