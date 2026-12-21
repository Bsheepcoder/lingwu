/**
 * 观察授权：`userData/authorizations.json`。
 *
 * 这一层只管理“用户允许角色看什么”的凭据，不做截图、不判断窗口是否还活着
 * （窗口能力接进来后再通过 `invalidateTarget` 作废）。
 *
 * 两种用法：
 *  - `once`：一次性机会，观察一次就作废（旧语义，保留兼容）；
 *  - `standing`：持续授权。用户开启后角色可以反复观察，直到撤销/过期。
 *
 * 三条纪律：
 *  - **消耗必须是原子的**：并发两次 `consume` 只能成功一次，且成功返回前
 *    已经落盘，重启后不会复活；
 *  - **状态只由这里改**：available → consumed / revoked / expired，revision 每次递增；
 *  - **只存目标标识**：target 是不透明字符串（窗口 id / `screen:primary`），
 *    不存标题、截图或网页内容。
 */

import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  consumeAuthorization,
  isStandingGrant,
  revokeAuthorization,
  type AuthorizationProblem,
  type AuthorizationScope,
  type AuthorizationUsage,
  type OneTimeAuthorization,
} from "@desktop-pet/core";

import { writeFileAtomic } from "./atomic-file";
import { SCREEN_TARGET_PRIMARY } from "./window-sources";

const FORMAT = "lingwu-authorizations";
const VERSION = 1;
const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;
/** 持续授权的默认有效期：一天。用户可续，撤销即时生效。 */
const DEFAULT_STANDING_TTL_MS = 24 * 60 * 60_000;

export interface AuthorizationStoreIssue {
  event: "authorization-read-failed" | "authorization-corrupt" | "authorization-write-failed";
  error: Error;
  file: string;
  backupPath?: string;
}

export interface IssueAuthorizationInput {
  modelTarget?: string;
  allowProactive?: boolean;
  isCurrent?: () => boolean;
  characterId: string;
  actionId: string;
  target: string;
  ttlMs?: number;
  /** 缺省按 `standing` 处理：现在的主路径是“开了就能一直看”。 */
  usage?: AuthorizationUsage;
  /** 缺省按 `window` 处理。 */
  scope?: AuthorizationScope;
}

export interface ConsumeAuthorizationInput {
  isCurrent?: () => boolean;
  id: string;
  characterId: string;
  actionId: string;
  /** 方案里记录的 revision；不匹配说明授权已经被换过。 */
  revision?: number;
}

export interface SyncManagedScreenObservationInput {
  characterId?: string;
  modelTarget?: string;
  enabled: boolean;
  allowProactive?: boolean;
}

export type ConsumeAuthorizationResult =
  | { ok: true; authorization: OneTimeAuthorization }
  | { ok: false; reason: AuthorizationProblem };

interface StoreDoc {
  format: typeof FORMAT;
  version: typeof VERSION;
  authorizations: OneTimeAuthorization[];
}

