/**
 * 角色包状态树。
 *
 * 一棵树回答三件事：
 *  1. 这个包**拥有**哪些运行状态（映射链能落到有动作的组）；
 *  2. 每个状态按什么顺序找场景（映射链），最终命中了谁；
 *  3. 现在正在跑哪个状态、哪个场景、哪段动作。
 *
 * 主干是 core 的 8 个状态，顺序与状态机优先级一致；某条链没素材时不编造叶子，
 * 只标记为「未覆盖」——界面上要把缺口说清楚，比让用户从空列表里猜要好。
 *
 * 纯函数，不碰 DOM / Electron；面板与单测共用同一份装配结果。
 */

import {
  DEFAULT_GROUP_MAPPING,
  REQUIRED_SCENES,
  buildSceneBindings,
  poolFor,
  type ActionCandidate,
  type UnifiedState,
} from "@desktop-pet/core";
import type { ActionView, SceneView } from "./ipc";

/** 8 态固定顺序：与状态机优先级一致，`waiting` 永远在最上面。 */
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

/** 与界面同一份文案；`views.ts` 不再维护第二张表。 */
export const STATE_LABEL: Record<UnifiedState, { name: string; gloss: string }> = {
  offline: { name: "未连接", gloss: "还没有 Agent 接入" },
  idle: { name: "待机", gloss: "没新消息，就坐着" },
  thinking: { name: "思考", gloss: "在琢磨，别催" },
  working: { name: "干活", gloss: "真的在忙" },
  waiting: { name: "等你", gloss: "它需要你" },
  done: { name: "完成", gloss: "刚收尾" },
  paused: { name: "暂停", gloss: "被叫停了" },
  error: { name: "出错", gloss: "出事了" },
};

export interface StateLeaf {
  /** 场景 key；动作组没有对应场景时用组名兜底。 */
  key: string;
  label: string;
  group: string;
  /** 这个组实际有几段动作。 */
  actions: number;
  /** 回落链上的第几层（0 = 首选，-1 = 不在链上）。 */
  step: number;
  /** 当前状态最终落在这个组上。 */
  current: boolean;
  /** 当前状态试过、但因为没有动作被跳过。 */
  skipped: boolean;
  /** 手动试播落到了映射链之外的组。 */
  manual: boolean;
}

export interface StateBranch {
  state: UnifiedState;
  name: string;
  gloss: string;
  /** 当前正在运行的状态；只有观察的角色就是当前角色时才为真。 */
  current: boolean;
  /** 实际/推演命中的组；未覆盖为 undefined。 */
  group: string | undefined;
  /** 命中层级：0 直接命中，>0 回落层数，-1 未覆盖。 */
  hitStep: number;
  /** 命中来源：扩展场景 / 基础场景。 */
  hitSource?: "extended" | "base";
  leaves: StateLeaf[];
}

export interface CustomScene {
  key: string;
  label: string;
  group: string;
  actions: number;
}

export interface StateTree {
  characterId: string | undefined;
  characterName: string;
  /** 观察的是不是当前正在跑的角色；否时不标「正在运行」。 */
  active: boolean;
  currentState: UnifiedState | undefined;
  /** 直接拥有素材的状态数 / 8（靠回落兜底的不算）。 */
  covered: number;
  total: number;
  branches: StateBranch[];
  /** 不属于任何状态映射链的自定义场景：会被导入，但不会被路由选中。 */
  customScenes: CustomScene[];
}

export interface StateTreeInput {
  characterId: string | undefined;
  characterName: string;
  scenes: readonly SceneView[];
  actions: readonly ActionView[];
  /** 仅当观察的是当前角色时传入；否则不标实时状态。 */
  current?: {
    state: UnifiedState;
    group: string | undefined;
  };
}

function sceneOfGroup(scenes: readonly SceneView[], group: string): SceneView | undefined {
  return scenes.find((scene) => scene.group === group);
}

function leafOf(
  scenes: readonly SceneView[],
  counts: ReadonlyMap<string, number>,
  group: string,
  step: number,
): StateLeaf {
  const scene = sceneOfGroup(scenes, group);
  return {
    key: scene?.key ?? group,
    label: scene?.label ?? group,
    group,
    actions: counts.get(group) ?? 0,
    step,
    current: false,
    skipped: false,
    manual: false,
  };
}

