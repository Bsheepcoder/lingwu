/**
 * 主进程的状态宿主。
 *
 * 只有这一个入口能改状态——现在由调试面板灌，将来由适配器灌。
 * 渲染进程永远不持有"当前状态"，它只画收到的指令。
 *
 * 动作选择走 core 的 resolveAction（扩展场景优先 → 基础场景回落链 → 保留当前/LRU）；
 * 无 Agent 时由 AutoDirector 只在 idle/offline 覆盖动作，不改状态机。
 */

import {
  DEFAULT_GROUP_MAPPING,
  StateMachine,
  buildSceneBindings,
  explainGroup,
  isUnifiedState,
  pickGroup,
  poolFor,
  resolveAction,
  type ActionCandidate,
  type Transition,
  type UnifiedState,
} from "@desktop-pet/core";

import type {
  AgentFocusView,
  AutoStatus,
  CharacterRef,
  CharacterView,
  HostStatus,
  PanelSettings,
  PetBubble,
  UpdateState,
} from "../shared/ipc";
import { buildAgentBubble, type AgentFocusFact } from "../shared/bubble";
import { AutoDirector, type AutoAction, type AutoSceneGroup } from "./auto-director";
import type { ImportedCharacter } from "./character-store";
import { PresenceCoordinator, type InitiativePresence, type PresenceResult } from "./presence-coordinator";

const TICK_MS = 100;
const LOG_LIMIT = 30;
const RECENT_LIMIT = 24;

export interface StateHostEvents {
  onStatus: () => void;
  /** 角色被换掉时通知外壳（它需要把新的动作表推给渲染层）。 */
  onCharacter: (character: CharacterView | undefined) => void;
  /** 桌宠会话气泡变化（undefined = 隐藏）。 */
  onBubble?: (bubble: PetBubble | undefined, notifyAgent: boolean) => void;
}

interface SelectionContext {
  bindings: ReturnType<typeof buildSceneBindings>;
  candidates: ActionCandidate[];
  sceneByAction: Map<string, string>;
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
  /** 最近播过的动作 id（最近在前），供 LRU。 */
  private readonly recent: string[] = [];
  private readonly autoDirector: AutoDirector;
  /** 自动流转当前覆盖的动作 id；undefined 表示没有自动覆盖。 */
  private autoOverrideId: string | undefined;
  private autoVisible = true;
  private autoLocked = false;
  private selectionCache: { view: CharacterView; ctx: SelectionContext } | undefined;
  private lastEmittedState: UnifiedState | undefined;
  private readonly presence: PresenceCoordinator;
  private readonly now: () => number;

