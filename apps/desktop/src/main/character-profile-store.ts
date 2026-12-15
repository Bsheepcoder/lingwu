/**
 * 角色包与性格档案的关联存储：`userData/character-profiles.json`。
 *
 * 角色包负责身体、动作和可做的事；性格档案只保存四轴倾向。一个角色包
 * 同一时间最多关联一份性格，同一份性格可以复用到多个角色包。这样换外观
 * 不会丢性格，换性格也不会搬动角色包文件。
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
const VERSION = 2;
const LEGACY_VERSION = 1;
const PERSONA_NAME_MAX = 40;

export interface CharacterIdentity {
  id: string;
  packageId: string;
  createdAt: number;
  /** 当前关联的性格；未关联时缺省。 */
  personaId?: string;
}

export interface CharacterPersonaRecord {
  id: string;
  name: string;
  profile: PersonaProfile;
  createdAt: number;
  updatedAt: number;
}

interface CharacterStateDoc {
  format: typeof FORMAT;
  version: typeof VERSION;
  characters: CharacterIdentity[];
  personas: CharacterPersonaRecord[];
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

/**
 * 读取 v2 文档。顶层结构不对就交给损坏备份流程；单条坏数据只跳过，
 * 不因为一个旧档案拖垮其余角色。
 */
function parseV2(raw: Record<string, unknown>): CharacterStateDoc | undefined {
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

  const characters: CharacterIdentity[] = [];
  const packageIds = new Set<string>();
  for (const item of raw.characters) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    if (typeof item.packageId !== "string" || !item.packageId.trim()) continue;
    const packageId = item.packageId.trim();
    if (packageIds.has(packageId)) continue;
    const personaId =
      typeof item.personaId === "string" && personaIds.has(item.personaId)
        ? item.personaId
        : undefined;
    packageIds.add(packageId);
    characters.push({
      id: item.id.trim(),
      packageId,
      createdAt: numberOr(item.createdAt, Date.now()),
      ...(personaId ? { personaId } : {}),
    });
  }

  return { format: FORMAT, version: VERSION, characters, personas };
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
  return { format: FORMAT, version: VERSION, characters, personas };
}

function emptyDoc(): CharacterStateDoc {
  return { format: FORMAT, version: VERSION, characters: [], personas: [] };
}

export class CharacterProfileStore {
  private characters = new Map<string, CharacterIdentity>();
  private personas = new Map<string, CharacterPersonaRecord>();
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
        : raw.format === FORMAT && raw.version === VERSION
          ? parseV2(raw)
          : undefined;
    if (!doc) {
      await this.recoverCorrupt(new Error("角色档案格式或版本不受支持"));
      this.loaded = true;
      return;
    }

    this.reset(doc);
    this.loaded = true;
    if (raw.version === LEGACY_VERSION) {
      try {
        await this.persist();
      } catch (error) {
        this.report("character-profile-write-failed", asError(error));
      }
    }
  }

  get(packageId: string): CharacterIdentity | undefined {
    const character = this.characters.get(packageId);
    return character ? cloneCharacter(character) : undefined;
  }

  getCharacter(packageId: string): CharacterIdentity | undefined {
    return this.get(packageId);
  }

  getPersona(personaId: string): CharacterPersonaRecord | undefined {
    const persona = this.personas.get(personaId);
    return persona ? clonePersona(persona) : undefined;
  }

  listCharacters(): CharacterIdentity[] {
    return [...this.characters.values()].map(cloneCharacter);
  }

  listPersonas(): CharacterPersonaRecord[] {
    return [...this.personas.values()].map(clonePersona);
  }

  async ensure(packageId: string): Promise<CharacterIdentity> {
    return this.mutate(() => {
      const existing = this.characters.get(packageId);
      if (existing) return { result: cloneCharacter(existing), changed: false };
      const now = Date.now();
      const persona = this.addPersonaInternal("ENFP", undefined, now);
      const character: CharacterIdentity = {
        id: `role-${randomUUID()}`,
        packageId,
        createdAt: now,
        personaId: persona.id,
      };
      this.characters.set(packageId, character);
      return { result: cloneCharacter(character), changed: true };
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

  async bindPersona(
    packageId: string,
    personaId: string | null,
  ): Promise<CharacterIdentity> {
    return this.mutate(() => {
      if (personaId !== null && !this.personas.has(personaId)) {
        throw new Error("要关联的性格档案不存在");
      }
      const now = Date.now();
      const existing = this.characters.get(packageId);
      const character: CharacterIdentity = existing ?? {
        id: `role-${randomUUID()}`,
        packageId,
        createdAt: now,
      };
      if (personaId === null) delete character.personaId;
      else character.personaId = personaId;
      this.characters.set(packageId, character);
      return { result: cloneCharacter(character), changed: true };
    });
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
    };
  }

  private reset(doc: CharacterStateDoc): void {
    this.characters = new Map(doc.characters.map((character) => [character.packageId, cloneCharacter(character)]));
    this.personas = new Map(doc.personas.map((persona) => [persona.id, clonePersona(persona)]));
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
