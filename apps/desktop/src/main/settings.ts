/**
 * 用户设置：`userData/settings.json`。
 *
 * 四条纪律：
 *  1. **读失败不能挡住启动**。文件坏了、权限不对，一律回落默认值并继续跑。
 *  2. **写是"最后一次赢"**。拖滑条会高频进来，用 debounce 合并。
 *  3. **不写不认识的值**。主题只收 auto/light/dark，比例只收 0–100。
 *  4. **对外不出现百分比**。`scale` 只存滑条位置，换算成像素才在 `scaleToEdge`。
 *
 * 面板上不显示数字，但这里必须有一个数——这是"用户看不见的数值"和
 * "不给用户填的数值"的区别。
 */

import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { writeFileAtomic } from "./atomic-file";
import {
  DEFAULT_APPEARANCE,
  migrateLegacyAppearance,
  normalizeAppearance,
  type AppearancePreferences,
} from "../shared/appearance";
import type {
  CharacterUpdateBehavior,
  GitHubSyncConfig,
  PanelSettings,
  PatternPref,
  SkinPref,
  ThemePref,
  AgentSettings,
  LifecycleObserverDetail,
  LifecycleObserverPreference,
  LifecycleObserverPreferences,
  LifecycleObserverStage,
  PermissionSettings,
} from "../shared/ipc";

/** 100% 的基准：技术底线的测量口径（7.2 待机 CPU <2% 就是这个尺寸下量的）。 */
export const BASE_EDGE = 320;
export const SCALE_MIN = 0;
export const SCALE_MAX = 100;
export const SCALE_DEFAULT = 50;

const THEMES: readonly ThemePref[] = ["auto", "light", "dark"];
const SKINS: readonly SkinPref[] = ["jade", "dusk", "blossom", "tide", "violet", "silver"];
const PATTERNS: readonly PatternPref[] = ["none", "dots", "grid", "waves", "diagonal", "aurora"];
export const DEFAULT_PERMISSIONS: PermissionSettings = {
  screenObservation: true,
};

export function isThemePref(v: unknown): v is ThemePref {
  return typeof v === "string" && (THEMES as readonly string[]).includes(v);
}

export function isSkinPref(v: unknown): v is SkinPref {
  return typeof v === "string" && (SKINS as readonly string[]).includes(v);
}

export function isPatternPref(v: unknown): v is PatternPref {
  return typeof v === "string" && (PATTERNS as readonly string[]).includes(v);
}

const UPDATE_BEHAVIORS: readonly CharacterUpdateBehavior[] = ["notify", "download", "auto"];
const LIFECYCLE_OBSERVER_STAGES: readonly LifecycleObserverStage[] = [
  "observe",
  "model",
  "decide",
  "act",
];

export function isUpdateBehavior(v: unknown): v is CharacterUpdateBehavior {
  return typeof v === "string" && (UPDATE_BEHAVIORS as readonly string[]).includes(v);
}

/**
 * 读旧配置时补齐后加的两个分项：
 * 老版本只有 `enabled`，语义是"设置和角色包都同步"，不该在升级后悄悄关掉其一。
 */
export function normalizeSyncConfig(v: unknown): GitHubSyncConfig | undefined {
  if (!v || typeof v !== "object") return undefined;
  const c = v as Partial<GitHubSyncConfig>;
  if (
    typeof c.owner !== "string" ||
    typeof c.repo !== "string" ||
    typeof c.branch !== "string"
  ) {
    return undefined;
  }
  return {
    enabled: typeof c.enabled === "boolean" ? c.enabled : false,
    syncSettings: typeof c.syncSettings === "boolean" ? c.syncSettings : true,
    syncCharacters: typeof c.syncCharacters === "boolean" ? c.syncCharacters : true,
    owner: c.owner.trim(),
    repo: c.repo.trim(),
    branch: c.branch.trim() || "main",
  };
}

/** 迁移多选开关时的固定优先级。 */
const AGENT_LINK_PRIORITY = ["deepseek-harness", "codex", "open-vetta"] as const;

function mirrorAgentAdapters(
  linked: string | null,
  known: Record<string, { enabled: boolean }> = {},
): Record<string, { enabled: boolean }> {
  const ids = new Set(Object.keys(known));
  if (linked) ids.add(linked);
  const out: Record<string, { enabled: boolean }> = {};
  for (const id of [...ids].sort()) out[id] = { enabled: linked === id };
  return out;
}

