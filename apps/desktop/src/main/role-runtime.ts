import { randomUUID } from "node:crypto";

import type { RoleStamp } from "../shared/ipc";
import type { CharacterIdentity, CharacterIdentityProfile, CharacterPersonaRecord, CharacterProfileStore } from "./character-profile-store";
import type { ImportedCharacter } from "./character-store";
import type { SettingsStore } from "./settings";

export interface ActiveRole {
  readonly stamp: RoleStamp;
  readonly role: Readonly<CharacterIdentity>;
  readonly identity?: Readonly<CharacterIdentityProfile>;
  readonly persona?: Readonly<CharacterPersonaRecord>;
  readonly installationId: string;
  readonly assetRevision: number;
}

interface RoleRuntimeOptions {
  profiles: CharacterProfileStore;
  settings: Pick<SettingsStore, "all" | "commitRoleSelection">;
  load: (id: string) => Promise<ImportedCharacter | undefined>;
  isHotAsset?: (id: string) => boolean;
  present: (character: ImportedCharacter) => void;
  onChanged: (stamp: RoleStamp) => void;
  onChanging?: () => void;
  beforeRemove?: (id: string) => Promise<void>;
  onMirrorError?: (error: unknown) => void;
}

export class RoleRuntime {
  private active?: ActiveRole;
  private presentation?: ImportedCharacter;
  private intent = 0;
  private queue: Promise<void> = Promise.resolve();
  private changing = false;
  private readonly runtimeNonce = randomUUID();

  constructor(private readonly options: RoleRuntimeOptions) {}

  private alternateAsset(id: string): string | undefined {
    if (id.startsWith("builtin_")) {
      const hot = `hot_${id.slice(8)}`;
      return this.options.isHotAsset?.(hot) ? hot : undefined;
    }
    if (id.startsWith("hot_") && this.options.isHotAsset?.(id)) return `builtin_${id.slice(4)}`;
    return undefined;
  }

  private matchesPackage(packageId: string, installationId: string): boolean {
    return packageId === installationId || this.alternateAsset(packageId) === installationId;
  }

  private candidates(packageId: string): CharacterIdentity[] {
    const roles = this.options.profiles.listCharacters(packageId);
    const alternate = this.alternateAsset(packageId);
    return alternate ? roles.concat(this.options.profiles.listCharacters(alternate)) : roles;
  }

  private async loadAsset(id: string): Promise<ImportedCharacter | undefined> {
    const alternate = this.alternateAsset(id);
    if (!alternate) return this.options.load(id);
    const [hot, builtin] = id.startsWith("hot_") ? [id, alternate] : [alternate, id];
    return await this.options.load(hot) ?? this.options.load(builtin);
  }

  current(): ActiveRole | undefined {
    return this.active;
  }

  isChanging(): boolean {
    return this.changing;
  }

  isCurrent(expected: unknown): expected is RoleStamp {
    if (this.changing || !this.active || !expected || typeof expected !== "object") return false;
    const candidate = expected as Partial<RoleStamp>;
    const { stamp } = this.active;
    return candidate.roleId === stamp.roleId && candidate.activationEpoch === stamp.activationEpoch &&
      candidate.profileRevision === stamp.profileRevision && candidate.runtimeNonce === stamp.runtimeNonce;
  }

  requireCurrent(expected: unknown): RoleStamp {
    if (!this.isCurrent(expected)) throw new Error("当前数字人或设定已切换，请刷新后重试");
    return this.active!.stamp;
  }

  private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = this.queue.then(operation);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private resolve(role: CharacterIdentity): Pick<ActiveRole, "role" | "identity" | "persona"> {
    const identity = this.options.profiles.identityForRole(role.id);
    const persona = role.personaId ? this.options.profiles.getPersona(role.personaId) : undefined;
    if (persona) {
      Object.freeze(persona.profile.traits);
      Object.freeze(persona.profile);
      Object.freeze(persona);
    }
    return { role: Object.freeze(role), persona, identity: identity && Object.freeze(identity) };
  }

  private publish(role: CharacterIdentity, character: ImportedCharacter, refresh: boolean): void {
    const previous = this.active;
    const resolved = this.resolve(role);
    const switched = previous?.role.id !== role.id;
    const edited = !switched && (JSON.stringify(previous?.persona) !== JSON.stringify(resolved.persona) ||
      JSON.stringify(previous?.identity) !== JSON.stringify(resolved.identity));
    if (!switched && !edited && !refresh) return;
    const stamp = Object.freeze({
      roleId: role.id,
      activationEpoch: (previous?.stamp.activationEpoch ?? 0) + Number(switched),
      profileRevision: (previous?.stamp.profileRevision ?? 0) + Number(edited),
      runtimeNonce: this.runtimeNonce,
    });
    this.active = Object.freeze({ ...resolved, stamp, installationId: character.view.id,
      assetRevision: (previous?.assetRevision ?? 0) + Number(refresh) });
    this.presentation = character;
    if (switched || edited) this.options.onChanged(stamp);
    if (refresh) this.options.present(character);
  }

  profilesCommitted(): void {
    if (!this.active || !this.presentation) return;
    const role = this.options.profiles.getCharacterById(this.active.role.id);
    if (role && role.packageId === this.active.role.packageId) this.publish(role, this.presentation, false);
  }

  private role(id: string): CharacterIdentity {
    const role = this.options.profiles.getCharacterById(id);
    if (!role) throw new Error("角色实例不存在");
    return role;
  }

