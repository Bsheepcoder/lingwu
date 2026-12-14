/**
 * GitHub 多端同步（MVP）。
 *
 * 同步内容：
 *  - 设置：字段级合并（主题/比例/显示/自启/当前角色）；窗口位置不同步。
 *  - 角色包：按 `packId@version` 不可变对象，存到 GitHub Releases 资产。
 *
 * 明确不做：
 *  - 上传令牌（只在本机 safeStorage 里）。
 *  - 删除传播（MVP 不做墓碑；删除本地包不会删云端）。
 *  - 实时同步（手动/启动时同步，避免后台频繁打 GitHub 限流）。
 */

import { safeStorage } from "electron";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { GitHubClient, GitHubError, devicePoll, deviceStart, type DeviceCode } from "./github";
import { compareSemver, type FetchLike } from "./remote-update";
import {
  mergeSettings,
  snapshotOf,
  syncSelection,
  type LocalSnapshot,
  type SyncSettingsDoc,
} from "./sync-merge";
import { parseRepoAddress } from "../shared/repo-address";
import type {
  CharacterSummary,
  GitHubSyncConfig,
  GitHubSyncTestInput,
  GitHubSyncStatus,
  PanelSettings,
} from "../shared/ipc";
import type { ImportedCharacter } from "./character-store";

const SETTINGS_FILE = "sync/settings.json";
const INDEX_FILE = "sync/index.json";
/** 空仓库的初始化文件：先写一份空索引，仓库才有首个提交。 */
const EMPTY_INDEX = new TextEncoder().encode(
  JSON.stringify({ schema: 1 as const, characters: {} }, null, 2),
);
const BOOTSTRAP = { path: INDEX_FILE, bytes: EMPTY_INDEX };

interface SyncStateFile {
  lastSynced?: LocalSnapshot;
  lastSyncAt?: number;
  user?: string;
}

interface SyncPackIndex {
  schema: 1;
  characters: Record<string, { versions: string[] }>;
}

/** safeStorage 加密的令牌文件。 */
class TokenStore {
  constructor(private readonly file: string) {}

  async get(): Promise<string | undefined> {
    try {
      const buf = await readFile(this.file);
      if (!safeStorage.isEncryptionAvailable()) return undefined;
      return safeStorage.decryptString(buf);
    } catch {
      return undefined;
    }
  }

  async set(token: string): Promise<void> {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("系统钥匙串不可用，无法安全保存 GitHub 令牌");
    }
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, safeStorage.encryptString(token));
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }
}

export interface GitHubSyncOptions {
  clientId: string;
  fetchImpl: FetchLike;
  stateFile: string;
  tokenFile: string;
  charactersRoot: string;
  getSettings: () => PanelSettings;
  /** 写回本机设置（不含 characterId，等角色包落地后再单独处理）。 */
  applySettings: (patch: Partial<LocalSnapshot>) => void;
  /** 远端要求切换到某个角色；返回是否成功（角色可能还没安装）。 */
  applyCharacterId: (id: string) => Promise<boolean>;
  setSyncConfig: (config: GitHubSyncConfig | undefined) => void;
  listInstalled: () => Promise<CharacterSummary[]>;
  importPack: (
    bytes: Uint8Array,
    opts: { expectedPackId: string; targetId: string; source: "sync" },
  ) => Promise<ImportedCharacter>;
  /** 缺少 pack.zip 时，从安装目录重建一份可上传的 v2 包。 */
  buildExport: (id: string) => Promise<{ bytes: Uint8Array }>;
  onChange?: (status: GitHubSyncStatus) => void;
}

export class GitHubSyncService {
  private readonly tokens: TokenStore;
  private readonly state: SyncStateFile = {};
  private stateLoaded = false;
  private client: GitHubClient | undefined;
  private pending: DeviceCode | undefined;
  private cache: GitHubSyncStatus = {
    configured: false,
    connected: false,
    syncing: false,
  };

  constructor(private readonly opts: GitHubSyncOptions) {
    this.tokens = new TokenStore(opts.tokenFile);
  }

  private emit(): void {
    this.opts.onChange?.(this.getStatus());
  }

  getStatus(): GitHubSyncStatus {
    const config = this.opts.getSettings().sync;
    return {
      ...this.cache,
      configured: Boolean(config?.owner && config?.repo),
      lastSyncAt: this.state.lastSyncAt,
      user: this.state.user,
    };
  }

