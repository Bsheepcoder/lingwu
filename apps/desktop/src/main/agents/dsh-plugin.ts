/**
 * DeepSeek Harness 桥接插件（lingwu-plugin-dsh）的安装与更新。
 *
 * dsh 的 desktop profile（~/.dsh/profiles/desktop）由 DeepSeek Harness Desktop 持有，
 * 这里不调用 pnpm / dsh CLI，而是按 dsh 自己的 profile 规则直接落盘：
 *  1. 从插件仓库 tag `v<version>` 下载固定文件，写进
 *     `<profile>/node_modules/lingwu-plugin-dsh`；
 *  2. 在 `<profile>/package.json` 的 `dependencies` 登记版本，并把包名追加到
 *     `dsh.profile.bundles`（dsh 启动时会加载该 bundle 的 cordis.patch.yml）。
 *
 * 写入先落暂存目录、再原子替换，失败回滚；是否重启 DeepSeek Harness 由用户决定。
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { AgentPluginActionResult, AgentPluginStatus } from "../../shared/ipc";
import { writeFileAtomic } from "../atomic-file";
import { compareSemver, type FetchLike } from "../remote-update";

export const DSH_PLUGIN_NAME = "lingwu-plugin-dsh";
export const DSH_PLUGIN_REPO = "Bsheepcoder/lingwu-plugin-dsh";
export const DSH_PLUGIN_PROFILE = "desktop";
/** profile 内的插件源码目录（file: 依赖指向它，后续 pnpm 重装其他插件时不用访问 npm）。 */
export const DSH_PLUGIN_SOURCE_DIR = "plugins/lingwu-plugin-dsh";
/** 安装/加载所需的固定文件（README / LICENSE 不参与加载，不下载）。 */
export const DSH_PLUGIN_FILES = ["package.json", "cordis.patch.yml", "lib/index.js"] as const;
export const DSH_PLUGIN_TRANSACTION_FILE = ".lingwu-plugin-dsh.transaction.json";

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const TRANSACTION_ID_RE = /^[a-f0-9-]{8,80}$/i;
const DEFAULT_TIMEOUT_MS = 15_000;

export function dshHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.DSH_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(homedir(), ".dsh");
}

export function dshProfileDir(profile = DSH_PLUGIN_PROFILE, home = dshHomeDir()): string {
  return path.join(home, "profiles", profile);
}

