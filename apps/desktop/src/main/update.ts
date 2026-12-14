/**
 * 本地热更新。
 *
 * 为什么不做联网自动更新：一阶段只内测、不签名、不做安装包，装一个 updater
 * 只会带来「更新失败后应用打不开」这一类问题。所以这里只做**本地**通道：
 * 你把一个更新包放进目录，应用自己发现、自己换，不用关程序。
 *
 * 两条铁律：
 *  - **内容即真相**。包能不能热，看 zip 里实际有什么目录，不看 update.json 自述的
 *    `requiresRestart`。自述字段会说谎，解压结果不会。
 *  - **先写后换，永远留退路**。任何一次应用都是 staging → applied，换下来的先落
 *    previous。桌面上的那只不能因为一次坏更新变成白屏。
 *
 * 目录约定（都在 userData 下，不碰安装目录）：
 *   updates/update.json         投递清单：版本、日期、说明、包文件名
 *   updates/<包名>.zip          包：renderer/... characters/...（可选的 main/ preload/）
 *   update/state.json           唯一真相：当前版本、上一版、是否待验证
 *   update/applied/renderer/    已应用的渲染层（优先生效）
 *   update/previous/renderer/   回滚目标（只留一份）
 *   update/staging/             解压中；启动时无条件清掉
 *   update/broken/<时间戳>/      回滚下来的坏版本，留证据，只保留最近两份
 *
 * **这个文件不许 import electron。** 所有需要窗口的判定都在 main.ts，
 * 这样 §九 的十几个用例才能用普通 node 跑。
 */

import { createHash } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { installEntries } from "./character-store";
import { readZipSafely } from "./zip-safe";
import type { ApplyResult, UpdateChanges, UpdateState } from "../shared/ipc";

/** 编译进主进程的版本。热更新后实际生效的版本可能比它新。 */
export const APP_VERSION = "0.2.0";

/** 包内必须齐全的文件。缺一个就整包拒绝——不做"部分应用"。 */
const REQUIRED = [
  "renderer/debug/index.html",
  "renderer/debug/debug.js",
  "renderer/pet/index.html",
  "renderer/pet/pet.js",
];

/**
 * 一次应用要跨过四步，每一步都可能慢：解压、落角色、换渲染层、写状态。
 * 把它们叫出名字，是因为"正在更新"这四个字在卡住时什么都说明不了。
 */
export type ApplyStage = "extract" | "characters" | "swap" | "state";

/** 超过这么久还没推进到下一阶段，就当它卡了（不中断，只如实说）。 */
export const STUCK_AFTER_MS = 90_000;

/** 投递箱补查周期。本地目录，成本只有一次 stat 与一次版本比较。 */
export const PERIODIC_CHECK_MS = 3 * 60_000;

const ALLOWED_EXT = /\.(html|css|js|json|woff2|woff|png|jpe?g|webp|svg|gif|webm|mp4)$/i;

const KEEP_BROKEN = 2;
/**
 * `pendingVerify` 的启动重试次数。
 *
 * 计划内重启（主进程更新）和“验证前崩溃”都会留下这个标记，所以不能在
 * init 里一看到就回滚——那会把成功的主进程更新也回滚掉。给新版本几次
 * 真正启动的机会：每次启动 attempts + 1，只有连续失败到上限才回滚。
 */
const MAX_VERIFY_ATTEMPTS = 3;

interface Manifest {
  version?: string;
  releasedAt?: string;
  notes?: string[];
  files?: string;
  requiresRestart?: boolean;
  allowDowngrade?: boolean;
  sha256?: string;
}

interface PersistedState {
  version: string;
  appliedAt: number;
  previous?: { version: string; appliedAt: number };
  pendingVerify?: boolean;
  /** 已尝试启动验证的次数；成功确认后清零。 */
  verifyAttempts?: number;
  /**
   * 这次更新落下的角色热更 id（`hot_*`）。
   *
   * 渲染层更新不一定重启进程，所以不能只靠内存里的 `changes` 判断
   * “要不要把当前内置角色切到新资源”。把它随 state.json 一起持久化，
   * 计划内重启（主进程更新）之后仍然知道该切哪只。
   */
  characters?: string[];
}