export class AuthorizationStore {
  private items = new Map<string, OneTimeAuthorization>();
  private loaded = false;
  private blockedError: Error | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(
    private readonly file: string,
    private readonly onIssue?: (issue: AuthorizationStoreIssue) => void,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? (() => Date.now());
  }

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        this.items.clear();
        this.loaded = true;
        return;
      }
      this.blockedError = error instanceof Error ? error : new Error(String(error));
      this.report("authorization-read-failed", this.blockedError);
      this.loaded = true;
      return;
    }

    try {
      const parsed = JSON.parse(text) as unknown;
      const doc = parseDoc(parsed);
      if (!doc) throw new Error("授权文件格式或版本不受支持");
      this.items = new Map(doc.authorizations.map((item) => [item.id, item]));
      this.blockedError = undefined;
    } catch (error) {
      await this.recoverCorrupt(error instanceof Error ? error : new Error(String(error)));
    }
    this.loaded = true;
  }

  /** 返回时会按当前时间把过期的 available 归一成 expired，不改磁盘。 */
  get(id: string): OneTimeAuthorization | undefined {
    const item = this.items.get(id);
    return item ? this.refresh(item) : undefined;
  }

  list(characterId?: string): OneTimeAuthorization[] {
    const all = [...this.items.values()].map((item) => this.refresh(item));
    return (characterId ? all.filter((item) => item.characterId === characterId) : all).sort(
      (a, b) => b.issuedAt - a.issuedAt || a.id.localeCompare(b.id),
    );
  }

  /** 签发一次观察机会；target 由窗口/屏幕能力提供，这里不解释内容。 */
  async issue(input: IssueAuthorizationInput): Promise<OneTimeAuthorization> {
    const characterId = input.characterId.trim();
    const actionId = input.actionId.trim();
    const target = input.target.trim();
    if (!characterId) throw new Error("授权必须绑定角色实例");
    if (!actionId) throw new Error("授权必须绑定动作");
    if (!target) throw new Error("授权必须绑定目标窗口");

    return this.mutate((items) => {
      if (input.isCurrent && !input.isCurrent()) throw new Error("授权上下文已变更，请重新选择");
      const now = this.now();
      // 同一角色、同一动作、同一目标只保留一份可用机会：
      // 重复授予是替换，不是叠加，避免界面上出现两条“可用”。
      for (const [id, item] of items) {
        if (
          item.status === "available" &&
          item.characterId === characterId &&
          item.actionId === actionId &&
          item.target === target &&
          item.expiresAt > now
        ) {
          items.set(id, { ...item, status: "expired", revision: item.revision + 1 });
        }
      }
      const usage: AuthorizationUsage = input.usage === "once" ? "once" : "standing";
      const scope: AuthorizationScope = input.scope === "screen" ? "screen" : "window";
      const fallbackTtl = usage === "standing" ? DEFAULT_STANDING_TTL_MS : DEFAULT_TTL_MS;
      const ttl = Math.max(1, Math.min(MAX_TTL_MS, input.ttlMs ?? fallbackTtl));
      const authorization: OneTimeAuthorization = {
        id: `auth-${randomUUID()}`,
        revision: 1,
        characterId,
        actionId,
        target,
        issuedAt: now,
        expiresAt: now + ttl,
        status: "available",
        usage,
        scope,
        ...(input.modelTarget ? { modelTarget: input.modelTarget } : {}),
        ...(usage === "standing" && input.allowProactive === true ? { allowProactive: true } : {}),
      };
      items.set(authorization.id, authorization);
      return { result: { ...authorization }, changed: true };
    });
  }

  /** 撤销；已消耗的授权保持 consumed，不倒退。 */
  async revoke(id: string): Promise<OneTimeAuthorization | undefined> {
    return this.mutate((items) => {
      const current = items.get(id);
      if (!current) return { result: undefined, changed: false };
      const refreshed = this.refresh(current);
      if (refreshed.status !== "available") {
        return { result: { ...refreshed }, changed: false };
      }
      const revoked = revokeAuthorization(refreshed);
      items.set(id, revoked);
      return { result: { ...revoked }, changed: true };
    });
  }

  async revokeObservations(roleId: string): Promise<void> {
    return this.mutate((items) => {
      let changed = false;
      for (const [id, item] of items) {
        if (item.characterId !== roleId || item.actionId !== "window.observe" || this.refresh(item).status !== "available") continue;
        items.set(id, revokeAuthorization(item));
        changed = true;
      }
      return { result: undefined, changed };
    });
  }

  async reconcileObservations(modelTarget: string | undefined, restarted = false): Promise<void> {
    return this.mutate(items => {
      let changed = false;
      for (const [id, item] of items) {
        if (item.actionId !== "window.observe" || item.status !== "available") continue;
        const uncertainWindow = restarted && item.scope !== "screen";
        if (!uncertainWindow && (!item.modelTarget || item.modelTarget === modelTarget)) continue;
        items.set(id, {
          ...item,
          status: uncertainWindow ? "expired" : item.status,
          revision: item.revision + 1,
          modelTarget: undefined,
          allowProactive: undefined,
        });
        changed = true;
      }
      return { result: undefined, changed };
    });
  }

  /**
   * 产品级屏幕权限的授权投影。
   *
   * 设置页不再让用户逐窗口授权：权限开启时，仅为当前角色与模型维护一份
   * `screen:primary` 持续授权；关闭、换角色或换模型时立即让旧授权失效。
   * 这里仍保留完整的落盘、revision 与模型绑定校验，避免绕过观察网关。
   */
  async syncManagedScreenObservation(
    input: SyncManagedScreenObservationInput,
  ): Promise<OneTimeAuthorization | undefined> {
    return this.mutate((items) => {
      const now = this.now();
      const enabled = Boolean(
        input.enabled &&
        input.characterId?.trim() &&
        input.modelTarget?.trim(),
      );
      const matches = (item: OneTimeAuthorization): boolean =>
        enabled &&
        item.characterId === input.characterId?.trim() &&
        item.actionId === "window.observe" &&
        item.target === SCREEN_TARGET_PRIMARY &&
        item.scope === "screen" &&
        item.usage === "standing" &&
        item.modelTarget === input.modelTarget?.trim() &&
        (input.allowProactive !== true || item.allowProactive === true);

      let chosenId: string | undefined;
      let changed = false;
      const available = [...items.values()]
        .filter((item) => item.actionId === "window.observe" && this.refresh(item).status === "available")
        .sort((left, right) => right.issuedAt - left.issuedAt || left.id.localeCompare(right.id));
      for (const item of available) {
        const fresh = this.refresh(item);
        if (!chosenId && matches(fresh)) {
          chosenId = fresh.id;
          continue;
        }
        items.set(fresh.id, {
          ...fresh,
          status: "expired",
          revision: fresh.revision + 1,
        });
        changed = true;
      }

      if (chosenId) {
        const current = this.refresh(items.get(chosenId)!);
        if (current.expiresAt - now > 6 * 60 * 60_000) {
          return { result: { ...current }, changed };
        }
        const renewed: OneTimeAuthorization = {
          ...current,
          expiresAt: now + DEFAULT_STANDING_TTL_MS,
          revision: current.revision + 1,
        };
        items.set(current.id, renewed);
        return { result: { ...renewed }, changed: true };
      }

      if (!enabled) return { result: undefined, changed };

      const characterId = input.characterId!.trim();
      const modelTarget = input.modelTarget!.trim();
      const authorization: OneTimeAuthorization = {
        id: `auth-${randomUUID()}`,
        revision: 1,
        characterId,
        actionId: "window.observe",
        target: SCREEN_TARGET_PRIMARY,
        issuedAt: now,
        expiresAt: now + DEFAULT_STANDING_TTL_MS,
        status: "available",
        usage: "standing",
        scope: "screen",
        modelTarget,
        ...(input.allowProactive === true ? { allowProactive: true } : {}),
      };
      items.set(authorization.id, authorization);
      return { result: { ...authorization }, changed: true };
    });
  }

  /**
   * 延长一份持续授权的有效期。
   *
   * 只对 `available` 的授权有效；一次性授权过期后不能复活（那是“重新授予”）。
   */
  async extend(id: string, ttlMs: number): Promise<OneTimeAuthorization | undefined> {
    return this.mutate((items) => {
      const current = items.get(id);
      if (!current) return { result: undefined, changed: false };
      const refreshed = this.refresh(current);
      if (refreshed.status !== "available" || !isStandingGrant(refreshed)) return { result: { ...refreshed }, changed: false };
      const ttl = Math.max(1, Math.min(MAX_TTL_MS, ttlMs));
      const next: OneTimeAuthorization = {
        ...refreshed,
        expiresAt: this.now() + ttl,
        revision: refreshed.revision + 1,
      };
      items.set(id, next);
      return { result: { ...next }, changed: true };
    });
  }

  /** 当前角色是否有一份可用的持续观察授权（气泡/定时观察的前置条件）。 */
  standing(characterId: string, actionId = "window.observe"): OneTimeAuthorization | undefined {
    return this.list(characterId).find(
      (item) =>
        item.actionId === actionId &&
        item.status === "available" &&
        isStandingGrant(item),
    );
  }

  /**
   * 目标窗口失效：把该角色在该目标上的可用授权全部作废。
   * 不处理其他角色或别的窗口，避免一次换窗把所有授权清空。
   */
  async invalidateTarget(characterId: string, target: string, expected?: { id: string; revision: number }): Promise<number> {
    return this.mutate((items) => {
      let changed = 0;
      for (const [id, item] of items) {
        if (
          (!expected || (id === expected.id && item.revision === expected.revision)) &&
          item.characterId === characterId &&
          item.target === target &&
          this.refresh(item).status === "available"
        ) {
          items.set(id, { ...this.refresh(item), status: "expired", revision: item.revision + 1 });
          changed += 1;
        }
      }
      return { result: changed, changed: changed > 0 };
    });
  }

  /**
   * 原子消耗：校验身份/revision/有效期/状态，成功时先更新内存与磁盘，再返回。
   * 观察动作必须在拿到成功结果之后才开始。
   */
  async consume(input: ConsumeAuthorizationInput): Promise<ConsumeAuthorizationResult> {
    return this.mutate<ConsumeAuthorizationResult>((items) => {
      if (input.isCurrent && !input.isCurrent()) return { result: { ok: false, reason: "unavailable" }, changed: false };
      const current = items.get(input.id);
      const refreshed = current ? this.refresh(current) : undefined;
      const consumed = consumeAuthorization(
        refreshed,
        {
          id: input.id,
          characterId: input.characterId,
          actionId: input.actionId,
          ...(input.revision !== undefined ? { revision: input.revision } : {}),
        },
        this.now(),
      );
      if (!consumed.ok) {
        return { result: consumed, changed: false };
      }
      items.set(input.id, { ...consumed.authorization });
      return { result: consumed, changed: true };
    });
  }

  private refresh(item: OneTimeAuthorization): OneTimeAuthorization {
    if (item.status === "available" && this.now() >= item.expiresAt) {
      return { ...item, status: "expired" };
    }
    return { ...item };
  }

  private async mutate<T>(fn: (items: Map<string, OneTimeAuthorization>) => { result: T; changed: boolean }): Promise<T> {
    const run = this.writeChain.catch(() => undefined).then(async () => {
      if (!this.loaded) await this.load();
      if (this.blockedError) throw this.blockedError;
      const candidate = new Map(this.items);
      const outcome = fn(candidate);
      if (!outcome.changed) return outcome.result;
      try {
        await this.persist(candidate);
        this.items = candidate;
        return outcome.result;
      } catch (error) {
        this.report("authorization-write-failed", error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
    });
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persist(items: Map<string, OneTimeAuthorization>): Promise<void> {
    const doc: StoreDoc = {
      format: FORMAT,
      version: VERSION,
      authorizations: [...items.values()],
    };
    await writeFileAtomic(this.file, `${JSON.stringify(doc, null, 2)}\n`);
  }

  private async recoverCorrupt(error: Error): Promise<void> {
    this.items.clear();
    const backupPath = `${this.file}.corrupt.${Date.now()}-${randomUUID().slice(0, 8)}`;
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      if (!existsSync(this.file)) throw new Error("授权文件不存在");
      await copyFile(this.file, backupPath, constants.COPYFILE_EXCL);
      this.report("authorization-corrupt", error, backupPath);
      await this.persist(this.items);
    } catch (backupError) {
      this.blockedError = backupError instanceof Error ? backupError : new Error(String(backupError));
      this.report("authorization-corrupt", error);
      this.report("authorization-read-failed", this.blockedError);
    }
  }

  private report(event: AuthorizationStoreIssue["event"], error: Error, backupPath?: string): void {
    this.onIssue?.({
      event,
      error,
      file: this.file,
      ...(backupPath ? { backupPath } : {}),
    });
  }
}

function parseDoc(value: unknown): StoreDoc | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.format !== FORMAT || raw.version !== VERSION) return undefined;
  if (!Array.isArray(raw.authorizations)) return undefined;
  const authorizations: OneTimeAuthorization[] = [];
  for (const item of raw.authorizations) {
    const parsed = parseAuthorization(item);
    if (parsed) authorizations.push(parsed);
  }
  return { format: FORMAT, version: VERSION, authorizations };
}