  async init(): Promise<void> {
    await this.ensureState();
    const token = await this.tokens.get();
    if (token) {
      this.client = new GitHubClient(token, this.opts.fetchImpl);
      this.cache.connected = true;
      try {
        this.state.user = await this.client.getUser();
      } catch (e) {
        this.cache.error = messageOf(e);
      }
    }
    this.emit();
  }

  private async ensureState(): Promise<void> {
    if (this.stateLoaded) return;
    this.stateLoaded = true;
    try {
      const raw = JSON.parse(await readFile(this.opts.stateFile, "utf8")) as SyncStateFile;
      if (raw.lastSynced && typeof raw.lastSynced === "object") this.state.lastSynced = raw.lastSynced;
      if (typeof raw.lastSyncAt === "number") this.state.lastSyncAt = raw.lastSyncAt;
      if (typeof raw.user === "string") this.state.user = raw.user;
    } catch {
      /* 首次同步 */
    }
  }

  private async saveState(): Promise<void> {
    try {
      await mkdir(path.dirname(this.opts.stateFile), { recursive: true });
      await writeFile(
        this.opts.stateFile,
        JSON.stringify(
          { lastSynced: this.state.lastSynced, lastSyncAt: this.state.lastSyncAt, user: this.state.user },
          null,
          2,
        ),
        "utf8",
      );
    } catch {
      /* 写不进去不影响本次同步 */
    }
  }

  private ensureClient(): GitHubClient {
    if (!this.client) throw new Error("尚未连接 GitHub");
    return this.client;
  }

  private config(): GitHubSyncConfig {
    const config = this.opts.getSettings().sync;
    if (!config?.owner || !config?.repo) throw new Error("还没有填写同步仓库");
    return config;
  }

  /** 开始 Device Flow。 */
  async connect(): Promise<GitHubSyncStatus> {
    try {
      this.pending = await deviceStart(this.opts.clientId, this.opts.fetchImpl);
      this.cache = {
        ...this.cache,
        pending: {
          userCode: this.pending.userCode,
          verificationUri: this.pending.verificationUri,
          expiresIn: this.pending.expiresIn,
        },
        error: undefined,
      };
    } catch (e) {
      this.cache = { ...this.cache, error: messageOf(e) };
    }
    this.emit();
    return this.getStatus();
  }

  /** 轮询授权结果。 */
  async poll(): Promise<GitHubSyncStatus> {
    if (!this.pending) return this.getStatus();
    try {
      const r = await devicePoll(this.opts.clientId, this.pending.deviceCode, this.opts.fetchImpl);
      if (r.pending) {
        this.cache = { ...this.cache, pending: this.cache.pending };
      } else if (r.token) {
        await this.applyToken(r.token);
      } else {
        this.cache = { ...this.cache, pending: undefined, error: r.error ?? "授权失败" };
        this.pending = undefined;
      }
    } catch (e) {
      this.cache = { ...this.cache, error: messageOf(e) };
    }
    this.emit();
    return this.getStatus();
  }

  /** PAT 兜底：用户也可以直接粘贴 token。 */
  async setToken(token: string): Promise<GitHubSyncStatus> {
    try {
      await this.applyToken(token.trim());
    } catch (e) {
      this.cache = { ...this.cache, error: messageOf(e) };
    }
    this.emit();
    return this.getStatus();
  }

  /**
   * 「测试连接」：仓库地址 + 分支 + Token 三件套。
   *
   * 成功后同时保存配置与令牌，失败只把原因放到 status.error，
   * 不覆盖已经能用的旧连接。
   */
  async test(input: GitHubSyncTestInput): Promise<GitHubSyncStatus> {
    const ref = parseRepoAddress(input.repoUrl);
    const requestedBranch = input.branch.trim();
    if (!ref) {
      this.cache = {
        ...this.cache,
        error: "仓库地址应形如 https://github.com/owner/repo",
        summary: undefined,
      };
      this.emit();
      return this.getStatus();
    }

    const typed = input.token?.trim() ?? "";
    const token = typed || (await this.tokens.get());
    if (!token) {
      this.cache = { ...this.cache, error: "请填写 GitHub Token" };
      this.emit();
      return this.getStatus();
    }

    const client = new GitHubClient(token, this.opts.fetchImpl);
    try {
      const user = await client.getUser();
      const info = await client.checkRepo(ref.owner, ref.repo, requestedBranch, BOOTSTRAP);
      const branch = requestedBranch || info.defaultBranch || "main";
      if (typed) await this.tokens.set(typed);
      this.client = client;
      this.state.user = user;

      const current = this.opts.getSettings().sync;
      this.opts.setSyncConfig({
        enabled: current?.enabled ?? false,
        syncSettings: current?.syncSettings ?? true,
        syncCharacters: current?.syncCharacters ?? true,
        owner: ref.owner,
        repo: ref.repo,
        branch,
      });
      this.cache = {
        ...this.cache,
        connected: true,
        pending: undefined,
        error: undefined,
        summary: `连接正常：${user} · ${ref.owner}/${ref.repo}@${branch}${
          info.branchCreated ? "（已创建分支）" : ""
        }`,
      };
      await this.saveState();
    } catch (e) {
      // 失败时不能继续展示上一次的成功摘要，否则界面会同时出现“连接正常”和报错。
      this.cache = { ...this.cache, error: messageOf(e), summary: undefined };
    }
    this.emit();
    return this.getStatus();
  }

