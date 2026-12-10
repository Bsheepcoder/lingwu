/**
 * 多端同步的字段级合并。
 *
 * 只合并"用户会调"的五个字段；窗口位置是本机数据，不参与同步。
 * 每个字段带 updatedAt 与设备 id，冲突时按时间取新——同一秒则本机优先。
 *
 * 纯函数，不碰磁盘/网络，单测直接打。
 */

import type { PanelSettings, ThemePref } from "../shared/ipc";

export type SyncFieldValue = ThemePref | number | boolean | string;

export interface SyncField<T extends SyncFieldValue = SyncFieldValue> {
  value: T;
  at: number;
  by: string;
}

export interface SyncSettingsDoc {
  schema: 1;
  fields: {
    theme?: SyncField<ThemePref>;
    scale?: SyncField<number>;
    autostart?: SyncField<boolean>;
    showPet?: SyncField<boolean>;
    characterId?: SyncField<string>;
  };
}

export interface LocalSnapshot {
  theme: ThemePref;
  scale: number;
  autostart: boolean;
  showPet: boolean;
  characterId?: string;
}

export const SYNC_FIELDS = ["theme", "scale", "autostart", "showPet", "characterId"] as const;
export type SyncFieldName = (typeof SYNC_FIELDS)[number];

export function snapshotOf(settings: PanelSettings): LocalSnapshot {
  return {
    theme: settings.theme,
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

  for (const field of SYNC_FIELDS) {
    const localValue = local[field];
    const remoteField = remote?.fields[field];
    const previous = lastSynced?.[field];

    // 本机值是否为"有意见"：首次同步时 undefined 的 characterId 不抢远端
    const localHas = localValue !== undefined;
    const localChanged = lastSynced === undefined ? localHas : localValue !== previous;
    const localAt = localChanged ? now : (remoteField?.at ?? 0);
    const remoteAt = remoteField?.at ?? 0;

    const remoteWins = remoteField !== undefined && (!localChanged || remoteAt > localAt);

    if (remoteWins) {
      const value = remoteField.value;
      if (value !== localValue) apply[field] = value as never;
      (doc.fields as Record<string, SyncField>)[field] = { ...remoteField };
      continue;
    }

    if (localHas) {
      const chosen = { value: localValue, at: localAt, by: deviceId } as SyncField;
      (doc.fields as Record<string, SyncField>)[field] = chosen;
      if (remoteField?.value !== localValue) pushed.push(field);
    } else if (remoteField) {
      // 本机没有值但远端有：保留远端
      (doc.fields as Record<string, SyncField>)[field] = { ...remoteField };
      if (remoteField.value !== localValue) apply[field] = remoteField.value as never;
    }
  }

  return { doc, apply, pushed };
}