/** 解压并归类之后的结果。纯数据，单测直接打它。 */
export interface PackPlan {
  renderer: Record<string, Uint8Array>;
  characters: { name: string; files: Record<string, Uint8Array> }[];
  main: Record<string, Uint8Array>;
  preload: Record<string, Uint8Array>;
  changes: UpdateChanges;
  hasRequired: boolean;
  ignored: number;
}

interface Pending {
  manifest: Manifest;
  zipPath: string;
  files: Record<string, Uint8Array>;
  plan: PackPlan;
  size: number;
  mtimeMs: number;
}

const EMPTY_CHANGES: UpdateChanges = { renderer: 0, characters: 0, main: 0, preload: 0 };

export class UpdateService {
  private state: UpdateState;
  private persisted: PersistedState | undefined;
  private pending: Pending | undefined;
  private watcher: FSWatcher | undefined;
  private onChange: ((s: UpdateState) => void) | undefined;
  private applying = false;
  private periodic: NodeJS.Timeout | undefined;
  private stageStartedAt = 0;

  constructor(
    private readonly opts: {
      /** 投递箱：update.json 与 zip 放这儿。 */
      inboxDir: string;
      /** 已应用区根目录（`update/`）。 */
      appliedDir: string;
      /** 打包态：动了主进程只能换安装包。 */
      packaged: boolean;
      /** 角色落到哪儿；不传就跳过 characters/（单测用）。 */
      charactersRoot?: string;
      /** 开发态覆盖 dist/main、dist/preload 的根（`apps/desktop/dist`）。 */
      devDistRoot?: string;
    },
  ) {
    this.state = {
      phase: "idle",
      version: APP_VERSION,
      current: APP_VERSION,
      releasedAt: undefined,
      notes: [],
      requiresRestart: false,
      changes: { ...EMPTY_CHANGES },
      previous: undefined,
      appliedAt: undefined,
      error: undefined,
      inboxDir: opts.inboxDir,
      stage: undefined,
      stageStartedAt: undefined,
      stuck: false,
    };
  }

  // ── 路径 ───────────────────────────────────────────────

  private get appliedRoot(): string {
    return path.join(this.opts.appliedDir, "applied");
  }

  private get previousRoot(): string {
    return path.join(this.opts.appliedDir, "previous");
  }

  private get stagingRoot(): string {
    return path.join(this.opts.appliedDir, "staging");
  }

  private get brokenRoot(): string {
    return path.join(this.opts.appliedDir, "broken");
  }

  private get stateFile(): string {
    return path.join(this.opts.appliedDir, "state.json");
  }

  /**
   * 启动前必须 await 一次。
   *
   * 顺序有硬要求：**回滚发生在建窗之前**。窗口一旦用坏渲染层加载过，
   * 再回滚就是一次白屏闪烁。
   */
  async init(): Promise<void> {
    await mkdir(this.opts.inboxDir, { recursive: true });
    await mkdir(this.opts.appliedDir, { recursive: true });

    // 上次被杀留下的半成品：无条件清掉
    await rm(this.stagingRoot, { recursive: true, force: true });
    await this.pruneBroken();

    this.persisted = await this.readState();

    // 应用二进制升级了（装了更新的安装包）：旧版本的热更 applied/previous 必须丢弃，
    // 否则 rendererRoot() 会继续优先加载旧渲染层、把新包里的界面盖住。
    if (this.persisted && compareVersion(APP_VERSION, this.persisted.version) > 0) {
      await this.discardApplied("应用已升级，丢弃旧版本的热更渲染层");
      return;
    }

    if (this.persisted?.pendingVerify) {
      const attempts = (this.persisted.verifyAttempts ?? 0) + 1;
      if (attempts > MAX_VERIFY_ATTEMPTS) {
        // 连续多次都没走到健康检查：这才是真的坏更新
        await this.rollback("上次更新多次未通过启动检查");
        return;
      }
      // 先不要回滚：让新版本真的启动一次。成功路径会在两个窗口就绪后
      // 调用 confirm()；如果进程在确认前又挂了，下一次 attempts 继续累加。
      this.persisted.verifyAttempts = attempts;
      await this.writeState(this.persisted);
    }

    // applied 存在但不完整：当它没更新过，回落安装目录
    if (existsSync(this.appliedRoot) && !(await this.hasUsableRenderer(this.appliedRoot))) {
      await this.discardApplied("applied 目录不完整");
      return;
    }

    if (this.persisted) {
      this.state = {
        ...this.state,
        version: this.persisted.version,
        current: this.persisted.version,
        appliedAt: this.persisted.appliedAt,
        previous: this.persisted.previous,
      };
    }
  }

