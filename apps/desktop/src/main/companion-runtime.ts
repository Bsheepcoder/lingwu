import type { ProactiveStatus, RoleStamp } from "../shared/ipc";
import type { ChatService } from "./chat-service";
import type { InitiativeService } from "./initiative-service";
import type { RoleRuntime } from "./role-runtime";

interface CompanionOptions {
  roles: Pick<RoleRuntime, "current" | "isCurrent">;
  initiatives: Pick<InitiativeService, "runReturn" | "runTimed" | "cancelPending" | "invalidate" | "isPaused" | "setPaused" | "ignoreCurrent">;
  chats: ReadonlyArray<Pick<ChatService, "cancelPending" | "clear">>;
  preferences: () => { proactive?: boolean; proactiveIntervalMin?: number };
  invalidateObservation: () => void;
  onChanged: () => void;
  now?: () => number;
}

export class CompanionRuntime {
  private pending?: symbol;
  private last?: ProactiveStatus["last"];
  private timer?: NodeJS.Timeout;
  private readonly now: () => number;

  constructor(private readonly options: CompanionOptions) {
    this.now = options.now ?? Date.now;
  }

  status(): ProactiveStatus {
    const preferences = this.options.preferences();
    return {
      enabled: preferences.proactive === true,
      intervalMin: preferences.proactiveIntervalMin ?? 0,
      paused: this.options.initiatives.isPaused(),
      ...(this.last ? { last: { ...this.last } } : {}),
    };
  }

  cancel(): void {
    this.pending = undefined;
    this.options.initiatives.cancelPending();
  }

  invalidateObservation(): void {
    this.cancel();
    this.last = undefined;
    this.options.invalidateObservation();
  }

  interrupt(): void {
    this.invalidateObservation();
    for (const chat of this.options.chats) chat.cancelPending();
  }

  roleChanged(stamp: RoleStamp): void {
    this.pending = undefined;
    this.last = undefined;
    this.options.initiatives.invalidate(stamp.roleId);
    this.options.invalidateObservation();
    for (const chat of this.options.chats) chat.clear();
  }

  pause(paused: boolean): void {
    if (paused) this.pending = undefined;
    this.options.initiatives.setPaused(paused);
  }

  ignore(): void {
    if (!this.options.initiatives.ignoreCurrent()) return;
    this.cancel();
    this.last = { at: this.now(), ok: false, reason: "ignored_by_user" };
  }

  async trigger(trigger: "return" | "timed"): Promise<void> {
    const { roles, initiatives } = this.options;
    const stamp = roles.current()?.stamp;
    if (this.pending || !this.options.preferences().proactive || !roles.isCurrent(stamp)) return;
    const request = Symbol(trigger);
    this.pending = request;
    try {
      const result = await (trigger === "return" ? initiatives.runReturn() : initiatives.runTimed());
      if (this.pending !== request || !roles.isCurrent(stamp)) return;
      const summary = result.ok ? normalizeSummary(result.summary) : undefined;
      this.last = {
        at: this.now(),
        ok: result.ok,
        actionId: result.actionId,
        reason: result.reason ?? "accepted",
        ...(summary ? { summary } : {}),
      };
    } catch {
      if (this.pending === request && roles.isCurrent(stamp)) {
        this.last = { at: this.now(), ok: false, reason: "unavailable" };
      }
    } finally {
      if (this.pending === request) {
        this.pending = undefined;
        this.options.onChanged();
      }
    }
  }

  configure(): void {
    this.cancel();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const { proactive, proactiveIntervalMin } = this.options.preferences();
    if (!proactive || !proactiveIntervalMin || proactiveIntervalMin <= 0) return;
    this.timer = setInterval(() => void this.trigger("timed"), proactiveIntervalMin * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.interrupt();
  }
}

function normalizeSummary(value: string | undefined): string | undefined {
  const clean = value
    ?.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return undefined;
  const chars = [...clean];
  return chars.length > 280 ? `${chars.slice(0, 279).join("")}…` : clean;
}
