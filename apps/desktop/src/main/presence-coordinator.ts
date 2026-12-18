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
  onBubble?: (bubble: PetBubble | undefined, notifyAgent: boolean) => void;
  seenLimit?: number;
}

interface ActiveInitiative {
  id: string;
  bubble: PetBubble;
  expiresAt: number;
}

export class PresenceCoordinator {
  private readonly now: () => number;
  private readonly onBubble: NonNullable<PresenceCoordinatorOptions["onBubble"]>;
  private readonly seenLimit: number;
  private agentBubble: PetBubble | undefined;
  private agentUntil = 0;
  private initiative: ActiveInitiative | undefined;
  private displayed: PetBubble | undefined;
  private displayedSource: "agent" | "initiative" | undefined;
  private readonly seen: string[] = [];
  private readonly notified: string[] = [];

  constructor(options: PresenceCoordinatorOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.onBubble = options.onBubble ?? (() => {});
    this.seenLimit = options.seenLimit ?? 64;
  }

  setAgentBubble(bubble: PetBubble | undefined, noticeKey?: string): boolean {
    const now = this.now();
    const previous = this.agentBubble;
    if (!bubble) {
      if (!previous) return false;
      this.agentBubble = undefined;
      this.agentUntil = 0;
      if (this.displayedSource !== "agent") return false;
      return this.emitBubble(undefined);
    }
    if (previous?.id === bubble.id) return false;
    this.agentBubble = bubble;
    this.agentUntil = bubble.persistent
      ? Number.POSITIVE_INFINITY
      : now + (bubble.autoHideMs ?? 0);
    // 必达 Agent 气泡一到就丢弃可选主动表现，避免稍后重复/串台词。
    this.initiative = undefined;
    return this.emitBubble(bubble, "agent", noticeKey);
  }

  restoreAgentBubble(): void {
    const bubble = this.currentBubble();
    if (bubble && this.displayedSource === "agent") this.onBubble(bubble, false);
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
    this.remember(this.seen, input.id);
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

  tick(now = this.now()): boolean {
    if (this.displayedSource === "agent" && !this.agentBlocks(now)) {
      return this.emitBubble(undefined);
    }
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
    const bubble = this.currentBubble(now);
    return {
      ...(bubble ? { bubble, source: this.displayedSource } : {}),
      agentActive: this.agentBlocks(now),
      initiativeActive: Boolean(this.initiative && this.initiative.expiresAt > now),
    };
  }

  currentBubble(now = this.now()): PetBubble | undefined {
    if (!this.displayed || this.displayed.persistent) return this.displayed;
    const until = this.displayedSource === "agent" ? this.agentUntil : this.initiative?.expiresAt;
    if (until === undefined || until <= now) return undefined;
    return { ...this.displayed, autoHideMs: until - now };
  }

  agentBlocks(now = this.now()): boolean {
    return this.agentBubble !== undefined && now < this.agentUntil;
  }

  private remember(list: string[], id: string): void {
    list.push(id);
    if (list.length > this.seenLimit) list.splice(0, list.length - this.seenLimit);
  }

  private emitBubble(
    bubble: PetBubble | undefined,
    source?: "agent" | "initiative",
    noticeKey = bubble?.id,
  ): boolean {
    if (bubble?.id === this.displayed?.id) {
      if (bubble && source) this.displayedSource = source;
      this.displayed = bubble;
      return false;
    }
    this.displayed = bubble;
    this.displayedSource = bubble ? (source ?? this.displayedSource) : undefined;
    const notifyAgent = source === "agent" && noticeKey !== undefined &&
      (bubble?.state === "waiting" || bubble?.state === "error") && !this.notified.includes(noticeKey);
    if (notifyAgent) this.remember(this.notified, noticeKey);
    this.onBubble(bubble, notifyAgent);
    return true;
  }
}
