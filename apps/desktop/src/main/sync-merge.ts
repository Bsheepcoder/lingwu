/**
 * 多端同步的字段级合并。
 *
 * 只合并"用户会调"的七个字段；窗口位置是本机数据，不参与同步。
 * 每个字段带 updatedAt 与设备 id，冲突时按时间取新——同一秒则本机优先。
 *
 * 纯函数，不碰磁盘/网络，单测直接打。
 */

import type {
  GitHubSyncConfig,
  PanelSettings,
  PatternPref,
  SkinPref,
  ThemePref,
} from "../shared/ipc";
import type { AppearancePreferences } from "../shared/appearance";

export type SyncFieldValue = ThemePref | AppearancePreferences | number | boolean | string;

export interface SyncField<T extends SyncFieldValue = SyncFieldValue> {
  value: T;
  at: number;
  by: string;
}

export interface SyncSettingsDoc {
  schema: 1;
  fields: {
    theme?: SyncField<ThemePref>;
    appearance?: SyncField<AppearancePreferences>;
    skin?: SyncField<SkinPref>;
    pattern?: SyncField<PatternPref>;
    scale?: SyncField<number>;
    autostart?: SyncField<boolean>;
    showPet?: SyncField<boolean>;
    characterId?: SyncField<string>;
  };
}

export interface LocalSnapshot {
  appearance?: AppearancePreferences;
  theme: ThemePref;
  skin: SkinPref;
  pattern: PatternPref;
  scale: number;
  autostart: boolean;
  showPet: boolean;
  characterId?: string;
}

export const SYNC_FIELDS = [
  "theme",
  "appearance",
  "skin",
  "pattern",
  "scale",
  "autostart",
  "showPet",
  "characterId",
] as const;
export type SyncFieldName = (typeof SYNC_FIELDS)[number];

export interface SyncSelection {
  settings: boolean;
  characters: boolean;
}

/**
 * 总开关与两个分项一起决定这次同步到底做什么。
 *
 * 关闭总开关时一项都不做——调用方据此完全跳过网络请求。
 */
export function syncSelection(
  config: Pick<GitHubSyncConfig, "enabled" | "syncSettings" | "syncCharacters">,
): SyncSelection {
  if (!config.enabled) return { settings: false, characters: false };
  return {
    settings: config.syncSettings,
    characters: config.syncCharacters,
  };
}

export function snapshotOf(settings: PanelSettings): LocalSnapshot {
  return {
    appearance: settings.appearance,
    theme: settings.theme,
    skin: settings.skin,
    pattern: settings.pattern,
    scale: settings.scale,
    autostart: settings.autostart,
    showPet: settings.showPet,
    characterId: settings.characterId,
  };
}

export interface MergeResult {
  doc: SyncSettingsDoc;
  /** 需要写回本机设置的字段。 */
  apply: Partial<LocalSnapshot>;
  /** 被本机覆盖、需要推回远端的字段。 */
  pushed: SyncFieldName[];
}

/**
 * @param remote 远端文档（首次同步可能为空）
 * @param local 本机当前值
 * @param lastSynced 上次同步时的本机值；用来判断"本机改没改"
 * @param deviceId 本机设备 id（写进字段来源）
 * @param now 当前时间（由调用方注入，便于测试）
 */
export function mergeSettings(
  remote: SyncSettingsDoc | undefined,
  local: LocalSnapshot,
  lastSynced: LocalSnapshot | undefined,
  deviceId: string,
  now: number,
): MergeResult {
  const doc: SyncSettingsDoc = { schema: 1, fields: {} };
  const apply: Partial<LocalSnapshot> = {};
  const pushed: SyncFieldName[] = [];
  // 第一次同步时如果云端已有文档，说明这是"新设备加入"，应以云端为基线。
  // 否则新设备会拿本地默认值覆盖其他设备已经同步好的设置。
  const firstSyncWithRemote = remote !== undefined && lastSynced === undefined;
  const sameValue = (left: unknown, right: unknown): boolean =>
    left === right ||
    (Boolean(left) &&
      Boolean(right) &&
      typeof left === "object" &&
      typeof right === "object" &&
      JSON.stringify(left) === JSON.stringify(right));

  for (const field of SYNC_FIELDS) {
    const localValue = local[field];
    const remoteField = remote?.fields[field];
    const previous = lastSynced?.[field];

    // 本机值是否为"有意见"：首次同步时 undefined 的 characterId 不抢远端
    const localHas = localValue !== undefined;
    // 旧版本的同步基线里没有新增字段（例如皮肤/纹理）。这时本机值只是升级后的
    // 默认值，不能当成用户刚做的修改去覆盖远端；若远端也没有该字段，本地补写即
    // 可，时间戳留在 0，后续任何真实修改都能自然胜出。
    const localChanged =
      lastSynced === undefined
        ? !firstSyncWithRemote && localHas
        : previous === undefined
          ? false
          : !sameValue(localValue, previous);
    const localAt = localChanged ? now : (remoteField?.at ?? 0);
    // 设备时钟可能超前：未来时间戳不能让远端永久压住本机修改。
    const remoteAt = remoteField ? Math.min(remoteField.at, now) : 0;

    const remoteWins =
      remoteField !== undefined && (firstSyncWithRemote || !localChanged || remoteAt > localAt);

    if (remoteWins) {
      const value = remoteField.value;
      if (!sameValue(value, localValue)) apply[field] = value as never;
      (doc.fields as Record<string, SyncField>)[field] = { ...remoteField, at: remoteAt };
      continue;
    }

    if (localHas) {
      const chosen = { value: localValue, at: localAt, by: deviceId } as SyncField;
      (doc.fields as Record<string, SyncField>)[field] = chosen;
      if (!sameValue(remoteField?.value, localValue)) pushed.push(field);
    } else if (remoteField) {
      // 本机没有值但远端有：保留远端
      (doc.fields as Record<string, SyncField>)[field] = { ...remoteField };
      if (!sameValue(remoteField.value, localValue)) apply[field] = remoteField.value as never;
    }
  }

  return { doc, apply, pushed };
}
