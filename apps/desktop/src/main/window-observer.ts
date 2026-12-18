/**
 * 受限观察能力：只观察用户已经授权的那一个目标。
 *
 * 这一层是“能力执行器”，不是表现层：
 *  - 模型只能提交 `window.observe` 这个动作，不能带 target/screen；
 *  - target 只能来自授权存储；
 *  - 先校验目标仍有效，再原子消耗/登记使用，最后才调用观察实现；
 *  - 一次性授权失败不重试；持续授权可以反复使用，直到撤销/过期。
 *
 * 真正的截图/窗口识别由 `WindowObservationProvider` 实现（后续走单一 MCP 网关），
 * 本文件不 import electron，也不接触原始截图，因此可以用假实现完整单测。
 */

import { authorizationProblem, type Decision, type OneTimeAuthorization } from "@desktop-pet/core";

import type { RoleStamp } from "../shared/ipc";
import type { AuthorizationStore } from "./authorization-store";
import { isScreenTarget } from "./window-sources";

export interface WindowObservation {
  /** 必须与授权里的 target 一致；调用方会核对，防止实现方换目标。 */
  target: string;
  summary: string;
  observedAt: number;
  expiresAt: number;
  /** 只在这条链路的内存里存在；不落盘、不进入日志。 */
  image?: Uint8Array;
}

export interface WindowObservationProvider {
  /**
   * 只观察指定 target。实现方不得自行枚举窗口、截全屏或换目标；
   * 失败直接抛错，由本层转成明确结果，不在这里重试。
   */
  observe(target: string, signal?: AbortSignal): Promise<WindowObservation>;
}

export interface WindowTargetResolver {
  /** 窗口关闭/换窗后返回 false；目标失效时授权会被作废。 */
  isValid(target: string): boolean | Promise<boolean>;
}

export interface WindowObserverOptions {
  authorizations: AuthorizationStore;
  provider: WindowObservationProvider;
  targetResolver?: WindowTargetResolver;
  now?: () => number;
}

export type WindowObservationResult =
  | { ok: true; observation: WindowObservation; receipt: OneTimeAuthorization }
  | {
      ok: false;
      reason:
        | "not_observation"
        | "missing_authorization"
        | "mismatch"
        | "expired"
        | "unavailable"
        | "target_invalid"
        | "target_unknown"
        | "provider_failed"
        | "cancelled";
      message?: string;
    };

export class AuthorizedWindowObserver {
  private readonly now: () => number;

  constructor(private readonly options: WindowObserverOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  async observe(decision: Decision, signal?: AbortSignal, isCurrent?: () => boolean): Promise<WindowObservationResult> {
    if (decision.decision !== "act" || decision.actionId !== "window.observe") {
      return { ok: false, reason: "not_observation" };
    }
    const ref = decision.identity.authorization;
    if (!ref) return { ok: false, reason: "missing_authorization" };
    return this.capture(decision.identity.characterId, ref, signal,
      () => this.now() < decision.expiresAt && (isCurrent?.() ?? true));
  }

  async capture(
    roleId: string,
    ref: { id: string; revision: number },
    signal?: AbortSignal,
    isCurrent?: () => boolean,
  ): Promise<WindowObservationResult> {
    const allowed = () => !signal?.aborted && (isCurrent?.() ?? true);
    if (!allowed()) return { ok: false, reason: "cancelled" };
    const now = this.now();
    const authorization = this.options.authorizations.get(ref.id);
    const problem = authorizationProblem(
      authorization,
      {
        id: ref.id,
        characterId: roleId,
        actionId: "window.observe",
        revision: ref.revision,
      },
      now,
    );
    if (!authorization || problem === "missing") {
      return { ok: false, reason: "missing_authorization" };
    }
    if (problem) return { ok: false, reason: problem };

    // 作用域只能收紧不能放宽：窗口授权不能被用来截整屏。
    if ((authorization.scope === "screen") !== isScreenTarget(authorization.target)) {
      return { ok: false, reason: "mismatch" };
    }
    if (this.options.targetResolver) {
      let valid: boolean;
      try {
        valid = await this.options.targetResolver.isValid(authorization.target);
      } catch (error) {
        // 列表/权限抖动不等于窗口失效：不消耗、不作废，明确告诉上层“无法确认”。
        return {
          ok: false,
          reason: "target_unknown",
          message: error instanceof Error ? error.message : String(error),
        };
      }
      if (!allowed()) return { ok: false, reason: "cancelled" };
      if (!valid) {
        await this.options.authorizations.invalidateTarget(
          authorization.characterId,
          authorization.target,
          ref,
        );
        return { ok: false, reason: "target_invalid" };
      }
    }

    // 先登记使用、后观察：一次性授权的消耗已落盘，崩溃/重启不会复活；
    // 持续授权只记录最近使用时间，可以继续反复观察。
    const consumed = await this.options.authorizations.consume({
      id: ref.id,
      characterId: roleId,
      actionId: "window.observe",
      revision: ref.revision,
      isCurrent: allowed,
    });
    if (!consumed.ok) {
      return {
        ok: false,
        reason: consumed.reason === "missing" ? "missing_authorization" : consumed.reason,
      };
    }

    const receipt = consumed.authorization;
    if (!allowed() || !this.validReceipt(receipt)) return { ok: false, reason: "cancelled" };
    let observation: WindowObservation;
    try {
      observation = await this.options.provider.observe(
        consumed.authorization.target,
        signal,
      );
    } catch (error) {
      return {
        ok: false,
        reason: "provider_failed",
        message: error instanceof Error ? error.message : String(error),
      };
    }

    if (!allowed() || !this.validReceipt(receipt) || observation.expiresAt <= this.now()) {
      return { ok: false, reason: "cancelled" };
    }
    if (observation.target !== receipt.target) {
      return {
        ok: false,
        reason: "provider_failed",
        message: "观察结果与授权目标不一致，已丢弃",
      };
    }
    return { ok: true, observation, receipt };
  }

  validReceipt(receipt: OneTimeAuthorization, expiresAt = Infinity): boolean {
    const stored = this.options.authorizations.get(receipt.id);
    return stored?.revision === receipt.revision && stored.target === receipt.target &&
      stored.characterId === receipt.characterId && stored.actionId === "window.observe" &&
      stored.status === (receipt.usage === "standing" ? "available" : "consumed") && this.now() < Math.min(stored.expiresAt, expiresAt);
  }
}

type ObservationPurpose = "preview" | "chat" | "proactive";

interface ObservationGatewayOptions {
  current: () => RoleStamp | undefined;
  targetFingerprint: () => string | undefined;
  authorizations: AuthorizationStore;
  observer: AuthorizedWindowObserver;
  now?: () => number;
}

export class ObservationGateway {
  private epoch = 0;
  private readonly pending = new WeakMap<OneTimeAuthorization, () => boolean>();
  private recent?: { observation: WindowObservation; valid: () => boolean };
  private expiryTimer?: NodeJS.Timeout;