export function buildStateTree(input: StateTreeInput): StateTree {
  const counts = new Map<string, number>();
  for (const action of input.actions) {
    counts.set(action.group, (counts.get(action.group) ?? 0) + 1);
  }
  const available = new Set(
    [...counts.entries()].filter(([, n]) => n > 0).map(([group]) => group),
  );
  const bindings = buildSceneBindings(input.scenes);
  const candidates: ActionCandidate[] = input.actions.map((action) => {
    const scene = input.scenes.find((s) => s.actions.some((a) => a.id === action.id));
    return {
      id: action.id,
      sceneKey: scene?.key ?? action.group,
      group: action.group,
      ...(action.states !== undefined ? { states: action.states } : {}),
    };
  });

  const branches = STATE_ORDER.map((state): StateBranch => {
    const chain = DEFAULT_GROUP_MAPPING[state] ?? [];
    const isCurrent = input.current?.state === state;
    const resolved = poolFor(state, bindings, candidates);
    // 当前状态以状态机的裁决为准：手动试播可能落在映射链之外。
    const runtimeGroup = isCurrent ? input.current?.group : undefined;
    const derived = resolved.source !== "none" ? resolved.group : chain.find((group) => available.has(group));
    const hitGroup = runtimeGroup && available.has(runtimeGroup) ? runtimeGroup : derived;
    const runtimeIsManual = Boolean(runtimeGroup && runtimeGroup === hitGroup && resolved.group !== runtimeGroup);
    const hitSource = resolved.source === "none" ? undefined : resolved.source;
    const hitStep =
      runtimeIsManual || !hitGroup
        ? runtimeIsManual ? -1 : -1
        : hitSource === "extended"
          ? 0
          : chain.indexOf(hitGroup);

    const groups = [...chain];
    // 扩展场景命中：把它的组（场景 key）放在链首，便于展示与试播。
    if (resolved.source === "extended" && resolved.group && !groups.includes(resolved.group)) {
      groups.unshift(resolved.group);
    }
    if (runtimeGroup && !groups.includes(runtimeGroup)) groups.push(runtimeGroup);
    // 必备场景即使不在链上也要露出来（比如包把 feedback 声明成别的组）。
    const required = REQUIRED_SCENES.find((scene) => scene.state === state);
    if (required && !groups.includes(required.group)) groups.push(required.group);

    const leaves = groups.map((group) => {
      const step = chain.indexOf(group);
      const leaf = leafOf(input.scenes, counts, group, step);
      const usable = resolved.pool.filter((a) => a.group === group).length;
      if (resolved.source === "extended" && resolved.group === group) leaf.actions = usable;
      leaf.current = Boolean(isCurrent && hitGroup === group);
      leaf.skipped = Boolean(
        isCurrent && hitGroup !== group && step >= 0 && (hitStep > step || resolved.source === "extended"),
      );
      leaf.manual = Boolean(isCurrent && runtimeGroup === group && runtimeIsManual);
      return leaf;
    });

    return {
      state,
      name: STATE_LABEL[state].name,
      gloss: STATE_LABEL[state].gloss,
      current: Boolean(isCurrent),
      group: hitGroup,
      hitStep,
      ...(hitSource ? { hitSource } : {}),
      leaves,
    };
  });

  const routed = new Set(branches.flatMap((branch) => branch.leaves.map((leaf) => leaf.group)));
  const customScenes = input.scenes
    .filter((scene) => !routed.has(scene.group))
    .map((scene) => ({
      key: scene.key,
      label: scene.label,
      group: scene.group,
      actions: scene.actions.length,
    }));

  return {
    characterId: input.characterId,
    characterName: input.characterName,
    active: input.current !== undefined,
    currentState: input.current?.state,
    // 只算「直接命中」：靠回落兜底的不算，否则几乎每个包都会显示 8/8。
    covered: branches.filter((branch) => branch.hitStep === 0).length,
    total: STATE_ORDER.length,
    branches,
    customScenes,
  };
}

/** 一句话解释命中方式，给详情条用。 */
export function describeHit(branch: StateBranch): string {
  if (!branch.group) return "未覆盖 · 运行到这里会冻结首帧";
  if (branch.hitStep < 0) return `手动试播 · ${branch.group}（不在映射链上）`;
  if (branch.hitStep === 0) return `直接命中 ${branch.group}`;
  return `回落 ${branch.hitStep} 层 · 命中 ${branch.group}`;
}

/** 回落链文案：`work → think → idle`；UI 不自己拼。 */
export function chainOf(branch: StateBranch): string {
  return branch.leaves
    .filter((leaf) => !leaf.manual)
    .map((leaf) => leaf.group)
    .join(" → ");
}
