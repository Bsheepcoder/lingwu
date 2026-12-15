/**
 * 应用本体自动更新（electron-updater 的薄封装）。
 *
 * 与本地热更新 `update.ts` 分工：
 *  - 热更新换渲染层/角色/（开发态）主进程产物，不换安装包；
 *  - 自动更新换整个安装包，走 GitHub Releases 的 `latest*.yml`。
 *
 * 这里**不 import electron / electron-updater**：`UpdaterLike` 由调用方注入，
 * 因此状态机与边界条件可以在纯 Node 下单测；真实 updater 在 main.ts 注入。
 *
 * 交互约定：自动检查、**用户确认**后才下载与重启安装；不静默强装。
 */

import type { AppUpdateStatus } from "../shared/ipc";

export type { AppUpdatePhase, AppUpdateStatus } from "../shared/ipc";

/** 只列本模块用到的能力，真实 autoUpdater 结构上满足（main 处做一次类型收窄）。 */
export interface UpdaterLike {
  autoDownload: boolean;
  allowPrerelease: boolean;
  autoInstallOnAppQuit: boolean;
  disableDifferentialDownload?: boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface AppUpdateOptions {
  updater: UpdaterLike;
  currentVersion: string;
  releaseUrl: string;
  /** 打包态才真正跑（dev 态即使调用 check 也没有意义）。 */
  canRun: boolean;
  /** 当前是否允许自动安装（mac 未签名 = false）。 */
  canInstall: boolean;
  /** 自动检查开关（来自设置）。 */
  autoCheckEnabled: () => boolean;
  startupDelayMs?: number;
  periodicMs?: number;
  /** 窗口重新聚焦时，距上次检查超过这个间隔才补查，避免来回点击刷请求。 */
  staleAfterMs?: number;
  now?: () => number;
  onChange?: (status: AppUpdateStatus) => void;
  notify?: (title: string, body: string) => void;
  /** 安装前收尾（main 里用来 flush 设置）。 */
  onBeforeInstall?: () => Promise<void>;
  /** 不能自动安装的平台（macOS 未签名）：直接下载对应架构的安装包到本地，返回文件路径。 */
  directDownloader?: (version: string | undefined, onProgress: (percent: number) => void) => Promise<string>;
  /** 直接下载完成后打开安装包（macOS 里是打开 DMG）。 */
  openDownloaded?: (filePath: string) => Promise<void> | void;
  /** 直接下载完成后的提示（main 里用来 toast / 通知）。 */
  onDirectDownloaded?: (filePath: string) => void;
}

export class AppUpdateService {
  private readonly updater: UpdaterLike;
  private readonly startupDelayMs: number;
  private readonly periodicMs: number;
  private readonly staleAfterMs: number;
  private readonly now: () => number;
  private startupTimer: NodeJS.Timeout | undefined;
  private periodicTimer: NodeJS.Timeout | undefined;
  private lastCheckAt = 0;
  private state: AppUpdateStatus;

  constructor(private readonly opts: AppUpdateOptions) {
    this.updater = opts.updater;
    this.startupDelayMs = opts.startupDelayMs ?? 3000;
    this.periodicMs = opts.periodicMs ?? 6 * 60 * 60 * 1000;
    this.staleAfterMs = opts.staleAfterMs ?? 30 * 60 * 1000;
    this.now = opts.now ?? Date.now;
    this.updater.autoDownload = false;
    this.updater.allowPrerelease = false;
    this.updater.autoInstallOnAppQuit = false;
    // 差分下载的进度只统计增量字节，完成 100% 后若校验失败会静默回退全量，
    // 用户会看到“下载完了又从 0 开始”。安装包不大，固定走全量下载更可预期。
    this.updater.disableDifferentialDownload = true;
    this.state = {
      enabled: opts.autoCheckEnabled(),
      currentVersion: opts.currentVersion,
      phase: "idle",
      canInstall: opts.canInstall,
      releaseUrl: opts.releaseUrl,
    };
    this.wire();
  }