/**
 * Agent 配置归一化：只保留一个链接槽 linkedAdapterId。
 * 旧版多选 adapters 仅在缺少 linkedAdapterId 时做一次确定性迁移（优先级 + 字典序），
 * 写入时同步维护兼容镜像，旧版本降级不会因此全开。
 */
export function normalizeAgents(v: unknown): AgentSettings {
  const base = {
    enabled: true,
    linkedAdapterId: null as string | null,
    adapters: {} as Record<string, { enabled: boolean }>,
  };
  if (!v || typeof v !== "object") return { ...base, adapters: mirrorAgentAdapters(base.linkedAdapterId) };
  const o = v as Record<string, unknown>;
  const enabled = o.enabled !== false;
  const oldAdapters: Record<string, { enabled: boolean }> = {};
  if (o.adapters && typeof o.adapters === "object") {
    for (const [id, val] of Object.entries(o.adapters as Record<string, unknown>)) {
      if (!id.trim()) continue;
      const isEnabled =
        val && typeof val === "object" && typeof (val as { enabled?: unknown }).enabled === "boolean"
          ? (val as { enabled: boolean }).enabled
          : true;
      oldAdapters[id.trim()] = { enabled: isEnabled };
    }
  }
  let linked: string | null;
  if (Object.prototype.hasOwnProperty.call(o, "linkedAdapterId")) {
    linked = typeof o.linkedAdapterId === "string" && o.linkedAdapterId.trim() ? o.linkedAdapterId.trim() : null;
  } else {
    const ids = Object.keys(oldAdapters);
    const enabledIds = Object.entries(oldAdapters)
      .filter(([, val]) => val.enabled)
      .map(([id]) => id);
    if (ids.length === 0) {
      // 新规则：默认不安装、不链接任何插件。
      linked = null;
    } else if (enabledIds.length === 0) {
      linked = null;
    } else {
      const ordered = [
        ...AGENT_LINK_PRIORITY.filter((id) => enabledIds.includes(id)),
        ...enabledIds.filter((id) => !(AGENT_LINK_PRIORITY as readonly string[]).includes(id)).sort(),
      ];
      linked = ordered[0] ?? null;
    }
  }
  return { enabled, linkedAdapterId: linked, adapters: mirrorAgentAdapters(linked, oldAdapters) };
}

/** 权限项缺省一律开启；只有用户明确关闭才保持关闭。 */
export function normalizePermissions(v: unknown): PermissionSettings {
  const raw = v && typeof v === "object" && !Array.isArray(v)
    ? (v as Partial<PermissionSettings>)
    : undefined;
  return {
    screenObservation: raw?.screenObservation !== false,
  };
}

