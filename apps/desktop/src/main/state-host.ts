/**
 * 主进程的状态宿主。
 *
 * 只有这一个入口能改状态——现在由调试面板灌，将来由适配器灌。
 * 渲染进程永远不持有"当前状态"，它只画收到的指令。
 */

import {
  StateMachine,
  explainGroup,
  isUnifiedState,
  pickGroup,
  type Transition,
  type UnifiedState,
} from "@desktop-pet/core";

import type { CharacterRef, CharacterView, HostStatus, PanelSettings, UpdateState } from "../shared/ipc";
import type { ImportedCharacter } from "./character-store";

const TICK_MS = 100;
const LOG_LIMIT = 30;

export interface StateHostEvents {
  onStatus: () => void;
  /** 角色被换掉时通知外壳（它需要把新的动作表推给渲染层）。 */
  onCharacter: (character: CharacterView | undefined) => void;
}

export class StateHost {
  private machine: StateMachine;
  private character: ImportedCharacter | undefined;
  private timer: NodeJS.Timeout | undefined;
  private group: string | undefined;
  private actionFile: string | undefined;
  private actionId: string | undefined;
  /** 本态按顺序试过的组，给面板画回落链用。 */
  private tried: string[] = [];
  private readonly log: { at: number; from: string; to: UnifiedState; reason: string }[] = [];

  constructor(
    private readonly emit: (
      state: UnifiedState,
      group: string | undefined,
      actionFile: string | undefined,
      actionId: string | undefined,
    ) => void,
    private readonly events: StateHostEvents,
    options: {
      disableDecay?: boolean;
      settings?: () => PanelSettings;
      /** 未打包时开机自启写不进系统，面板要如实标注。 */
      autostartEffective?: boolean;
      /** 本地热更新状态；面板顶部的横幅读它。 */
      update?: () => UpdateState;
    } = {},
  ) {
    this.machine = new StateMachine(Date.now(), {
      disableDecay: options.disableDecay ?? true,
    });
    this.readSettings =
      options.settings ??
      (() => ({
        theme: "auto",
        scale: 50,
        autostart: false,
        showPet: true,
        tray: true,
        updateCheck: true,
        updateBehavior: "download" as const,
      }));
    this.autostartEffective = options.autostartEffective ?? true;
    this.readUpdate = options.update ?? (() => NO_UPDATE);
  }

  private readonly readSettings: () => PanelSettings;
  private readonly autostartEffective: boolean;
  private readonly readUpdate: () => UpdateState;

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  setCharacter(character: ImportedCharacter | undefined): void {
    this.character = character;
    // 先推角色再重算：否则渲染层可能收到“播 X 组”却还不知道 X 组有哪些动作
    this.events.onCharacter(character?.view);
    this.recompute(true);
  }

  /**
   * Agent 有活跃会话时打开心跳衰减，避免卡在 `thinking`；
   * 纯面板演示时保持关闭（main 初始就是 disableDecay）。
   */
  setAgentActive(active: boolean): void {
    this.machine.setDecayEnabled(active);
  }

  getCharacter(): CharacterRef | undefined {
    const c = this.character;
    if (!c) return undefined;
    return {
      id: c.view.id,
      name: c.view.name,
      description: c.view.description,
      groups: c.view.groups,
      scenes: c.view.scenes,
      portrait: c.portrait,
      // 面板左栏要播和桌面同一段，所以动作表和当前动作都带上
      actions: c.view.actions,
      actionFile: this.actionFile,
      actionId: this.actionId,
    };
  }

  /** 桌宠页要的是完整视图（含 actions），面板只要摘要——两个方法不合并。 */
  getView(): CharacterView | undefined {
    return this.character?.view;
  }

  /**
   * 手动试播一段动作。
   *
   * 直接落到 actionId 上，不伪造 Agent 状态——这样「场景动作」页可以当试听台用，
   * 下一次真实状态变化会照常把画面路由回去。
   */
  playAction(actionId: string): boolean {
    const action = this.character?.view.actions.find((a) => a.id === actionId);
    if (!action) return false;
    this.group = action.group;
    this.actionFile = action.name;
    this.actionId = action.id;
    this.tried = [action.group];
    this.emit(this.machine.snapshot().state, this.group, this.actionFile, this.actionId);
    this.events.onStatus();
    return true;
  }