  get(): UpdateState {
    const now = Date.now();
    // 卡死判定不放后台定时器：没有谁在等就不需要刷。每次读取时算一次就够。
    const stuck =
      this.state.phase === "applying" &&
      this.stageStartedAt > 0 &&
      now - this.stageStartedAt > STUCK_AFTER_MS;
    return {
      ...this.state,
      stuck,
      changes: { ...this.state.changes },
      notes: [...this.state.notes],
    };
  }

  /** 推进到下一阶段，并把"这一步什么时候开始的"记下来。 */
  private enterStage(stage: ApplyStage): void {
    this.stageStartedAt = Date.now();
    this.state = {
      ...this.state,
      stage,
      stageStartedAt: this.stageStartedAt,
      stuck: false,
    };
    this.onChange?.(this.get());
  }

  async currentVersion(): Promise<string> {
    if (!this.persisted) this.persisted = await this.readState();
    return this.persisted?.version ?? APP_VERSION;
  }

  /** 当前版本是否还没通过一次完整的启动检查。 */
  needsVerification(): boolean {
    return this.persisted?.pendingVerify === true;
  }

  /**
   * 新版本已经真正启动并通过健康检查。清除验证标记；之后重启不再回滚。
   *
   * 必须在两个窗口都通过 `__PANEL_BOOTED__` / `__PET_BOOTED__` 之后调用。
   */
  async confirm(): Promise<void> {
    if (!this.persisted?.pendingVerify) return;
    this.persisted = {
      version: this.persisted.version,
      appliedAt: this.persisted.appliedAt,
      previous: this.persisted.previous,
      characters: this.persisted.characters,
    };
    await this.writeState(this.persisted);
  }

  /** 最近一次应用装下的角色热更 id。用于启动后把当前角色切到新资源。 */
  updatedCharacters(): string[] {
    return [...(this.persisted?.characters ?? [])];
  }

  /**
   * 渲染层根目录：热更新过就用 `update/applied`，否则用安装目录里的那份。
   * 两个窗口都从这一处取，所以"换掉面板"和"换掉桌宠页"是同一件事。
   */
  async rendererRoot(fallback: string): Promise<string> {
    if (await this.hasUsableRenderer(this.appliedRoot)) return this.appliedRoot;
    return fallback;
  }

  // ── 发现 ───────────────────────────────────────────────