  private async applyToken(token: string): Promise<void> {
    if (!token) throw new Error("令牌为空");
    const client = new GitHubClient(token, this.opts.fetchImpl);
    const user = await client.getUser();
    await this.tokens.set(token);
    this.client = client;
    this.state.user = user;
    this.pending = undefined;
    this.cache = { ...this.cache, connected: true, pending: undefined, error: undefined };
    await this.saveState();
  }

  async configure(config: GitHubSyncConfig): Promise<GitHubSyncStatus> {
    this.opts.setSyncConfig(config);
    this.emit();
    return this.getStatus();
  }

  async disconnect(): Promise<GitHubSyncStatus> {
    await this.tokens.clear();
    this.client = undefined;
    this.state.user = undefined;
    this.state.lastSyncAt = undefined;
    this.state.lastSynced = undefined;
    this.opts.setSyncConfig(undefined);
    this.cache = { configured: false, connected: false, syncing: false };
    await this.saveState();
    this.emit();
    return this.getStatus();
  }

  /** 立即同步：按总开关与两个分项决定拉设置、推/拉角色包。 */
  async syncNow(): Promise<GitHubSyncStatus> {
    await this.ensureState();
    if (this.cache.syncing) return this.getStatus();
    try {
      const settings = this.opts.getSettings();
      if (!settings.sync?.enabled) {
        this.cache = {
          ...this.cache,
          syncing: false,
          error: undefined,
          summary: "多设备同步已关闭",
        };
        this.emit();
        return this.getStatus();
      }
      const config = this.config();
      const selection = syncSelection(config);
      if (!selection.settings && !selection.characters) {
        this.cache = {
          ...this.cache,
          syncing: false,
          error: undefined,
          summary: config.enabled ? "没有选择同步内容" : "多设备同步已关闭",
        };
        this.emit();
        return this.getStatus();
      }
      const client = this.ensureClient();
      this.cache = { ...this.cache, syncing: true, error: undefined, summary: undefined };
      this.emit();

      // 分支可能在连接之后被删掉，或配置是别的设备同步过来的：写入前先确保它存在。
      const branchCreated = await client.ensureBranch(
        config.owner,
        config.repo,
        config.branch,
        "",
        BOOTSTRAP,
      );

      const deferred = selection.settings ? await this.syncSettings(client, config) : undefined;
      const packs = selection.characters
        ? await this.syncPacks(client, config)
        : { uploaded: 0, downloaded: 0, notes: [] };
      if (deferred) {
        const ok = await this.opts.applyCharacterId(deferred);
        if (!ok) packs.notes.push(`角色 ${deferred} 还没安装，已跳过切换`);
      }

      if (selection.settings) this.state.lastSynced = snapshotOf(this.opts.getSettings());
      this.state.lastSyncAt = Date.now();
      await this.saveState();
      this.cache = {
        ...this.cache,
        syncing: false,
        connected: true,
        lastSyncAt: this.state.lastSyncAt,
        summary: [
          selection.settings ? "设置已同步" : "已跳过设置",
          branchCreated ? `已创建分支 ${config.branch}` : "",
          selection.characters
            ? [
                packs.uploaded ? `上传 ${packs.uploaded} 个角色包` : "",
                packs.downloaded ? `下载 ${packs.downloaded} 个角色包` : "",
              ]
                .filter(Boolean)
                .join(" · ") || "角色库已同步"
            : "已跳过角色库",
          deferred ? "已合并当前角色" : "",
          ...packs.notes,
        ]
          .filter(Boolean)
          .join(" · ") || "设置已同步",
      };
    } catch (e) {
      this.cache = { ...this.cache, syncing: false, error: messageOf(e) };
    }
    this.emit();
    return this.getStatus();
  }