  private wire(): void {
    this.updater.on("checking-for-update", () => {
      if (this.state.phase !== "checking") return;
      this.set({ phase: "checking", error: undefined });
    });
    this.updater.on("update-available", (info: unknown) => {
      if (this.state.phase !== "checking") return;
      const version = versionOf(info);
      this.set({
        phase: "available",
        latestVersion: version,
        error: undefined,
        downloadedPath: undefined,
        ...releaseInfoOf(info),
      });
      this.notify("发现新版本", version ? `v${version} 可用` : "有新版本可用");
    });
    this.updater.on("update-not-available", () => {
      if (this.state.phase !== "checking") return;
      this.set({ phase: "not-available", error: undefined });
    });
    this.updater.on("download-progress", (p: unknown) => {
      const percent = percentOf(p);
      if (percent === undefined) return;
      this.advanceProgress(percent);
    });
    this.updater.on("update-downloaded", (info: unknown) => {
      if (this.state.phase !== "downloading") return;
      const version = versionOf(info) ?? this.state.latestVersion;
      this.set({
        phase: "ready",
        latestVersion: version,
        progress: 100,
        error: undefined,
        ...releaseInfoOf(info),
      });
      if (this.opts.canInstall) {
        this.notify(
          "更新已下载",
          version ? `v${version} 已准备就绪，点击“重启安装”继续` : "新版本已准备就绪，点击“重启安装”继续",
        );
      }
    });
    this.updater.on("error", (err: unknown) => {
      if (
        this.state.phase !== "checking" &&
        this.state.phase !== "downloading" &&
        this.state.phase !== "installing"
      ) {
        return;
      }
      this.set({ phase: "error", error: err instanceof Error ? err.message : String(err) });
    });
  }

  private set(patch: Partial<AppUpdateStatus>): void {
    this.state = { ...this.state, ...patch, enabled: this.opts.autoCheckEnabled() };
    this.opts.onChange?.(this.status());
  }

  status(): AppUpdateStatus {
    return { ...this.state, enabled: this.opts.autoCheckEnabled() };
  }

  /** 按"是否打包 + 自动检查开关"起停定时器；设置变更后可再调一次。 */
  syncSchedule(): void {
    this.clearTimers();
    const on = this.opts.canRun && this.opts.autoCheckEnabled();
    if (!on) return;
    this.startupTimer = setTimeout(() => void this.check(), this.startupDelayMs);
    this.startupTimer.unref?.();
    this.periodicTimer = setInterval(() => void this.check(), this.periodicMs);
    this.periodicTimer.unref?.();
  }

  start(): void {
    this.syncSchedule();
  }

  stop(): void {
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    this.startupTimer = undefined;
    this.periodicTimer = undefined;
  }

  async check(): Promise<AppUpdateStatus> {
    if (!this.opts.canRun) return this.status();
    if (isCheckBlocked(this.state.phase)) return this.status();
    this.set({
      phase: "checking",
      error: undefined,
      latestVersion: undefined,
      progress: undefined,
      downloadedPath: undefined,
      releaseName: undefined,
      releaseNotes: undefined,
      releaseDate: undefined,
    });
    try {
      await this.updater.checkForUpdates();
    } catch (e) {
      if (this.currentPhase() === "checking") this.set({ phase: "error", error: message(e) });
    } finally {
      this.lastCheckAt = this.now();
    }
    return this.status();
  }

  /**
   * 窗口重新聚焦时的节流补查：只补已经过期的“已是最新/失败/idle”状态。
   * 正在检查、已有待下载更新或等待安装时不能覆盖当前阶段。
   */
  async checkIfStale(): Promise<AppUpdateStatus> {
    if (!this.opts.canRun) return this.status();
    if (isCheckBlocked(this.state.phase)) return this.status();
    if (this.lastCheckAt > 0 && this.now() - this.lastCheckAt < this.staleAfterMs) {
      return this.status();
    }
    return this.check();
  }

  async download(): Promise<AppUpdateStatus> {
    if (!this.opts.canRun || this.state.phase !== "available") return this.status();
    if (!this.opts.canInstall) {
      // macOS 未签名：Squirrel 不能自动安装，直接下载匹配架构的安装包。
      if (!this.opts.directDownloader) return this.status();
      this.set({ phase: "downloading", progress: 0, error: undefined });
      try {
        const file = await this.opts.directDownloader(this.state.latestVersion, (percent) => {
          this.advanceProgress(percent);
        });
        if (!file) throw new Error("下载完成但未返回安装包路径");
        this.set({ phase: "ready", progress: 100, downloadedPath: file, error: undefined });
        try {
          this.opts.onDirectDownloaded?.(file);
        } catch {
          /* 成功提示失败不能把已下载好的安装包判成失败 */
        }
      } catch (e) {
        this.set({ phase: "error", error: message(e) });
      }
      return this.status();
    }
    this.set({ phase: "downloading", progress: 0, error: undefined });
    try {
      await this.updater.downloadUpdate();
    } catch (e) {
      const phase = this.currentPhase();
      if (phase === "downloading") {
        this.set({ phase: "error", error: message(e) });
      }
    }
    if (this.currentPhase() === "downloading") {
      this.set({ phase: "error", error: "下载已结束，但未收到可安装更新" });
    }
    return this.status();
  }