  constructor(private readonly options: ObservationGatewayOptions) {}

  requestIsCurrent(): () => boolean {
    const expected = this.options.current();
    const epoch = this.epoch;
    return () => {
      const current = this.options.current();
      return !!current && epoch === this.epoch && current.roleId === expected?.roleId &&
        current.activationEpoch === expected.activationEpoch && current.profileRevision === expected.profileRevision &&
        current.runtimeNonce === expected.runtimeNonce;
    };
  }

  invalidate(): void {
    this.epoch += 1;
    this.clear();
  }

  clear(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    this.recent = undefined;
  }

  remember(observation: WindowObservation, receipt: OneTimeAuthorization): void {
    const guard = this.pending.get(receipt);
    this.pending.delete(receipt);
    if (!guard || observation.target !== receipt.target) return;
    const now = this.options.now?.() ?? Date.now();
    const expiresAt = Math.min(observation.expiresAt, receipt.expiresAt, now + 60_000);
    const valid = () => guard() && this.options.observer.validReceipt(receipt, expiresAt);
    if (expiresAt <= now || !valid()) return;
    this.clear();
    this.recent = { observation: { ...observation, expiresAt }, valid };
    this.expiryTimer = setTimeout(() => this.clear(), expiresAt - now);
    this.expiryTimer.unref?.();
  }

  latest(): WindowObservation | undefined {
    if (this.recent && !this.recent.valid()) this.clear();
    return this.recent?.observation;
  }

  private permits(grant: OneTimeAuthorization, purpose: ObservationPurpose): boolean {
    if (grant.actionId !== "window.observe") return false;
    if (purpose === "preview") return true;
    if (!grant.modelTarget || grant.modelTarget !== this.options.targetFingerprint()) return false;
    return purpose === "chat" || (grant.usage === "standing" && grant.allowProactive === true);
  }

  available(purpose: ObservationPurpose): OneTimeAuthorization | undefined {
    const stamp = this.options.current();
    if (!stamp) return undefined;
    const choices = this.options.authorizations.list(stamp.roleId)
      .filter(item => item.status === "available" && this.permits(item, purpose));
    return choices.length === 1 ? choices[0] : undefined;
  }

  private guard(purpose: ObservationPurpose, grant: OneTimeAuthorization): () => boolean {
    const current = this.requestIsCurrent();
    return () => current() && this.options.current()?.roleId === grant.characterId && this.permits(grant, purpose);
  }

  async observe(decision: Decision, signal?: AbortSignal, isCurrent?: () => boolean): Promise<WindowObservationResult> {
    const grant = this.available("proactive");
    const ref = decision.identity.authorization;
    if (!grant || ref?.id !== grant.id || ref.revision !== grant.revision) {
      return { ok: false, reason: "missing_authorization" };
    }
    const guard = this.guard("proactive", grant);
    const result = await this.options.observer.observe(decision, signal, () => guard() && (isCurrent?.() ?? true));
    if (result.ok) this.pending.set(result.receipt, guard);
    return result;
  }

  async capture(purpose: "preview" | "chat", grant: OneTimeAuthorization, signal?: AbortSignal) {
    const selected = this.available(purpose);
    if (!selected || selected.id !== grant.id || selected.revision !== grant.revision) {
      return { ok: false, reason: "missing_authorization", message: "请重新选择授权目标" } as const;
    }
    const guard = this.guard(purpose, selected);
    const result = await this.options.observer.capture(selected.characterId, selected, signal, guard);
    if (!result.ok) return result;
    const receipt = result.receipt;
    const valid = () => !signal?.aborted && guard() && this.options.observer.validReceipt(receipt, result.observation.expiresAt);
    if (!valid()) return { ok: false, reason: "cancelled", message: "观察上下文已变化" } as const;
    if (purpose === "preview") this.pending.set(receipt, guard);
    return { ...result, isCurrent: valid };
  }
}
