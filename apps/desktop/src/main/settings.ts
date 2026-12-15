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

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

import type {
  CharacterUpdateBehavior,
  GitHubSyncConfig,
  PanelSettings,
  ThemePref,
  AgentSettings,
} from "../shared/ipc";

/** 100% 的基准：技术底线的测量口径（7.2 待机 CPU <2% 就是这个尺寸下量的）。 */
export const BASE_EDGE = 320;
export const SCALE_MIN = 0;
export const SCALE_MAX = 100;
export const SCALE_DEFAULT = 50;

const THEMES: readonly ThemePref[] = ["auto", "light", "dark"];

export function isThemePref(v: unknown): v is ThemePref {
  return typeof v === "string" && (THEMES as readonly string[]).includes(v);
}

const UPDATE_BEHAVIORS: readonly CharacterUpdateBehavior[] = ["notify", "download", "auto"];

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
  const base = { enabled: true, linkedAdapterId: "deepseek-harness" as string | null, adapters: {} as Record<string, { enabled: boolean }> };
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
      // 旧默认：adapters 为空 = 所有内置适配器都启用 → 按默认只保留 DSH
      linked = "deepseek-harness";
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
  theme: "auto",
  scale: SCALE_DEFAULT,
  autostart: false,
  showPet: true,
  tray: true,
  previewCollapsed: false,
  updateCheck: true,
  updateBehavior: "download",
  autoPlay: true,
  agents: { enabled: true, linkedAdapterId: "deepseek-harness", adapters: { "deepseek-harness": { enabled: true } } },
  appAutoUpdate: true,
};

export class SettingsStore {
  private data: PanelSettings = { ...DEFAULTS };
  private pendingWrite: NodeJS.Timeout | undefined;

  constructor(private readonly file: string) {}

  async load(): Promise<PanelSettings> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<PanelSettings>;
      const deviceId = typeof raw.deviceId === "string" && raw.deviceId ? raw.deviceId : randomUUID();
      this.data = {
        theme: isThemePref(raw.theme) ? raw.theme : DEFAULTS.theme,
        scale: isScale(raw.scale) ? raw.scale : DEFAULTS.scale,
        autostart: typeof raw.autostart === "boolean" ? raw.autostart : DEFAULTS.autostart,
        showPet: typeof raw.showPet === "boolean" ? raw.showPet : DEFAULTS.showPet,
        tray: typeof raw.tray === "boolean" ? raw.tray : DEFAULTS.tray,
        previewCollapsed: raw.previewCollapsed === true,
        position: isPoint(raw.position) ? raw.position : undefined,
        characterId: typeof raw.characterId === "string" ? raw.characterId : undefined,
        updateCheck: typeof raw.updateCheck === "boolean" ? raw.updateCheck : DEFAULTS.updateCheck,
        updateBehavior: isUpdateBehavior(raw.updateBehavior)
          ? raw.updateBehavior
          : DEFAULTS.updateBehavior,
        characterUpdateSources: normalizeCharacterUpdateSources(raw.characterUpdateSources),
        autoPlay: typeof raw.autoPlay === "boolean" ? raw.autoPlay : DEFAULTS.autoPlay,
        sync: normalizeSyncConfig(raw.sync),
        agents: normalizeAgents(raw.agents),
        appAutoUpdate:
          typeof raw.appAutoUpdate === "boolean" ? raw.appAutoUpdate : DEFAULTS.appAutoUpdate,
        deviceId,
      };
      // 首次生成设备 id 要落盘：多端同步靠它区分设备
      if (raw.deviceId !== deviceId) this.schedule();
    } catch {
      // 首次启动 / 文件损坏 / 无权限：都当默认值
      this.data = { ...DEFAULTS, deviceId: randomUUID() };
      this.schedule();
    }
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

  setPreviewCollapsed(on: boolean): PanelSettings {
    this.data.previewCollapsed = on;
    this.schedule();
    return this.all();
  }

  setPosition(position: { x: number; y: number }): void {
    this.data.position = position;
    this.schedule();
  }

  setCharacterId(id: string): void {
    this.data.characterId = id;
    this.schedule();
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

  /** 退出前调一次，保证没被 debounce 吞掉。 */
  async flush(): Promise<void> {
    if (this.pendingWrite) clearTimeout(this.pendingWrite);
    this.pendingWrite = undefined;
    await this.write();
  }

  private schedule(): void {
    if (this.pendingWrite) clearTimeout(this.pendingWrite);
    this.pendingWrite = setTimeout(() => {
      this.pendingWrite = undefined;
      void this.write();
    }, 400);
  }

  private async write(): Promise<void> {
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      await writeFile(this.file, JSON.stringify(this.data, null, 2), "utf8");
    } catch (e) {
      // 写不进去不该弹框，也不该影响桌面上的那只
      console.error(`[settings] 写入失败：${String(e)}`);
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