export function pluginFileRawUrl(repo: string, ref: string, file: string): string {
  return `https://raw.githubusercontent.com/${repo}/${ref}/${file}`;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ProfileJson {
  dependencies?: Record<string, string>;
  dsh?: {
    profile?: { bundles?: string[] };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface DshPluginTransaction {
  version: 1;
  id: string;
  startedAt: number;
  committed?: true;
  hadDest: boolean;
  hadSourceDest: boolean;
  previousVersion?: string;
  previousSourceVersion?: string;
  previousDestManifestSha256?: string;
  previousSourceManifestSha256?: string;
  previousProfileSha256: string;
  nextProfileSha256: string;
  nextPackageSha256: string;
  nextVersion: string;
}

interface TransactionPaths {
  nodeModules: string;
  sourceRoot: string;
  dest: string;
  sourceDest: string;
  stage: string;
  previous: string;
  sourceStage: string;
  sourcePrevious: string;
  profile: string;
  profileBackup: string;
}

export interface LocalPluginState {
  profileReady: boolean;
  installedVersion?: string;
  dependency: boolean;
  bundled: boolean;
}

const installQueues = new Map<string, Promise<unknown>>();

function serializeProfileInstall<T>(profileDir: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(profileDir).toLowerCase();
  const previous = installQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  installQueues.set(key, next);
  return next.finally(() => {
    if (installQueues.get(key) === next) installQueues.delete(key);
  });
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Content(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function transactionJournal(profileDir: string): string {
  return path.join(profileDir, DSH_PLUGIN_TRANSACTION_FILE);
}

function transactionPaths(profileDir: string, id: string): TransactionPaths {
  const nodeModules = path.join(profileDir, "node_modules");
  const sourceRoot = path.join(profileDir, "plugins");
  return {
    nodeModules,
    sourceRoot,
    dest: path.join(nodeModules, DSH_PLUGIN_NAME),
    sourceDest: path.join(profileDir, DSH_PLUGIN_SOURCE_DIR),
    stage: path.join(nodeModules, `.${DSH_PLUGIN_NAME}.staging-${id}`),
    previous: path.join(nodeModules, `.${DSH_PLUGIN_NAME}.previous-${id}`),
    sourceStage: path.join(sourceRoot, `.${DSH_PLUGIN_NAME}.staging-${id}`),
    sourcePrevious: path.join(sourceRoot, `.${DSH_PLUGIN_NAME}.previous-${id}`),
    profile: path.join(profileDir, "package.json"),
    profileBackup: path.join(profileDir, `.${DSH_PLUGIN_NAME}.profile-${id}.json`),
  };
}

async function packageInfo(dir: string): Promise<{ version?: string; sha256?: string }> {
  try {
    const bytes = await readFile(path.join(dir, "package.json"));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (isObj(parsed) && parsed.name === DSH_PLUGIN_NAME && typeof parsed.version === "string") {
      const version = parsed.version.trim();
      if (VERSION_RE.test(version)) return { version, sha256 };
    }
    return { sha256 };
  } catch {
    return {};
  }
}

function optionalVersion(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !VERSION_RE.test(value)) {
    throw new Error("版本字段不合法");
  }
  return value;
}

function optionalHash(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    throw new Error("摘要字段不合法");
  }
  return value;
}

function parseTransaction(raw: unknown): DshPluginTransaction {
  if (!isObj(raw) || raw.version !== 1) throw new Error("版本或结构不合法");
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!TRANSACTION_ID_RE.test(id)) throw new Error("事务 id 不合法");
  if (typeof raw.startedAt !== "number" || !Number.isFinite(raw.startedAt) || raw.startedAt <= 0) {
    throw new Error("开始时间不合法");
  }
  if (typeof raw.hadDest !== "boolean" || typeof raw.hadSourceDest !== "boolean") {
    throw new Error("目录状态字段不合法");
  }
  if (raw.committed !== undefined && raw.committed !== true) {
    throw new Error("提交标记不合法");
  }
  for (const key of ["previousProfileSha256", "nextProfileSha256", "nextPackageSha256"] as const) {
    if (typeof raw[key] !== "string" || !HASH_RE.test(raw[key])) {
      throw new Error(`${key} 不合法`);
    }
  }
  const previousProfileSha256 = raw.previousProfileSha256 as string;
  const nextProfileSha256 = raw.nextProfileSha256 as string;
  const nextPackageSha256 = raw.nextPackageSha256 as string;
  const nextVersion = optionalVersion(raw.nextVersion);
  if (!nextVersion) throw new Error("缺少目标版本");
  const previousVersion = optionalVersion(raw.previousVersion);
  const previousSourceVersion = optionalVersion(raw.previousSourceVersion);
  const previousDestManifestSha256 = optionalHash(raw.previousDestManifestSha256);
  const previousSourceManifestSha256 = optionalHash(raw.previousSourceManifestSha256);
  return {
    version: 1,
    id,
    startedAt: raw.startedAt,
    ...(raw.committed === true ? { committed: true } : {}),
    hadDest: raw.hadDest,
    hadSourceDest: raw.hadSourceDest,
    ...(previousVersion ? { previousVersion } : {}),
    ...(previousSourceVersion ? { previousSourceVersion } : {}),
    ...(previousDestManifestSha256 ? { previousDestManifestSha256 } : {}),
    ...(previousSourceManifestSha256 ? { previousSourceManifestSha256 } : {}),
    previousProfileSha256,
    nextProfileSha256,
    nextPackageSha256,
    nextVersion,
  };
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function cleanupTransactionPaths(paths: TransactionPaths): Promise<boolean> {
  let clean = true;
  for (const target of [
    paths.stage,
    paths.previous,
    paths.sourceStage,
    paths.sourcePrevious,
    paths.profileBackup,
  ]) {
    try {
      await rm(target, { recursive: true, force: true });
    } catch {
      clean = false;
    }
  }
  return clean;
}

async function rollbackPluginDir(opts: {
  label: string;
  stage: string;
  dest: string;
  previous: string;
  hadDest: boolean;
  previousManifestSha256?: string;
}): Promise<void> {
  if (existsSync(opts.previous)) {
    await rm(opts.dest, { recursive: true, force: true });
    await rm(opts.stage, { recursive: true, force: true });
    await rename(opts.previous, opts.dest);
    return;
  }
  if (!opts.hadDest) {
    await rm(opts.stage, { recursive: true, force: true });
    await rm(opts.dest, { recursive: true, force: true });
    return;
  }
  if (existsSync(opts.stage)) {
    if (opts.previousManifestSha256) {
      const current = await packageInfo(opts.dest);
      if (current.sha256 !== opts.previousManifestSha256) {
        throw new Error(`${opts.label} 目录状态不明确，已保留现场`);
      }
    }
    await rm(opts.stage, { recursive: true, force: true });
    return;
  }
  if (!opts.previousManifestSha256) {
    throw new Error(`${opts.label} 目录状态不明确，已保留现场`);
  }
  const current = await packageInfo(opts.dest);
  if (current.sha256 !== opts.previousManifestSha256) {
    throw new Error(`${opts.label} 目录与事务前版本不一致，已保留现场`);
  }
}

export function recoverPluginTransaction(profileDir: string): Promise<void> {
  return serializeProfileInstall(profileDir, () => recoverPluginTransactionUnlocked(profileDir));
}

async function recoverPluginTransactionUnlocked(profileDir: string): Promise<void> {
  const journal = transactionJournal(profileDir);
  let raw: string;
  try {
    raw = await readFile(journal, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`无法读取插件安装事务日志：${errorText(error)}`);
  }
  let transaction: DshPluginTransaction;
  try {
    transaction = parseTransaction(JSON.parse(raw));
  } catch (error) {
    throw new Error(`插件安装事务日志损坏：${errorText(error)}`);
  }
  const paths = transactionPaths(profileDir, transaction.id);
  const currentProfile = await readOptional(paths.profile);
  const currentDigest =
    currentProfile === undefined ? undefined : sha256Text(currentProfile);
  const backup = await readOptional(paths.profileBackup);
  if (backup !== undefined && sha256Text(backup) !== transaction.previousProfileSha256) {
    throw new Error("插件安装事务的 profile 备份校验失败，已保留现场");
  }

  if (transaction.committed === true) {
    if (currentDigest !== transaction.nextProfileSha256) {
      throw new Error("插件安装事务已标记提交，但 profile 清单不一致，已保留现场");
    }
    const [dest, source] = await Promise.all([
      packageInfo(paths.dest),
      packageInfo(paths.sourceDest),
    ]);
    if (
      dest.version !== transaction.nextVersion ||
      dest.sha256 !== transaction.nextPackageSha256 ||
      source.version !== transaction.nextVersion ||
      source.sha256 !== transaction.nextPackageSha256
    ) {
      throw new Error("插件安装事务已提交，但插件文件不完整，已保留现场");
    }
    if (!(await cleanupTransactionPaths(paths))) {
      throw new Error("插件安装事务已提交，但旧备份清理失败，已保留事务日志");
    }
    await rm(journal, { force: true });
    return;
  }

  if (currentDigest !== transaction.previousProfileSha256) {
    if (backup === undefined) {
      throw new Error("插件安装事务未提交且缺少 profile 备份，已保留现场");
    }
    await writeFileAtomic(paths.profile, backup);
  }
  await rollbackPluginDir({
    label: "node_modules 插件",
    stage: paths.stage,
    dest: paths.dest,
    previous: paths.previous,
    hadDest: transaction.hadDest,
    ...(transaction.previousDestManifestSha256
      ? { previousManifestSha256: transaction.previousDestManifestSha256 }
      : {}),
  });
  await rollbackPluginDir({
    label: "plugins 源目录",
    stage: paths.sourceStage,
    dest: paths.sourceDest,
    previous: paths.sourcePrevious,
    hadDest: transaction.hadSourceDest,
    ...(transaction.previousSourceManifestSha256
      ? { previousManifestSha256: transaction.previousSourceManifestSha256 }
      : {}),
  });
  const restoredProfile = await readFile(paths.profile, "utf8").catch(() => undefined);
  if (restoredProfile === undefined || sha256Text(restoredProfile) !== transaction.previousProfileSha256) {
    throw new Error("插件安装回滚后的 profile 校验失败，已保留现场");
  }
  if (!(await cleanupTransactionPaths(paths))) {
    throw new Error("插件安装回滚完成，但旧备份清理失败，已保留事务日志");
  }
  await rm(journal, { force: true });
}

/** 读本机 profile 里插件的落盘状态；文件缺失/损坏不抛，按未安装处理。 */
export async function readLocalPlugin(profileDir: string): Promise<LocalPluginState> {
  let profile: ProfileJson | undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(profileDir, "package.json"), "utf8"));
    if (isObj(parsed)) profile = parsed as ProfileJson;
  } catch {
    profile = undefined;
  }

  let installedVersion: string | undefined;
  try {
    const pkg: unknown = JSON.parse(
      await readFile(path.join(profileDir, "node_modules", DSH_PLUGIN_NAME, "package.json"), "utf8"),
    );
    if (isObj(pkg) && pkg.name === DSH_PLUGIN_NAME && typeof pkg.version === "string") {
      const version = pkg.version.trim();
      if (VERSION_RE.test(version)) installedVersion = version;
    }
  } catch {
    installedVersion = undefined;
  }

  const deps = isObj(profile?.dependencies) ? profile.dependencies : {};
  const dsh = isObj(profile?.dsh) ? profile.dsh : undefined;
  const profileSection = isObj(dsh?.profile) ? dsh.profile : undefined;
  const bundles = Array.isArray(profileSection?.bundles) ? profileSection.bundles : [];
  return {
    profileReady: Boolean(profile),
    ...(installedVersion ? { installedVersion } : {}),
    dependency: typeof deps[DSH_PLUGIN_NAME] === "string",
    bundled: bundles.includes(DSH_PLUGIN_NAME),
  };
}

