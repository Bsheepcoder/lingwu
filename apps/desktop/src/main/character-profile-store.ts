/**
 * 角色包与性格档案的关联存储：`userData/character-profiles.json`。
 *
 * 角色包负责身体、动作和可做的事；角色实例负责"这一只"——独立 id、包引用、
 * 自己的性格与运行状态。同一个包可以创建多个实例，创建时复制预设，之后互不影响；
 * 包升级只换外观和动作，不覆盖实例的性格。性格档案本身仍可被显式复用。
 *
 * 写入和读取沿用设置存储的纪律：串行落盘、原子替换、损坏先备份、
 * 读失败不静默覆盖。旧版把性格嵌在角色里，载入时迁移成稳定 id 的档案。
 */

import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  createPersonaProfile,
  isPersonaTraits,
  isPersonaType,
  personaPreset,
  personaType,
  updatePersonaTraits as applyPersonaTraits,
  type PersonaProfile,
  type PersonaTraits,
  type PersonaType,
} from "@desktop-pet/core";

import { writeFileAtomic } from "./atomic-file";

const FORMAT = "lingwu-character-state";
const LEGACY_FORMAT = "lingwu-character-profiles";
const VERSION = 4;
const LEGACY_VERSION = 1;
const PERSONA_NAME_MAX = 40;

export interface CharacterIdentity {
  id: string;
  packageId: string;
  createdAt: number;
  /** 当前关联的性格；未关联时缺省。 */
  personaId?: string;
  /** 当前关联的身份配置；多份身份可复用，切换不会改写其他数字人。 */
  identityId?: string;
}

export interface CharacterIdentityPatch {
  name?: string;
  title?: string;
  description?: string;
  style?: string;
}

export interface CharacterCreateOptions {
  /** 新实例使用的性格预设；缺省 ENFP（与旧版行为一致）。 */
  preset?: PersonaType;
  /** 性格档案显示名；缺省用预设名。 */
  personaName?: string;
}

export interface CharacterPersonaRecord {
  id: string;
  name: string;
  profile: PersonaProfile;
  createdAt: number;
  updatedAt: number;
}

export interface CharacterIdentityProfile {
  id: string;
  name: string;
  title?: string;
  description?: string;
  style?: string;
  createdAt: number;
  updatedAt: number;
}

interface CharacterStateDoc {
  format: typeof FORMAT;
  version: typeof VERSION;
  characters: CharacterIdentity[];
  personas: CharacterPersonaRecord[];
  identities: CharacterIdentityProfile[];
}

export type CharacterProfileIssueEvent =
  | "character-profile-read-failed"
  | "character-profile-corrupt"
  | "character-profile-backup-failed"
  | "character-profile-write-failed";

export interface CharacterProfileIssue {
  event: CharacterProfileIssueEvent;
  error: Error;
  file: string;
  backupPath?: string;
}

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

const isErrno = (error: unknown, code: string): boolean =>
  Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === code);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

function cloneProfile(profile: PersonaProfile): PersonaProfile {
  return {
    presetId: profile.presetId,
    presetVersion: profile.presetVersion,
    traits: { ...profile.traits },
  };
}

function cloneCharacter(character: CharacterIdentity): CharacterIdentity {
  return { ...character };
}

function clonePersona(persona: CharacterPersonaRecord): CharacterPersonaRecord {
  return { ...persona, profile: cloneProfile(persona.profile) };
}

function cloneIdentityProfile(profile: CharacterIdentityProfile): CharacterIdentityProfile {
  return { ...profile };
}

function normalizeProfile(value: unknown): PersonaProfile | undefined {
  if (!isRecord(value) || !isPersonaTraits(value.traits)) return undefined;
  return {
    presetId: isPersonaType(value.presetId) ? value.presetId : "custom",
    presetVersion:
      typeof value.presetVersion === "number" && Number.isFinite(value.presetVersion)
        ? value.presetVersion
        : 1,
    traits: { ...value.traits },
  };
}