  /**
   * 唯一的状态入口。`source` 只用于诊断显示，不参与裁决。
   */
  apply(state: unknown, source = "panel"): void {
    if (!isUnifiedState(state)) {
      this.log.unshift({
        at: Date.now(),
        from: String(state),
        to: this.machine.snapshot().state,
        reason: "非法状态，已忽略",
      });
      this.trimLog();
      this.events.onStatus();
      return;
    }

    const before = this.machine.snapshot().state;
    const t = this.machine.apply(state, Date.now());
    if (t) {
      this.record(t, source);
      this.recompute();
    } else if (before === state) {
      // 同态重复：只刷心跳，不记日志（否则面板会被重复项刷屏）
      this.events.onStatus();
    } else {
      this.log.unshift({
        at: Date.now(),
        from: source,
        to: state,
        reason: `排队中（当前 ${before} 未满驻留）`,
      });
      this.trimLog();
      this.events.onStatus();
    }
  }

  /** 随机灌一批，用于验证"高频事件不会把画面刷成幻灯片"。 */
  flood(count: number, states: readonly UnifiedState[]): void {
    for (let i = 0; i < count; i += 1) {
      const s = states[Math.floor(Math.random() * states.length)];
      if (s) this.apply(s, "flood");
    }
  }

  status(): HostStatus {
    const snap = this.machine.snapshot();
    return {
      state: snap.state,
      pending: snap.pending,
      group: this.group,
      actionFile: this.actionFile,
      actionId: this.actionId,
      tried: this.tried,
      character: this.getCharacter(),
      settings: this.readSettings(),
      autostartEffective: this.autostartEffective,
      update: this.readUpdate(),
      log: this.log,
    };
  }

  private tick(): void {
    const transitions = this.machine.tick(Date.now());
    if (transitions.length === 0) return;
    for (const t of transitions) this.record(t, "tick");
    this.recompute();
  }

  private record(t: Transition, source: string): void {
    this.log.unshift({
      at: t.at,
      from: `${source}: ${t.from}`,
      to: t.to,
      reason: REASON_TEXT[t.reason] ?? t.reason,
    });
    this.trimLog();
  }

  private trimLog(): void {
    if (this.log.length > LOG_LIMIT) this.log.length = LOG_LIMIT;
  }

  /** 状态或角色变化后，重新解析"该播哪个组、哪个文件"。 */
  private recompute(force = false): void {
    const state = this.machine.snapshot().state;
    const character = this.character;

    if (!character) {
      this.group = undefined;
      this.actionFile = undefined;
      this.actionId = undefined;
      this.tried = [];
      this.emit(state, undefined, undefined, undefined);
      this.events.onStatus();
      return;
    }

    const available = new Set(character.view.groups);
    const explained = explainGroup(state, available);
    const group = explained.group;
    this.tried = explained.tried;

    if (!group) {
      // 连 idle 都没有：冻结首帧，别弹框
      this.group = undefined;
      this.actionFile = undefined;
      this.actionId = undefined;
      this.emit(state, undefined, undefined, undefined);
      this.events.onStatus();
      return;
    }

    const candidates = character.view.actions.filter((a) => a.group === group);
    // 组没变就继续播手上这个；组变了才重新挑。这条是幂等性的来源：
    // 同一状态反复 recompute 不能每次都换动作，否则 100ms 一次的心跳会变成幻灯片。
    const kept = candidates.find((a) => a.id === this.actionId);
    const action = kept ?? pickCandidate(candidates);
    const unchanged = !force && group === this.group && action?.id === this.actionId;
    this.group = group;
    this.actionFile = action?.name;
    this.actionId = action?.id;

    if (unchanged) return;
    this.emit(state, group, action?.name, action?.id);
    this.events.onStatus();
  }
}

const REASON_TEXT: Record<string, string> = {
  dwell: "驻留期满",
  preempt: "高优先级插队",
  decay: "心跳超时",
  terminal: "终态回落",
  initial: "初始",
};

/** 没有更新服务时的空状态（单测、早启阶段用）。 */
const NO_UPDATE: UpdateState = {
  phase: "idle",
  version: "0.0.0",
  current: "0.0.0",
  releasedAt: undefined,
  notes: [],
  requiresRestart: false,
  changes: { renderer: 0, characters: 0, main: 0, preload: 0 },
  previous: undefined,
  appliedAt: undefined,
  error: undefined,
  inboxDir: "",
  stage: undefined,
  stageStartedAt: undefined,
  stuck: false,
};

/**
 * 同组有多个动作时挑一个。
 *
 * 只在“组发生变化”时被调用，所以它天然兼容 `set-state` 的幂等性：
 * 状态不变 → 保留手上这个（见 recompute 里的 kept）→ 不会重发指令。
 * 单动作组仍走同一条路，行为与以前完全一致。
 */
function pickCandidate<T>(list: readonly T[]): T | undefined {
  if (list.length <= 1) return list[0];
  return list[Math.floor(Math.random() * list.length)];
}

/** 给外部（面板）看"这个包现在会怎么映射"的辅助。 */
export function previewMapping(view: { groups: string[] }, state: UnifiedState): string | undefined {
  return pickGroup(state, new Set(view.groups));
}