/**
 * 把插件的固定文件写进 profile，并登记依赖与 bundles。
 * 导出给单测用；`files` 的键必须是相对路径，且包含 DSH_PLUGIN_FILES。
 */
export function installPluginIntoProfile(
  profileDir: string,
  version: string,
  files: Record<string, string | Uint8Array>,
): Promise<{ previousVersion?: string }> {
  return serializeProfileInstall(profileDir, () =>
    installPluginIntoProfileUnlocked(profileDir, version, files),
  );
}

async function installPluginIntoProfileUnlocked(
  profileDir: string,
  version: string,
  files: Record<string, string | Uint8Array>,
): Promise<{ previousVersion?: string }> {
  await recoverPluginTransactionUnlocked(profileDir);
  const profileJsonPath = path.join(profileDir, "package.json");
  let raw: string;
  let profile: ProfileJson;
  try {
    raw = await readFile(profileJsonPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isObj(parsed)) throw new Error("profile 清单不是对象");
    profile = parsed as ProfileJson;
  } catch {
    throw new Error("未找到 DeepSeek Harness 的 desktop profile，请先启动一次 DeepSeek Harness");
  }
  for (const required of DSH_PLUGIN_FILES) {
    if (!(required in files)) throw new Error(`插件包缺少文件：${required}`);
  }
  for (const rel of Object.keys(files)) {
    if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
      throw new Error(`非法的插件文件路径：${rel}`);
    }
  }
  if (!VERSION_RE.test(version)) throw new Error(`非法的插件版本号：${version}`);

  const id = randomUUID();
  const paths = transactionPaths(profileDir, id);
  const journal = transactionJournal(profileDir);
  const [previousDest, previousSource] = await Promise.all([
    packageInfo(paths.dest),
    packageInfo(paths.sourceDest),
  ]);
  const previousVersion = previousDest.version;
  const packageFile = files["package.json"];
  if (packageFile === undefined) throw new Error("插件包缺少文件：package.json");
  let packageManifest: unknown;
  try {
    packageManifest = JSON.parse(
      typeof packageFile === "string" ? packageFile : new TextDecoder().decode(packageFile),
    );
  } catch {
    throw new Error("插件 package.json 不是合法 JSON");
  }
  if (
    !isObj(packageManifest) ||
    packageManifest.name !== DSH_PLUGIN_NAME ||
    packageManifest.version !== version
  ) {
    throw new Error("插件 package.json 的名称或版本与安装参数不一致");
  }

  const nextProfile: ProfileJson = { ...profile };
  nextProfile.dependencies = {
    ...(isObj(profile.dependencies) ? profile.dependencies : {}),
    [DSH_PLUGIN_NAME]: `file:./${DSH_PLUGIN_SOURCE_DIR}`,
  };
  const dsh = isObj(profile.dsh) ? { ...profile.dsh } : {};
  const dshProfile = isObj(dsh.profile) ? { ...dsh.profile } : {};
  const oldBundles = Array.isArray(dshProfile.bundles)
    ? dshProfile.bundles.filter((item): item is string => typeof item === "string")
    : [];
  dshProfile.bundles = oldBundles.includes(DSH_PLUGIN_NAME)
    ? oldBundles
    : [...oldBundles, DSH_PLUGIN_NAME];
  dsh.profile = dshProfile;
  nextProfile.dsh = dsh;
  const nextProfileText = `${JSON.stringify(nextProfile, null, 2)}\n`;

  const transaction: DshPluginTransaction = {
    version: 1,
    id,
    startedAt: Date.now(),
    hadDest: existsSync(paths.dest),
    hadSourceDest: existsSync(paths.sourceDest),
    ...(previousVersion ? { previousVersion } : {}),
    ...(previousSource.version ? { previousSourceVersion: previousSource.version } : {}),
    ...(previousDest.sha256 ? { previousDestManifestSha256: previousDest.sha256 } : {}),
    ...(previousSource.sha256
      ? { previousSourceManifestSha256: previousSource.sha256 }
      : {}),
    previousProfileSha256: sha256Text(raw),
    nextProfileSha256: sha256Text(nextProfileText),
    nextPackageSha256: sha256Content(packageFile),
    nextVersion: version,
  };

  const writeFiles = async (root: string): Promise<void> => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content);
    }
  };

  let journalWritten = false;
  try {
    await writeFileAtomic(journal, JSON.stringify(transaction, null, 2));
    journalWritten = true;
    await writeFileAtomic(paths.profileBackup, raw);
    await mkdir(paths.nodeModules, { recursive: true });
    await mkdir(paths.sourceRoot, { recursive: true });
    await writeFiles(paths.stage);
    await writeFiles(paths.sourceStage);

    if (existsSync(paths.dest)) await rename(paths.dest, paths.previous);
    if (existsSync(paths.sourceDest)) {
      await rename(paths.sourceDest, paths.sourcePrevious);
    }
    await rename(paths.stage, paths.dest);
    await rename(paths.sourceStage, paths.sourceDest);
    await writeFileAtomic(profileJsonPath, nextProfileText);
    await writeFileAtomic(
      journal,
      JSON.stringify({ ...transaction, committed: true }, null, 2),
    );

    // profile 已原子提交即视为成功；旧备份清理失败时保留事务日志，下次启动补完。
    try {
      if (await cleanupTransactionPaths(paths)) await rm(journal, { force: true });
    } catch {
      /* 已提交的新版本可用，清理留给恢复入口重试 */
    }
    return previousVersion ? { previousVersion } : {};
  } catch (error) {
    if (journalWritten) {
      try {
        await recoverPluginTransactionUnlocked(profileDir);
      } catch (recoveryError) {
        throw new Error(`${errorText(error)}；回滚失败：${errorText(recoveryError)}`);
      }
    } else {
      await cleanupTransactionPaths(paths);
    }
    throw error;
  }
}