function parseAuthorization(value: unknown): OneTimeAuthorization | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || !raw.id.trim()) return undefined;
  if (typeof raw.characterId !== "string" || !raw.characterId.trim()) return undefined;
  if (typeof raw.actionId !== "string" || !raw.actionId.trim()) return undefined;
  if (typeof raw.target !== "string" || !raw.target.trim()) return undefined;
  if (typeof raw.revision !== "number" || !Number.isFinite(raw.revision)) return undefined;
  if (typeof raw.issuedAt !== "number" || !Number.isFinite(raw.issuedAt)) return undefined;
  if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return undefined;
  const status = raw.status;
  if (status !== "available" && status !== "consumed" && status !== "revoked" && status !== "expired") return undefined;
  const usage: AuthorizationUsage = raw.usage === "standing" ? "standing" : "once";
  const scope: AuthorizationScope = raw.scope === "screen" ? "screen" : "window";
  return {
    id: raw.id.trim(),
    revision: Math.max(1, Math.floor(raw.revision)),
    characterId: raw.characterId.trim(),
    actionId: raw.actionId.trim(),
    target: raw.target.trim(),
    issuedAt: raw.issuedAt,
    expiresAt: raw.expiresAt,
    status,
    usage,
    scope,
    ...(typeof raw.modelTarget === "string" && raw.modelTarget ? { modelTarget: raw.modelTarget } : {}),
    ...(usage === "standing" && raw.allowProactive === true ? { allowProactive: true } : {}),
    ...(typeof raw.consumedAt === "number" && Number.isFinite(raw.consumedAt)
      ? { consumedAt: raw.consumedAt }
      : {}),
    ...(typeof raw.lastUsedAt === "number" && Number.isFinite(raw.lastUsedAt)
      ? { lastUsedAt: raw.lastUsedAt }
      : {}),
  };
}

function isErrno(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === code);
}