  async install(): Promise<boolean> {
    if (!this.opts.canRun || this.state.phase !== "ready") return false;
    if (!this.opts.canInstall) {
      // 未签名 macOS：没有自动安装，只能打开已下载的安装包（DMG）。
      const file = this.state.downloadedPath;
      if (!file || !this.opts.openDownloaded) return false;
      try {
        await this.opts.openDownloaded(file);
        if (this.state.error) this.set({ error: undefined });
        return true;
      } catch (e) {
        this.set({ error: message(e) });
        return false;
      }
    }
    // 先锁定安装态再等待收尾，避免 flush 期间连续点击发出两次 quitAndInstall。
    this.set({ phase: "installing", error: undefined });
    try {
      await this.opts.onBeforeInstall?.();
    } catch {
      /* 收尾失败也继续安装：更新成功不应被存设置失败卡住 */
    }
    if (this.currentPhase() !== "installing") return false;
    try {
      // assisted NSIS 只有在 Silent + isForceRun 同时成立时才会自动拉起新版本，
      // 非静默调用会把用户留在安装向导，表现为“更新后没有重启”。
      this.updater.quitAndInstall(true, true);
    } catch (e) {
      this.set({ phase: "error", error: message(e) });
      return false;
    }
    // electron-updater 会在 quitAndInstall 内部同步 dispatchError（例如找不到安装包），
    // 该错误不会抛出到调用方；此时必须返回失败，避免界面继续锁在“安装中”。
    if (this.currentPhase() === "error") return false;
    return true;
  }

  private advanceProgress(percent: number): void {
    if (this.currentPhase() !== "downloading") return;
    const next = Math.round(Math.min(99, Math.max(0, percent)));
    if (!Number.isFinite(next)) return;
    this.set({ progress: Math.max(this.state.progress ?? 0, next) });
  }

  private currentPhase(): AppUpdateStatus["phase"] {
    return this.state.phase;
  }

  private notify(title: string, body: string): void {
    try {
      this.opts.notify?.(title, body);
    } catch {
      /* 通知失败不能反过来破坏更新状态 */
    }
  }
}

function isCheckBlocked(phase: AppUpdateStatus["phase"]): boolean {
  return (
    phase === "checking" ||
    phase === "available" ||
    phase === "downloading" ||
    phase === "ready" ||
    phase === "installing"
  );
}

function versionOf(info: unknown): string | undefined {
  if (info && typeof info === "object") {
    const v = (info as { version?: unknown }).version;
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function releaseInfoOf(info: unknown): Pick<AppUpdateStatus, "releaseName" | "releaseNotes" | "releaseDate"> {
  if (!info || typeof info !== "object") return {};
  const o = info as { releaseName?: unknown; releaseNotes?: unknown; releaseDate?: unknown };
  const releaseName = textOf(o.releaseName);
  const releaseDate = textOf(o.releaseDate);
  const releaseNotes = releaseNotesOf(o.releaseNotes);
  return {
    ...(releaseName ? { releaseName } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
  };
}

function releaseNotesOf(value: unknown): string | undefined {
  if (typeof value === "string") return textOf(value);
  if (!Array.isArray(value)) return undefined;
  const notes = value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const o = item as { version?: unknown; note?: unknown };
    const note = textOf(o.note);
    if (!note) return [];
    const version = textOf(o.version);
    return [{ note, version }];
  });
  if (notes.length === 0) return undefined;
  const merged =
    notes.length === 1
      ? notes[0]!.note
      : notes.map((entry) => (entry.version ? `## v${entry.version}\n${entry.note}` : entry.note)).join("\n\n");
  return textOf(merged);
}

function textOf(value: unknown): string | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
}

function percentOf(progress: unknown): number | undefined {
  if (progress && typeof progress === "object") {
    const p = (progress as { percent?: unknown }).percent;
    if (typeof p === "number" && Number.isFinite(p)) return Math.round(Math.min(100, Math.max(0, p)));
  }
  return undefined;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
