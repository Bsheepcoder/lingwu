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

import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { AgentPluginActionResult, AgentPluginStatus } from "../../shared/ipc";
import { compareSemver, type FetchLike } from "../remote-update";

export const DSH_PLUGIN_NAME = "lingwu-plugin-dsh";
export const DSH_PLUGIN_REPO = "Bsheepcoder/lingwu-plugin-dsh";
export const DSH_PLUGIN_PROFILE = "desktop";
/** profile 内的插件源码目录（file: 依赖指向它，后续 pnpm 重装其他插件时不用访问 npm）。 */
export const DSH_PLUGIN_SOURCE_DIR = "plugins/lingwu-plugin-dsh";
/** 安装/加载所需的固定文件（README / LICENSE 不参与加载，不下载）。 */
export const DSH_PLUGIN_FILES = ["package.json", "cordis.patch.yml", "lib/index.js"] as const;

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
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

export interface LocalPluginState {
  profileReady: boolean;
  installedVersion?: string;
  dependency: boolean;
  bundled: boolean;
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
export async function installPluginIntoProfile(
  profileDir: string,
  version: string,
  files: Record<string, string | Uint8Array>,
): Promise<{ previousVersion?: string }> {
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

  const previousVersion = (await readLocalPlugin(profileDir)).installedVersion;

  const nodeModules = path.join(profileDir, "node_modules");
  await mkdir(nodeModules, { recursive: true });
  const dest = path.join(nodeModules, DSH_PLUGIN_NAME);
  const sourceRoot = path.join(profileDir, "plugins");
  await mkdir(sourceRoot, { recursive: true });
  const sourceDest = path.join(profileDir, DSH_PLUGIN_SOURCE_DIR);
  const suffix = `${process.pid}-${Date.now()}`;
  const stage = path.join(nodeModules, `.${DSH_PLUGIN_NAME}.staging-${suffix}`);
  const previous = path.join(nodeModules, `.${DSH_PLUGIN_NAME}.previous-${suffix}`);
  const sourceStage = path.join(sourceRoot, `.${DSH_PLUGIN_NAME}.staging-${suffix}`);
  const sourcePrevious = path.join(sourceRoot, `.${DSH_PLUGIN_NAME}.previous-${suffix}`);

  const writeFiles = async (root: string): Promise<void> => {
    for (const [rel, content] of Object.entries(files)) {
      if (rel.includes("..") || path.isAbsolute(rel)) throw new Error(`非法的插件文件路径：${rel}`);
      const abs = path.join(root, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content);
    }
  };

  try {
    await writeFiles(stage);
    await writeFiles(sourceStage);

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

    let movedOld = false;
    let movedSourceOld = false;
    if (existsSync(dest)) {
      await rm(previous, { recursive: true, force: true });
      await rename(dest, previous);
      movedOld = true;
    }
    if (existsSync(sourceDest)) {
      await rm(sourcePrevious, { recursive: true, force: true });
      await rename(sourceDest, sourcePrevious);
      movedSourceOld = true;
    }
    try {
      await rename(stage, dest);
      await rename(sourceStage, sourceDest);
      await writeFile(profileJsonPath, `${JSON.stringify(nextProfile, null, 2)}\n`, "utf8");
    } catch (error) {
      await rm(dest, { recursive: true, force: true }).catch(() => {});
      await rm(sourceDest, { recursive: true, force: true }).catch(() => {});
      if (movedOld) await rename(previous, dest).catch(() => {});
      if (movedSourceOld) await rename(sourcePrevious, sourceDest).catch(() => {});
      await writeFile(profileJsonPath, raw, "utf8").catch(() => {});
      throw error;
    }
    await rm(previous, { recursive: true, force: true }).catch(() => {});
    await rm(sourcePrevious, { recursive: true, force: true }).catch(() => {});
    return previousVersion ? { previousVersion } : {};
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    await rm(sourceStage, { recursive: true, force: true }).catch(() => {});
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
    const local = await readLocalPlugin(this.profileDir()).catch(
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
      ...(this.lastError ? { error: this.lastError } : {}),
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