  /** 拉/推设置，返回需要等角色包落地后再切换的 characterId。 */
  private async syncSettings(
    client: GitHubClient,
    config: GitHubSyncConfig,
  ): Promise<string | undefined> {
    const remoteFile = await client.getFile(config.owner, config.repo, SETTINGS_FILE, config.branch);
    const remote = remoteFile ? parseSettingsDoc(remoteFile.bytes) : undefined;

    const merged = mergeSettings(
      remote,
      snapshotOf(this.opts.getSettings()),
      this.state.lastSynced,
      this.opts.getSettings().deviceId ?? "local",
      Date.now(),
    );

    const deferred = merged.apply.characterId;
    const { characterId: _drop, ...rest } = merged.apply;
    if (Object.keys(rest).length) this.opts.applySettings(rest);

    const bytes = new TextEncoder().encode(JSON.stringify(merged.doc, null, 2));
    // 没有变化就不要制造空提交：启动同步和手动同步都可能频繁触发。
    if (!remoteFile || !sameBytes(bytes, remoteFile.bytes)) {
      await this.putWithRetry(
        client,
        config,
        SETTINGS_FILE,
        bytes,
        remoteFile?.sha,
        () => this.buildSettingsDoc(client, config),
      );
    }
    return deferred;
  }

  /** 冲突时重新拉取并合并，返回要写的字节。 */
  private async buildSettingsDoc(
    client: GitHubClient,
    config: GitHubSyncConfig,
  ): Promise<{ bytes: Uint8Array; sha?: string }> {
    const file = await client.getFile(config.owner, config.repo, SETTINGS_FILE, config.branch);
    const remote = file ? parseSettingsDoc(file.bytes) : undefined;
    const merged = mergeSettings(
      remote,
      snapshotOf(this.opts.getSettings()),
      this.state.lastSynced,
      this.opts.getSettings().deviceId ?? "local",
      Date.now(),
    );
    return {
      bytes: new TextEncoder().encode(JSON.stringify(merged.doc, null, 2)),
      sha: file?.sha,
    };
  }

  private async syncPacks(
    client: GitHubClient,
    config: GitHubSyncConfig,
  ): Promise<{ uploaded: number; downloaded: number; notes: string[] }> {
    const notes: string[] = [];
    const indexFile = await client.getFile(config.owner, config.repo, INDEX_FILE, config.branch);
    const index = indexFile ? parseIndex(indexFile.bytes) : { schema: 1 as const, characters: {} };

    let uploaded = 0;
    let downloaded = 0;

    const installed = await this.opts.listInstalled();
    const localKey = new Set(
      installed
        .filter((c) => c.meta.packId && c.meta.version)
        .map((c) => `${c.meta.packId}@${c.meta.version}`),
    );
    const highestLocal = new Map<string, string>();
    let legacy = 0;
    for (const c of installed) {
      const packId = c.meta.packId;
      const version = c.meta.version;
      if (!packId || !version) {
        if (c.meta.source !== "builtin") legacy += 1;
        continue;
      }
      const known = highestLocal.get(packId);
      if (!known || compareSemver(version, known) > 0) highestLocal.set(packId, version);
    }

    // 推：本机有、远端 index 没有的版本
    for (const c of installed) {
      const packId = c.meta.packId;
      const version = c.meta.version;
      if (!packId || !version || c.meta.source === "builtin") continue;
      const versions = index.characters[packId]?.versions ?? [];
      if (versions.includes(version)) continue;

      const assetPath = path.join(this.opts.charactersRoot, c.id, "pack.zip");
      let bytes: Uint8Array;
      if (existsSync(assetPath)) {
        bytes = new Uint8Array(await readFile(assetPath));
      } else {
        // 旧版本安装时还没有 pack.zip；从安装目录重建，避免角色永远同步不出去。
        try {
          bytes = (await this.opts.buildExport(c.id)).bytes;
          notes.push(`${c.name} 原包缺失，已从安装目录重建后上传`);
        } catch (e) {
          notes.push(`${c.name} 缺少 pack.zip，重建失败：${messageOf(e)}`);
          continue;
        }
      }
      const tag = `pack-${packId}-v${version}`;
      const release =
        (await client.getReleaseByTag(config.owner, config.repo, tag)) ??
        (await client.createRelease(
          config.owner,
          config.repo,
          tag,
          `${c.name} ${version}`,
        ));
      const assetName = `${packId}-${version}.petpkg`;
      if (!release.assets.some((a) => a.name === assetName)) {
        await client.uploadAsset(release.uploadUrl, assetName, bytes);
        uploaded += 1;
      }
      index.characters[packId] = {
        versions: [...(index.characters[packId]?.versions ?? []), version].sort(compareSemver),
      };
    }

    if (uploaded > 0) {
      await this.putWithRetry(
        client,
        config,
        INDEX_FILE,
        new TextEncoder().encode(JSON.stringify(index, null, 2)),
        indexFile?.sha,
        async () => {
          const fresh = await client.getFile(config.owner, config.repo, INDEX_FILE, config.branch);
          const merged = fresh ? parseIndex(fresh.bytes) : { schema: 1 as const, characters: {} };
          for (const [id, v] of Object.entries(index.characters)) {
            const set = new Set([...(merged.characters[id]?.versions ?? []), ...v.versions]);
            merged.characters[id] = { versions: [...set].sort(compareSemver) };
          }
          return {
            bytes: new TextEncoder().encode(JSON.stringify(merged, null, 2)),
            sha: fresh?.sha,
          };
        },
      );
    }

    // 拉：每个角色只取 index 里的最新版本；本机没有这个版本就下载
    const latestIndex = parseIndex(
      (await client.getFile(config.owner, config.repo, INDEX_FILE, config.branch))?.bytes ??
        new TextEncoder().encode(JSON.stringify(index)),
    );
    for (const [packId, info] of Object.entries(latestIndex.characters)) {
      const latest = [...info.versions].sort(compareSemver).at(-1);
      if (!latest) continue;
      // 远端 index 可能暂时落后（例如本机某个版本上传失败）：不要因此降级本地角色。
      const localVersion = highestLocal.get(packId);
      if (localVersion && compareSemver(latest, localVersion) <= 0) continue;
      if (localKey.has(`${packId}@${latest}`)) continue;

      const tag = `pack-${packId}-v${latest}`;
      const release = await client.getReleaseByTag(config.owner, config.repo, tag);
      if (!release) {
        notes.push(`${packId} ${latest} 的远端包不存在`);
        continue;
      }
      const asset = release.assets.find((a) => a.name === `${packId}-${latest}.petpkg`);
      if (!asset) {
        notes.push(`${packId} ${latest} 缺少安装包`);
        continue;
      }
      const bytes = await client.downloadAsset(config.owner, config.repo, asset.id);
      await this.opts.importPack(bytes, {
        expectedPackId: packId,
        targetId: packId,
        source: "sync",
      });
      downloaded += 1;
    }

    if (legacy > 0) {
      notes.push(`${legacy} 个旧格式角色没有 id/version，未参与同步`);
    }
    return { uploaded, downloaded, notes };
  }