  constructor(
    private readonly emit: (
      state: UnifiedState,
      group: string | undefined,
      actionFile: string | undefined,
      actionId: string | undefined,
      auto?: boolean,
    ) => void,
    private readonly events: StateHostEvents,
    options: {
      now?: () => number;
      disableDecay?: boolean;
      settings?: () => PanelSettings;
      /** 未打包时开机自启写不进系统，面板要如实标注。 */
      autostartEffective?: boolean;
      /** 本地热更新状态；面板顶部的横幅读它。 */
      update?: () => UpdateState;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.presence = new PresenceCoordinator({
      now: this.now,
      onBubble: (bubble, notifyAgent) => this.events.onBubble?.(bubble, notifyAgent),
    });
    this.machine = new StateMachine(this.now(), {
      disableDecay: options.disableDecay ?? true,
    });
    this.readSettings =
      options.settings ??
      (() => ({
        appearance: {
          version: 2,
          themeId: "native",
          mode: "system",
          accentId: "cobalt",
          density: "comfortable",
          motion: "standard",
        },
        theme: "auto",
        skin: "jade",
        pattern: "none",
        scale: 50,
        autostart: false,
        showPet: true,
        tray: true,
        updateCheck: true,
        updateBehavior: "download" as const,
      }));
    this.autostartEffective = options.autostartEffective ?? true;
    this.readUpdate = options.update ?? (() => NO_UPDATE);
    this.autoDirector = new AutoDirector({
      now: this.now,
      onApply: (action, sceneKey) => this.applyAutoAction(action, sceneKey),
      onClear: () => {
        this.autoOverrideId = undefined;
      },
    });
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
    this.autoDirector.stop();
  }

  setCharacter(character: ImportedCharacter | undefined): void {
    this.character = character;
    this.selectionCache = undefined;
    this.autoDirector.reset();
    this.presence.clearInitiative();
    this.autoOverrideId = undefined;
    this.recent.length = 0;
    // 先推角色再重算：否则渲染层可能收到“播 X 组”却还不知道 X 组有哪些动作
    this.events.onCharacter(character?.view);
    if (character) this.presence.restoreAgentBubble();
    this.recompute(true);
  }

  /**
   * Agent 有活跃会话时打开心跳衰减，避免卡在 `thinking`；
   * 纯面板演示时保持关闭（main 初始就是 disableDecay）。
   */
  setAgentActive(active: boolean): void {
    this.machine.setDecayEnabled(active);
  }

  /**
   * Agent 焦点丢失 / 适配器停用 / 总闸关闭时强制复位到 idle。
   * `waiting` 永不衰减，不显式复位会让宠物永远举手、AutoDirector 也永远不接管。
   */
  resetAgent(): void {
    const now = this.now();
    const t = this.machine.reset("idle", now);
    if (t) this.record(t, "agent");
    this.autoOverrideId = undefined;
    this.presence.setAgentBubble(undefined);
    this.autoDirector.notifyState("idle", now);
    this.recompute(true);
  }

  /** 自动流转的环境输入：窗口可见 / 系统锁屏或休眠。 */
  setAutoEnv(env: { visible?: boolean; locked?: boolean }): void {
    if (env.visible !== undefined) this.autoVisible = env.visible;
    if (env.locked !== undefined) this.autoLocked = env.locked;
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
      ...(c.meta.appearance ? { appearance: c.meta.appearance } : {}),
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
    this.autoDirector.noteManual();
    this.autoOverrideId = undefined;
    this.group = action.group;
    this.actionFile = action.name;
    this.actionId = action.id;
    this.tried = [action.group];
    this.markRecent(action.id);
    this.lastEmittedState = this.machine.snapshot().state;
    this.emit(this.machine.snapshot().state, this.group, this.actionFile, this.actionId, false);
    this.events.onStatus();
    return true;
  }

  apply(state: unknown, source = "panel", focus?: AgentFocusView | AgentFocusFact): void {
    if (!isUnifiedState(state)) {
      this.log.unshift({
        at: this.now(),
        from: String(state),
        to: this.machine.snapshot().state,
        reason: "非法状态，已忽略",
      });
      this.trimLog();
      this.events.onStatus();
      return;
    }

    if (focus && source === `agent:${focus.adapterId}` && state === focus.state) {
      const noticeKey = "eventId" in focus && focus.eventId
        ? JSON.stringify([focus.adapterId, focus.connectionEpoch, focus.session, focus.state, focus.eventId])
        : undefined;
      this.presence.setAgentBubble(buildAgentBubble(focus.state, focus), noticeKey);
    }
    const now = this.now();
    const before = this.machine.snapshot().state;
    const t = this.machine.apply(state, now);
    if (t) {
      this.record(t, source);
      this.autoOverrideId = undefined;
      this.autoDirector.notifyState(t.to, now);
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

  agentBlocks(): boolean {
    return this.presence.agentBlocks();
  }

  /** 主动方案的表现入口：与 Agent 气泡共用唯一协调器。 */
  presentInitiative(input: InitiativePresence): PresenceResult {
    return this.presence.presentInitiative(input);
  }

  clearInitiative(id?: string): boolean {
    return this.presence.clearInitiative(id);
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
    const bubble = this.presence.currentBubble();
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
      auto: this.autoStatus(),
      ...(bubble ? { bubble } : {}),
    };
  }

  private autoStatus(): AutoStatus {
    return this.autoDirector.status() as AutoStatus;
  }

  private tick(): void {
    const now = this.now();
    if (this.presence.tick(now)) this.events.onStatus();
    const transitions = this.machine.tick(now);
    if (transitions.length > 0) {
      for (const t of transitions) this.record(t, "tick");
      this.autoOverrideId = undefined;
      this.autoDirector.notifyState(this.machine.snapshot().state, now);
      this.recompute();
      return;
    }
    const beforeAuto = this.autoDirector.status().active;
    const settings = this.readSettings();
    this.autoDirector.tick(
      {
        state: this.machine.snapshot().state,
        autoPlay: settings.autoPlay !== false,
        visible: this.autoVisible,
        locked: this.autoLocked,
        pick: (group, currentId) => this.pickAutoAction(group, currentId),
      },
      now,
    );
    const afterAuto = this.autoDirector.status().active;
    if (beforeAuto && !afterAuto) {
      // 暂停/锁屏/手动后恢复普通 idle 动作
      this.recompute(true);
    }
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

  private markRecent(actionId: string): void {
    const idx = this.recent.indexOf(actionId);
    if (idx >= 0) this.recent.splice(idx, 1);
    this.recent.unshift(actionId);
    if (this.recent.length > RECENT_LIMIT) this.recent.length = RECENT_LIMIT;
  }

  private selection(): SelectionContext | undefined {
    const view = this.character?.view;
    if (!view) return undefined;
    if (this.selectionCache?.view === view) return this.selectionCache.ctx;
    const bindings = buildSceneBindings(view.scenes);
    const sceneByAction = new Map<string, string>();
    for (const scene of view.scenes) {
      for (const action of scene.actions) sceneByAction.set(action.id, scene.key);
    }
    const candidates: ActionCandidate[] = view.actions.map((action) => ({
      id: action.id,
      sceneKey: sceneByAction.get(action.id) ?? action.group,
      group: action.group,
      ...(action.states !== undefined ? { states: action.states } : {}),
    }));
    const ctx = { bindings, candidates, sceneByAction };
    this.selectionCache = { view, ctx };
    return ctx;
  }

  /** 自动流转只在基础场景里挑可循环、非终态专用的动作。 */
  private pickAutoAction(group: AutoSceneGroup, currentId: string | undefined): AutoAction | undefined {
    const view = this.character?.view;
    if (!view) return undefined;
    const scene = view.scenes.find((s) => s.required && s.group === group);
    if (!scene) return undefined;
    const eligible = scene.actions.filter((action) => {
      if (!action.loop) return false;
      if (action.states !== undefined) {
        if (action.states.length === 0) return false;
        if (action.states.every((s) => s === "done" || s === "error")) return false;
      }
      return true;
    });
    if (eligible.length === 0) return undefined;
    const pool = eligible.map<AutoAction>((action) => ({
      id: action.id,
      name: action.name,
      group: action.group,
      loop: action.loop,
      ...(action.autoDuration ? { autoDuration: action.autoDuration } : {}),
    }));
    // 先避开 currentId；再按 recent 选最久没播的。
    const withoutCurrent = currentId ? pool.filter((a) => a.id !== currentId) : pool;
    const candidates = withoutCurrent.length > 0 ? withoutCurrent : pool;
    let best = candidates[0]!;
    let bestRank = Infinity;
    for (const candidate of candidates) {
      const idx = this.recent.indexOf(candidate.id);
      const rank = idx < 0 ? Infinity : idx;
      if (rank > bestRank) {
        best = candidate;
        bestRank = rank;
      }
    }
    return best;
  }

  private applyAutoAction(action: AutoAction, sceneKey: AutoSceneGroup): void {
    const view = this.character?.view;
    const live = view?.actions.find((a) => a.id === action.id) ?? action;
    this.autoOverrideId = action.id;
    this.group = live.group;
    this.actionFile = live.name;
    this.actionId = live.id;
    const state = this.machine.snapshot().state;
    this.tried = [sceneKey];
    this.markRecent(action.id);
    this.lastEmittedState = state;
    this.emit(state, this.group, this.actionFile, this.actionId, true);
    this.events.onStatus();
  }

  /** 状态或角色变化后，重新解析"该播哪个组、哪个文件"。 */
  private recompute(force = false): void {
    const state = this.machine.snapshot().state;
    const character = this.character;
    const ctx = this.selection();

    if (!character || !ctx) {
      this.group = undefined;
      this.actionFile = undefined;
      this.actionId = undefined;
      this.tried = [];
      this.emit(state, undefined, undefined, undefined, false);
      this.events.onStatus();
      return;
    }

    const resolved = resolveAction(state, ctx.bindings, ctx.candidates, this.actionId, this.recent);
    if (!resolved) {
      // 连基础兜底都没有：冻结首帧，别弹框
      this.group = undefined;
      this.actionFile = undefined;
      this.actionId = undefined;
      this.tried = explainGroup(state, new Set(character.view.groups)).tried;
      this.emit(state, undefined, undefined, undefined, false);
      this.events.onStatus();
      return;
    }

    const pool = poolFor(state, ctx.bindings, ctx.candidates);
    if (pool.source === "extended") {
      this.tried = [pool.group ?? resolved.group];
    } else {
      const available = new Set(character.view.groups);
      this.tried = explainGroup(state, available).tried;
    }

    const actionView = character.view.actions.find((a) => a.id === resolved.id);
    if (!actionView) {
      this.group = undefined;
      this.actionFile = undefined;
      this.actionId = undefined;
      this.emit(state, undefined, undefined, undefined, false);
      this.events.onStatus();
      return;
    }

    const group = resolved.group;
    const actionId = actionView.id;
    const actionFile = actionView.name;
    const unchanged =
      !force &&
      group === this.group &&
      actionId === this.actionId &&
      state === this.lastEmittedState &&
      this.autoOverrideId === undefined;
    this.group = group;
    this.actionFile = actionFile;
    this.actionId = actionId;
    this.autoOverrideId = undefined;

    if (unchanged) return;
    this.lastEmittedState = state;
    this.markRecent(actionId);
    this.emit(state, group, actionFile, actionId, false);
    this.events.onStatus();
  }
}

const REASON_TEXT: Record<string, string> = {
  dwell: "驻留期满",
  preempt: "高优先级插队",
  decay: "心跳超时",
  terminal: "终态回落",
  initial: "初始",
  "agent-reset": "Agent 焦点丢失，复位",
};

/** 没有更新服务时的空状态（单测、早启阶段用）。 */
const NO_UPDATE: UpdateState = {
  phase: "idle",
  blocked: false,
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

/** 给外部（面板）看"这个包现在会怎么映射"的辅助。 */
export function previewMapping(view: { groups: string[] }, state: UnifiedState): string | undefined {
  return pickGroup(state, new Set(view.groups));
}

// 保留给可能的外部调用方：老的随机挑动作已不再使用。
void DEFAULT_GROUP_MAPPING;
