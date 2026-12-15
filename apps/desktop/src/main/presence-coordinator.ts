/**
 * 桌宠气泡的唯一表现出口。
 *
 * Agent 的必达/状态气泡始终优先，模型主动表现只能在它不在场或已自动隐藏时出现；
 * 同一主动气泡不会重发，后来的主动方案不会在 Agent 气泡结束后偷偷补播。
 * 这个类不碰 Electron，时钟与输出都注入，单测可直接验证仲裁顺序。
 */

import type { PetBubble } from "../shared/ipc";

export interface InitiativePresence {
  id: string;
  title: string;
  detail?: string;
  tone?: PetBubble["tone"];
  durationMs?: number;
  expiresAt?: number;
}

export type PresenceResult =
  | "shown"
  | "duplicate"
  | "blocked_by_agent"
  | "expired"
  | "busy";

export interface PresenceCoordinatorOptions {
  now?: () => number;
  onBubble?: (bubble: PetBubble | undefined) => void;
  seenLimit?: number;
}

interface ActiveInitiative {
  id: string;
  bubble: PetBubble;
  expiresAt: number;
}

export class PresenceCoordinator {
  private readonly now: () => number;
  private readonly onBubble: (bubble: PetBubble | undefined) => void;
  private readonly seenLimit: number;
  private agentBubble: PetBubble | undefined;
  private agentUntil = 0;
  private initiative: ActiveInitiative | undefined;
  private displayed: PetBubble | undefined;
  private displayedSource: "agent" | "initiative" | undefined;
  private readonly seen: string[] = [];

  constructor(options: PresenceCoordinatorOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.onBubble = options.onBubble ?? (() => {});
    this.seenLimit = options.seenLimit ?? 64;
  }

  /** 现有 Agent/角色状态气泡的无变化接管入口。 */
  setAgentBubble(bubble: PetBubble | undefined): boolean {
    const now = this.now();
    const previous = this.agentBubble;
    if (!bubble) {
      if (!previous) return false;
      this.agentBubble = undefined;
      this.agentUntil = 0;
      // 状态气泡结束时，不恢复被它压住的旧主动气泡。
      this.initiative = undefined;
      return this.emitBubble(undefined);
    }
    if (previous && previous.id === bubble.id) {
      this.agentUntil = bubble.persistent
        ? Number.POSITIVE_INFINITY
        : now + (bubble.autoHideMs ?? 0);
      return false;
    }
    this.agentBubble = bubble;
    this.agentUntil = bubble.persistent
      ? Number.POSITIVE_INFINITY
      : now + (bubble.autoHideMs ?? 0);
    // 必达 Agent 气泡一到就丢弃可选主动表现，避免稍后重复/串台词。
    this.initiative = undefined;
    return this.emitBubble(bubble, "agent");
  }

  presentInitiative(input: InitiativePresence): PresenceResult {
    const now = this.now();
    if (this.seen.includes(input.id)) return "duplicate";
    const durationMs = Math.max(800, input.durationMs ?? 3600);
    const expiresAt = input.expiresAt ?? now + durationMs;
    if (expiresAt <= now) return "expired";
    if (this.agentBlocks(now)) return "blocked_by_agent";
    if (this.initiative && this.initiative.expiresAt > now) return "busy";

    const bubble: PetBubble = {
      id: `initiative:${input.id}`,
      state: "idle",
      title: input.title,
      ...(input.detail ? { detail: input.detail } : {}),
      tone: input.tone ?? "accent",
      autoHideMs: Math.max(800, expiresAt - now),
    };
    this.initiative = { id: input.id, bubble, expiresAt };
    this.remember(input.id);
    this.emitBubble(bubble, "initiative");
    return "shown";
  }

  clearInitiative(id?: string, now = this.now()): boolean {
    if (!this.initiative) return false;
    if (id !== undefined && this.initiative.id !== id) return false;
    this.initiative = undefined;
    this.emitBubble(this.agentBlocks(now) ? this.agentBubble : undefined);
    return true;
  }

  /** 由 StateHost 的 100ms tick 驱动；只清理过期主动气泡，不影响 Agent 气泡。 */
  tick(now = this.now()): boolean {
    if (!this.initiative || now < this.initiative.expiresAt) return false;
    this.initiative = undefined;
    this.emitBubble(this.agentBlocks(now) ? this.agentBubble : undefined);
    return true;
  }

  snapshot(): {
    bubble?: PetBubble;
    source?: "agent" | "initiative";
    agentActive: boolean;
    initiativeActive: boolean;
  } {
    const now = this.now();
    return {
      ...(this.displayed ? { bubble: this.displayed } : {}),
      ...(this.displayedSource ? { source: this.displayedSource } : {}),
      agentActive: this.agentBlocks(now),
      initiativeActive: Boolean(this.initiative && this.initiative.expiresAt > now),
    };
  }

  currentBubble(): PetBubble | undefined {
    return this.displayed;
  }

  private agentBlocks(now: number): boolean {
    return this.agentBubble !== undefined && now < this.agentUntil;
  }

  private remember(id: string): void {
    if (this.seen.includes(id)) return;
    this.seen.push(id);
    if (this.seen.length > this.seenLimit) this.seen.splice(0, this.seen.length - this.seenLimit);
  }

  private emitBubble(
    bubble: PetBubble | undefined,
    source?: "agent" | "initiative",
  ): boolean {
    if (bubble?.id === this.displayed?.id) {
      if (bubble && source) this.displayedSource = source;
      this.displayed = bubble;
      return false;
    }
    this.displayed = bubble;
    this.displayedSource = bubble ? (source ?? this.displayedSource) : undefined;
    this.onBubble(bubble);
    return true;
  }
}