function normalizeCharacterUpdateSources(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
    if (!key.trim() || typeof value !== "string") continue;
    const url = value.trim();
    if (url) out[key.trim()] = url;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeLifecycleObservers(v: unknown): LifecycleObserverPreferences | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const raw = v as Record<string, unknown>;
  const out: LifecycleObserverPreferences = {};
  for (const stage of LIFECYCLE_OBSERVER_STAGES) {
    const item = raw[stage];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const pref = item as Record<string, unknown>;
    const detail: LifecycleObserverDetail =
      pref.detail === "summary" ? "summary" : "full";
    out[stage] = {
      enabled: pref.enabled !== false,
      detail,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 滑条位置 → 最长边像素。
 *
 * 0 → 160（一半），50 → 320（本来的大小），100 → 480（一倍半）。
 * 两端都留着有用：拖到底不至于把它缩到看不见，拖到头也不至于占半个屏幕。
 */
export function scaleToEdge(pos: number): number {
  const p = Number.isFinite(pos) ? Math.min(SCALE_MAX, Math.max(SCALE_MIN, pos)) : SCALE_DEFAULT;
  return Math.round(BASE_EDGE * (0.5 + p / 100));
}

const DEFAULTS: PanelSettings = {
  appearance: DEFAULT_APPEARANCE,
  theme: "auto",
  skin: "jade",
  pattern: "none",
  scale: SCALE_DEFAULT,
  autostart: false,
  showPet: true,
  tray: true,
  followRoleAppearance: false,
  previewCollapsed: false,
  updateCheck: true,
  updateBehavior: "download",
  autoPlay: true,
  proactive: true,
  proactiveIntervalMin: 0,
  permissions: DEFAULT_PERMISSIONS,
  agents: { enabled: true, linkedAdapterId: null, adapters: {} },
  appAutoUpdate: true,
};

export type SettingsIssueEvent =
  | "settings-read-failed"
  | "settings-corrupt"
  | "settings-backup-failed"
  | "settings-write-failed";

export interface SettingsIssue {
  event: SettingsIssueEvent;
  error: Error;
  file: string;
  backupPath?: string;
}

export interface SettingsWriteState {
  ok: boolean;
  error?: Error;
}

export class SettingsStore {
  private data: PanelSettings = { ...DEFAULTS };
  private pendingWrite: NodeJS.Timeout | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private lastWriteError: Error | undefined;
  /** 读取/备份失败后原文件仍未知，未经备份不得用默认值覆盖。 */
  private writeBlockedError: Error | undefined;

  constructor(
    private readonly file: string,
    private readonly onIssue?: (issue: SettingsIssue) => void,
    private readonly onWriteState?: (state: SettingsWriteState) => void,
  ) {}

  async load(): Promise<PanelSettings> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      this.data = { ...DEFAULTS, deviceId: randomUUID() };
      if (isErrno(error, "ENOENT")) {
        // 首次启动：生成设备 id 并落盘，多端同步靠它区分设备
        this.schedule();
      } else {
        // 读权限错误等不能假定原文件为空，更不能自动覆盖它
        const failure = asError(error);
        this.blockWrites(failure);
        this.report("settings-read-failed", failure);
      }
      return this.all();
    }

    let raw: Partial<PanelSettings>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("settings 顶层不是 JSON 对象");
      }
      raw = parsed as Partial<PanelSettings>;
    } catch (error) {
      this.data = { ...DEFAULTS, deviceId: randomUUID() };
      const backup = await this.backupOriginal("corrupt");
      if (backup.path) {
        // 原件已备份；新配置只有在备份成功后才允许生成
        this.schedule();
      } else {
        this.blockWrites(backup.error ?? asError(error));
      }
      this.report("settings-corrupt", asError(error), backup.path);
      return this.all();
    }

    const deviceId = typeof raw.deviceId === "string" && raw.deviceId ? raw.deviceId : randomUUID();
    const legacyAppearance = migrateLegacyAppearance(
      isThemePref(raw.theme) ? raw.theme : DEFAULTS.theme,
      isSkinPref(raw.skin) ? raw.skin : DEFAULTS.skin,
      false,
    );
    this.data = {
      appearance:
        raw.appearance && typeof raw.appearance === "object"
          ? normalizeAppearance(raw.appearance as Partial<AppearancePreferences>)
          : legacyAppearance,
      theme: isThemePref(raw.theme) ? raw.theme : DEFAULTS.theme,
      skin: isSkinPref(raw.skin) ? raw.skin : DEFAULTS.skin,
      pattern: isPatternPref(raw.pattern) ? raw.pattern : DEFAULTS.pattern,
      scale: isScale(raw.scale) ? raw.scale : DEFAULTS.scale,
      autostart: typeof raw.autostart === "boolean" ? raw.autostart : DEFAULTS.autostart,
      showPet: typeof raw.showPet === "boolean" ? raw.showPet : DEFAULTS.showPet,
      tray: typeof raw.tray === "boolean" ? raw.tray : DEFAULTS.tray,
      previewCollapsed: raw.previewCollapsed === true,
      position: isPoint(raw.position) ? raw.position : undefined,
      characterId: typeof raw.characterId === "string" ? raw.characterId : undefined,
      activeRoleId: typeof raw.activeRoleId === "string" ? raw.activeRoleId : undefined,
      roleSelectionVersion: raw.roleSelectionVersion === 1 ? 1 : undefined,
      followRoleAppearance: raw.followRoleAppearance === true,
      updateCheck: typeof raw.updateCheck === "boolean" ? raw.updateCheck : DEFAULTS.updateCheck,
      updateBehavior: isUpdateBehavior(raw.updateBehavior)
        ? raw.updateBehavior
        : DEFAULTS.updateBehavior,
      characterUpdateSources: normalizeCharacterUpdateSources(raw.characterUpdateSources),
      autoPlay: typeof raw.autoPlay === "boolean" ? raw.autoPlay : DEFAULTS.autoPlay,
      proactive: typeof raw.proactive === "boolean" ? raw.proactive : DEFAULTS.proactive,
      permissions: normalizePermissions(raw.permissions),
      proactiveIntervalMin:
        typeof raw.proactiveIntervalMin === "number" &&
        Number.isFinite(raw.proactiveIntervalMin)
          ? Math.min(60, Math.max(0, Math.round(raw.proactiveIntervalMin)))
          : DEFAULTS.proactiveIntervalMin,
      lifecycleObservers: normalizeLifecycleObservers(raw.lifecycleObservers),
      sync: normalizeSyncConfig(raw.sync),
      agents: normalizeAgents(raw.agents),
      appAutoUpdate:
        typeof raw.appAutoUpdate === "boolean" ? raw.appAutoUpdate : DEFAULTS.appAutoUpdate,
      deviceId,
    };
    // 首次生成设备 id 要落盘：多端同步靠它区分设备
    if (raw.deviceId !== deviceId) this.schedule();
    return this.all();
  }

  all(): PanelSettings {
    return { ...this.data };
  }

  edge(): number {
    return scaleToEdge(this.data.scale);
  }

  setTheme(theme: ThemePref): PanelSettings {
    this.data.theme = theme;
    this.schedule();
    return this.all();
  }

  setSkin(skin: SkinPref): PanelSettings {
    if (isSkinPref(skin)) this.data.skin = skin;
    this.schedule();
    return this.all();
  }

  setPattern(pattern: PatternPref): PanelSettings {
    if (isPatternPref(pattern)) this.data.pattern = pattern;
    this.schedule();
    return this.all();
  }

  setAppearance(patch: Partial<AppearancePreferences>): PanelSettings {
    const previous = this.data.appearance;
    const candidate: Partial<AppearancePreferences> = {
      themeId: patch.themeId ?? previous.themeId,
      mode: patch.mode ?? previous.mode,
      accentId: patch.accentId ?? previous.accentId,
      density: patch.density ?? previous.density,
      motion: patch.motion ?? previous.motion,
    };
    const next = normalizeAppearance(candidate);
    const changed =
      next.themeId !== previous.themeId ||
      next.mode !== previous.mode ||
      next.accentId !== previous.accentId ||
      next.density !== previous.density ||
      next.motion !== previous.motion;
    if (changed) {
      this.data.appearance = next;
      this.schedule();
    }
    return this.all();
  }

  /**
   * 角色定调与应用启动时的恢复共用：整份替换，不做字段拼接。
   * 与 `setAppearance` 分开，避免把「角色建议」误当用户手动修改。
   */
  applyRoleAppearance(next: AppearancePreferences): PanelSettings {
    if (JSON.stringify(this.data.appearance) === JSON.stringify(next)) return this.all();
    this.data.appearance = next;
    this.schedule();
    return this.all();
  }

  restoreAppearance(previous: AppearancePreferences): void {
    this.data.appearance = previous;
  }

  setScale(pos: number): PanelSettings {
    this.data.scale = isScale(pos) ? pos : SCALE_DEFAULT;
    this.schedule();
    return this.all();
  }

  setAutostart(on: boolean): PanelSettings {
    this.data.autostart = on;
    this.schedule();
    return this.all();
  }

  setShowPet(on: boolean): PanelSettings {
    this.data.showPet = on;
    this.schedule();
    return this.all();
  }

  setAutoPlay(on: boolean): PanelSettings {
    this.data.autoPlay = on;
    this.schedule();
    return this.all();
  }

  setTray(on: boolean): PanelSettings {
    this.data.tray = on;
    this.schedule();
    return this.all();
  }

  /**
   * 「跟随角色定调」是本机行为偏好，不进多端同步。
   * 关闭时角色包只作为建议展示，不改变当前主题。
   */
  setFollowRoleAppearance(on: boolean): PanelSettings {
    if (this.data.followRoleAppearance === on) return this.all();
    this.data.followRoleAppearance = on;
    this.schedule();
    return this.all();
  }

  setPreviewCollapsed(on: boolean): PanelSettings {
    this.data.previewCollapsed = on;
    this.schedule();
    return this.all();
  }

  setPosition(position: { x: number; y: number }): void {
    this.data.position = position;
    this.schedule();
  }

  commitRoleSelection(characterId: string, activeRoleId: string | undefined): Promise<void> {
    return this.enqueueWrite({ characterId, activeRoleId: activeRoleId?.trim() || undefined, roleSelectionVersion: 1 });
  }

  /** 全局角色更新偏好；更新地址按角色单独保存。 */
  setUpdatePrefs(patch: {
    updateCheck?: boolean;
    updateBehavior?: CharacterUpdateBehavior;
  }): PanelSettings {
    if (typeof patch.updateCheck === "boolean") this.data.updateCheck = patch.updateCheck;
    if (isUpdateBehavior(patch.updateBehavior)) this.data.updateBehavior = patch.updateBehavior;
    this.schedule();
    return this.all();
  }

  /** 启动后自动检查应用本体更新。 */
  setProactive(on: boolean): PanelSettings {
    this.data.proactive = on;
    this.schedule();
    return this.all();
  }

  /** 屏幕观察权限：关闭后对话与主动链路都不会再取得画面。 */
  setScreenObservation(on: boolean): PanelSettings {
    this.data.permissions = {
      ...normalizePermissions(this.data.permissions),
      screenObservation: on,
    };
    this.schedule();
    return this.all();
  }

  /** 定时主动观察间隔（分钟）；0 表示不轮询。 */
  setProactiveIntervalMin(minutes: number): PanelSettings {
    const value = Number.isFinite(minutes) ? Math.min(60, Math.max(0, Math.round(minutes))) : 0;
    this.data.proactiveIntervalMin = value;
    this.schedule();
    return this.all();
  }

  setLifecycleObserver(
    stage: LifecycleObserverStage,
    patch: Partial<LifecycleObserverPreference>,
  ): PanelSettings {
    if (!LIFECYCLE_OBSERVER_STAGES.includes(stage)) return this.all();
    const current = this.data.lifecycleObservers?.[stage] ?? {
      enabled: true,
      detail: "full" as const,
    };
    this.data.lifecycleObservers = {
      ...(this.data.lifecycleObservers ?? {}),
      [stage]: {
        enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
        detail: patch.detail === "summary" || patch.detail === "full" ? patch.detail : current.detail,
      },
    };
    this.schedule();
    return this.all();
  }

  setAppAutoUpdate(on: boolean): PanelSettings {
    this.data.appAutoUpdate = on;
    this.schedule();
    return this.all();
  }

  /** 某个角色自己的更新通道；传空字符串表示清除覆盖，恢复跟随包内地址。 */
  setCharacterUpdateSource(key: string, url: string): PanelSettings {
    const cleanKey = key.trim();
    if (!cleanKey) return this.all();
    const sources = { ...(this.data.characterUpdateSources ?? {}) };
    const cleanUrl = url.trim();
    if (cleanUrl) sources[cleanKey] = cleanUrl;
    else delete sources[cleanKey];
    this.data.characterUpdateSources = Object.keys(sources).length ? sources : undefined;
    this.schedule();
    return this.all();
  }

  setSync(config: GitHubSyncConfig | undefined): PanelSettings {
    this.data.sync = config ? { ...config } : undefined;
    this.schedule();
    return this.all();
  }

  /** Agent 接入总闸。 */
  setAgentsEnabled(on: boolean): PanelSettings {
    const current = this.data.agents ?? { enabled: true, linkedAdapterId: null, adapters: {} };
    this.data.agents = {
      enabled: on,
      linkedAdapterId: current.linkedAdapterId ?? null,
      adapters: mirrorAgentAdapters(current.linkedAdapterId ?? null, current.adapters),
    };
    this.schedule();
    return this.all();
  }

  /** 单 Agent 链接：传 null 表示断开；同一时间只保留一个。 */
  setAgentLink(adapterId: string | null): PanelSettings {
    const current = this.data.agents ?? { enabled: true, linkedAdapterId: null, adapters: {} };
    const linked = typeof adapterId === "string" && adapterId.trim() ? adapterId.trim() : null;
    this.data.agents = {
      enabled: current.enabled,
      linkedAdapterId: linked,
      adapters: mirrorAgentAdapters(linked, current.adapters),
    };
    this.schedule();
    return this.all();
  }

  /** 兼容旧调用：on=true 等价于链接该适配器；on=false 仅在当前链接是该 id 时断开。 */
  setAgentAdapterEnabled(id: string, on: boolean): PanelSettings {
    const current = this.data.agents;
    if (on) return this.setAgentLink(id);
    if (current?.linkedAdapterId === id) return this.setAgentLink(null);
    return this.all();
  }

  getDeviceId(): string {
    if (!this.data.deviceId) this.data.deviceId = randomUUID();
    return this.data.deviceId;
  }

  /** 退出前调一次，保证没被 debounce 吞掉；返回是否真正落盘成功。 */
  async flush(): Promise<boolean> {
    if (this.pendingWrite) clearTimeout(this.pendingWrite);
    this.pendingWrite = undefined;
    return this.enqueueWrite().then(() => true, () => false);
  }

  /** 最近一次写盘失败；成功写入新文件后清空。 */
  getWriteError(): Error | undefined {
    return this.lastWriteError;
  }

  private schedule(): void {
    if (this.writeBlockedError) return;
    if (this.pendingWrite) clearTimeout(this.pendingWrite);
    this.pendingWrite = setTimeout(() => {
      this.pendingWrite = undefined;
      void this.enqueueWrite().catch(() => undefined);
    }, 400);
  }

  private enqueueWrite(selection?: Pick<PanelSettings, "characterId" | "activeRoleId" | "roleSelectionVersion">): Promise<void> {
    const write = this.writeChain.then(async () => {
      if (!(await this.ensureWriteAllowed())) throw this.lastWriteError;
      try {
        const candidate = selection ? { ...this.data, ...selection } : this.data;
        await writeFileAtomic(this.file, JSON.stringify(candidate, null, 2));
        if (selection) Object.assign(this.data, selection);
        this.lastWriteError = undefined;
        this.notifyWriteState({ ok: true });
      } catch (error) {
        const failure = asError(error);
        this.lastWriteError = failure;
        this.report("settings-write-failed", failure);
        this.notifyWriteState({ ok: false, error: failure });
        throw failure;
      }
    });
    this.writeChain = write.catch(() => undefined);
    return write;
  }

  private blockWrites(error: Error): void {
    this.writeBlockedError = error;
    this.lastWriteError = error;
    this.notifyWriteState({ ok: false, error });
  }

  /**
   * 原文件状态未知时，第一次保存前先留一份备份；备份成功才解除写保护。
   * 文件已不存在则视为可安全创建。
   */
  private async ensureWriteAllowed(): Promise<boolean> {
    if (!this.writeBlockedError) return true;
    if (!existsSync(this.file)) {
      this.writeBlockedError = undefined;
      return true;
    }
    const backup = await this.backupOriginal("blocked");
    if (!backup.path) {
      const failure = backup.error ?? new Error("无法备份现有设置文件");
      this.lastWriteError = failure;
      this.notifyWriteState({ ok: false, error: failure });
      return false;
    }
    this.writeBlockedError = undefined;
    return true;
  }

  private async backupOriginal(
    label: "corrupt" | "blocked",
  ): Promise<{ path?: string; error?: Error }> {
    const parsed = path.parse(this.file);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = path.join(
      parsed.dir,
      `${parsed.name}.${label}.${stamp}-${randomUUID().slice(0, 8)}${parsed.ext || ".json"}`,
    );
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      await copyFile(this.file, backupPath, constants.COPYFILE_EXCL);
      return { path: backupPath };
    } catch (error) {
      const failure = asError(error);
      this.report("settings-backup-failed", failure);
      return { error: failure };
    }
  }

  private report(event: SettingsIssueEvent, error: Error, backupPath?: string): void {
    const issue: SettingsIssue = {
      event,
      error,
      file: this.file,
      ...(backupPath ? { backupPath } : {}),
    };
    if (this.onIssue) {
      try {
        this.onIssue(issue);
      } catch {
        /* 上报失败不能反过来打断设置保存 */
      }
    } else if (event !== "settings-corrupt" && event !== "settings-backup-failed") {
      console.error(`[settings] ${event}：${String(error)}`);
    }
  }

  private notifyWriteState(state: SettingsWriteState): void {
    if (!this.onWriteState) return;
    try {
      this.onWriteState(state);
    } catch {
      /* 状态通知失败不能反过来打断设置保存 */
    }
  }
}

function isScale(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= SCALE_MIN && v <= SCALE_MAX;
}

function isPoint(v: unknown): v is { x: number; y: number } {
  if (!v || typeof v !== "object") return false;
  const p = v as { x?: unknown; y?: unknown };
  return Number.isFinite(p.x) && Number.isFinite(p.y);
}

function isErrno(error: unknown, code: string): boolean {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function asError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(String(error));
}