export interface DshPluginServiceOptions {
  fetchImpl: FetchLike;
  repo?: string;
  profile?: string;
  /** 测试用：覆盖 profile 目录。 */
  profileDir?: () => string;
  now?: () => number;
  timeoutMs?: number;
}

export class DshPluginService {
  private readonly repo: string;
  private readonly profile: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private latestVersion: string | undefined;
  private checkedAt: number | undefined;
  private lastError: string | undefined;
  private restartRequired = false;

  constructor(private readonly opts: DshPluginServiceOptions) {
    this.repo = opts.repo ?? DSH_PLUGIN_REPO;
    this.profile = opts.profile ?? DSH_PLUGIN_PROFILE;
    this.now = opts.now ?? (() => Date.now());
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private profileDir(): string {
    return this.opts.profileDir ? this.opts.profileDir() : dshProfileDir(this.profile);
  }

  async status(): Promise<AgentPluginStatus> {
    const profileDir = this.profileDir();
    let recoveryError: string | undefined;
    try {
      await recoverPluginTransaction(profileDir);
    } catch (error) {
      recoveryError = `恢复插件安装事务失败：${errorText(error)}`;
    }
    const local = await readLocalPlugin(profileDir).catch(
      (): LocalPluginState => ({ profileReady: false, dependency: false, bundled: false }),
    );
    const installed = Boolean(local.installedVersion);
    const updateAvailable = Boolean(
      installed &&
        this.latestVersion &&
        local.installedVersion &&
        compareSemver(this.latestVersion, local.installedVersion) > 0,
    );
    return {
      repo: this.repo,
      name: DSH_PLUGIN_NAME,
      profile: this.profile,
      profileReady: local.profileReady,
      installed,
      ...(local.installedVersion ? { installedVersion: local.installedVersion } : {}),
      ...(this.latestVersion ? { latestVersion: this.latestVersion } : {}),
      updateAvailable,
      enabled: local.dependency && local.bundled,
      ...(recoveryError || this.lastError
        ? { error: recoveryError ?? this.lastError }
        : {}),
      ...(this.checkedAt !== undefined ? { checkedAt: this.checkedAt } : {}),
      ...(this.restartRequired ? { restartRequired: true } : {}),
    };
  }

  private async fetchText(url: string): Promise<string> {
    let res;
    try {
      res = await this.opts.fetchImpl(url, {
        method: "GET",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(`无法连接 GitHub：${errorText(error)}`);
    }
    if (!res.ok) throw new Error(`请求失败（HTTP ${res.status}）`);
    return res.text();
  }

  private async fetchLatestVersion(): Promise<string> {
    const text = await this.fetchText(pluginFileRawUrl(this.repo, "main", "package.json"));
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error("插件仓库的 package.json 不是合法 JSON");
    }
    if (!isObj(json) || json.name !== DSH_PLUGIN_NAME) {
      throw new Error("插件仓库的 package.json 包名不匹配");
    }
    const version = typeof json.version === "string" ? json.version.trim() : "";
    if (!VERSION_RE.test(version)) throw new Error("插件仓库的 package.json 缺少合法版本号");
    return version;
  }

  async check(): Promise<AgentPluginActionResult> {
    try {
      this.latestVersion = await this.fetchLatestVersion();
      this.checkedAt = this.now();
      this.lastError = undefined;
    } catch (error) {
      this.lastError = errorText(error);
      this.checkedAt = this.now();
      const status = await this.status();
      return { ok: false, message: `检查插件更新失败：${this.lastError}`, status };
    }
    const status = await this.status();
    const latest = this.latestVersion ?? status.latestVersion ?? "";
    const message = !status.installed
      ? `插件尚未安装，最新版本 v${latest}`
      : status.updateAvailable
        ? `发现插件新版本 v${latest}（当前 v${status.installedVersion}）`
        : `插件已是最新 v${status.installedVersion}`;
    return { ok: true, message, status };
  }

  /** 安装或更新到最新版：先读仓库 main 的版本，再按 tag v<version> 拉固定文件。 */
  async install(): Promise<AgentPluginActionResult> {
    try {
      if (!this.latestVersion) this.latestVersion = await this.fetchLatestVersion();
      const version = this.latestVersion;
      const ref = `v${version}`;
      const files: Record<string, Uint8Array> = {};
      for (const file of DSH_PLUGIN_FILES) {
        const url = pluginFileRawUrl(this.repo, ref, file);
        let res;
        try {
          res = await this.opts.fetchImpl(url, {
            method: "GET",
            signal: AbortSignal.timeout(this.timeoutMs),
          });
        } catch (error) {
          throw new Error(`下载 ${file} 失败：${errorText(error)}`);
        }
        if (!res.ok) throw new Error(`下载 ${file} 失败（HTTP ${res.status}）`);
        files[file] = new Uint8Array(await res.arrayBuffer());
      }
      let manifest: unknown;
      try {
        manifest = JSON.parse(new TextDecoder().decode(files["package.json"]));
      } catch {
        throw new Error("下载的插件清单不是合法 JSON");
      }
      if (!isObj(manifest) || manifest.name !== DSH_PLUGIN_NAME || manifest.version !== version) {
        throw new Error("下载的插件清单与预期版本不一致");
      }
      const { previousVersion } = await installPluginIntoProfile(this.profileDir(), version, files);
      this.latestVersion = version;
      this.checkedAt = this.now();
      this.lastError = undefined;
      this.restartRequired = true;
      const status = await this.status();
      const verb = previousVersion ? (previousVersion === version ? "已重新安装" : "已更新") : "已安装";
      return { ok: true, message: `${verb} v${version}，重启 DeepSeek Harness 后生效`, status };
    } catch (error) {
      this.lastError = errorText(error);
      this.checkedAt = this.now();
      const status = await this.status();
      return { ok: false, message: `安装插件失败：${this.lastError}`, status };
    }
  }
}