function normalizeName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return text ? [...text].slice(0, PERSONA_NAME_MAX).join("") : undefined;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function cleanIdentityProfile(
  value: unknown,
  fallbackName: string,
  now: number,
): CharacterIdentityProfile | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim()) return undefined;
  const createdAt = numberOr(value.createdAt, now);
  return {
    id: value.id.trim(),
    name: normalizeName(value.name) ?? fallbackName,
    ...(normalizeName(value.title) ? { title: normalizeName(value.title) } : {}),
    ...(cleanLongText(value.description, 800)
      ? { description: cleanLongText(value.description, 800) }
      : {}),
    ...(cleanLongText(value.style, 240) ? { style: cleanLongText(value.style, 240) } : {}),
    createdAt,
    updatedAt: numberOr(value.updatedAt, createdAt),
  };
}

/**
 * 读取 v2/v3/v4 文档。v2 每个包只允许一个实例；v3 起解除这个限制。
 * v3 的内嵌身份会在读取时迁成独立身份配置并写到 v4；坏条目只跳过自己。
 */
function parseCharacterDoc(
  raw: Record<string, unknown>,
  allowMultiplePackages: boolean,
): CharacterStateDoc | undefined {
  if (!Array.isArray(raw.characters) || !Array.isArray(raw.personas)) return undefined;

  const personas: CharacterPersonaRecord[] = [];
  const personaIds = new Set<string>();
  for (const item of raw.personas) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    const id = item.id.trim();
    if (personaIds.has(id)) continue;
    const profile = normalizeProfile(item.profile);
    if (!profile) continue;
    const createdAt = numberOr(item.createdAt, Date.now());
    const fallbackName = personaPreset(personaType(profile)).name;
    const name = normalizeName(item.name) ?? fallbackName;
    personaIds.add(id);
    personas.push({
      id,
      name,
      profile,
      createdAt,
      updatedAt: numberOr(item.updatedAt, createdAt),
    });
  }

  const identities: CharacterIdentityProfile[] = [];
  const identityById = new Map<string, CharacterIdentityProfile>();
  if (Array.isArray(raw.identities)) {
    for (const item of raw.identities) {
      const identity = cleanIdentityProfile(item, "未命名身份", Date.now());
      if (!identity || identityById.has(identity.id)) continue;
      identityById.set(identity.id, identity);
      identities.push(identity);
    }
  }

  const characters: CharacterIdentity[] = [];
  const roleIds = new Set<string>();
  const packageIds = new Set<string>();
  for (const item of raw.characters) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    if (typeof item.packageId !== "string" || !item.packageId.trim()) continue;
    const packageId = item.packageId.trim();
    const roleId = item.id.trim();
    if (roleIds.has(roleId)) continue;
    if (!allowMultiplePackages && packageIds.has(packageId)) continue;
    const createdAt = numberOr(item.createdAt, Date.now());
    const personaId =
      typeof item.personaId === "string" && personaIds.has(item.personaId)
        ? item.personaId
        : undefined;
    let identityId =
      typeof item.identityId === "string" && identityById.has(item.identityId)
        ? item.identityId
        : undefined;
    if (!identityId) {
      const legacy = optionalIdentityFields(item);
      if (Object.keys(legacy).length > 0) {
        let legacyId = `legacy-identity-${roleId}`;
        while (identityById.has(legacyId)) {
          legacyId = `${legacyId}-${identityById.size + 1}`;
        }
        const migrated: CharacterIdentityProfile = {
          id: legacyId,
          name: legacy.name ?? "未命名身份",
          ...(legacy.title ? { title: legacy.title } : {}),
          ...(legacy.description ? { description: legacy.description } : {}),
          ...(legacy.style ? { style: legacy.style } : {}),
          createdAt,
          updatedAt:
            typeof item.identityUpdatedAt === "number" && Number.isFinite(item.identityUpdatedAt)
              ? item.identityUpdatedAt
              : createdAt,
        };
        identityById.set(migrated.id, migrated);
        identities.push(migrated);
        identityId = migrated.id;
      }
    }
    roleIds.add(roleId);
    packageIds.add(packageId);
    characters.push({
      id: roleId,
      packageId,
      createdAt,
      ...(personaId ? { personaId } : {}),
      ...(identityId ? { identityId } : {}),
    });
  }

  return { format: FORMAT, version: VERSION, characters, personas, identities };
}

function parseV2(raw: Record<string, unknown>): CharacterStateDoc | undefined {
  return parseCharacterDoc(raw, false);
}