  /** Contents API 的乐观并发：409/422 时重新构建并重试。 */
  private async putWithRetry(
    client: GitHubClient,
    config: GitHubSyncConfig,
    file: string,
    bytes: Uint8Array,
    sha: string | undefined,
    rebuild: () => Promise<{ bytes: Uint8Array; sha?: string }>,
  ): Promise<void> {
    let current: { bytes: Uint8Array; sha?: string } = { bytes, sha };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await client.putFile(
          config.owner,
          config.repo,
          file,
          current.bytes,
          "lingwu: sync",
          config.branch,
          current.sha,
        );
        return;
      } catch (e) {
        const conflict =
          e instanceof GitHubError &&
          (e.status === 409 || (e.status === 422 && /sha/i.test(e.message)));
        if (!conflict) throw e;
        current = await rebuild();
      }
    }
    throw new Error("同步冲突次数过多，请稍后再试");
  }
}

function parseSettingsDoc(bytes: Uint8Array): SyncSettingsDoc | undefined {
  try {
    const json = JSON.parse(new TextDecoder().decode(bytes)) as SyncSettingsDoc;
    if (json && json.schema === 1 && typeof json.fields === "object") return json;
  } catch {
    /* 坏文档当没有 */
  }
  return undefined;
}

function parseIndex(bytes: Uint8Array): SyncPackIndex {
  try {
    const json = JSON.parse(new TextDecoder().decode(bytes)) as SyncPackIndex;
    if (json && json.schema === 1 && json.characters && typeof json.characters === "object") {
      const characters: SyncPackIndex["characters"] = {};
      for (const [id, entry] of Object.entries(json.characters)) {
        const versions = Array.isArray(entry?.versions)
          ? entry.versions
              .filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
              .map((v) => v.trim())
          : [];
        if (id.trim() && versions.length) characters[id.trim()] = { versions };
      }
      return { schema: 1, characters };
    }
  } catch {
    /* 坏索引当空 */
  }
  return { schema: 1, characters: {} };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