  private checkIntent(intent: number): void {
    if (intent !== this.intent) throw new Error("角色选择已变更，请重试");
  }

  private async select(id: string, character: ImportedCharacter): Promise<void> {
    const role = this.role(id);
    if (!this.matchesPackage(role.packageId, character.view.id)) throw new Error("角色包绑定已变更，请重新选择");
    const saved = this.options.settings.all();
    this.changing = this.active?.role.id !== id;
    try {
      if (this.changing) this.options.onChanging?.();
      if (saved.roleSelectionVersion !== 1 || saved.characterId !== character.view.id || saved.activeRoleId !== id) {
        await this.options.settings.commitRoleSelection(character.view.id, id);
      }
      this.publish(this.role(id), character, true);
    } finally {
      this.changing = false;
    }
  }

  async restore(fallback: () => Promise<ImportedCharacter | undefined>): Promise<ImportedCharacter | undefined> {
    const intent = ++this.intent;
    const { activeRoleId, characterId, roleSelectionVersion } = this.options.settings.all();
    const stored = activeRoleId ? this.options.profiles.getCharacterById(activeRoleId) : undefined;
    const wanted = roleSelectionVersion === 1 && stored ? stored.packageId : characterId;
    const character = wanted ? await this.loadAsset(wanted) : undefined;
    const recovered = character ?? await fallback();
    if (!recovered) return undefined;
    await this.enqueue(async () => {
      this.checkIntent(intent);
      if ((roleSelectionVersion === 1 && activeRoleId && !stored) || (wanted && !character)) {
        this.options.present(recovered);
        return;
      }
      const packageId = wanted || recovered.view.id;
      const alternate = this.alternateAsset(packageId);
      const explicit = stored?.packageId === packageId ? stored : undefined;
      const role = explicit ?? this.options.profiles.get(packageId) ??
        (alternate ? this.options.profiles.get(alternate) : undefined) ??
        await this.options.profiles.ensure(packageId, { preset: recovered.view.defaultPersona });
      this.checkIntent(intent);
      await this.select(role.id, recovered);
    });
    return recovered;
  }

  async activate(id: string): Promise<ImportedCharacter> {
    const intent = ++this.intent;
    const role = this.role(id);
    const character = await this.loadAsset(role.packageId);
    if (!character) throw new Error("角色包不存在或无法读取");
    await this.enqueue(async () => {
      this.checkIntent(intent);
      await this.select(id, character);
    });
    return character;
  }

  async activatePackage(input: ImportedCharacter | string): Promise<void> {
    const intent = ++this.intent;
    const character = typeof input === "string" ? await this.loadAsset(input) : input;
    if (!character) throw new Error("角色包不存在或无法读取");
    await this.selectPackage(character, intent, false);
  }

  beginImport(): (character: ImportedCharacter) => Promise<void> {
    const intent = ++this.intent;
    return character => this.selectPackage(character, intent, true);
  }

  private selectPackage(character: ImportedCharacter, intent: number, importing: boolean): Promise<void> {
    return this.enqueue(async () => {
      if (importing && intent !== this.intent) return;
      this.checkIntent(intent);
      const id = character.view.id;
      const existing = this.active && this.matchesPackage(this.active.role.packageId, id) ? this.active.role : undefined;
      if (importing && character.updated && !existing) return;
      const choices = existing ? [existing] : this.candidates(id);
      if (choices.length > 1) {
        throw new Error("这个角色包有多个数字人，请在数字人列表中选择");
      }
      const role = choices[0] ?? await this.options.profiles.ensure(id, { preset: character.view.defaultPersona });
      if (importing && intent !== this.intent) return;
      this.checkIntent(intent);
      await this.select(role.id, character);
    });
  }

  refresh(character: ImportedCharacter, expected = this.active): Promise<boolean> {
    return this.enqueue(async () => {
      if (!expected || this.active?.assetRevision !== expected.assetRevision ||
          !this.matchesPackage(expected.role.packageId, character.view.id)) return false;
      await this.select(expected.role.id, character);
      return true;
    });
  }

  async bindPackage(id: string, packageId: string): Promise<ImportedCharacter> {
    const original = this.role(id);
    if (this.active?.role.id === id) ++this.intent;
    const character = await this.options.load(packageId);
    if (!character) throw new Error("角色包不存在或无法读取");
    await this.enqueue(async () => {
      if (this.role(id).packageId !== original.packageId) throw new Error("角色包绑定已变更，请重新选择");
      const role = await this.options.profiles.bindPackageToCharacter(id, packageId);
      if (this.active?.role.id !== id) return;
      this.publish(role, character, true);
      try {
        await this.options.settings.commitRoleSelection(packageId, id);
      } catch (error) {
        this.options.onMirrorError?.(error);
      }
    });
    return character;
  }

  remove(id: string): Promise<void> {
    if (this.active?.role.id === id) ++this.intent;
    return this.enqueue(async () => {
      const role = this.role(id);
      const successor = this.candidates(role.packageId)
        .filter(candidate => candidate.id !== id)
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))[0];
      if (!successor) throw new Error("至少保留一个角色实例");
      if (this.active?.role.id === id && this.presentation) await this.select(successor.id, this.presentation);
      await this.options.beforeRemove?.(id);
      await this.options.profiles.deleteCharacter(id);
    });
  }
}