function parseV3(raw: Record<string, unknown>): CharacterStateDoc | undefined {
  return parseCharacterDoc(raw, true);
}

function parseV4(raw: Record<string, unknown>): CharacterStateDoc | undefined {
  return parseCharacterDoc(raw, true);
}

/** 旧版每个角色内嵌一份 persona；迁成独立档案，用稳定 id 避免重启重复生成。 */
function migrateV1(raw: Record<string, unknown>): CharacterStateDoc | undefined {
  if (!Array.isArray(raw.characters)) return undefined;
  const characters: CharacterIdentity[] = [];
  const personas: CharacterPersonaRecord[] = [];
  const packageIds = new Set<string>();
  const personaIds = new Set<string>();
  for (const item of raw.characters) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    if (typeof item.packageId !== "string" || !item.packageId.trim()) continue;
    const packageId = item.packageId.trim();
    if (packageIds.has(packageId)) continue;
    const roleId = item.id.trim();
    const createdAt = numberOr(item.createdAt, Date.now());
    const profile = normalizeProfile(item.persona) ?? createPersonaProfile("ENFP");
    let personaId = `legacy-persona-${roleId}`;
    while (personaIds.has(personaId)) personaId = `legacy-persona-${roleId}-${personaIds.size + 1}`;
    personaIds.add(personaId);
    packageIds.add(packageId);
    personas.push({
      id: personaId,
      name: personaPreset(personaType(profile)).name,
      profile,
      createdAt,
      updatedAt: createdAt,
    });
    characters.push({ id: roleId, packageId, createdAt, personaId });
  }
  return { format: FORMAT, version: VERSION, characters, personas, identities: [] };
}

interface LegacyIdentityFields {
  name?: string;
  title?: string;
  description?: string;
  style?: string;
}

function optionalIdentityFields(item: Record<string, unknown>): LegacyIdentityFields {
  const fields: LegacyIdentityFields = {};
  const name = normalizeName(item.identityName);
  const title = normalizeName(item.identityTitle);
  const description = cleanLongText(item.identityDescription, 800);
  const style = cleanLongText(item.identityStyle, 240);
  if (name) fields.name = name;
  if (title) fields.title = title;
  if (description) fields.description = description;
  if (style) fields.style = style;
  return fields;
}

function cleanLongText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return text ? [...text].slice(0, maxChars).join("") : undefined;
}

function emptyDoc(): CharacterStateDoc {
  return { format: FORMAT, version: VERSION, characters: [], personas: [], identities: [] };
}

export class CharacterProfileStore {
  private characters = new Map<string, CharacterIdentity>();
  /** 包 → 默认实例 id。保持旧 API（按包取角色）稳定。 */
  private defaults = new Map<string, string>();
  private personas = new Map<string, CharacterPersonaRecord>();
  private identities = new Map<string, CharacterIdentityProfile>();
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;
  private blockedError: Error | undefined;