  /** 扫一遍投递箱。失败不抛，写进 state.error 让面板如实显示。 */
  async check(): Promise<UpdateState> {
    const current = await this.currentVersion();
    this.pending = undefined;

    const manifestPath = path.join(this.opts.inboxDir, "update.json");
    if (!existsSync(manifestPath)) {
      this.state = {
        ...this.state,
        phase: "idle",
        version: current,
        current,
        notes: [],
        changes: { ...EMPTY_CHANGES },
        error: undefined,
      };
      return this.get();
    }

    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
      const version = String(manifest.version ?? "").trim();
      if (!version) throw new Error("update.json 缺 version");

      // 包名只能是投递箱下的直接子文件，不接受任何路径
      const zipName = String(manifest.files ?? "update.zip").trim();
      if (!zipName || /[\\/]/.test(zipName) || zipName.includes("..")) {
        throw new Error(`包名非法：${zipName}`);
      }
      const zipPath = path.join(this.opts.inboxDir, zipName);
      if (!existsSync(zipPath)) throw new Error(`找不到更新包 ${zipName}`);

      const bytes = new Uint8Array(await readFile(zipPath));
      if (manifest.sha256 && sha256(bytes) !== String(manifest.sha256).toLowerCase()) {
        throw new Error("更新包校验失败（sha256 不符）");
      }

      const files = this.readZip(bytes);
      const plan = planPack(files);

      if (!plan.hasRequired) {
        throw new Error(`包里缺 ${REQUIRED.filter((r) => !plan.renderer[r.slice("renderer/".length)]).join(" 或 ")}`);
      }

      const requiresRestart = plan.changes.main > 0 || plan.changes.preload > 0;
      const newer = compareVersion(version, current) > 0 || manifest.allowDowngrade === true;

      if (!newer) {
        this.state = {
          ...this.state,
          phase: "idle",
          version: current,
          current,
          requiresRestart,
          changes: plan.changes,
          notes: notesOf(manifest),
          releasedAt: manifest.releasedAt,
          error: undefined,
        };
        return this.get();
      }

      const st = await stat(zipPath);
      this.pending = { manifest, zipPath, files, plan, size: st.size, mtimeMs: st.mtimeMs };

      this.state = {
        ...this.state,
        phase: requiresRestart && this.opts.packaged ? "needs-install" : "available",
        version,
        current,
        releasedAt: manifest.releasedAt,
        notes: notesOf(manifest),
        requiresRestart,
        changes: plan.changes,
        error: undefined,
      };
      return this.get();
    } catch (e) {
      this.pending = undefined;
      this.state = {
        ...this.state,
        phase: "error",
        version: current,
        current,
        notes: [],
        requiresRestart: false,
        changes: { ...EMPTY_CHANGES },
        error: message(e),
      };
      return this.get();
    }
  }

  /**
   * 监视投递箱（400ms 防抖：Windows 上一次写入会触发多条事件）。
   *
   * 同时起一个周期补查：`fs.watch` 在三种情况下会静默失效（网络盘不支持、
   * 编辑器先写临时文件再改名、监听建立前的窗口期），那时用户放进去的包
   * 永远不会被发现。本地目录轮询只要一次 `stat`，代价可忽略。
   */
  watch(onChange: (s: UpdateState) => void): () => void {
    this.onChange = onChange;
    let timer: NodeJS.Timeout | undefined;
    try {
      this.watcher = watch(this.opts.inboxDir, { persistent: false }, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          // 与周期补查同一守卫：apply 期间 check 会清掉 pending，把正在进行的应用弄坏
          if (this.applying || this.state.phase === "applying") return;
          void this.check().then((s) => this.onChange?.(s));
        }, 400);
      });
      this.watcher.on("error", () => this.closeWatcher());
    } catch {
      // 某些网络盘不支持 watch：退化成周期补查 + 打开面板时检查
      this.closeWatcher();
    }

    this.startPeriodicCheck();
    return () => {
      if (timer) clearTimeout(timer);
      this.closeWatcher();
      this.stopPeriodicCheck();
    };
  }

  private startPeriodicCheck(): void {
    if (this.periodic) return;
    const tick = (): void => {
      // 正在应用时不抢：check 会清掉 pending，正好把 apply 弄坏
      if (this.applying || this.state.phase === "applying") return;
      void this.check().then((s) => this.onChange?.(s));
    };
    this.periodic = setInterval(tick, PERIODIC_CHECK_MS);
    // 不把进程钉在事件循环里
    this.periodic.unref?.();
  }

  private stopPeriodicCheck(): void {
    if (!this.periodic) return;
    clearInterval(this.periodic);
    this.periodic = undefined;
  }

  private closeWatcher(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  // ── 应用 ───────────────────────────────────────────────

  /**
   * 应用更新。只写盘，不碰窗口——reload / relaunch 由调用方决定。
   *
   * 顺序刻意是"先写到临时目录，再整体替换"：解压到一半失败，
   * 原来的渲染层还是完整的——桌面上的那只不会因为一次坏更新变成白屏。
   */
  async apply(): Promise<ApplyResult> {
    const pending = this.pending;
    if (!pending) {
      return { ok: false, phase: "idle", message: "没有可应用的更新", restarted: false };
    }
    if (this.applying) {
      return { ok: false, phase: "applying", message: "正在更新，请稍候", restarted: false };
    }

    const { manifest, plan } = pending;
    const version = String(manifest.version);

    // 打包态动了主进程：不写任何文件，直说换安装包
    if (this.opts.packaged && (plan.changes.main > 0 || plan.changes.preload > 0)) {
      this.state = { ...this.state, phase: "needs-install" };
      return {
        ok: false,
        phase: "needs-install",
        message: "这个包改动了主程序，需换新的安装包",
        restarted: false,
      };
    }

    this.applying = true;
    this.state = { ...this.state, phase: "applying", error: undefined, stuck: false };
    this.enterStage("extract");

    const staging = this.stagingRoot;
    try {
      // TOCTOU：check 之后包可能被换掉
      const st = await stat(pending.zipPath);
      if (st.size !== pending.size || st.mtimeMs !== pending.mtimeMs) {
        // 与正常失败路径一致地收尾：不改回 error 会让面板一直停在「正在更新」。
        this.applying = false;
        this.stageStartedAt = 0;
        await rm(staging, { recursive: true, force: true });
        this.pending = undefined;
        this.state = {
          ...this.state,
          phase: "error",
          error: "更新包在应用前被改动，请重新检查",
          stage: undefined,
          stageStartedAt: undefined,
          stuck: false,
        };
        this.onChange?.(this.get());
        return {
          ok: false,
          phase: "error",
          message: "更新包在应用前被改动，请重新检查",
          restarted: false,
        };
      }

      await rm(staging, { recursive: true, force: true });
      await mkdir(staging, { recursive: true });

      await this.writeRenderer(plan, staging);
      this.enterStage("characters");
      const installedCharacters = await this.installCharacters(plan);
      this.enterStage("swap");
      await this.swapRenderer(staging);
      this.enterStage("state");

      /*
       * 回滚目标要包括"安装目录那版"。
       *
       * 第一次热更时 `persisted` 是空的（还没有 state.json），若此时把
       * previous 也置空，用户就把 0.1.1（安装目录）永久弄丢了——之后
       * 想回去只能重装。而 rollback() 本来就会在"有 previous、但没有
       * previous 目录"时回落安装目录，所以只要把版本号记上就够了。
       */
      const base = this.persisted ?? { version: APP_VERSION, appliedAt: 0 };
      const nextState: PersistedState = {
        version,
        appliedAt: Date.now(),
        previous: { version: base.version, appliedAt: base.appliedAt },
        pendingVerify: true,
        verifyAttempts: 0,
        characters: installedCharacters,
      };
      await this.writeState(nextState);

      // 开发态才允许覆盖主进程产物；打包态前面已经拒绝
      if (!this.opts.packaged && (plan.changes.main > 0 || plan.changes.preload > 0)) {
        await this.installMain(plan);
      }

      const requiresRestart = plan.changes.main > 0 || plan.changes.preload > 0;
      this.persisted = nextState;
      this.pending = undefined;
      this.applying = false;

      this.state = {
        ...this.state,
        phase: requiresRestart ? "needs-restart" : "applied",
        version,
        current: version,
        requiresRestart,
        appliedAt: this.persisted.appliedAt,
        previous: this.persisted.previous,
        error: undefined,
        stage: undefined,
        stageStartedAt: undefined,
        stuck: false,
      };
      this.stageStartedAt = 0;
      this.onChange?.(this.get());

      return {
        ok: true,
        phase: this.state.phase,
        message: requiresRestart
          ? `已替换到 ${version}，需要重启一次才生效`
          : `已更新到 ${version}，无需重启`,
        restarted: false,
      };
    } catch (e) {
      this.applying = false;
      this.stageStartedAt = 0;
      await rm(staging, { recursive: true, force: true });
      this.pending = undefined;
      const msg = message(e);
      this.state = {
        ...this.state,
        phase: "error",
        error: msg,
        stage: undefined,
        stageStartedAt: undefined,
        stuck: false,
      };
      this.onChange?.(this.get());
      return { ok: false, phase: "error", message: `更新失败：${msg}`, restarted: false };
    }
  }

  /**
   * 回滚到上一版，返回可用的渲染层根（没有可用版本就 undefined，调用方回落安装目录）。
   *
   * 只回滚一格。不做"回滚到任意历史版本"——那是版本管理器的活，
   * 这里只需要"别白屏"。
   */
  async rollback(reason: string): Promise<string | undefined> {
    try {
      const stamp = String(Date.now());
      const brokenDir = path.join(this.brokenRoot, stamp);
      await mkdir(brokenDir, { recursive: true });

      if (existsSync(this.appliedRoot)) {
        await moveDir(this.appliedRoot, path.join(brokenDir, "applied"));
      }

      const prev = this.persisted?.previous;
      let restored: string | undefined;

      if (prev && existsSync(this.previousRoot)) {
        await moveDir(this.previousRoot, this.appliedRoot);
        this.persisted = { version: prev.version, appliedAt: prev.appliedAt };
        restored = this.appliedRoot;
      } else {
        this.persisted = undefined;
      }

      await this.writeState(this.persisted);
      await this.pruneBroken();

      const current = this.persisted?.version ?? APP_VERSION;
      this.state = {
        ...this.state,
        phase: "error",
        version: current,
        current,
        requiresRestart: false,
        changes: { ...EMPTY_CHANGES },
        previous: undefined,
        appliedAt: this.persisted?.appliedAt,
        error: reason,
      };
      this.pending = undefined;
      this.onChange?.(this.get());
      return restored;
    } catch (e) {
      this.state = { ...this.state, phase: "error", error: `回滚失败：${message(e)}` };
      this.onChange?.(this.get());
      return undefined;
    }
  }

  /** 首次启动时把旧的 `version.json` 迁移成 `state.json`，之后只维护一条读路径。 */
  private async readState(): Promise<PersistedState | undefined> {
    try {
      const raw = JSON.parse(await readFile(this.stateFile, "utf8")) as PersistedState;
      if (typeof raw.version !== "string" || !raw.version) return undefined;
      return {
        version: raw.version,
        appliedAt: Number(raw.appliedAt) || Date.now(),
        previous: isPrevious(raw.previous) ? raw.previous : undefined,
        pendingVerify: raw.pendingVerify === true,
        verifyAttempts: Number(raw.verifyAttempts) || 0,
        characters: Array.isArray(raw.characters)
          ? raw.characters.filter((id): id is string => typeof id === "string").slice(0, 50)
          : undefined,
      };
    } catch {
      /* 没有 state.json，试旧格式 */
    }

    try {
      const legacy = JSON.parse(
        await readFile(path.join(this.opts.appliedDir, "version.json"), "utf8"),
      ) as { version?: string; appliedAt?: number };
      if (typeof legacy.version !== "string" || !legacy.version) return undefined;
      const migrated: PersistedState = {
        version: legacy.version,
        appliedAt: Number(legacy.appliedAt) || Date.now(),
      };
      await this.writeState(migrated);
      await this.dropLegacyVersionFile();
      return migrated;
    } catch {
      return undefined;
    }
  }

  private async writeState(state: PersistedState | undefined): Promise<void> {
    await mkdir(this.opts.appliedDir, { recursive: true });
    if (!state) {
      await rm(this.stateFile, { force: true });
      return;
    }
    await writeFile(this.stateFile, JSON.stringify(state, null, 2), "utf8");
  }

  /** 旧版本遗留的 version.json：迁移后删掉，避免两条读路径长期并存。 */
  private async dropLegacyVersionFile(): Promise<void> {
    await rm(path.join(this.opts.appliedDir, "version.json"), { force: true });
  }

  private async hasUsableRenderer(root: string): Promise<boolean> {
    for (const rel of ["debug/index.html", "debug/debug.js", "pet/index.html", "pet/pet.js"]) {
      if (!existsSync(path.join(root, rel))) return false;
    }
    return true;
  }

  private async discardApplied(reason: string): Promise<void> {
    const dir = path.join(this.brokenRoot, String(Date.now()), "applied");
    try {
      await mkdir(path.dirname(dir), { recursive: true });
      await moveDir(this.appliedRoot, dir);
    } catch {
      /* 挪不动就算了，下面照样按"没有更新"处理 */
    }
    // previous 也是旧版本的产物，一并清掉（升级后不该还能回退到旧热更层）。
    await rm(this.previousRoot, { recursive: true, force: true }).catch(() => undefined);
    this.persisted = undefined;
    await this.writeState(undefined);
    await this.dropLegacyVersionFile();
    this.state = {
      ...this.state,
      phase: "idle",
      version: APP_VERSION,
      current: APP_VERSION,
      previous: undefined,
      appliedAt: undefined,
      error: reason,
    };
  }

  private async pruneBroken(): Promise<void> {
    try {
      const names = (await readdir(this.brokenRoot, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      for (const n of names.slice(0, Math.max(0, names.length - KEEP_BROKEN))) {
        await rm(path.join(this.brokenRoot, n), { recursive: true, force: true });
      }
    } catch {
      /* 没有 broken/ 就是最好的情况 */
    }
  }

  private async writeRenderer(plan: PackPlan, staging: string): Promise<void> {
    const dest = path.join(staging, "renderer");
    for (const [rel, bytes] of Object.entries(plan.renderer)) {
      const out = path.join(dest, rel);
      if (outside(dest, out)) continue;
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, bytes);
    }
  }

  private async installCharacters(plan: PackPlan): Promise<string[]> {
    const root = this.opts.charactersRoot;
    if (!root || plan.characters.length === 0) return [];
    await mkdir(root, { recursive: true });
    const ids: string[] = [];
    for (const c of plan.characters) {
      // 确定性 id：同一个角色更新两次是覆盖，不是越攒越多
      const id = `hot_${sanitizeId(c.name)}`;
      await installEntries(c.files, root, id);
      ids.push(id);
    }
    return ids;
  }

  private async swapRenderer(staging: string): Promise<void> {
    // previous 先落好再动 applied：进程在这一刻被杀，两份都还在
    await rm(this.previousRoot, { recursive: true, force: true });
    if (existsSync(this.appliedRoot)) await copyDir(this.appliedRoot, this.previousRoot);
    await rm(this.appliedRoot, { recursive: true, force: true });
    await rename(path.join(staging, "renderer"), this.appliedRoot);
    await rm(staging, { recursive: true, force: true });
  }

  private async installMain(plan: PackPlan): Promise<void> {
    const dist = this.opts.devDistRoot;
    if (!dist) return;
    for (const [bucket, files] of [
      ["main", plan.main],
      ["preload", plan.preload],
    ] as const) {
      for (const [rel, bytes] of Object.entries(files)) {
        const out = path.join(dist, bucket, rel);
        if (outside(path.join(dist, bucket), out)) continue;
        await mkdir(path.dirname(out), { recursive: true });
        await writeFile(out, bytes);
      }
    }
  }

  /** 解压 + 上限检查。超限一律整包拒绝，不做"截断"。 */
  private readZip(bytes: Uint8Array): Record<string, Uint8Array> {
    return readZipSafely(bytes);
  }
}

// ── 纯函数（单测直接打） ─────────────────────────────────

/** 把解压结果归类。不碰磁盘，所以可以直接喂一个 Record 进去测。 */
export function planPack(files: Record<string, Uint8Array>): PackPlan {
  const renderer: Record<string, Uint8Array> = {};
  const characters = new Map<string, Record<string, Uint8Array>>();
  const main: Record<string, Uint8Array> = {};
  const preload: Record<string, Uint8Array> = {};
  let ignored = 0;
  const seen = new Set<string>();

  for (const [rawName, bytes] of Object.entries(files)) {
    if (rawName.endsWith("/")) continue;
    const safe = safeEntry(rawName);
    if (!safe) {
      ignored += 1;
      continue;
    }
    // 大小写冲突（Windows）：同一路径只留第一条
    const folded = safe.toLowerCase();
    if (seen.has(folded)) {
      ignored += 1;
      continue;
    }
    seen.add(folded);

    if (safe.startsWith("renderer/")) {
      const rel = safe.slice("renderer/".length);
      if (!ALLOWED_EXT.test(rel)) {
        ignored += 1;
        continue;
      }
      renderer[rel] = bytes;
    } else if (safe.startsWith("characters/")) {
      const rest = safe.slice("characters/".length);
      const slash = rest.indexOf("/");
      if (slash <= 0) {
        ignored += 1;
        continue;
      }
      const name = rest.slice(0, slash);
      const rel = rest.slice(slash + 1);
      if (!ALLOWED_EXT.test(rel)) {
        ignored += 1;
        continue;
      }
      const bucket = characters.get(name) ?? {};
      bucket[rel] = bytes;
      characters.set(name, bucket);
    } else if (safe.startsWith("main/")) {
      const rel = safe.slice("main/".length);
      if (!ALLOWED_EXT.test(rel)) {
        ignored += 1;
        continue;
      }
      main[rel] = bytes;
    } else if (safe.startsWith("preload/")) {
      const rel = safe.slice("preload/".length);
      if (!ALLOWED_EXT.test(rel)) {
        ignored += 1;
        continue;
      }
      preload[rel] = bytes;
    } else {
      ignored += 1;
    }
  }

  const hasRequired = REQUIRED.every((r) => renderer[r.slice("renderer/".length)] !== undefined);

  return {
    renderer,
    characters: [...characters.entries()].map(([name, list]) => ({ name, files: list })),
    main,
    preload,
    changes: {
      renderer: Object.keys(renderer).length,
      characters: characters.size,
      main: Object.keys(main).length,
      preload: Object.keys(preload).length,
    },
    hasRequired,
    ignored,
  };
}

/** 版本比较：按数字段比，`0.10.0` 要比 `0.9.0` 大（字符串比会错）。 */
export function compareVersion(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** 统一分隔符，拒绝绝对路径与上跳。 */
export function safeEntry(name: string): string | undefined {
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return undefined;
  for (const p of normalized.split("/")) {
    if (p === "..") return undefined;
  }
  return normalized;
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function notesOf(m: Manifest): string[] {
  return Array.isArray(m.notes) ? m.notes.map((n) => String(n).slice(0, 120)).slice(0, 8) : [];
}

function isPrevious(v: unknown): v is { version: string; appliedAt: number } {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { version?: unknown }).version === "string" &&
    typeof (v as { appliedAt?: unknown }).appliedAt === "number"
  );
}

function sanitizeId(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "pack";
}

function outside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel.startsWith("..") || path.isAbsolute(rel);
}

function message(e: unknown): string {
  return String(e instanceof Error ? e.message : e);
}

async function moveDir(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch {
    // 跨盘（理论上不会）或目标已存在：退回拷贝
    await copyDir(from, to);
    await rm(from, { recursive: true, force: true });
  }
}

async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const d of await readdir(from, { withFileTypes: true })) {
    const src = path.join(from, d.name);
    const dst = path.join(to, d.name);
    if (d.isDirectory()) await copyDir(src, dst);
    else if (d.isFile()) {
      await mkdir(path.dirname(dst), { recursive: true });
      await copyFile(src, dst);
    }
  }
}
