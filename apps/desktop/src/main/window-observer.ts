/**
 * 受限窗口观察能力：只观察用户已经授权的那一个窗口。
 *
 * 这一层是“能力执行器”，不是表现层：
 *  - 模型只能提交 `window.observe` 这个动作，不能带 target/windowId；
 *  - target 只能来自授权存储；
 *  - 先校验窗口仍有效，再原子消耗授权，最后才调用观察实现；
 *  - 失败不重试、不退回整屏；一次授权对应一次尝试。
 *
 * 真正的截图/窗口识别由 `WindowObservationProvider` 实现（后续走单一 MCP 网关），
 * 本文件不 import electron，也不接触原始截图，因此可以用假实现完整单测。
 */

import { authorizationProblem, type Decision } from "@desktop-pet/core";

import type { AuthorizationStore } from "./authorization-store";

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
  | { ok: true; observation: WindowObservation }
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

  async observe(decision: Decision, signal?: AbortSignal): Promise<WindowObservationResult> {
    if (decision.decision !== "act" || decision.actionId !== "window.observe") {
      return { ok: false, reason: "not_observation" };
    }
    const ref = decision.identity.authorization;
    if (!ref) return { ok: false, reason: "missing_authorization" };

    const now = this.now();
    const authorization = this.options.authorizations.get(ref.id);
    const problem = authorizationProblem(
      authorization,
      {
        id: ref.id,
        characterId: decision.identity.characterId,
        actionId: "window.observe",
        revision: ref.revision,
      },
      now,
    );
    if (!authorization || problem === "missing") {
      return { ok: false, reason: "missing_authorization" };
    }
    if (problem) return { ok: false, reason: problem };

    if (signal?.aborted) return { ok: false, reason: "cancelled" };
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
      if (!valid) {
        await this.options.authorizations.invalidateTarget(
          authorization.characterId,
          authorization.target,
        );
        return { ok: false, reason: "target_invalid" };
      }
    }

    // 先消耗、后观察：成功后授权已经落盘，崩溃/重启不会复活。
    const consumed = await this.options.authorizations.consume({
      id: ref.id,
      characterId: decision.identity.characterId,
      actionId: "window.observe",
      revision: ref.revision,
    });
    if (!consumed.ok) {
      return {
        ok: false,
        reason: consumed.reason === "missing" ? "missing_authorization" : consumed.reason,
      };
    }

    if (signal?.aborted) return { ok: false, reason: "cancelled" };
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

    if (observation.target !== consumed.authorization.target) {
      return {
        ok: false,
        reason: "provider_failed",
        message: "观察结果与授权目标不一致，已丢弃",
      };
    }
    return { ok: true, observation };
  }
}