  constructor(
    private readonly file: string,
    private readonly onIssue?: (issue: CharacterProfileIssue) => void,
  ) {}

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      this.reset(emptyDoc());
      if (isErrno(error, "ENOENT")) {
        this.loaded = true;
        return;
      }
      const failure = asError(error);
      this.blockedError = failure;
      this.report("character-profile-read-failed", failure);
      this.loaded = true;
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
      if (!isRecord(parsed)) throw new Error("角色档案顶层不是 JSON 对象");
    } catch (error) {
      await this.recoverCorrupt(asError(error));
      this.loaded = true;
      return;
    }

    const raw = parsed as Record<string, unknown>;
    const doc =
      raw.format === LEGACY_FORMAT && raw.version === LEGACY_VERSION
        ? migrateV1(raw)
        : raw.format === FORMAT && raw.version === 4
          ? parseV4(raw)
          : raw.format === FORMAT && raw.version === 3
            ? parseV3(raw)
          : raw.format === FORMAT && raw.version === 2
            ? parseV2(raw)
            : undefined;
    if (!doc) {
      await this.recoverCorrupt(new Error("角色档案格式或版本不受支持"));
      this.loaded = true;
      return;
    }

    this.reset(doc);
    this.loaded = true;
    if (raw.version !== VERSION) {
      try {
        await this.persist();
      } catch (error) {
        this.report("character-profile-write-failed", asError(error));
      }
    }
  }

  /** 旧 API：按角色包取默认实例。同一个包有多个实例时返回最早创建的那个。 */
  get(packageId: string): CharacterIdentity | undefined {
    const roleId = this.defaults.get(packageId);
    if (!roleId) return undefined;
    return this.getCharacterById(roleId);
  }

  getCharacter(packageId: string): CharacterIdentity | undefined {
    return this.get(packageId);
  }

  getCharacterById(roleId: string): CharacterIdentity | undefined {
    const character = this.characters.get(roleId);
    return character ? cloneCharacter(character) : undefined;
  }

  getPersona(personaId: string): CharacterPersonaRecord | undefined {
    const persona = this.personas.get(personaId);
    return persona ? clonePersona(persona) : undefined;
  }

  getIdentityProfile(identityId: string | undefined): CharacterIdentityProfile | undefined {
    if (!identityId) return undefined;
    const identity = this.identities.get(identityId);
    return identity ? cloneIdentityProfile(identity) : undefined;
  }

  /** 不传 packageId 时返回全部实例；传了则只返回该包的实例。 */
  listCharacters(packageId?: string): CharacterIdentity[] {
    const all = [...this.characters.values()];
    return (packageId ? all.filter((character) => character.packageId === packageId) : all).map(
      cloneCharacter,
    );
  }

  listPersonas(): CharacterPersonaRecord[] {
    return [...this.personas.values()].map(clonePersona);
  }

  listIdentityProfiles(): CharacterIdentityProfile[] {
    return [...this.identities.values()].map(cloneIdentityProfile);
  }

  identityForRole(roleId: string): CharacterIdentityProfile | undefined {
    const role = this.characters.get(roleId);
    return this.getIdentityProfile(role?.identityId);
  }

  /** 取默认实例；没有就创建一个（用于旧数据迁移和首次使用）。 */
  async ensure(
    packageId: string,
    options: CharacterCreateOptions = {},
  ): Promise<CharacterIdentity> {
    return this.mutate(() => {
      const existing = this.get(packageId);
      if (existing) return { result: existing, changed: false };
      const created = this.createCharacterInternal(packageId, options, Date.now());
      return { result: cloneCharacter(created), changed: true };
    });
  }

  /**
   * 从同一个角色包创建新实例。
   * 性格按预设复制一份独立档案，之后修改这个实例不会影响其他实例。
   */
  async createCharacter(
    packageId: string,
    options: CharacterCreateOptions = {},
  ): Promise<CharacterIdentity> {
    return this.mutate(() => ({
      result: cloneCharacter(this.createCharacterInternal(packageId, options, Date.now())),
      changed: true,
    }));
  }

  /** 删除一个实例；删除默认实例时，同包最早创建的剩余实例接替默认。 */
  async deleteCharacter(roleId: string): Promise<void> {
    return this.mutate(() => {
      const character = this.characters.get(roleId);
      if (!character) throw new Error("角色实例不存在");
      this.characters.delete(roleId);
      if (this.defaults.get(character.packageId) === roleId) {
        this.defaults.delete(character.packageId);
        this.pickDefault(character.packageId);
      }
      return { result: undefined, changed: true };
    });
  }

  async createPersona(
    type: PersonaType = "ENFP",
    name?: string,
  ): Promise<CharacterPersonaRecord> {
    return this.mutate(() => {
      const now = Date.now();
      const persona = this.addPersonaInternal(type, name, now);
      return { result: clonePersona(persona), changed: true };
    });
  }

  async renamePersona(personaId: string, name: string): Promise<CharacterPersonaRecord> {
    const clean = normalizeName(name);
    if (!clean) throw new Error("性格名称不能为空");
    return this.mutate(() => {
      const persona = this.requirePersona(personaId);
      persona.name = clean;
      persona.updatedAt = Date.now();
      return { result: clonePersona(persona), changed: true };
    });
  }

  async deletePersona(personaId: string): Promise<void> {
    return this.mutate(() => {
      if (!this.personas.has(personaId)) throw new Error("性格档案不存在");
      this.personas.delete(personaId);
      for (const character of this.characters.values()) {
        if (character.personaId === personaId) delete character.personaId;
      }
      return { result: undefined, changed: true };
    });
  }

  async createIdentityProfile(
    input: CharacterIdentityPatch = {},
  ): Promise<CharacterIdentityProfile> {
    return this.mutate(() => {
      const now = Date.now();
      const identity = this.addIdentityInternal(input, now);
      return { result: cloneIdentityProfile(identity), changed: true };
    });
  }

  async updateIdentityProfile(
    identityId: string,
    patch: CharacterIdentityPatch,
  ): Promise<CharacterIdentityProfile> {
    return this.mutate(() => {
      const identity = this.identities.get(identityId);
      if (!identity) throw new Error("身份配置不存在");
      this.applyIdentityProfilePatch(identity, patch);
      return { result: cloneIdentityProfile(identity), changed: true };
    });
  }

  async deleteIdentityProfile(identityId: string): Promise<void> {
    return this.mutate(() => {
      if (!this.identities.has(identityId)) throw new Error("身份配置不存在");
      this.identities.delete(identityId);
      for (const character of this.characters.values()) {
        if (character.identityId === identityId) delete character.identityId;
      }
      return { result: undefined, changed: true };
    });
  }

  async bindIdentityToCharacter(
    roleId: string,
    identityId: string | null,
  ): Promise<CharacterIdentity> {
    return this.mutate(() => {
      if (identityId !== null && !this.identities.has(identityId)) {
        throw new Error("要关联的身份配置不存在");
      }
      const character = this.characters.get(roleId);
      if (!character) throw new Error("角色实例不存在");
      if (identityId === null) delete character.identityId;
      else character.identityId = identityId;
      return { result: cloneCharacter(character), changed: true };
    });
  }

  async bindPackageToCharacter(roleId: string, packageId: string): Promise<CharacterIdentity> {
    const target = packageId.trim();
    if (!target) throw new Error("缺少角色包");
    return this.mutate(() => {
      const character = this.characters.get(roleId);
      if (!character) throw new Error("角色实例不存在");
      if (character.packageId === target) {
        return { result: cloneCharacter(character), changed: false };
      }
      const previous = character.packageId;
      character.packageId = target;
      if (this.defaults.get(previous) === roleId) {
        this.defaults.delete(previous);
        this.pickDefault(previous);
      }
      const currentDefault = this.defaults.get(target);
      if (!currentDefault || !this.characters.has(currentDefault)) {
        this.defaults.set(target, roleId);
      }
      return { result: cloneCharacter(character), changed: true };
    });
  }

  async setPersonaPreset(
    personaId: string,
    type: PersonaType,
  ): Promise<CharacterPersonaRecord> {
    return this.mutate(() => {
      const persona = this.requirePersona(personaId);
      persona.profile = createPersonaProfile(type);
      persona.updatedAt = Date.now();
      return { result: clonePersona(persona), changed: true };
    });
  }

  async updatePersonaTraits(
    personaId: string,
    patch: Partial<PersonaTraits>,
  ): Promise<CharacterPersonaRecord> {
    return this.mutate(() => {
      const persona = this.requirePersona(personaId);
      persona.profile = applyPersonaTraits(persona.profile, patch);
      persona.updatedAt = Date.now();
      return { result: clonePersona(persona), changed: true };
    });
  }

  /** 旧 API：把性格绑到该包的默认实例（没有实例时创建一个）。 */
  async bindPersona(
    packageId: string,
    personaId: string | null,
  ): Promise<CharacterIdentity> {
    return this.mutate(() => {
      if (personaId !== null && !this.personas.has(personaId)) {
        throw new Error("要关联的性格档案不存在");
      }
      const now = Date.now();
      const existing = this.get(packageId);
      const character: CharacterIdentity = existing ?? {
        id: `role-${randomUUID()}`,
        packageId,
        createdAt: now,
      };
      if (personaId === null) delete character.personaId;
      else character.personaId = personaId;
      this.ensureIdentityForRole(character, now);
      this.characters.set(character.id, character);
      if (!this.defaults.has(packageId)) this.defaults.set(packageId, character.id);
      return { result: cloneCharacter(character), changed: true };
    });
  }

  /** 更新默认实例的身份设定；空字符串表示清除该字段。 */
  async updateIdentity(
    packageId: string,
    patch: CharacterIdentityPatch,
  ): Promise<CharacterIdentity> {
    return this.mutate(() => {
      const character = this.characters.get(this.defaults.get(packageId) ?? "");
      if (!character) throw new Error("角色实例不存在");
      const identity = this.ensureIdentityForRole(character, Date.now());
      this.applyIdentityProfilePatch(identity, patch);
      return { result: cloneCharacter(character), changed: true };
    });
  }

  /** 更新指定实例的身份设定；与默认实例互不影响。 */
  async updateIdentityForRole(
    roleId: string,
    patch: CharacterIdentityPatch,
  ): Promise<CharacterIdentity> {
    return this.mutate(() => {
      const character = this.characters.get(roleId);
      if (!character) throw new Error("角色实例不存在");
      const identity = this.ensureIdentityForRole(character, Date.now());
      this.applyIdentityProfilePatch(identity, patch);
      return { result: cloneCharacter(character), changed: true };
    });
  }

  private applyIdentityProfilePatch(
    identity: CharacterIdentityProfile,
    patch: CharacterIdentityPatch,
  ): CharacterIdentityProfile {
    if ("name" in patch) {
      const name = normalizeName(patch.name);
      if (!name) throw new Error("身份名称不能为空");
      identity.name = name;
    }
    const applyText = (
      key: "title" | "description" | "style",
      max: number,
    ): void => {
      if (!(key in patch)) return;
      const text = cleanLongText(patch[key], max);
      if (text) identity[key] = text;
      else delete identity[key];
    };
    applyText("title", 80);
    applyText("description", 800);
    applyText("style", 240);
    identity.updatedAt = Date.now();
    return identity;
  }

  private ensureIdentityForRole(
    character: CharacterIdentity,
    now: number,
    fallbackName = "新身份",
  ): CharacterIdentityProfile {
    const existing = character.identityId
      ? this.identities.get(character.identityId)
      : undefined;
    if (existing) return existing;
    const identity = this.addIdentityInternal({ name: fallbackName }, now);
    character.identityId = identity.id;
    return identity;
  }

  /** 把性格绑到指定实例；用于将来从角色详情切换单个实例。 */
  async bindPersonaToCharacter(
    roleId: string,
    personaId: string | null,
  ): Promise<CharacterIdentity> {
    return this.mutate(() => {
      if (personaId !== null && !this.personas.has(personaId)) {
        throw new Error("要关联的性格档案不存在");
      }
      const character = this.characters.get(roleId);
      if (!character) throw new Error("角色实例不存在");
      if (personaId === null) delete character.personaId;
      else character.personaId = personaId;
      return { result: cloneCharacter(character), changed: true };
    });
  }

  private createCharacterInternal(
    packageId: string,
    options: CharacterCreateOptions,
    now: number,
  ): CharacterIdentity {
    const persona = this.addPersonaInternal(options.preset ?? "ENFP", options.personaName, now);
    const identity = this.addIdentityInternal({ name: "新身份" }, now);
    const character: CharacterIdentity = {
      id: `role-${randomUUID()}`,
      packageId,
      createdAt: now,
      personaId: persona.id,
      identityId: identity.id,
    };
    this.characters.set(character.id, character);
    if (!this.defaults.has(packageId)) this.defaults.set(packageId, character.id);
    return character;
  }

  private pickDefault(packageId: string): void {
    const candidates = [...this.characters.values()]
      .filter((character) => character.packageId === packageId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    if (candidates[0]) this.defaults.set(packageId, candidates[0].id);
    else this.defaults.delete(packageId);
  }

  private addPersonaInternal(
    type: PersonaType,
    name: string | undefined,
    now: number,
  ): CharacterPersonaRecord {
    const preset = personaPreset(type);
    const baseName = normalizeName(name) ?? preset.name;
    const persona: CharacterPersonaRecord = {
      id: `persona-${randomUUID()}`,
      name: this.uniquePersonaName(baseName),
      profile: createPersonaProfile(type),
      createdAt: now,
      updatedAt: now,
    };
    this.personas.set(persona.id, persona);
    return persona;
  }

  private addIdentityInternal(
    input: CharacterIdentityPatch,
    now: number,
  ): CharacterIdentityProfile {
    const baseName = normalizeName(input.name) ?? "未命名身份";
    const title = cleanLongText(input.title, 80);
    const description = cleanLongText(input.description, 800);
    const style = cleanLongText(input.style, 240);
    const identity: CharacterIdentityProfile = {
      id: `identity-${randomUUID()}`,
      name: this.uniqueIdentityName(baseName),
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(style ? { style } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.identities.set(identity.id, identity);
    return identity;
  }

  private uniqueIdentityName(base: string): string {
    const used = new Set(
      [...this.identities.values()].map((identity) => identity.name.toLowerCase()),
    );
    if (!used.has(base.toLowerCase())) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base} ${index}`;
      if (!used.has(candidate.toLowerCase())) return candidate;
    }
    return `${base} ${Date.now()}`;
  }

  private uniquePersonaName(base: string): string {
    const used = new Set([...this.personas.values()].map((persona) => persona.name.toLowerCase()));
    if (!used.has(base.toLowerCase())) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base} ${index}`;
      if (!used.has(candidate.toLowerCase())) return candidate;
    }
    return `${base} ${Date.now()}`;
  }

  private requirePersona(personaId: string): CharacterPersonaRecord {
    const persona = this.personas.get(personaId);
    if (!persona) throw new Error("性格档案不存在");
    return persona;
  }

  private async mutate<T>(fn: () => { result: T; changed: boolean }): Promise<T> {
    let resolveResult!: (value: T) => void;
    let rejectResult!: (reason: unknown) => void;
    const run = new Promise<T>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        try {
          if (!this.loaded) await this.load();
          if (this.blockedError) throw this.blockedError;
          const before = this.snapshot();
          let outcome: { result: T; changed: boolean };
          try {
            outcome = fn();
          } catch (error) {
            this.reset(before);
            throw error;
          }
          const { result, changed } = outcome;
          if (changed) {
            try {
              await this.persist();
            } catch (error) {
              this.reset(before);
              this.report("character-profile-write-failed", asError(error));
              throw error;
            }
          }
          resolveResult(result);
        } catch (error) {
          rejectResult(error);
        }
      });
    return run;
  }

  private snapshot(): CharacterStateDoc {
    return {
      format: FORMAT,
      version: VERSION,
      characters: this.listCharacters(),
      personas: this.listPersonas(),
      identities: this.listIdentityProfiles(),
    };
  }

  private reset(doc: CharacterStateDoc): void {
    this.characters = new Map(
      doc.characters.map((character) => [character.id, cloneCharacter(character)]),
    );
    this.personas = new Map(doc.personas.map((persona) => [persona.id, clonePersona(persona)]));
    this.identities = new Map(
      doc.identities.map((identity) => [identity.id, cloneIdentityProfile(identity)]),
    );
    this.defaults = new Map();
    const ordered = [...this.characters.values()].sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
    for (const character of ordered) {
      if (!this.defaults.has(character.packageId)) {
        this.defaults.set(character.packageId, character.id);
      }
    }
  }

  private async persist(): Promise<void> {
    const doc = this.snapshot();
    await writeFileAtomic(this.file, `${JSON.stringify(doc, null, 2)}\n`);
  }

  private async recoverCorrupt(error: Error): Promise<void> {
    this.reset(emptyDoc());
    this.blockedError = undefined;
    const backup = await this.backupOriginal("corrupt");
    if (backup.path) {
      this.report("character-profile-corrupt", error, backup.path);
      try {
        await this.persist();
      } catch (writeError) {
        this.blockedError = asError(writeError);
        this.report("character-profile-write-failed", this.blockedError);
      }
      return;
    }
    this.blockedError = backup.error ?? error;
    this.report("character-profile-backup-failed", backup.error ?? error);
  }

  private async backupOriginal(kind: string): Promise<{ path?: string; error?: Error }> {
    const backupPath = `${this.file}.${kind}.${Date.now()}-${randomUUID().slice(0, 8)}`;
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      if (existsSync(backupPath)) {
        throw new Error(`备份文件已存在：${backupPath}`);
      }
      await copyFile(this.file, backupPath, constants.COPYFILE_EXCL);
      return { path: backupPath };
    } catch (error) {
      return { error: asError(error) };
    }
  }

  private report(event: CharacterProfileIssueEvent, error: Error, backupPath?: string): void {
    this.onIssue?.({
      event,
      error,
      file: this.file,
      ...(backupPath ? { backupPath } : {}),
    });
  }
}
