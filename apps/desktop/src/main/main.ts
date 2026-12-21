/**
 * 主进程入口。
 *
 * 这里只做四件事：注册协议 → 建窗 → 装配状态宿主 → 接 IPC。
 * 具体逻辑都在 pet-window.ts / state-host.ts / character-store.ts 里。
 */

import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeImage,
  net,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
  systemPreferences,
  type MenuItemConstructorOptions,
} from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  PERSONA_DIMENSIONS,
  PERSONA_PRESETS,
  BUILTIN_ACTIONS,
  UNIFIED_STATES,
  isPersonaType,
  normalizeAgentRecommendationRequest,
  type AuthorizationScope,
  type AuthorizationUsage,
  type OneTimeAuthorization,
  parsePersonaTraitsPatch,
  personaType,
  type UnifiedState,
} from "@desktop-pet/core";

import {
  buildExportPack,
  importPack,
  listBuiltin,
  listInstalled,
  loadBuiltinCharacter,
  loadInstalled,
  loadInstalledAt,
  rollbackInstalled,
  setCharacterStoreDiagnosticsReporter,
  toImportResult,
  type ImportedCharacter,
} from "./character-store";
import { DevPanel } from "./dev-panel";
import { CharacterProfileStore } from "./character-profile-store";
import { RoleRuntime } from "./role-runtime";
import { CompanionRuntime } from "./companion-runtime";
import { McpConfigStore } from "./mcp-config-store";
import { verifyMcpServer } from "./mcp-verify";
import { AppTray } from "./tray";
import { PetWindow } from "./pet-window";
import { PerceptionService } from "./perception";
import {
  describeDiagnosticError,
  DiagnosticsLog,
  installProcessErrorHandlers,
  redactText,
} from "./diagnostics";
import {
  SettingsStore,
  isPatternPref,
  isSkinPref,
  isThemePref,
  isUpdateBehavior,
} from "./settings";
import {
  allowMediaRoot,
  defaultCharacterRoot,
  handleMediaProtocol,
  registerMediaScheme,
} from "./media-protocol";
import { StateHost } from "./state-host";
import { InitiativeService } from "./initiative-service";
import type { InitiativeLifecycleEvent } from "./initiative-service";
import { LifecycleStore } from "./lifecycle-store";
import { SystemFacts } from "./system-facts";
import { modelProposalSource } from "./model-proposal-source";
import { ChatService, type ChatActor } from "./chat-service";
import {
  buildChatContextOverview,
  inspectChatVision,
  type ChatContextOverviewInput,
  type ChatVisionInspection,
} from "./chat-context-overview";
import { ChatHttpServer, CHAT_HTTP_PORT } from "./chat-http-server";
import { createDesktopWindowCatalog, createDesktopWindowProvider } from "./desktop-window-capture";
import { isScreenTarget } from "./window-sources";
import { AuthorizationStore } from "./authorization-store";
import {
  AuthorizedWindowObserver,
  ObservationGateway,
  type ObservationAvailability,
} from "./window-observer";
import { APP_VERSION, UpdateService } from "./update";
import { GitHubSyncService } from "./github-sync";
import { ModelService } from "./model-service";
import type { ModelFetch, ModelFetchResponse } from "./model-adapter";
import { MAX_MODEL_IMAGE_BYTES, parseModelImage } from "./model-target";
import { FeedService, guessFeedMime } from "./feed-service";
import { PetFeedService } from "./pet-feed-service";
import { fetchFeedPageMeta, type FeedFetch, type FeedFetchResponse } from "./feed-link";
import {
  FEED_IMAGE_MIME_TYPES,
  FEED_MAX_FILE_BYTES,
  FEED_MAX_IMAGE_BYTES,
} from "../shared/feed";
import { createAgentHost } from "./agents";
import {
  agentChatContextSummary,
  buildAgentChatContext,
  type AgentChatContext,
} from "./agents/chat-context";
import { buildAgentPlugins } from "./agents/plugin-view";
import { AgentPluginLifecycle } from "./agents/plugin-lifecycle";
import { AgentPluginStore } from "./agents/plugin-store";
import {
  dispatchAgentPluginAction,
  isAgentPluginActionId,
  type AgentPluginActionPayload,
} from "./agents/plugin-actions";
import { DshBridgeClient } from "./agents/dsh-bridge";
import { DshPluginService } from "./agents/dsh-plugin";
import { PluginVettaService, removeLegacyPluginDownloads } from "./agents/plugin-vetta";
import {
  agentPlatformForNode,
  buildHostAgentCatalogSnapshot,
  recommendHostAgents,
} from "./work/agent-catalog";
import { validateAgentTaskDraftText } from "./work/agent-task-draft";
import { TaskLedgerStore, workLedgerPath } from "./work/task-ledger-store";
import { WorkExecutionService } from "./work/work-execution-service";
import { buildWorkHistory } from "./work/work-history";
import { loadSkillResource, skillWithCharacterContext } from "./character-skill";
import { buildAgentBubble } from "../shared/bubble";
import { createCharacterScaffold, createRepoFromCharacter, validateScaffoldInput } from "./character-scaffold";
import { runSmoke, runUiAudit, runUpdateSmoke } from "./automation";
import { autoUpdater } from "electron-updater";
import { AppUpdateService, type UpdaterLike } from "./app-update";
import { downloadDirectUpdate } from "./app-update-direct";
import {
  assertHttps,
  CharacterUpdateService,
  fetchBytes,
  type FetchLike,
  type FetchResponse,
} from "./remote-update";
import type {
  ApplyResult,
  AuthorizationView,
  CapabilityOverview,
  CaptureObservationResult,
  ChatContextOverview,
  ChatSendInput,
  ChatSendResult,
  ChatView,
  ContentAnchor,
  IdentityPatch,
  IdentityProfileView,
  IdentityView,
  LifecycleObserverPreference,
  LifecycleObserverStage,
  LifecycleObserverView,
  LifecycleStatus,
  McpServerInput,
  McpServerPatch,
  McpVerificationResult,
  ObservationView,
  RoleInstanceView,
  CharacterSummary,
  DebugStatus,
  DiagnosticsExportResult,
  ExportResult,
  FeedAddResult,
  FeedItemView,
  FeedPickResult,
  FeedReadClipboardResult,
  FeedStatus,
  GitHubSyncConfig,
  GitHubSyncTestInput,
  ImportResult,
  PanelView,
  AgentStatus,
  PersonaStudioStatus,
  RoleStamp,
  WorkHistoryResult,
} from "../shared/ipc";
import type { ModelImageInput, ModelStatus } from "../shared/model";
import { parseRepoAddress } from "../shared/repo-address";
import {
  applyCharacterAppearanceHint,
  type CharacterAppearanceHint,
} from "../shared/appearance";
import { migrateLegacyUserData } from "./user-data-migration";
import {
  installIpcGuard,
  parseContentAnchor,
  parseContentSize,
  parseHitbox,
} from "./ipc-guard";
import { installPermissionPolicy } from "./security-policy";
import { installAppMenu, isPanelView, placementOf } from "./app-shell";

/**
 * 测试/冒烟用的数据目录覆盖。必须在任何 `app.getPath("userData")` 之前设置——
 * 模块顶层的 `defaultCharacterRoot()` 就是第一个调用点。
 */
if (process.env.PET_USER_DATA) {
  const dir = path.resolve(process.env.PET_USER_DATA);
  mkdirSync(dir, { recursive: true });
  app.setPath("userData", dir);
}

/**
 * productName 改过两次：Homeport → Lingwu → Lumi，userData 目录跟着换名字。
 * 迁移模块按「Lingwu → Homeport」取第一个存在的旧目录，只搬可见数据。
 * 必须在任何"读设置/角色"之前完成——`boot()` 里第一步就是 new SettingsStore。
 * 测试/冒烟用的 PET_USER_DATA 是临时目录，不参与迁移。
 */
const userDataMigration = process.env.PET_USER_DATA || !app.isPackaged
  ? undefined
  : (() => {
      try {
        return migrateLegacyUserData({
          appDataDir: app.getPath("appData"),
          currentDir: app.getPath("userData"),
          currentName: app.getName(),
        });
      } catch (error) {
        console.warn("[user-data] 迁移旧数据目录失败", error);
        return undefined;
      }
    })();

// 编译目标是 CommonJS，`__dirname` 直接可用
const here = __dirname;
const appRoot = path.join(here, "..", "..");
// Windows 任务栏/通知图标按 AppUserModelId 归类，保持与安装包 appId 一致。
if (process.platform === "win32") app.setAppUserModelId("com.homeport.desktop");
const preloadDir = path.join(here, "..", "preload");
/** 图标目录：开发态读 build/，打包态由 extraResources 落到 resources/icons。 */
const iconDir = app.isPackaged ? path.join(process.resourcesPath, "icons") : path.join(appRoot, "build");
const appIcon = path.join(iconDir, "icon.png");
/** dist 根：开发态允许更新包覆盖主进程产物。 */
const distRoot = path.join(here, "..");

const charactersRoot = defaultCharacterRoot();
allowMediaRoot(charactersRoot);

/**
 * 随包发布的角色（`resources/characters/<名字>/`）。
 *
 * 打包后走 extraResources，落在 `process.resourcesPath/characters`，是普通文件，
 * 不进 asar——这样 pet-media:// 的 stat + createReadStream 与开发态行为一致。
 */
const builtinRoot = app.isPackaged
  ? path.join(process.resourcesPath, "characters")
  : path.join(appRoot, "resources", "characters");
allowMediaRoot(builtinRoot);

const bundledResourcesRoot = app.isPackaged ? process.resourcesPath : path.join(appRoot, "resources");
const characterSkillFile = path.join(bundledResourcesRoot, "skills", "lingwu-character", "SKILL.md");
const characterTemplateDir = path.join(bundledResourcesRoot, "character-template");

// 必须在 ready 之前
registerMediaScheme();

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.exit(0);
} else {
  boot();
}

function boot(): void {
  let pet: PetWindow | undefined;
  let panel: DevPanel | undefined;
  let tray: AppTray | undefined;
  let perception: PerceptionService | undefined;
  // 启动恢复的待定位置：渲染层会分两次上报内容尺寸（默认 320 → 目标比例），
  // 以中心为锚缩放会让窗口漂移，故每次尺寸落定后都按该位置重新对齐。
  let restorePos: { x: number; y: number } | undefined;

  const userData = app.getPath("userData");
  const diagnostics = new DiagnosticsLog({ directory: path.join(userData, "diagnostics") });

  // 所有 IPC 统一走来源校验：pet:* 只认桌宠页，其余只认面板。
  // 身份在调用时读取（窗口可能重建），因此用 thunk 而不是快照。
  installIpcGuard(ipcMain, () => ({
    ...(panel?.webContentsId() !== undefined ? { panelWebContentsId: panel.webContentsId() } : {}),
    ...(pet?.webContentsId() !== undefined ? { petWebContentsId: pet.webContentsId() } : {}),
  }), (channel, senderId) => {
    diagnostics.warn("ipc-sender-rejected", { channel, senderId });
  });
  const windowCatalog = createDesktopWindowCatalog(desktopCapturer);
  const authorizations = new AuthorizationStore(
    path.join(userData, "authorizations.json"),
    (issue) => {
      diagnostics.record(issue.event === "authorization-corrupt" ? "warn" : "error", issue.event, {
        error: issue.error,
        data: {
          file: issue.file,
          ...(issue.backupPath ? { backupPath: issue.backupPath } : {}),
        },
      });
    },
  );
  const windowObserver = new AuthorizedWindowObserver({
    authorizations,
    provider: createDesktopWindowProvider(desktopCapturer, { primaryDisplayId: () => String(screen.getPrimaryDisplay().id) }),
    targetResolver: { isValid: (target) => windowCatalog.isValid(target) },
  });
  setCharacterStoreDiagnosticsReporter((level, event, data, error) => {
    diagnostics.record(level, event, { data, error });
  });
  diagnostics.info("app-boot-start", {
    version: APP_VERSION,
    packaged: app.isPackaged,
    platform: process.platform,
  });
  if (
    userDataMigration &&
    (userDataMigration.status === "migrated" || userDataMigration.status === "partial")
  ) {
    diagnostics.record(userDataMigration.status === "partial" ? "warn" : "info", "user-data-migration", {
      data: {
        status: userDataMigration.status,
        copied: userDataMigration.copied,
        errors: userDataMigration.errors,
      },
    });
  }

  let fatalNoticeShown = false;
  const showFatal = (title: string, error: unknown): void => {
    if (fatalNoticeShown) return;
    fatalNoticeShown = true;
    const detail = error instanceof Error ? error.message : String(error);
    try {
      dialog.showErrorBox(
        title,
        `${detail}\n\n诊断记录已保存到：\n${diagnostics.directory}\n请保留该目录，便于定位问题。`,
      );
    } catch {
      /* 弹窗失败不能覆盖诊断落盘 */
    }
  };

  const stopProcessDiagnostics = installProcessErrorHandlers(process, diagnostics, {
    onUncaughtException: (error) => {
      showFatal("灵坞遇到未处理异常", error);
      app.exit(1);
    },
  });
  app.on("will-quit", () => {
    diagnostics.info("app-quit");
    stopProcessDiagnostics();
  });
  app.on("child-process-gone", (_event, details) => {
    diagnostics.error("child-process-gone", undefined, {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      serviceName: details.serviceName,
    });
  });
  app.on("web-contents-created", (_event, contents) => {
    const currentUrl = (): string | undefined => {
      try {
        return contents.getURL();
      } catch {
        return undefined;
      }
    };
    contents.on("render-process-gone", (_goneEvent, details) => {
      diagnostics.error("renderer-process-gone", undefined, {
        webContentsId: contents.id,
        reason: details.reason,
        exitCode: details.exitCode,
        url: currentUrl(),
      });
    });
    contents.on("unresponsive", () => {
      diagnostics.warn("renderer-unresponsive", {
        webContentsId: contents.id,
        url: currentUrl(),
      });
    });
    contents.on(
      "did-fail-load",
      (_loadEvent, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return;
        diagnostics.warn("renderer-load-failed", {
          webContentsId: contents.id,
          errorCode,
          errorDescription,
          url: validatedURL,
        });
      },
    );
    contents.on("preload-error", (_preloadEvent, preloadPath, error) => {
      diagnostics.error("renderer-preload-failed", error, {
        webContentsId: contents.id,
        preloadPath,
      });
    });
  });

  // 设置要先读出来：启动位置、比例都靠它
  const settings = new SettingsStore(path.join(userData, "settings.json"), (issue) => {
    const level =
      issue.event === "settings-read-failed" || issue.event === "settings-write-failed"
        ? "error"
        : "warn";
    diagnostics.record(level, issue.event, {
      error: issue.error,
      data: {
        file: issue.file,
        ...(issue.backupPath ? { backupPath: issue.backupPath } : {}),
      },
    });
  }, () => {
    void panel?.pushStatus();
  });
  /**
   * 退出前统一冲刷：设置是 400ms debounce 落盘，托盘退出/关窗退出都必须等它写完。
   * app.exit() 不会触发 before-quit；正常 app.quit() 会走这里。
   */
  let quitFlushing = false;
  let chatHttp: ChatHttpServer | undefined;
  app.on("before-quit", (event) => {
    if (quitFlushing) return;
    quitFlushing = true;
    companion.stop();
    event.preventDefault();
    void Promise.all([
      settings.flush(),
      diagnostics.flush(),
      chatHttp?.stop() ?? Promise.resolve(),
    ])
      .catch(() => undefined)
      .finally(() => app.quit());
  });
  const characterProfiles: CharacterProfileStore = new CharacterProfileStore(
    path.join(userData, "character-profiles.json"),
    (issue) => {
      diagnostics.record(
        issue.event === "character-profile-corrupt" ? "warn" : "error",
        issue.event,
        { error: issue.error, data: { file: issue.file, backupPath: issue.backupPath } },
      );
    },
    () => roles.profilesCommitted(),
  );
  const mcpConfig = new McpConfigStore(path.join(userData, "mcp-servers.json"));
  const settingsWriteError = (): string | undefined => {
    const error = settings.getWriteError();
    return error ? redactText(error.message || String(error)) : undefined;
  };
  const applyAutostart = (on: boolean): void => {
    settings.setAutostart(on);
    if (app.isPackaged) {
      // Electron 45 移除了 macOS 的 `openAsHidden`：macOS 13+ 由系统接管登录项，
      // 传了也不再生效，因此只留开关本身。
      app.setLoginItemSettings({ openAtLogin: on });
    }
  };

  /**
   * 角色包签名公钥来自环境变量；预留接口：正式发布流水线应把公钥编译进产物。
   * 接受单个 PEM、多个 PEM 组成 JSON 数组，换行可写成 \\n。
   */
  function updateTrustedKeys(): readonly string[] {
    const raw = process.env.PET_UPDATE_KEYS?.trim();
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string" && item.includes("BEGIN"));
      }
    } catch {
      /* 非 JSON 就按单个 PEM 处理 */
    }
    return raw.includes("BEGIN") ? [raw.replace(/\\n/g, "\n")] : [];
  }

  // 本地热更新：update.json + zip 放在 userData/updates/ 里
  const retiredAssets = new Set<string>();
  const updates = new UpdateService({
    trustedKeys: updateTrustedKeys(),
    inboxDir: path.join(userData, "updates"),
    appliedDir: path.join(userData, "update"),
    packaged: app.isPackaged,
    charactersRoot,
    devDistRoot: distRoot,
    onDiagnostic: (level, event, data, error) => {
      diagnostics.record(level, event, { data, error });
    },
    onStaleHotCharacters: (ids) => {
      for (const id of ids) retiredAssets.add(id);
    },
  });
  const verifiedAssets = new Set<string>();
  const isHotAsset = (id: string) => updates.managesCharacter(id) || retiredAssets.has(id) || verifiedAssets.has(id);
  const verifyAssetAliases = async (): Promise<void> => {
    const [builtins, installed] = await Promise.all([listBuiltin(builtinRoot), listInstalled(charactersRoot)]);
    const packs = new Map(builtins.map(item => [`hot_${item.id.slice(8)}`, item.meta.packId]));
    verifiedAssets.clear();
    for (const item of installed) {
      if (item.meta.packId && item.meta.packId === packs.get(item.id)) verifiedAssets.add(item.id);
    }
  };

  const notifyAgentBubble = (bubble: ReturnType<typeof buildAgentBubble>): void => {
    if (!bubble || (bubble.state !== "waiting" && bubble.state !== "error")) return;
    if (!Notification.isSupported()) return;
    new Notification({
      title: `灵坞${bubble.source ? ` · ${bubble.source}` : ""} · ${
        bubble.state === "waiting" ? "需要你确认" : "出错了"
      }`,
      body: bubble.detail ?? bubble.title,
    }).show();
  };

  const host: StateHost = new StateHost(
    (state, group, actionFile, actionId, auto) => {
      pet?.send({ type: "set-state", state, group, actionFile, actionId, ...(auto ? { auto: true } : {}) });
      panel?.pushStatus();
    },
    {
      onStatus: () => panel?.pushStatus(),
      onCharacter: (character) => pet?.send({ type: "set-character", character }),
      onBubble: (bubble, notifyAgent) => {
        if (bubble && host.agentBlocks()) companion.cancel();
        pet?.send({ type: "set-bubble", bubble });
        if (notifyAgent) notifyAgentBubble(bubble);
      },
    },
    // 面板驱动时关掉心跳衰减：否则演示中途会自动跳回 idle
    {
      disableDecay: true,
      settings: () => settings.all(),
      // 未打包时 setLoginItemSettings 写不进开机项，面板不能假装成功
      autostartEffective: app.isPackaged,
      update: () => updates.get(),
    },
  );

  host.setAutoEnv({ visible: settings.all().showPet });

  /**
   * 角色定调只在「跟随角色」开启时改变主题；用户手动选主题会关掉跟随。
   * 面板与桌宠共用同一条外观下行通道，避免只换一半。
   */
  const sendPetAppearance = (): void => {
    pet?.send({ type: "set-appearance", appearance: settings.all().appearance });
  };
  const applyRoleAppearance = (hint: CharacterAppearanceHint | undefined): boolean => {
    if (!settings.all().followRoleAppearance) return false;
    const next = applyCharacterAppearanceHint(settings.all().appearance, hint);
    if (!next) return false;
    settings.applyRoleAppearance(next);
    sendPetAppearance();
    return true;
  };

  let reconcileObservations: (restarted?: boolean) => Promise<void> = async () => undefined;
  const roles: RoleRuntime = new RoleRuntime({
    profiles: characterProfiles,
    settings,
    isHotAsset,
    load: (id) => loadById(id),
    present: (character) => {
      host.setCharacter(character);
      applyRoleAppearance(character.meta.appearance);
      pet?.send({ type: "set-playback", playing: settings.all().showPet });
      panel?.invalidateCharacters();
    },
    onChanging: () => companion.interrupt(),
    onChanged: (stamp) => {
      companion.roleChanged(stamp);
      host.clearInitiative();
      composing = false;
      pet?.send({ type: "set-composer", open: false });
      pet?.send({ type: "set-feed-role", stamp });
      void reconcileObservations();
    },
    beforeRemove: (id) => authorizations.revokeObservations(id),
    onMirrorError: (error) => diagnostics.error("character-selection-mirror", error),
  });
  const work = new WorkExecutionService({
    store: new TaskLedgerStore(workLedgerPath(userData), ({ event }) => diagnostics.error(event)),
    guard: {
      currentRole: () => roles.isChanging() ? undefined : roles.current()?.stamp,
      authorize: () => ({ ok: false, reason: "尚无已核验执行器" }),
    },
  });
  const currentRole = () => roles.current()?.role;
  const currentRoleId = (): string => {
    const role = roles.current();
    if (!role || roles.isChanging()) throw new Error("没有当前角色实例或正在切换");
    return role.role.id;
  };
  const windowNames = async (): Promise<Map<string, string>> => {
    try {
      const sources = await windowCatalog.list();
      return new Map(sources.map((source) => [source.id, source.name]));
    } catch {
      return new Map();
    }
  };
  const windowNamesForInspections = async (
    inspections: readonly ObservationAvailability[],
  ): Promise<ReadonlyMap<string, string> | undefined> => {
    const needsNames = inspections.some((inspection) => {
      const target = inspection.authorization?.target;
      return Boolean(target && !isScreenTarget(target));
    });
    return needsNames ? windowNames() : undefined;
  };
  const observationView = (
    observation: { target: string; summary: string; observedAt: number; expiresAt: number; image?: Uint8Array },
    names: Map<string, string>,
  ): ObservationView => {
    const name = names.get(observation.target);
    const bytes = observation.image?.byteLength ?? 0;
    return {
      target: observation.target,
      ...(name ? { targetName: name } : {}),
      summary: observation.summary,
      observedAt: observation.observedAt,
      expiresAt: observation.expiresAt,
      bytes,
      ...(observation.image && bytes > 0
        ? { imageDataUrl: `data:image/png;base64,${Buffer.from(observation.image).toString("base64")}` }
        : {}),
    };
  };

  const authorizationView = (
    authorization: OneTimeAuthorization,
    names: Map<string, string>,
  ): AuthorizationView => {
    const name = names.get(authorization.target);
    return {
      id: authorization.id,
      status: authorization.status,
      actionId: authorization.actionId,
      target: authorization.target,
      ...(name ? { targetName: name } : {}),
      issuedAt: authorization.issuedAt,
      expiresAt: authorization.expiresAt,
      ...(authorization.consumedAt !== undefined ? { consumedAt: authorization.consumedAt } : {}),
      usage: authorization.usage ?? "once",
      modelAllowed: !!authorization.modelTarget && authorization.modelTarget === model.targetFingerprint(),
      allowProactive: authorization.allowProactive === true,
      scope: authorization.scope ?? "window",
      ...(authorization.lastUsedAt !== undefined ? { lastUsedAt: authorization.lastUsedAt } : {}),
    };
  };

  let agentChatContextProvider: (() => AgentChatContext | undefined) | undefined;
  const currentAgentInfo = (): string[] => {
    const info = systemFacts.snapshot().map((fact) => fact.summary);
    const summary = agentChatContextSummary(agentChatContextProvider?.());
    return summary ? [...info, summary] : info;
  };
  const currentActor = (includeFacts = true): ChatActor | undefined => {
    const view = host.getView();
    const active = roles.current();
    if (!view || !active?.persona || roles.isChanging()) return undefined;
    const { role, persona, identity } = active;
    const agentContext = includeFacts ? agentChatContextProvider?.() : undefined;
    return {
      characterId: role.id,
      personaId: persona.id,
      persona: persona.profile,
      name: view.name,
      packageName: view.name,
      personaName: persona.name,
      personaType: personaType(persona.profile),
      ...(includeFacts ? { facts: systemFacts.snapshot().map((fact) => fact.summary) } : {}),
      ...(agentContext ? { agentContext } : {}),
      identity: {
        ...(identity ? { name: identity.name } : {}),
        ...(identity?.title ? { title: identity.title } : {}),
        ...(identity?.description ? { description: identity.description } : {}),
        ...(identity?.style ? { style: identity.style } : {}),
      },
    };
  };

  const personaStudioStatus = (): PersonaStudioStatus => {
    const personas = characterProfiles.listPersonas().map((persona) => ({
      id: persona.id,
      name: persona.name,
      type: personaType(persona.profile),
      profile: persona.profile,
    }));
    const validIds = new Set(personas.map((persona) => persona.id));
    const bindings = characterProfiles.listCharacters().map((character) => ({
      packageId: character.packageId,
      roleId: character.id,
      ...(character.personaId && validIds.has(character.personaId)
        ? { personaId: character.personaId }
        : {}),
    }));
    return {
      personas,
      bindings,
      presets: PERSONA_PRESETS.map((preset) => ({
        ...preset,
        traits: { ...preset.traits },
      })),
      axes: PERSONA_DIMENSIONS.map((axis) => ({
        id: axis.id,
        lowLabel: axis.lowLabel,
        highLabel: axis.highLabel,
      })),
    };
  };
  const systemFacts = new SystemFacts({
    idleSeconds: () => powerMonitor.getSystemIdleTime(),
  });

  let locked = false;
  let suspended = false;
  let composing = false;

  // macOS：Finder 双击角色包在这里进（可能早于 app.ready）；
  // Windows：第二次启动会把文件路径放在 second-instance 的 argv 里。
  const pendingOpen: string[] = [];

  const queueOpen = (file: string): void => {
    if (!pendingOpen.includes(file)) pendingOpen.push(file);
  };

  /** 双击/命令行导入：成功和失败都当面回话，并打开角色库让用户看到结果。 */
  const importPaths = async (paths: string[]): Promise<void> => {
    if (!panel) {
      for (const p of paths) queueOpen(p);
      return;
    }
    for (const p of paths) {
      const r = await panel.importFromPath(p);
      console.error(`[pack] ${p} → ${r.message}`);
      if (!r.ok) {
        diagnostics.warn("character-import-failed", { path: p, message: r.message });
      } else {
        await characterUpdates.invalidatePending(r.meta?.id ?? r.meta?.packId);
      }
      panel.open("library");
      panel.toast(r.message, r.ok ? "ok" : "error");
    }
  };

  app.on("second-instance", (_event, argv) => {
    const file = argv.find((a) => /\.(zip|petpkg)$/i.test(a));
    if (file) void importPaths([file]);
    else panel?.open("panel");
  });

  app.on("open-file", (event, filePath) => {
    event.preventDefault();
    if (app.isReady() && panel) void importPaths([filePath]);
    else queueOpen(filePath);
  });

  /**
   * 已装的所有角色：内置的 + 用户导入的，并标出当前在用哪只。
   * 顺序是"内置在前"——它是产品的默认选项，不是意外。
   */
  const listCharacters = async (): Promise<CharacterSummary[]> => {
    const active = host.getCharacter();
    const out: CharacterSummary[] = [];
    const overrides = settings.all().characterUpdateSources ?? {};
    const withUpdateSource = (summary: CharacterSummary): CharacterSummary => {
      const key = summary.meta.packId ?? summary.id;
      const override = overrides[key];
      return {
        ...summary,
        updateSource: override ?? summary.meta.updateUrl,
        updateSourceOverride: Boolean(override),
      };
    };

    const builtins = await listBuiltin(builtinRoot);
    const installed = await listInstalled(charactersRoot);
    const builtinIds = new Set(builtins.map((b) => b.id));
    const installedIds = new Set(installed.map((i) => i.id));

    for (const b of builtins) {
      const base = b.id.startsWith("builtin_") ? b.id.slice("builtin_".length) : b.id;
      const hotId = `hot_${base}`;
      // 内置角色热更后会多出 hot_ 目录；同一只角色只留当前生效的那张卡。
      if (isHotAsset(hotId) && installedIds.has(hotId) && active?.id !== b.id) continue;
      const { load: _load, ...summary } = b;
      out.push(withUpdateSource({ ...summary, active: active?.id === b.id }));
    }

    for (const i of installed) {
      if (isHotAsset(i.id)) {
        const builtinId = `builtin_${i.id.slice("hot_".length)}`;
        if (builtinIds.has(builtinId) && active?.id === builtinId) continue;
      }
      out.push(withUpdateSource({ ...i, active: active?.id === i.id }));
    }

    return out;
  };

  /** 按 id 加载一个角色（内置或已导入）。 */
  const loadById = async (id: string): Promise<ImportedCharacter | undefined> => {
    if (id.startsWith("builtin_")) {
      const hit = (await listBuiltin(builtinRoot)).find((b) => b.id === id);
      return hit ? hit.load() : undefined;
    }
    return loadInstalledAt(charactersRoot, id);
  };

  /** Electron 的 net.fetch 走系统代理/证书；类型对齐成可注入的 FetchLike。 */
  const netFetch: FetchLike = (url, init) =>
    net.fetch(url, init as unknown as RequestInit) as unknown as Promise<FetchResponse>;
  const modelFetch: ModelFetch = (url, init) =>
    net.fetch(url, init as unknown as RequestInit) as unknown as Promise<ModelFetchResponse>;
  const feedFetch: FeedFetch = (url, init) =>
    net.fetch(url, init as unknown as RequestInit) as unknown as Promise<FeedFetchResponse>;
  const lifecycle = new LifecycleStore();
  const lifecycleActor = () => {
    const actor = currentActor(false);
    return actor
      ? { id: actor.characterId, ...(actor.identity?.name ?? actor.name ? { name: actor.identity?.name ?? actor.name } : {}) }
      : undefined;
  };
  const model = new ModelService({
    configFile: path.join(userData, "model-config.json"),
    credentialFile: path.join(userData, "model-credential.bin"),
    fetchImpl: modelFetch,
    onCall: (event) => {
      lifecycle.recordModelCall(event, lifecycleActor(), event.model);
    },
  });

  /**
   * 投喂：模型先整理，失败按来源兜底；文件/图片落 userData/feed-assets，
   * 索引落 userData/feed.json。缩略图只在主进程用 nativeImage 生成。
   */
  const feed = new FeedService({
    userData,
    analyzer: {
      analyze: async (input, isCurrent) => {
        const result = await model.analyzeFeed(input, undefined, isCurrent);
        if (result.ok) {
          return {
            ok: true,
            analysis: result.analysis,
            ...(result.model ? { model: result.model } : {}),
          };
        }
        return { ok: false, message: result.message };
      },
    },
    fetchPage: (url, isCurrent) => fetchFeedPageMeta(url, (target, init) => {
      if (isCurrent && !isCurrent()) throw new Error("投喂请求已失效");
      return feedFetch(target, init);
    }),
    thumbnail: (bytes, mime) => {
      if (mime === "image/gif") return undefined;
      try {
        const image = nativeImage.createFromBuffer(Buffer.from(bytes));
        if (image.isEmpty()) return undefined;
        const size = image.getSize();
        if (!size.width || !size.height) return undefined;
        const resized = size.width > 320 ? image.resize({ width: 320 }) : image;
        const dataUrl = resized.toDataURL();
        return dataUrl.length <= 300_000 ? dataUrl : undefined;
      } catch {
        return undefined;
      }
    },
    onEvent: (event) => {
      if (event.type === "error") {
        diagnostics.warn("feed-store-error", {}, event.message);
      } else if (event.type === "added") {
        diagnostics.info("feed-added", {
          kind: event.kind,
          destination: event.destination,
          analyzedBy: event.analyzedBy,
        });
      } else if (event.type === "removed") {
        diagnostics.info("feed-removed", {
          kind: event.kind,
          destination: event.destination,
        });
      }
    },
  });
  const petFeed = new PetFeedService({
    feed,
    isCurrent: (stamp): stamp is RoleStamp => roles.isCurrent(stamp) && settings.all().showPet && !locked && !suspended && !quitFlushing,
    readClipboard: readClipboardForFeed,
    onStart: () => companion.cancel(),
    onSaved: () => void panel?.pushStatus(),
  });

  let memoryRevision = 0;
  const feedStatus = (modelStatus: ModelStatus): FeedStatus => {
    const role = currentRole();
    const items = role ? feed.list(role.id) : [];
    return {
      ...(role ? { roleId: role.id } : {}),
      notebook: items.filter((item) => item.destination === "notebook"),
      treasure: items.filter((item) => item.destination === "treasure"),
      aiReady: modelStatus.capabilities.text.status === "verified",
      visionReady: modelStatus.capabilities.vision.status === "verified",
      memoryRevision,
      ...(modelStatus.config?.model ? { modelName: modelStatus.config.model } : {}),
    };
  };


  let observationReady = false;
  let observationConfigRevision = 0;
  const observations = new ObservationGateway({
    authorizations,
    observer: windowObserver,
    current: () => !observationReady || locked || suspended || roles.isChanging() ? undefined : roles.current()?.stamp,
    targetFingerprint: () => model.targetFingerprint(),
    permissionEnabled: () => settings.all().permissions?.screenObservation !== false,
  });
  let reconcileAfterRoleChange: NodeJS.Timeout | undefined;
  reconcileObservations = async (_restarted = false): Promise<void> => {
    if (roles.isChanging()) {
      observationReady = false;
      if (!reconcileAfterRoleChange) {
        reconcileAfterRoleChange = setTimeout(() => {
          reconcileAfterRoleChange = undefined;
          void reconcileObservations();
        }, 0);
        reconcileAfterRoleChange.unref?.();
      }
      return;
    }
    if (reconcileAfterRoleChange) {
      clearTimeout(reconcileAfterRoleChange);
      reconcileAfterRoleChange = undefined;
    }
    const revision = ++observationConfigRevision;
    observationReady = false;
    try {
      await authorizations.syncManagedScreenObservation({
        ...(roles.isChanging() ? {} : roles.current() ? { characterId: roles.current()!.role.id } : {}),
        ...(model.targetFingerprint() ? { modelTarget: model.targetFingerprint() } : {}),
        enabled: settings.all().permissions?.screenObservation !== false,
        allowProactive: true,
      });
      if (revision === observationConfigRevision) observationReady = true;
    } catch (error) {
      diagnostics.error("observation-policy-save-failed", error);
      panel?.toast("未能保存授权变化，已暂停观察，请检查数据目录后重启", "error");
    }
  };
  const initiatives: InitiativeService = new InitiativeService({
    presence: { presentInitiative: (input) => host.presentInitiative(input) },
    getModelFacts: () => systemFacts.snapshot(),
    proposalSource: modelProposalSource(model),
    getActor: () => currentActor(false),
    getBlocker: () => {
      if (!settings.all().proactive || !settings.all().showPet || locked || suspended || quitFlushing) return "silent";
      if (composing || chat.isBusy() || httpChat.isBusy() || petFeed.isBusy() || pet?.isDragging() || host.agentBlocks()) return "interacting";
      return undefined;
    },
    getAvailableAuthorization: () => observations.available("proactive"),
    getAuthorization: (id) => (id ? authorizations.get(id) : undefined),
    observer: observations,
    summarizer: {
      summarizeImage: (image, signal, isCurrent, context) =>
        model.summarizeImage(image, signal, isCurrent, context),
    },
    canObserve: () => model.isVisionVerified(),
    onObservation: (observation, receipt) => observations.remember(observation, receipt),
    onLifecycle: (event) => {
      recordInitiativeLifecycle(event);
    },
  });

  function recordInitiativeLifecycle(event: InitiativeLifecycleEvent): void {
    const current = lifecycleActor();
    const actor = event.kind === "observe" && event.actorId
      ? {
          id: event.actorId,
          ...(current?.id === event.actorId && current.name ? { name: current.name } : {}),
        }
      : current;
    if (event.kind === "opportunity") {
      lifecycle.record(
        {
          stage: "observe",
          status: "success",
          title: "发现主动机会",
          detail: `${event.key === "timer:observe" ? "定时观察" : "刚回到桌面"} · ${event.factCount} 项有效事实${event.authorizationId ? " · 可主动观察" : " · 屏幕观察未就绪"}`,
          ...(event.authorizationId ? { actionId: "window.observe" } : {}),
        },
        actor,
      );
      return;
    }
    if (event.kind === "decision") {
      const act = event.decision === "act";
      lifecycle.record(
        {
          stage: "decide",
          status: act ? "success" : "skipped",
          title: act ? `性格裁决 · 通过（第 ${event.round} 轮）` : `选择不行动（第 ${event.round} 轮）`,
          detail: `${event.reason} · 倾向分 ${event.score.toFixed(2)} / 门槛 ${event.threshold.toFixed(2)}`,
          ...(event.actionId ? { actionId: event.actionId } : {}),
          reason: event.reason,
        },
        actor,
      );
      return;
    }
    if (event.kind === "observe") {
      if (event.status === "running") {
        lifecycle.record(
          {
            stage: "observe",
            status: "running",
            title: "开始观察当前屏幕",
            detail: "校验屏幕权限、角色与模型后，只读取主显示器",
            ...(event.authorizationId ? { actionId: "window.observe" } : {}),
          },
          actor,
        );
      } else if (event.status === "success" && event.target && event.observedAt && event.expiresAt) {
        if (event.actorId && event.actorId !== currentRole()?.id) return;
        lifecycle.observe({
          target: event.target,
          summary: event.summary ?? "已取得窗口画面",
          observedAt: event.observedAt,
          expiresAt: event.expiresAt,
          ...(event.bytes !== undefined ? { bytes: event.bytes } : {}),
        }, actor?.id ?? currentRole()?.id ?? "");
        lifecycle.record(
          {
            stage: "observe",
            status: "success",
            title: "观察到窗口画面",
            detail: event.summary ?? "已取得画面摘要",
            target: event.target,
          },
          actor,
        );
      } else {
        lifecycle.record(
          {
            stage: "observe",
            status: "failed",
            title: "观察未完成",
            detail: event.reason ?? "窗口或授权不可用",
            ...(event.target ? { target: event.target } : {}),
            reason: event.reason,
          },
          actor,
        );
      }
      return;
    }
    lifecycle.record(
      {
        stage: "act",
        status: event.ok ? "success" : "failed",
        title: event.ok ? "行动已送达表现层" : "行动未执行",
        detail: event.actionId
          ? event.ok
            ? `执行 ${event.actionId}`
            : `${event.actionId} · ${event.reason ?? "已拦截"}`
          : event.reason ?? "没有动作",
        ...(event.actionId ? { actionId: event.actionId } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
      },
      actor,
    );
  }

  const chat = new ChatService({
    model,
    modelTarget: () => model.targetFingerprint(),
    memorySources: (roleId, modelTarget) =>
      roleId === roles.current()?.role.id && modelTarget === model.targetFingerprint()
        ? feed.memorySources(roleId, modelTarget)
        : [],
    onReply: (reply) => {
      host.presentInitiative({
        id: `chat:${reply.id}`,
        title: reply.text.length > 120 ? `${reply.text.slice(0, 119)}…` : reply.text,
        tone: "accent",
        durationMs: 6_000,
      });
    },
    onLifecycle: (event) => {
      const actor = lifecycleActor();
      if (event.kind === "user") {
        lifecycle.record(
          {
            stage: "chat",
            status: "success",
            title: "收到你的消息",
            detail: event.text,
          },
          actor,
        );
      } else if (event.kind === "reply") {
        lifecycle.record(
          {
            stage: "act",
            status: "success",
            title: "角色已回复",
            detail: event.text,
          },
          actor,
        );
      } else {
        lifecycle.record(
          {
            stage: "chat",
            status: "failed",
            title: "对话未完成",
            detail: event.reason,
            reason: event.reason,
          },
          actor,
        );
      }
    },
  });
  const httpChat = new ChatService({ model });
  const clearInvalidChatMemories = (roleId: string): void => {
    const replies = chat.invalidateMemory(roleId);
    for (const id of replies) host.clearInitiative(`chat:${id}`);
    if (roles.current()?.role.id === roleId && replies.length) pet?.send({ type: "set-composer", open: false });
  };
  const invalidateChatMemories = (roleId: string): void => {
    memoryRevision += 1;
    clearInvalidChatMemories(roleId);
  };
  const companion: CompanionRuntime = new CompanionRuntime({
    roles,
    initiatives,
    chats: [chat, httpChat],
    preferences: () => settings.all(),
    invalidateObservation: () => {
      observations.invalidate();
      lifecycle.clearObservation();
    },
    onChanged: () => void panel?.pushStatus(),
  });
  const updateActivity = (): void => {
    host.setAutoEnv({ locked: locked || suspended });
    if (locked || suspended) companion.interrupt();
    else if (systemFacts.markReturned()) void companion.trigger("return");
  };
  powerMonitor.on("lock-screen", () => { locked = true; updateActivity(); });
  powerMonitor.on("suspend", () => { suspended = true; updateActivity(); });
  powerMonitor.on("unlock-screen", () => { locked = false; updateActivity(); });
  powerMonitor.on("resume", () => { suspended = false; updateActivity(); });
  powerMonitor.on("user-did-become-active", updateActivity);

  const chatView = async (): Promise<ChatView> => {
    const actor = currentActor(false);
    const stamp = roles.current()?.stamp;
    const [status, agentState] = await Promise.all([
      model.getStatus(),
      agentStateWithPlugins(),
      feed.ready(),
    ]);
    const emptyView = (): ChatView => {
      const screenPermission = screenPermissionView();
      return {
        messages: [],
        modelReady: false,
        vision: {
          visionReady: status.capabilities.vision.status === "verified",
          authorizationReady: false,
          targetNames: [],
          ready: false,
          captureReady:
            screenPermission === "granted" || screenPermission === "not-required",
          screenPermission,
          authorizationCount: 0,
          blockedCode: "no_role",
          blockedMessage: "还没有正在使用的数字人；请先选择或创建角色。",
        },
      };
    };
    if (!actor || !roles.isCurrent(stamp)) {
      return emptyView();
    }
    const names = await windowNamesForInspections([
      observations.inspect("chat"),
      observations.inspect("proactive"),
    ]);
    if (!roles.isCurrent(stamp)) return emptyView();
    clearInvalidChatMemories(stamp.roleId);
    const projection = chatContextProjection(
      status,
      agentState,
      systemFacts.snapshot(),
      undefined,
      names,
    );
    return {
      ...chat.snapshot(actor, status.capabilities.text.status === "verified"),
      roleStamp: stamp,
      memoryAvailableCount: chat.memoryAvailable(actor),
      memoryTarget: model.targetFingerprint(),
      memoryRevision,
      context: {
        characterName: actor.name ?? "—",
        packageName: actor.packageName ?? "—",
        personaName: actor.personaName ?? "—",
        personaType: actor.personaType ?? "—",
        ...(actor.identity?.name ? { identityName: actor.identity.name } : {}),
        ...(actor.identity?.title ? { identityTitle: actor.identity.title } : {}),
        info: currentAgentInfo(),
        overview: projection.overview,
      },
      vision: projection.vision,
    };
  };
  const captureAuthorizedScreen = async (
    actor: ChatActor,
    authorizationId: string | undefined,
    signal?: AbortSignal,
  ): Promise<
    | {
        ok: true;
        image: ModelImageInput;
        targetName: string;
        scope: "window" | "screen";
        observedAt: number;
        expiresAt: number;
        isCurrent: () => boolean;
      }
    | { ok: false; code: string; message: string }
  > => {
    const availability = observations.inspect("chat");
    const authorization = availability.authorization;
    if (!authorization || authorization.characterId !== actor.characterId || authorization.id !== authorizationId) {
      const gatewayUnavailable =
        availability.reason === "no_role" && Boolean(roles.current());
      return {
        ok: false,
        code: gatewayUnavailable
          ? "observation_unavailable"
          : availability.reason === "ready"
            ? "no_authorization"
            : availability.reason,
        message:
          gatewayUnavailable
            ? "观察网关当前不可用（可能正在锁屏、休眠或加载授权策略），请稍后重试"
          : availability.reason === "permission_disabled"
            ? "屏幕观察权限已在「设置 → 权限」中关闭；开启后再试"
          : availability.reason === "multiple_authorizations"
            ? "屏幕观察状态异常，请重新打开「设置 → 权限」中的屏幕观察"
            : availability.reason === "model_mismatch"
              ? "屏幕观察仍绑定旧模型，请到「设置 → 权限」重新开关一次"
              : availability.reason === "no_role"
                ? "没有当前数字人，请重新选择角色"
                : "当前无法取得屏幕画面，请检查「设置 → 权限」和系统屏幕录制权限",
      };
    }
    const result = await observations.capture("chat", authorization, signal);
    if (!result.ok) {
      const message =
        result.reason === "target_invalid"
          ? "当前屏幕不可用，请检查显示器连接与系统屏幕录制权限"
          : result.reason === "missing_authorization" || result.reason === "expired"
            ? "屏幕观察权限已失效，请到「设置 → 权限」重新开启屏幕观察"
            : result.message ?? "这次没有取得屏幕画面";
      return { ok: false, code: result.reason, message };
    }
    const imageBytes = result.observation.image;
    if (!imageBytes || imageBytes.byteLength === 0) {
      return { ok: false, code: "empty", message: "窗口画面为空，请检查系统屏幕录制或显示捕获权限" };
    }
    if (imageBytes.byteLength > MAX_MODEL_IMAGE_BYTES) {
      return { ok: false, code: "too_large", message: "页面画面超过模型单次图片大小限制" };
    }
    const names = await windowNames();
    const isCurrent = () => !signal?.aborted && result.isCurrent() && result.observation.expiresAt > Date.now();
    if (!isCurrent()) {
      return { ok: false, code: "cancelled", message: "角色或授权已变化，本次页面画面已丢弃" };
    }
    const targetName =
      result.observation.target === "screen:primary"
        ? "当前屏幕（主显示器）"
        : result.observation.target.startsWith("screen:")
          ? "当前屏幕"
          : names.get(result.observation.target) ?? "当前屏幕";
    const scope = isScreenTarget(result.observation.target) ? "screen" : "window";
    const image = parseModelImage({
      mimeType: "image/png",
      dataBase64: Buffer.from(imageBytes).toString("base64"),
      context: {
        scope,
        observedAt: result.observation.observedAt,
        expiresAt: result.observation.expiresAt,
      },
    });
    lifecycle.record(
      {
        stage: "observe",
        status: "success",
        title: "对话前查看屏幕",
        detail: result.observation.summary,
        target: result.observation.target,
        actionId: "window.observe",
      },
      { id: actor.characterId, ...(actor.identity?.name ?? actor.name ? { name: actor.identity?.name ?? actor.name } : {}) },
    );
    void panel?.pushStatus();
    return {
      ok: true,
      image,
      targetName,
      scope,
      observedAt: result.observation.observedAt,
      expiresAt: result.observation.expiresAt,
      isCurrent,
    };
  };
  const sendChatForActor = async (
    actor: ChatActor,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<ChatSendResult> => {
    const stamp = roles.current()?.stamp;
    const cancelled = {
      ok: false as const,
      code: "cancelled",
      message: "当前数字人已切换，请重新发送",
    };
    if (!roles.isCurrent(stamp) || stamp.roleId !== actor.characterId) return cancelled;
    companion.cancel();
    let text = "";
    let includeScreen = false;
    let allowMemory = false;
    let memoryTarget: string | undefined;
    let authorizationId: string | undefined;
    if (typeof input === "string") {
      text = input;
    } else if (input && typeof input === "object" && !Array.isArray(input)) {
      const record = input as Partial<ChatSendInput>;
      text = typeof record.text === "string" ? record.text : "";
      includeScreen = record.includeScreen === true;
      allowMemory = record.allowMemory === true;
      if (allowMemory && typeof record.memoryTarget === "string") memoryTarget = record.memoryTarget;
      authorizationId = record.authorizationId;
    }
    if (allowMemory) {
      if (!memoryTarget || memoryTarget !== model.targetFingerprint()) {
        return { ok: false, code: "cancelled", message: "收藏的模型接收方已变化，请刷新对话" };
      }
      await feed.ready();
      if (!roles.isCurrent(stamp) || memoryTarget !== model.targetFingerprint()) return cancelled;
    }
    const outcome = await chat.send(text, actor, signal, {
      allowMemory,
      modelTarget: memoryTarget,
      ...(includeScreen ? { prepareImage: async (sendSignal?: AbortSignal) => {
        const modelStatus = await model.getStatus();
        if (!roles.isCurrent(stamp)) return cancelled;
        const vision = chatContextProjection(
          modelStatus,
          agents.status(),
          systemFacts.snapshot(),
          { historyCount: 0, memoryAvailableCount: 0 },
        ).vision;
        if (!vision.ready) {
          return {
            ok: false,
            code: vision.blockedCode ?? "observation_unavailable",
            message: vision.blockedMessage ?? "本轮无法取得授权画面，请检查模型与观察授权",
          } as const;
        }
        const captured = await captureAuthorizedScreen(actor, authorizationId, sendSignal);
        if (!captured.ok) return captured;
        return {
          ok: true,
          image: captured.image,
          screenTargetName: captured.targetName,
          screenScope: captured.scope,
          screenObservedAt: captured.observedAt,
          screenExpiresAt: captured.expiresAt,
          isCurrent: captured.isCurrent,
        };
      } } : {}),
    });
    if (!roles.isCurrent(stamp)) return cancelled;
    const view = await chatView();
    if (outcome.reply?.memorySources?.length && !view.messages.some(message => message.id === outcome.reply?.id)) {
      return { ok: false, code: "cancelled", message: "收藏授权已变化，本次回复已丢弃", chat: view };
    }
    return roles.isCurrent(stamp) ? { ...outcome, chat: view } : cancelled;
  };
  const sendDesktopChat = async (raw: unknown): Promise<ChatSendResult> => {
    const actor = currentActor();
    if (!actor) return { ok: false, code: "no_character", message: "还没有角色或正在切换" };
    if (!roles.isCurrent((raw as ChatSendInput | undefined)?.expectedRoleStamp)) {
      return { ok: false, code: "cancelled", message: "角色或设定已切换，请刷新后重试" };
    }
    return sendChatForActor(actor, raw);
  };
  const chatHttpPorts = (): readonly number[] => {
    const configured = Number(process.env.PET_CHAT_PORT);
    return Number.isInteger(configured) && configured > 0 && configured <= 65535
      ? [configured]
      : [CHAT_HTTP_PORT];
  };
  chatHttp = new ChatHttpServer({
    appVersion: APP_VERSION,
    ports: chatHttpPorts(),
    getChat: async () => httpChat.snapshot(currentActor(false), model.isTextVerified()),
    sendChat: async (text, signal) => {
      const actor = currentActor();
      if (!actor) return { ok: false, code: "no_character", message: "还没有角色，先选择一个角色" };
      const stamp = roles.current()?.stamp;
      companion.cancel();
      const result = await httpChat.send(text, actor, signal);
      if (!roles.isCurrent(stamp)) return { ok: false, code: "cancelled", message: "角色已切换" };
      return { ...result, chat: httpChat.snapshot(actor, model.isTextVerified()) };
    },
    clearChat: async () => {
      httpChat.clear();
      return httpChat.snapshot(currentActor(false), model.isTextVerified());
    },
  });
  const chatHttpStatus = () => {
    const port = chatHttp?.port();
    return port === undefined ? undefined : { port, protocol: "lingwu-chat-http/1" };
  };

  const roleInstanceList = (characters: CharacterSummary[]): RoleInstanceView[] => {
    const names = new Map(characters.map((item) => [item.id, item.name]));
    const activeId = currentRole()?.id;
    return characterProfiles
      .listCharacters()
      .map((role) => {
        const persona = role.personaId ? characterProfiles.getPersona(role.personaId) : undefined;
        const identity = characterProfiles.identityForRole(role.id);
        return {
          roleId: role.id,
          packageId: role.packageId,
          packageName: names.get(role.packageId) ?? role.packageId,
          ...(persona ? { personaId: persona.id, personaName: persona.name, personaType: personaType(persona.profile) } : {}),
          ...(identity ? { identityId: identity.id, identityName: identity.name } : {}),
          active: role.id === activeId,
          createdAt: role.createdAt,
        };
      })
      .sort((a, b) => Number(b.active) - Number(a.active) || a.createdAt - b.createdAt);
  };

  const identityView = (): IdentityView | undefined => {
    const view = host.getView();
    if (!view) return undefined;
    const role = currentRole();
    if (!role) return undefined;
    const persona = role.personaId ? characterProfiles.getPersona(role.personaId) : undefined;
    const identity = characterProfiles.identityForRole(role.id);
    return {
      roleId: role.id,
      ...(identity ? { identityId: identity.id } : {}),
      packageId: role.packageId,
      characterName: view.name,
      ...(persona ? { personaName: persona.name, personaType: personaType(persona.profile) } : {}),
      ...(identity ? { name: identity.name } : {}),
      ...(identity?.title ? { title: identity.title } : {}),
      ...(identity?.description ? { description: identity.description } : {}),
      ...(identity?.style ? { style: identity.style } : {}),
      ...(identity ? { updatedAt: identity.updatedAt } : {}),
    };
  };

  const identityProfileViews = (): IdentityProfileView[] =>
    characterProfiles.listIdentityProfiles().map((identity) => ({
      id: identity.id,
      name: identity.name,
      ...(identity.title ? { title: identity.title } : {}),
      ...(identity.description ? { description: identity.description } : {}),
      ...(identity.style ? { style: identity.style } : {}),
      createdAt: identity.createdAt,
      updatedAt: identity.updatedAt,
    }));

  const screenPermissionView = (): CapabilityOverview["window"]["screenPermission"] => {
    if (process.platform !== "darwin") return "not-required";
    try {
      const status = systemPreferences.getMediaAccessStatus("screen");
      return status === "granted" ||
        status === "denied" ||
        status === "not-determined" ||
        status === "restricted"
        ? status
        : "unknown";
    } catch {
      return "unknown";
    }
  };
  const capabilityOverview = (
    modelStatus: ModelStatus,
    agentState: AgentStatus,
    windowNameMap?: ReadonlyMap<string, string>,
  ): CapabilityOverview => {
    const role = currentRole();
    const authorizationsForRole = role ? authorizations.list(role.id) : [];
    const availableList = authorizationsForRole.filter((item) => item.status === "available");
    const availableAuthorizations = availableList.length;
    const standingAuthorizations = availableList.filter(
      (item) => (item.usage ?? "once") === "standing",
    ).length;
    const onceAuthorizations = availableAuthorizations - standingAuthorizations;
    const consumedAuthorizations = authorizationsForRole.filter(
      (item) => item.status === "consumed",
    ).length;
    const facts = systemFacts.snapshot();
    const projection = chatContextProjection(
      modelStatus,
      agentState,
      facts,
      undefined,
      windowNameMap,
    );
    const chatContext = projection.overview;
    const screenSource = chatContext.sources.find((source) => source.id === "screen");
    const agentSource = chatContext.sources.find((source) => source.id === "agent");
    const countFacts = (kind: "time" | "idle" | "returned") =>
      facts.filter((fact) => fact.kind === kind).length;
    const actionCopy: Record<
      string,
      { description: string; component: string; origin: "lumi" | "mcp" }
    > = {
      "bubble.say": {
        description: "通过唯一表现协调器说一句话，不直接触碰其他应用。",
        component: "表现协调器",
        origin: "lumi",
      },
      "pet.approach": {
        description: "让桌面角色靠近一些，仍受交互和静默状态约束。",
        component: "表现协调器",
        origin: "lumi",
      },
      "pet.retreat": {
        description: "退回边缘，给用户留出空间。",
        component: "表现协调器",
        origin: "lumi",
      },
      "pet.play": {
        description: "播放一段自主动作，不产生外部写入。",
        component: "表现协调器",
        origin: "lumi",
      },
      "window.observe": {
        description: "在当前角色与模型下读取主显示器画面，只进入当轮模型请求或主动链路内存。",
        component: "窗口观察网关",
        origin: "mcp",
      },
    };
    const servers = mcpConfig.list();
    const screenPermission = projection.screenPermission;
    return {
      sources: [
        {
          id: "system.clock",
          name: "系统时间",
          kind: "system",
          category: "default",
          layer: "lumi",
          provider: "Lumi 系统事实",
          description: "当前本地时间与时段，由系统时钟生成，默认只读提供。",
          status: "active",
          detail: `${countFacts("time")} 条有效事实 · 随判断自动更新`,
          requiresAuthorization: false,
        },
        {
          id: "system.idle",
          name: "空闲状态",
          kind: "system",
          category: "default",
          layer: "lumi",
          provider: "Lumi 系统事实",
          description: "系统空闲时长；超过阈值才产生短期事实。",
          status: "active",
          detail: `${countFacts("idle")} 条有效事实 · 不保存输入内容`,
          requiresAuthorization: false,
        },
        {
          id: "system.returned",
          name: "回到桌面",
          kind: "system",
          category: "default",
          layer: "lumi",
          provider: "Lumi 系统事实",
          description: "解锁或恢复后产生“刚回来”的短暂机会。",
          status: "active",
          detail: `${countFacts("returned")} 条有效事实 · 到期自动消失`,
          requiresAuthorization: false,
        },
        {
          id: "window.observe",
          name: "当前屏幕",
          kind: "window",
          category: "extension",
          layer: "mcp",
          provider: "本机窗口观察网关",
          description: "由「设置 → 权限」统一开关；对话按轮查看、主动观察与手动预览共用同一权限。只读取主显示器，画面不落盘、不进入历史，失败不换目标。",
          status: "ready",
          detail: screenSource?.state === "ready"
            ? screenSource.detail
            : screenSource?.reason ?? screenSource?.detail ??
              "屏幕观察尚未就绪",
          requiresAuthorization: true,
          interfaceName: "window.observe",
        },
        {
          id: "application.context",
          name: "应用上下文",
          kind: "application",
          category: "extension",
          layer: "extension",
          provider: "开放扩展接口",
          description: "应用状态只读来源接口已预留；目前没有接入的适配器，对话不会取得应用上下文。",
          status: "extensible",
          detail: "尚未接入只读来源 · 不从后台读取应用标题或内容",
          requiresAuthorization: false,
          interfaceName: "lingwu.source/1",
        },
        {
          id: "web.page",
          name: "网页内容",
          kind: "web",
          category: "extension",
          layer: "extension",
          provider: "开放扩展接口",
          description: "网页摘要接口已预留；目前没有接入的适配器，对话不会后台抓取网页正文。",
          status: "extensible",
          detail: "尚未接入只读来源 · 只能查看本轮明确授权的屏幕画面",
          requiresAuthorization: false,
          interfaceName: "lingwu.source/1",
        },
        {
          id: "agent.session",
          name: "Agent 会话",
          kind: "agent",
          category: "extension",
          layer: "extension",
          provider: "Agent 接入插件",
          description: "每次提问只从 AgentHost 当前会话表读取受限只读进度；不会读取原始日志、路径、会话键、提示词或工具调用。",
          status: agentSource?.state === "included" ? "active" : "ready",
          detail: agentSource?.state === "included"
            ? agentSource.detail
            : agentSource?.reason ?? agentSource?.detail ?? "尚未接入 Agent",
          requiresAuthorization: false,
          interfaceName: "lingwu.agent-event/1",
        },
      ],
      components: [
        {
          id: "presentation",
          name: "表现协调器",
          role: "唯一表现出口",
          description: "统一调度气泡与动作；Agent 必达提示优先，主动表达不覆盖、不重复。",
          source: "Lumi 内置组件",
          state: "ready",
        },
        {
          id: "decision",
          name: "主动裁决器",
          role: "决策守卫",
          description: "先检查硬条件，再应用一次性格阈值，最后只产出一个行动或不行动结果。",
          source: "Lumi 内置组件 · core 纯规则",
          state: "ready",
        },
        {
          id: "executor",
          name: "动作执行器",
          role: "能力执行",
          description: "执行已登记动作；需要读取屏幕的动作必须在调用前通过权限与系统捕获守卫。",
          source: "Lumi 内置组件",
          state: "ready",
        },
        {
          id: "authorization",
          name: "屏幕权限守卫",
          role: "权限门",
          description: "把「设置 → 权限」映射到当前角色与模型；关闭权限、切换角色或模型配置变化时立即失效。",
          source: "Lumi 内置组件",
          state: "ready",
        },
        {
          id: "lifecycle",
          name: "生命周期观察器",
          role: "可解释性",
          description: "记录观察、理解、裁决、行动的输入输出与 token；四个节点可分别配置。",
          source: "Lumi 内置组件 · 本次运行内存",
          state: "ready",
        },
      ],
      facts: facts.map((fact) => {
        const source =
          fact.kind === "time"
            ? { id: "system.clock", name: "系统时间" }
            : fact.kind === "idle"
              ? { id: "system.idle", name: "空闲状态" }
              : { id: "system.returned", name: "回到桌面" };
        return {
          id: fact.id,
          kind: fact.kind,
          summary: fact.summary,
          observedAt: fact.observedAt,
          expiresAt: fact.expiresAt,
          sourceId: source.id,
          sourceName: source.name,
        };
      }),
      actions: BUILTIN_ACTIONS.map((action) => {
        const copy = actionCopy[action.id] ?? {
          description: "已登记的 Lumi 动作。",
          component: "动作执行器",
          origin: "lumi" as const,
        };
        return {
          id: action.id,
          label: action.label,
          kind: action.kind,
          description: copy.description,
          origin: copy.origin,
          component: copy.component,
          requiresAuthorization: action.requiresAuthorization,
          available: action.id === "bubble.say" || (action.id === "window.observe" && !!observations.available("preview")),
        };
      }),
      chatContext,
      window: {
        available: availableAuthorizations,
        proactiveReady: projection.proactiveInspection.ready,
        standing: standingAuthorizations,
        once: onceAuthorizations,
        consumed: consumedAuthorizations,
        captureReady: projection.captureReady,
        screenPermission,
      },
      mcp: {
        official: { name: "本机窗口观察网关", status: "ready" },
        thirdParty: servers.length > 0,
        customConfig: true,
        servers,
      },
    };
  };

  const lifecycleStatus = (modelStatus: ModelStatus): LifecycleStatus => {
    const base = lifecycle.status(settings.all().lifecycleObservers, {
      actorId: currentRole()?.id ?? "",
    });
    const role = currentRole();
    const persona = role?.personaId ? characterProfiles.getPersona(role.personaId) : undefined;
    const identity = role ? characterProfiles.identityForRole(role.id) : undefined;
    const authorizationCount = role
      ? authorizations.list(role.id).filter((item) => item.status === "available").length
      : 0;
    const modelCap = (key: "text" | "structured" | "vision"): string => {
      const statusWord = modelStatus.capabilities[key].status;
      return statusWord === "verified" ? "已验证" : statusWord === "failed" ? "未通过" : "未检查";
    };
    const observers: LifecycleObserverView[] = base.observers.map((observer) => {
      switch (observer.stage) {
        case "observe":
          return {
            ...observer,
            source: `系统事实 ${systemFacts.snapshot().length} 条 + 可用授权 ${authorizationCount} 份`,
            input: "有效事实、授权目标与有效期",
          };
        case "model":
          return {
            ...observer,
            source: modelStatus.config?.model
              ? `${modelStatus.config.model} · ${modelStatus.config.baseUrl}`
              : "尚未配置用户模型",
            input: `文本 ${modelCap("text")} · 结构化 ${modelCap("structured")} · 视觉 ${modelCap("vision")}`,
          };
        case "decide":
          return {
            ...observer,
            source: persona
              ? `${persona.name} · ${personaType(persona.profile)}`
              : "未绑定性格",
            input: `${identity ? `身份 ${identity.name} · ` : ""}模型方案、规则版本与硬条件`,
          };
        case "act":
          return {
            ...observer,
            source: "Lumi 表现协调器 · Agent 必达提示优先",
            input: `已登记动作 ${BUILTIN_ACTIONS.length} 个 · 可用授权 ${authorizationCount} 份`,
          };
      }
      return observer;
    });
    return { ...base, observers };
  };

  /** 安装成功后，如果换的正是当前角色，直接把内存里的资源换掉，避免画面停在旧包。 */
  const refreshInstalledCharacter = async (installed: ImportedCharacter): Promise<void> => {
    if (installed.view.id.startsWith("hot_")) await verifyAssetAliases();
    await roles.refresh(installed);
    panel?.invalidateCharacters();
    void panel?.pushStatus();
  };

  const characterUpdates = new CharacterUpdateService({
    settings: () => settings.all(),
    appVersion: APP_VERSION,
    cacheDir: path.join(userData, "character-updates"),
    installed: listCharacters,
    install: (bytes, expectedPackId, targetId) =>
      importPack(bytes, charactersRoot, { expectedPackId, targetId, source: "remote" }),
    fetchImpl: netFetch,
    // 签名公钥：设置为 PET_UPDATE_KEYS（PEM，换行用 \\n 或 JSON 数组）后强制验签；
    // 未配置时仍只强制 sha256——发布侧签名流水线就绪后在这里注入。
    trustedKeys: updateTrustedKeys(),
    notify: (title, body) => {
      if (Notification.isSupported()) new Notification({ title, body }).show();
      panel?.toast(`${title}：${body}`);
    },
    onApplied: refreshInstalledCharacter,
    onChange: () => void panel?.pushStatus(),
  });

  // Agent 接入：装配适配器与宿主能力；连接方式、状态与动作由各适配器自己的插件实现。
  const dshBridge = new DshBridgeClient();
  const agentPluginStore = new AgentPluginStore(
    path.join(userData, "agent-plugins", "installed.json"),
  );
  const dshPluginService = new DshPluginService({ fetchImpl: netFetch });
  const openVettaPluginService = new PluginVettaService({ fetchImpl: netFetch });
  void removeLegacyPluginDownloads(userData).catch(() => {});
  const agents = createAgentHost({
    host,
    settings: () => settings.all(),
    onChange: () => void panel?.pushStatus(),
    // 会话表是唯一真相：投影给感知层，避免两套 Agent 模型分叉。
    onSessions: (facts) => perception?.setAgents(facts),
    isPluginInstalled: (id) => agentPluginStore.isInstalled(id),
    dshBridge,
    dshPluginService,
    openDsh: async () => {
      await shell.openExternal("dsh://open");
    },
    openVetta: {
      appVersion: APP_VERSION,
      pluginService: openVettaPluginService,
      copyText: (text) => clipboard.writeText(text),
    },
  });
  agentChatContextProvider = () => buildAgentChatContext(agents.status());
  const syncDshBridge = (): void => {
    const current = agents.status();
    if (current.enabled && current.linkedAdapterId === "deepseek-harness") dshBridge.start();
    else dshBridge.stop();
  };
  const applyAgentSettings = async (): Promise<void> => {
    await agents.applySettings();
    syncDshBridge();
    invalidateAgentPlugins();
  };
  const agentPluginLifecycle = new AgentPluginLifecycle({
    definitions: () => agents.pluginDefinitions(),
    store: agentPluginStore,
    linkedId: () => settings.all().agents?.linkedAdapterId,
    enabled: () => settings.all().agents?.enabled === true,
    setLink: (id) => settings.setAgentLink(id),
    apply: applyAgentSettings,
  });

  /**
   * Agent 状态 + 接入插件列表。
   *
   * 面板只消费 `plugins`；每个插件的元数据、状态与动作都由各自适配器持有。
   * 统一在一个异步入口组装，避免初始读取与推流拿到不同字段。
   */
  /**
   * Agent 状态与插件目录。
   *
   * 插件 inspect 会读磁盘（DSH profile / 插件事务恢复），状态推送又可能在一次交互里
   * 连续触发多次，所以短 TTL（500ms）复用最近一次结果；切换链接/插件动作会显式作废。
   */
  let agentPluginsCache:
    | { at: number; generation: number; pending: Promise<AgentStatus["plugins"]> }
    | undefined;
  let agentPluginsLatest:
    | { plugins: AgentStatus["plugins"]; observedAt: number }
    | undefined;
  let agentPluginsGeneration = 0;
  const invalidateAgentPlugins = (): void => {
    agentPluginsGeneration += 1;
    agentPluginsCache = undefined;
  };
  const mergeAgentPlugins = (
    state: AgentStatus,
    plugins: AgentStatus["plugins"],
  ): AgentStatus => ({
    ...state,
    plugins: plugins.map((plugin) => ({
      ...plugin,
      sessions: state.sessions
        .filter((session) => session.adapterId === plugin.id)
        .sort(
          (left, right) =>
            Number(right.active) - Number(left.active) || right.updatedAt - left.updatedAt,
        ),
    })),
  });
  /**
   * 取一次有效插件观察。显式刷新始终重新 inspect；普通状态推送在 500ms 内复用。
   * 观察进行期间若发生连接/安装变更，丢弃旧结果并重新读取，不把延迟完成当作当前事实。
   */
  const observeAgentPlugins = async (
    fresh: boolean,
  ): Promise<{ plugins: AgentStatus["plugins"]; observedAt: number } | undefined> => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const now = Date.now();
      if (fresh || !agentPluginsCache || now - agentPluginsCache.at >= 500) {
        agentPluginsCache = {
          at: now,
          generation: agentPluginsGeneration,
          pending: buildAgentPlugins({
            agents: agents.status(),
            definitions: agents.pluginDefinitions(),
            isPluginInstalled: (id) => agentPluginLifecycle.isInstalled(id),
          }),
        };
      }
      const cache = agentPluginsCache;
      let plugins: AgentStatus["plugins"];
      try {
        plugins = await cache.pending;
      } catch (error) {
        if (cache === agentPluginsCache) agentPluginsCache = undefined;
        throw error;
      }
      if (cache !== agentPluginsCache || cache.generation !== agentPluginsGeneration) {
        continue;
      }
      const observation = { plugins, observedAt: Date.now() };
      agentPluginsLatest = observation;
      return observation;
    }
    return fresh ? undefined : agentPluginsLatest;
  };
  const agentStateWithPlugins = async (fresh = false): Promise<AgentStatus> => {
    const observed = await observeAgentPlugins(fresh);
    const latest = agents.status();
    return observed ? mergeAgentPlugins(latest, observed.plugins) : latest;
  };
  const chatContextProjection = (
    modelStatus: ModelStatus,
    agentState: AgentStatus,
    suppliedFacts = systemFacts.snapshot(),
    counts?: { historyCount: number; memoryAvailableCount: number },
    windowNameMap?: ReadonlyMap<string, string>,
  ): {
    input: ChatContextOverviewInput;
    overview: ChatContextOverview;
    vision: ChatVisionInspection;
    chatInspection: ObservationAvailability;
    proactiveInspection: ObservationAvailability;
    screenPermission: CapabilityOverview["window"]["screenPermission"];
    captureReady: boolean;
  } => {
    const active = roles.current();
    const actor = currentActor(false);
    const view = host.getView();
    const chatInspection = observations.inspect("chat");
    const proactiveInspection = observations.inspect("proactive");
    const screenPermission = screenPermissionView();
    const captureReady =
      screenPermission === "granted" || screenPermission === "not-required";
    const proactive = companion.status();
    const targetScope = (
      authorization: ObservationAvailability["authorization"],
    ): "window" | "screen" | undefined => {
      if (!authorization) return undefined;
      return authorization.scope ??
        (isScreenTarget(authorization.target) ? "screen" : "window");
    };
    const targetNames = (
      inspection: ObservationAvailability,
    ): string[] | undefined => {
      const authorization = inspection.authorization;
      if (!authorization || isScreenTarget(authorization.target)) return undefined;
      const name = windowNameMap?.get(authorization.target);
      return name ? [name] : undefined;
    };
    const chatTargetNames = targetNames(chatInspection);
    const proactiveTargetNames = targetNames(proactiveInspection);
    const role: ChatContextOverviewInput["role"] = active
      ? {
          ...(view?.name ? { characterName: view.name, packageName: view.name } : {}),
          ...(active.persona ? { personaName: active.persona.name } : {}),
          ...(active.persona
            ? { personaType: personaType(active.persona.profile) }
            : {}),
          ...(active.identity?.name ? { identityName: active.identity.name } : {}),
          ...(active.identity?.title ? { identityTitle: active.identity.title } : {}),
          ...(active.identity?.description
            ? { identityDescription: active.identity.description }
            : {}),
          ...(active.identity?.style ? { identityStyle: active.identity.style } : {}),
          ...(roles.isChanging() ? { changing: true } : {}),
          actorReady: Boolean(actor),
        }
      : undefined;
    const input: ChatContextOverviewInput = {
      capturedAt: Date.now(),
      ...(role ? { role } : {}),
      model: modelStatus,
      facts: suppliedFacts,
      agents: {
        status: agentState,
        configuredAdapterId: settings.all().agents?.linkedAdapterId ?? null,
      },
      historyCount:
        counts?.historyCount ??
        (actor ? chat.nextHistoryCount(actor) : 0),
      memoryAvailableCount:
        counts?.memoryAvailableCount ??
        (actor ? chat.memoryAvailable(actor) : 0),
      screenPermission,
      vision: {
        inspection: chatInspection,
        ...(chatTargetNames ? { targetNames: chatTargetNames } : {}),
        ...(targetScope(chatInspection.authorization)
          ? { targetScope: targetScope(chatInspection.authorization) }
          : {}),
        captureReady,
        screenPermission,
      },
      proactive: {
        enabled: proactive.enabled,
        paused: proactive.paused,
        ...(proactive.intervalMin !== undefined
          ? { intervalMin: proactive.intervalMin }
          : {}),
        showPet: settings.all().showPet,
        locked,
        suspended,
        inspection: proactiveInspection,
        ...(proactiveTargetNames ? { targetNames: proactiveTargetNames } : {}),
        ...(targetScope(proactiveInspection.authorization)
          ? { targetScope: targetScope(proactiveInspection.authorization) }
          : {}),
        captureReady,
        screenPermission,
      },
    };
    return {
      input,
      overview: buildChatContextOverview(input),
      vision: inspectChatVision(input),
      chatInspection,
      proactiveInspection,
      screenPermission,
      captureReady,
    };
  };
  const agentWorkState = async (
    fresh = false,
  ): Promise<{ state: AgentStatus; observedAt: number }> => {
    const observed = await observeAgentPlugins(fresh);
    if (!observed) throw new Error("未能读取 Agent 接入状态，请稍后重试");
    return {
      state: mergeAgentPlugins(agents.status(), observed.plugins),
      observedAt: observed.observedAt,
    };
  };

  // 应用本体自动更新：GitHub Releases（Bsheepcoder/lingwu）。
  // Windows 走 electron-updater 自动下载并重启安装；macOS 未签名（Squirrel 不能安装），
  // 改为从 Release 直接下载当前架构的 dmg 到“下载”，下载完点标题栏即可打开安装包。
  const appUpdate = new AppUpdateService({
    updater: autoUpdater as unknown as UpdaterLike,
    currentVersion: APP_VERSION,
    releaseUrl: "https://github.com/Bsheepcoder/lingwu/releases/latest",
    canRun: app.isPackaged,
    canInstall: process.platform !== "darwin",
    autoCheckEnabled: () => settings.all().appAutoUpdate !== false,
    onChange: () => void panel?.pushStatus(),
    notify: (title, body) => {
      if (Notification.isSupported()) new Notification({ title, body }).show();
      panel?.toast(`${title}：${body}`);
    },
    onBeforeInstall: async () => {
      await settings.flush();
    },
    directDownloader: (version, onProgress) =>
      downloadDirectUpdate({
        repo: "Bsheepcoder/lingwu",
        version,
        platform: process.platform,
        arch: process.arch,
        dir: app.getPath("downloads"),
        fetchImpl: net.fetch as unknown as typeof fetch,
        onProgress,
      }),
    openDownloaded: async (file) => {
      const err = await shell.openPath(file);
      if (err) throw new Error(err);
    },
    onDirectDownloaded: (file) => {
      const name = path.basename(file);
      panel?.toast(`已下载 ${name}，点击「打开安装包」继续`, "ok");
    },
  });

  const sync = new GitHubSyncService({
    clientId: process.env.HOMEPORT_GITHUB_CLIENT_ID ?? "",
    fetchImpl: netFetch,
    stateFile: path.join(userData, "sync-state.json"),
    tokenFile: path.join(userData, "sync-token.bin"),
    charactersRoot,
    getSettings: () => settings.all(),
    applySettings: (patch) => {
      if (patch.appearance) settings.setAppearance(patch.appearance);
      if (patch.theme && isThemePref(patch.theme)) settings.setTheme(patch.theme);
      if (patch.skin && isSkinPref(patch.skin)) settings.setSkin(patch.skin);
      if (patch.pattern && isPatternPref(patch.pattern)) settings.setPattern(patch.pattern);
      if (typeof patch.scale === "number") {
        restorePos = undefined;
        settings.setScale(patch.scale);
      }
      if (typeof patch.autostart === "boolean") applyAutostart(patch.autostart);
      if (typeof patch.showPet === "boolean") setPetVisible(patch.showPet);
      pet?.send({ type: "set-theme", theme: settings.all().theme });
      pet?.send({ type: "set-appearance", appearance: settings.all().appearance });
      pet?.send({ type: "set-scale", maxEdge: settings.edge() });
      void panel?.pushStatus();
    },
    applyCharacterId: async (id) => {
      if (roles.current()?.installationId === id) return true;
      if (!(await loadById(id))) return false;
      panel?.toast("同步到其他角色包，请在角色库选择要使用的数字人");
      return true;
    },
    setSyncConfig: (config) => settings.setSync(config),
    listInstalled: () => listInstalled(charactersRoot),
    importPack: (bytes, opts) => importPack(bytes, charactersRoot, opts),
    buildExport: async (id) => {
      const character = await loadById(id);
      if (!character) throw new Error("找不到要导出的角色");
      return buildExportPack(character);
    },
    onChange: () => void panel?.pushStatus(),
    onRequestEvent: (event) => {
      if (event.kind === "retry") diagnostics.warn("github-sync-request-retry", { ...event });
      else diagnostics.error("github-sync-request-failed", undefined, { ...event });
    },
    onPersistenceError: (event) => {
      diagnostics.record(event.recovered ? "warn" : "error", "github-sync-persistence", {
        data: {
          ...event,
          file: path.basename(event.file),
          ...(event.evidencePath ? { evidencePath: path.basename(event.evidencePath) } : {}),
        },
        error: event.error,
      });
    },
    onFailure: (error, failure, snapshot) => {
      void (async () => {
        let snapshotFile: string | undefined;
        if (snapshot) {
          try {
            snapshotFile = await diagnostics.captureSnapshot("github-sync", failure.file, snapshot);
          } catch {
            snapshotFile = undefined;
          }
        }
        diagnostics.error("github-sync-failed", error, {
          ...failure,
          ...(snapshotFile ? { snapshotFile: path.basename(snapshotFile) } : {}),
        });
      })();
    },
  });

  /** 按 URL 导入：先下载，再走同一套校验/落盘。 */
  const importFromUrl = async (url: string): Promise<ImportResult> => {
    const activate = roles.beginImport();
    try {
      const bytes = await fetchBytes(url, netFetch);
      const character = await importPack(bytes, charactersRoot);
      await activate(character);
      panel?.invalidateCharacters();
      await characterUpdates.invalidatePending(character.meta.packId ?? character.view.id);
      await panel?.pushStatus();
      const version = character.meta.version ? ` ${character.meta.version}` : "";
      return {
        ok: true,
        code: character.updated ? "UPDATED" : "IMPORTED",
        message: `${character.updated ? "已更新" : "已导入"}：${character.view.name}${version}（${character.view.actions.length} 个动作）`,
        meta: character.meta,
        warnings: character.warnings,
        updated: character.updated,
        previousVersion: character.previousVersion,
      };
    } catch (e) {
      return toImportResult(e);
    }
  };

  /**
   * 更新包可能带来同名角色的新动作。内置角色不在 userData 里，不能被覆盖，
   * 更新服务会把它落成 `hot_<name>`；这里只在当前用的是内置/热更角色时
   * 自动切到新资源。用户自己导入的 `char_*` 不抢，避免更新把用户角色换掉。
   *
   * 清单随 state.json 持久化，所以主进程更新导致的重启也不会漏掉这一步。
   */
  const reloadCurrentCharacter = async (): Promise<boolean> => {
    const expected = roles.current();
    const current = host.getView();
    if (!current) return false;

    const changed = updates.updatedCharacters();
    if (changed.length === 0) return false;

    let next: ImportedCharacter | undefined;
    if (current.id.startsWith("builtin_")) {
      // 内置 id 是 `builtin_<目录名>`，热更 id 是 `hot_<目录名>`；
      // 用目录名对齐，避免显示名与目录名不一致时切错角色。
      const hotId = `hot_${current.id.slice("builtin_".length)}`;
      if (changed.includes(hotId)) next = await loadInstalledAt(charactersRoot, hotId);
    } else if (current.id.startsWith("hot_") && changed.includes(current.id)) {
      next = await loadById(current.id);
    }
    if (!next) return false;

    return roles.refresh(next, expected);
  };

  /** 回退后角色目录可能随之变化，重新从磁盘加载并同步当前角色偏好。 */
  const reloadCharacterAfterRollback = async (): Promise<boolean> => {
    const expected = roles.current();
    const currentId = host.getView()?.id ?? settings.all().characterId;
    let next = currentId ? await loadById(currentId) : undefined;
    if (!next && currentId?.startsWith("hot_")) {
      next = await loadById(`builtin_${currentId.slice("hot_".length)}`);
    }
    if (!next) return false;
    if (!await roles.refresh(next, expected)) return false;
    void panel?.pushStatus();
    return true;
  };

  const refreshAfterSync = async (): Promise<void> => {
    await characterUpdates.invalidatePending();
    const expected = roles.current();
    if (expected) {
      const next = await loadById(expected.installationId);
      if (next) await roles.refresh(next, expected);
    }
    panel?.invalidateCharacters();
    await panel?.pushStatus();
  };

  const status = async (): Promise<DebugStatus> => {
    if (!panel) throw new Error("面板未就绪");
    return panel.build();
  };
  const panelProjection = async (characters: CharacterSummary[]): Promise<Partial<DebugStatus>> => {
    const [agentState, modelStatus] = await Promise.all([agentStateWithPlugins(), model.getStatus(), feed.ready()]);
    const windowNameMap = await windowNamesForInspections([
      observations.inspect("chat"),
      observations.inspect("proactive"),
    ]);
    return {
      roleStamp: roles.current()?.stamp,
      modelTarget: model.targetFingerprint(),
      personaStudio: personaStudioStatus(),
      model: modelStatus,
      capabilities: capabilityOverview(modelStatus, agentState, windowNameMap),
      identity: identityView(),
      identityProfiles: identityProfileViews(),
      proactive: companion.status(),
      roleInstances: roleInstanceList(characters),
      lifecycle: lifecycleStatus(modelStatus),
      feed: feedStatus(modelStatus),
      perception: perception?.snapshot(),
      agents: agentState,
      appUpdate: appUpdate.status(),
      settingsSaveError: settingsWriteError(),
    };
  };

  /**
   * 桌宠页重新加载之后，这三样必须重新灌一遍。
   * 成功路径与回滚路径共用它——分开写一定会有一边漏参数。
   *
   * 角色不在这里重发：桌宠页 boot() 已经通过 `pet:character` 拉过当前角色。
   * 重发 set-character 会把刚恢复的画面重置回 idle，所以这里只补
   * 比例、位置和当前状态。
   */
  const reapplyPetState = (p: PetWindow): void => {
    p.send({ type: "set-scale", maxEdge: settings.edge() });
    p.send({ type: "set-theme", theme: settings.all().theme });
    p.send({ type: "set-appearance", appearance: settings.all().appearance });
    const saved = settings.all().position;
    restorePos = saved;
    if (saved) p.moveTo(saved);
    const s = host.status();
    p.send({
      type: "set-state",
      state: s.state,
      group: s.group,
      actionFile: s.actionFile,
      actionId: s.actionId,
    });
    p.send({ type: "set-bubble", bubble: s.bubble });
  };

  /** 载入一份渲染层到两个窗口，并等哨兵报告“页面真的跑起来了”。 */
  const loadRenderer = async (root: string): Promise<boolean> => {
    await panel?.reload(path.join(root, "debug", "index.html"));

    const panelOk = panel ? await panel.waitBooted("window.__PANEL_BOOTED__ === true") : true;
    if (!panelOk) return false;

    if (pet) {
      await pet.load(path.join(root, "pet", "index.html"));
      const petOk = await pet.waitBooted("window.__PET_BOOTED__ === true");
      if (!petOk) return false;
      reapplyPetState(pet);
    }
    return true;
  };

  /**
   * 应用更新。这是“不关程序”的实现点：
   *  - 只换渲染层 → 两个窗口 loadFile 一次，进程不动；
   *  - 动了主进程 → 打包态只能换安装包，开发态 relaunch；
   *  - 新渲染层没通过启动检查 → 回滚，并如实报失败。
   */
  const applyUpdateFlow = (): Promise<ApplyResult> =>
    updates.runFlow(async () => {
      const r = await updates.apply();
      if (!r.ok) {
        await panel?.pushStatus();
        return r;
      }

      if (r.phase === "needs-restart") {
        await settings.flush();
        app.relaunch();
        app.exit(0);
        return { ...r, restarted: true, message: `${r.message}，正在重启` };
      }

      const root = await updates.rendererRoot(path.join(appRoot, "src", "renderer"));
      const healthy = await loadRenderer(root);

      if (!healthy) {
        const back = await updates.rollbackWithResult("新渲染层未通过启动检查");
        if (back.ok && back.restoredMain) {
          await settings.flush();
          app.relaunch();
          app.exit(0);
          return {
            ok: false,
            phase: "error",
            message: `更新未通过启动检查，已还原主程序到 ${back.version}，正在重启`,
            restarted: true,
          };
        }
        if (back.ok) await reloadCharacterAfterRollback();
        await loadRenderer(back.rendererRoot ?? path.join(appRoot, "src", "renderer"));
        panel?.invalidateCharacters();
        await panel?.pushStatus();
        if (!back.ok) {
          diagnostics.error("update-boot-rollback-failed", new Error(back.message));
        }
        return {
          ok: false,
          phase: "error",
          message: back.ok
            ? `更新未通过启动检查，已回滚到 ${back.version}`
            : `更新未通过启动检查，且回滚失败：${back.message}`,
          restarted: false,
        };
      }

      // 新渲染层已经真的启动：清除 pendingVerify，之后重启不再回滚。
      await updates.confirm();
      await reloadCurrentCharacter();

      // 角色可能被换过，清单缓存必须作废
      panel?.invalidateCharacters();
      panel?.toast(r.message, "ok");
      await panel?.pushStatus();
      return { ...r, restarted: false };
    });

  app.whenReady().then(async () => {
    diagnostics.info("app-ready");
    handleMediaProtocol();
    installAppMenu();
    // 渲染层不需要任何 Web 权限：默认全拒绝，新增能力必须走白名单。
    installPermissionPolicy(session.defaultSession);

    await settings.load();
    await characterProfiles.load();
    await mcpConfig.load();
    await authorizations.load();
    await agentPluginLifecycle.init();
    await updates.init();
    await updates.check();

    pet = new PetWindow(path.join(preloadDir, "pet.js"), appIcon);
    // 先按上次设置决定是否显示，再 load；否则隐藏状态会先闪一下。
    pet.setVisible(settings.all().showPet);

    /**
     * 感知服务：只读，不改状态。
     *
     * `PET_PERCEPTION=0` 时整体不启动，面板卡片自动隐藏、桌宠页继续走旧逻辑。
     */
    if (process.env.PET_PERCEPTION !== "0") {
      perception = new PerceptionService({
        screens: {
          getDisplayMatching: (rect) => screen.getDisplayMatching(rect),
          getAllDisplays: () => screen.getAllDisplays(),
          getPrimaryDisplay: () => screen.getPrimaryDisplay(),
        },
        getBounds: () => pet?.getBoundsRect() ?? { x: 0, y: 0, width: 0, height: 0 },
        getBody: () => pet?.getVideoHitbox(),
        isDragging: () => pet?.isDragging() ?? false,
        onChange: (snapshot) => {
          pet?.send({ type: "set-placement", placement: placementOf(snapshot) });
          void panel?.pushStatus();
        },
      });
      // 屏幕增删、缩放变化：立刻重算，跳过节流。
      const onAdded = (): void => void perception?.refreshDisplays();
      const onRemoved = (): void => {
        const saved = settings.all().position;
        if (saved) pet?.moveTo(saved);
        perception?.refreshDisplays();
      };
      const onMetrics = (): void => {
        const saved = settings.all().position;
        if (saved) pet?.moveTo(saved);
        perception?.refreshDisplays();
      };
      screen.on("display-added", onAdded);
      screen.on("display-removed", onRemoved);
      screen.on("display-metrics-changed", onMetrics);
      perception.start(() => {
        screen.removeListener("display-added", onAdded);
        screen.removeListener("display-removed", onRemoved);
        screen.removeListener("display-metrics-changed", onMetrics);
      });
    }

    tray = new AppTray({
      iconDir,
      tooltip: "灵坞",
      onActivate: () => panel?.open("panel"),
      menu: trayMenu,
    });
    applyTray();

    // 渲染层根：热更新过就用 userData 里那份，否则用安装目录
    const rendererRoot = await updates.rendererRoot(path.join(appRoot, "src", "renderer"));

    panel = new DevPanel({
      preloadPath: path.join(preloadDir, "debug.js"),
      iconPath: appIcon,
      htmlPath: path.join(rendererRoot, "debug", "index.html"),
      charactersRoot,
      host,
      beginImport: () => roles.beginImport(),
      onCharacterUpdated: refreshInstalledCharacter,
      listCharacters,
      loadCharacter: loadById,
      characterUpdates: () => characterUpdates.status(),
      sync: () => sync.getStatus(),
      importUrl: importFromUrl,
      onFocus: () => void appUpdate.checkIfStale(),
      versionInfo: () => ({
        appVersion: APP_VERSION,
        effectiveVersion: updates.get().current,
        chatHttp: chatHttpStatus(),
      }),
      statusExtra: panelProjection,
    });

    await verifyAssetAliases().catch(error => diagnostics.error("character-alias-check-failed", error));
    const fallback = async () => (await loadInstalled(charactersRoot)) ?? (await loadBuiltinCharacter(builtinRoot));
    const current = await roles.restore(fallback).catch(async (error) => {
      diagnostics.error("character-restore-failed", error);
      const available = await fallback();
      if (available) host.setCharacter(available);
      return available;
    });
    if (!roles.current()) panel.toast("无法恢复当前数字人，已暂停对话与观察，请在角色库重新选择", "error");
    console.log(`[pack] 当前角色：${current ? `${current.view.name}（${current.view.id}）` : "无"}`);

    await pet.load(path.join(rendererRoot, "pet", "index.html"));
    // 首次位置落定后再推一次：算上启动恢复的那次 moveTo。
    perception?.refreshDisplays();

    // 新渲染层是否真的跑起来，决定 pendingVerify 是确认还是回滚。
    // 这一步以前只在“应用更新”时做，启动时不做，所以计划内重启会被误判成坏更新。
    const petOk = await pet.waitBooted("window.__PET_BOOTED__ === true");
    const panelOk = updates.needsVerification()
      ? await panel?.probe(path.join(rendererRoot, "debug", "index.html")) ?? true
      : true;
    if ((!petOk || !panelOk) && updates.needsVerification()) {
      const back = await updates.rollbackWithResult("新渲染层未通过启动检查");
      if (!back.ok) {
        diagnostics.error("update-boot-rollback-failed", new Error(back.message));
        panel?.toast("新版本未通过启动检查，回滚失败，请查看诊断记录", "error");
      }
      if (back.ok && back.restoredMain) {
        await settings.flush();
        app.relaunch();
        app.exit(0);
        return;
      }
      if (back.ok) await reloadCharacterAfterRollback();
      const fallback = back.rendererRoot ?? path.join(appRoot, "src", "renderer");
      await panel?.reload(path.join(fallback, "debug", "index.html"));
      await pet.load(path.join(fallback, "pet", "index.html"));
      panel?.invalidateCharacters();
      await panel?.pushStatus();
    } else if (petOk && panelOk && updates.needsVerification()) {
      await updates.confirm();
      await reloadCurrentCharacter();
    } else if (!petOk) {
      console.error("[update] 桌宠页未通过启动检查，但没有可回滚的更新");
      diagnostics.warn("renderer-boot-unverified", { target: "pet", hasRollback: false });
    } else if (!panelOk) {
      console.error("[update] 面板渲染层未通过启动检查，但没有可回滚的更新");
      diagnostics.warn("renderer-boot-unverified", { target: "panel", hasRollback: false });
    }

    // 比例、位置和当前状态先灌进去，再让首帧上屏
    reapplyPetState(pet);

    // 投递箱里有新东西就推面板：放进去自己出现，用户不用点刷新
    const stopWatch = updates.watch(() => {
      panel?.invalidateCharacters();
      void panel?.pushStatus();
    });
    app.on("will-quit", stopWatch);
    app.on("will-quit", () => tray?.destroy());
    app.on("will-quit", () => dshBridge.stop());
    app.on("will-quit", () => void agents.stop());
    app.on("will-quit", () => perception?.stop());
    app.on("will-quit", () => appUpdate.stop());
    app.on("will-quit", () => characterUpdates.stop());
    app.on("will-quit", () => {
      // 退出前再冲一次：任何残留的 debounce 设置与诊断队列都要落盘。
      void settings.flush();
      void diagnostics.flush();
    });

    host.start();
    await model.getStatus();
    await reconcileObservations(true);
    companion.configure();
    // 本地对话测试通道：只绑定回环地址，端口占用时记录诊断并继续启动。
    void chatHttp
      .start()
      .then((port) => {
        diagnostics.info("chat-http-ready", { port });
        void panel?.pushStatus();
      })
      .catch((error) => {
        diagnostics.warn(
          "chat-http-unavailable",
          {},
          error instanceof Error ? error.message : String(error),
        );
        void panel?.pushStatus();
      });
    // Agent 接入在窗口就绪后启动：探测不到适配器会静默降级，不影响桌宠。
    void agents.start().then(syncDshBridge);
    // 只在打包态且开启自动检查时才会真正排期（dev 态空转无害）。
    appUpdate.start();
    powerMonitor.on("resume", () => void appUpdate.checkIfStale());

    await sync.init();
    const startupSync = settings.all().sync;
    if (
      startupSync?.enabled &&
      (startupSync.syncSettings || startupSync.syncCharacters) &&
      sync.getStatus().connected
    ) {
      void sync
        .syncNow()
        .then(refreshAfterSync)
        .catch((e) => {
          console.error(`[sync] 启动同步后刷新角色失败：${String(e)}`);
          diagnostics.error("startup-sync-refresh-failed", e);
        });
    }
    if (settings.all().updateCheck) characterUpdates.start();

    // 真的没有角色才开面板引导导入（内置角色在，就不弹）。
    // `--panel` 是开发入口：不点托盘也能直接看到面板。
    if (!current || !roles.current() || !settings.all().showPet || process.argv.includes("--panel")) {
      panel.open("panel");
    }

    // 命令行指定的包（win/linux）与 Finder 双击（mac）走同一条导入路径
    const fromArgv = process.argv.find(
      (a) => !/^https?:\/\//i.test(a) && /\.(zip|petpkg)$/i.test(a),
    );
    await importPaths([...(fromArgv ? [fromArgv] : []), ...pendingOpen]);
    pendingOpen.length = 0;

    // CLI：--import-url <https://...>；适合脚本/CI 直接投递
    const urlIndex = process.argv.indexOf("--import-url");
    const urlArg = urlIndex >= 0 ? process.argv[urlIndex + 1] : undefined;
    if (urlArg && /^https:\/\//i.test(urlArg)) {
      const r = await importFromUrl(urlArg);
      panel.open("library");
      panel.toast(r.message, r.ok ? "ok" : "error");
    }

    app.on("activate", () => {
      // 桌宠窗口常驻意味着 getAllWindows() 非空；macOS 点 Dock 仍应重新打开面板。
      if (!panel?.isOpen()) panel?.open("panel");
    });

    // ── 冒烟模式：只用于 CI/本地验证，正常启动不会进这里 ──
    if (process.env.PET_SMOKE_OUT) {
      await runSmoke({ appRoot, host, pet, panel });
    }

    // ── UI 审计：逐视图测量尺寸/溢出/对比度，产出 report.json + 截图 ──
    if (process.env.PET_UI_AUDIT) {
      await runUiAudit({ appRoot, outDir: process.env.PET_UI_AUDIT, panel }).catch((e) => {
        console.error(`[ui-audit] 失败：${String(e)}`);
        app.exit(3);
      });
    }

    // ── 更新冒烟：真窗口 + 真包，证明热更与回滚都能用 ──
    if (process.env.PET_UPDATE_SMOKE) {
      await runUpdateSmoke({
        outDir: process.env.PET_UPDATE_SMOKE,
        updates,
        panel,
        apply: applyUpdateFlow,
      });
    }
  }).catch((error) => {
    diagnostics.error("startup-failed", error);
    showFatal("灵坞启动失败", error);
    app.exit(1);
  });

  // ── IPC：状态入口（面板 + 将来的适配器共用） ──────────────
  ipcMain.handle("state:apply", async (_e, state: unknown) => {
    host.apply(state, "panel");
    return status();
  });

  ipcMain.handle("debug:flood", async (_e, count: unknown) => {
    const n = typeof count === "number" ? Math.max(1, Math.min(200, count)) : 30;
    host.flood(n, UNIFIED_STATES as readonly UnifiedState[]);
    return status();
  });

  ipcMain.handle("debug:initiative", async (_e, text: unknown) => {
    return initiatives.fakeSay(typeof text === "string" ? text : undefined);
  });

  ipcMain.handle("debug:initiative:propose", async () => {
    return initiatives.fakePropose();
  });

  ipcMain.handle("debug:windows", () => windowCatalog.list());

  ipcMain.handle("observation:latest", async (): Promise<ObservationView | undefined> => {
    const stamp = roles.current()?.stamp;
    const observed = observations.latest();
    if (!observed || !stamp) return undefined;
    const names = await windowNames();
    if (observations.latest() !== observed || !roles.isCurrent(stamp)) return undefined;
    return observationView(observed, names);
  });

  ipcMain.handle("observation:capture", async (_event, expected: unknown): Promise<CaptureObservationResult> => {
    const stamp = roles.requireCurrent(expected);
    const actor = currentActor(false);
    if (!actor) return { ok: false, code: "no_character", message: "还没有角色" };
    const authorization = observations.available("preview");
    if (!authorization) {
      const disabled = settings.all().permissions?.screenObservation === false;
      return {
        ok: false,
        code: disabled ? "permission_disabled" : "no_authorization",
        message: disabled
          ? "屏幕观察权限已在「设置 → 权限」中关闭"
          : "屏幕观察尚未就绪，请确认当前角色、模型与系统屏幕录制权限",
      };
    }
    companion.cancel();
    const result = await observations.capture("preview", authorization);
    const names = result.ok ? await windowNames() : new Map<string, string>();
    if (!roles.isCurrent(stamp) || (result.ok && (!result.isCurrent() || result.observation.expiresAt <= Date.now()))) {
      return {
        ok: false,
        code: "cancelled",
        message: "角色已切换，本次观察结果已丢弃",
      };
    }
    if (!result.ok) {
      lifecycle.record(
        {
          stage: "observe",
          status: "failed",
          title: "手动观察未完成",
          detail: result.message ?? result.reason,
          target: authorization.target,
          reason: result.reason,
          actionId: "window.observe",
        },
        lifecycleActor(),
      );
      return {
        ok: false,
        code: result.reason,
        ...(result.message ? { message: result.message } : {}),
      };
    }
    observations.remember(result.observation, result.receipt);
    lifecycle.observe({
      target: result.observation.target,
      summary: result.observation.summary,
      observedAt: result.observation.observedAt,
      expiresAt: result.observation.expiresAt,
      ...(result.observation.image ? { bytes: result.observation.image.byteLength } : {}),
    }, actor.characterId);
    lifecycle.record(
      {
        stage: "observe",
        status: "success",
        title: "手动观察到窗口画面",
        detail: result.observation.summary,
        target: result.observation.target,
        actionId: "window.observe",
      },
      {
        id: actor.characterId,
        ...(actor.identity?.name ?? actor.name ? { name: actor.identity?.name ?? actor.name } : {}),
      },
    );
    void panel?.pushStatus();
    return { ok: true, observation: observationView(result.observation, names) };
  });

  ipcMain.handle("authorization:list", async (): Promise<AuthorizationView[]> => {
    const stamp = roles.requireCurrent(roles.current()?.stamp);
    const names = await windowNames();
    if (!roles.isCurrent(stamp)) return [];
    return authorizations.list(stamp.roleId).map((item) => authorizationView(item, names));
  });

  ipcMain.handle(
    "authorization:grant",
    async (
      _e,
      raw: unknown,
      options?: { scope?: unknown; usage?: unknown; expectedRoleStamp?: unknown; allowProactive?: unknown; modelTarget?: unknown },
    ): Promise<AuthorizationView> => {
      const target = typeof raw === "string" ? raw.trim() : "";
      if (!target) throw new Error("请选择要授权的窗口或屏幕");
      const stamp = roles.requireCurrent(options?.expectedRoleStamp);
      if (!observationReady) throw new Error("观察授权尚未就绪，请稍后重试");
      const modelTarget = model.targetFingerprint();
      if (modelTarget !== options?.modelTarget) throw new Error("模型配置已变化，请刷新后重新授权");
      companion.invalidateObservation();
      const requestValid = observations.requestIsCurrent();
      const valid = () => requestValid() && modelTarget === model.targetFingerprint();
      const scope: AuthorizationScope = options?.scope === "screen" ? "screen" : "window";
      // 整屏目标不依赖窗口列表；窗口目标必须先确认窗口还在。
      if (scope === "screen") {
        if (!isScreenTarget(target)) {
          throw new Error("整屏授权只能指向 screen:primary 或 screen:all");
        }
      } else {
        if (isScreenTarget(target)) throw new Error("请选择窗口目标");
        if (!await windowCatalog.isValid(target)) throw new Error("目标窗口不可见，请刷新窗口列表");
      }
      const usage: AuthorizationUsage = options?.usage === "once" ? "once" : "standing";
      const authorization = await authorizations.issue({
        characterId: stamp.roleId,
        isCurrent: valid,
        actionId: "window.observe",
        target,
        usage,
        scope,
        modelTarget,
        allowProactive: !!modelTarget && options?.allowProactive === true,
      });
      if (!valid()) {
        await authorizations.revoke(authorization.id);
        throw new Error("角色或模型已切换，请重新授权");
      }
      const names = await windowNames();
      roles.requireCurrent(stamp);
      if (!valid()) throw new Error("授权上下文已变更，请重新选择");
      const view = authorizationView(authorization, names);
      lifecycle.record(
        {
          stage: "observe",
          status: "success",
          title: usage === "standing" ? "开启持续观察授权" : "签发一次性观察机会",
          detail:
            usage === "standing"
              ? `允许角色${scope === "screen" ? "截取整屏" : "查看窗口"}，撤销前可持续观察`
              : `允许观察${scope === "screen" ? "整屏" : `「${view.targetName ?? target}」`}一次`,
          target,
          ...(view.targetName ? { targetName: view.targetName } : {}),
          actionId: "window.observe",
        },
        lifecycleActor(),
      );
      // 授权变化后及时刷新能力页的来源/动作统计与概览。
      await panel?.pushStatus();
      return view;
    },
  );

  ipcMain.handle("authorization:revoke", async (_e, raw: unknown): Promise<AuthorizationView | undefined> => {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id) return undefined;
    const stamp = roles.requireCurrent(roles.current()?.stamp);
    const current = authorizations.get(id);
    if (!current || current.characterId !== stamp.roleId) throw new Error("授权不属于当前角色");
    companion.invalidateObservation();
    const revoked = await authorizations.revoke(id);
    if (!revoked) return undefined;
    const names = await windowNames();
    if (!roles.isCurrent(stamp)) return undefined;
    const view = authorizationView(revoked, names);
    lifecycle.record(
      {
        stage: "observe",
        status: "skipped",
        title: "撤销窗口授权",
        detail: `「${view.targetName ?? revoked.target}」不会再被观察`,
        target: revoked.target,
        ...(view.targetName ? { targetName: view.targetName } : {}),
        actionId: "window.observe",
      },
      lifecycleActor(),
    );
    await panel?.pushStatus();
    return view;
  });

  // ── IPC：投喂（小记事本 / 藏宝箱） ──────────────────────
  const feedRoleChanged = "当前数字人已切换，请重新操作";
  ipcMain.handle("feed:add", async (_e, input: unknown, expected: unknown): Promise<FeedAddResult> => {
    try {
      const stamp = roles.requireCurrent(expected);
      const result = await feed.add(stamp.roleId, input, () => roles.isCurrent(stamp));
      await panel?.pushStatus();
      roles.requireCurrent(stamp);
      return result;
    } catch (error) {
      return {
        ok: false,
        message: redactText(error instanceof Error ? error.message : String(error)),
      };
    }
  });

  ipcMain.handle("feed:pick-files", async (_e, expected: unknown): Promise<FeedPickResult> => {
    try {
      const stamp = roles.requireCurrent(expected);
      const picked = await dialog.showOpenDialog({
        title: "投喂文件",
        buttonLabel: "投喂",
        properties: ["openFile", "multiSelections"],
      });
      if (picked.canceled || picked.filePaths.length === 0) {
        return { ok: true, cancelled: true, added: [], failed: [] };
      }
      roles.requireCurrent(stamp);
      const added: FeedItemView[] = [];
      const failed: { name: string; message: string }[] = [];
      let roleChanged = false;
      for (const filePath of picked.filePaths) {
        if (!roles.isCurrent(stamp)) {
          roleChanged = true;
          break;
        }
        const name = path.basename(filePath);
        try {
          const info = await stat(filePath);
          if (!roles.isCurrent(stamp)) {
            roleChanged = true;
            break;
          }
          if (!info.isFile()) {
            failed.push({ name, message: "只能投喂文件" });
            continue;
          }
          const guessed = guessFeedMime(name);
          const isImage = Boolean(
            guessed && (FEED_IMAGE_MIME_TYPES as readonly string[]).includes(guessed),
          );
          const limit = isImage ? FEED_MAX_IMAGE_BYTES : FEED_MAX_FILE_BYTES;
          if (info.size > limit) {
            failed.push({
              name,
              message: `文件太大，最多 ${Math.round(limit / (1024 * 1024))} MB`,
            });
            continue;
          }
          const bytes = await readFile(filePath);
          if (!roles.isCurrent(stamp)) {
            roleChanged = true;
            break;
          }
          const result = await feed.add(stamp.roleId, {
            kind: isImage ? "image" : "file",
            name,
            ...(guessed ? { mime: guessed } : {}),
            dataBase64: bytes.toString("base64"),
          }, () => roles.isCurrent(stamp));
          if (result.ok && result.item) added.push(result.item);
          else failed.push({ name, message: result.message });
        } catch {
          failed.push({ name, message: "读取文件失败" });
        }
      }
      await panel?.pushStatus();
      if (roleChanged || !roles.isCurrent(stamp)) return { ok: false, added: [], failed: [], message: feedRoleChanged };
      if (added.length === 0 && failed.length > 0) {
        return { ok: false, added, failed, message: "没有成功投喂的文件" };
      }
      return { ok: true, added, failed };
    } catch (error) {
      return {
        ok: false,
        added: [],
        failed: [],
        message: redactText(error instanceof Error ? error.message : String(error)),
      };
    }
  });

  ipcMain.handle("feed:detail", async (_e, rawId: unknown, expected: unknown) => {
    if (typeof rawId !== "string" || !rawId) return undefined;
    try {
      const stamp = roles.requireCurrent(expected);
      const detail = await feed.detail(stamp.roleId, rawId);
      roles.requireCurrent(stamp);
      return detail;
    } catch {
      return undefined;
    }
  });

  ipcMain.handle("feed:remove", async (_e, rawId: unknown, expected: unknown): Promise<DebugStatus> => {
    if (typeof rawId === "string" && rawId) {
      try {
        const stamp = roles.requireCurrent(expected);
        const removed = await feed.remove(stamp.roleId, rawId, () => roles.isCurrent(stamp));
        if (!removed) throw new Error("找不到这条收藏记录");
        invalidateChatMemories(stamp.roleId);
      } catch (error) {
        const message = redactText(error instanceof Error ? error.message : String(error));
        diagnostics.warn("feed-remove-failed", {}, message);
        throw new Error(message);
      }
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("feed:memory-purpose", async (_event, id: unknown, purpose: unknown, expected: unknown, target: unknown): Promise<DebugStatus> => {
    if (typeof id !== "string" || !id || (purpose !== "collection" && purpose !== "chat")) {
      throw new Error("收藏用途无效");
    }
    const stamp = roles.requireCurrent(expected);
    const modelTarget = model.targetFingerprint();
    if (purpose === "chat" && (!modelTarget || target !== modelTarget)) {
      throw new Error("请确认当前模型后，再允许引用这条收藏");
    }
    const valid = () => roles.isCurrent(stamp) && (purpose === "collection" || model.targetFingerprint() === modelTarget);
    const saved = await feed.setMemoryPurpose(stamp.roleId, id, purpose, valid, modelTarget);
    if (!saved) throw new Error(valid() ? "找不到这条收藏记录" : "角色或模型已切换，请重试");
    invalidateChatMemories(stamp.roleId);
    await panel?.pushStatus();
    return status();
  });

  async function readClipboardForFeed(expected: unknown): Promise<FeedReadClipboardResult> {
    try {
      roles.requireCurrent(expected);
      // Electron 45 的 clipboard 改为异步 ClipboardItem API：优先取图片 Blob，再取文字。
      const items = await clipboard.read();
      roles.requireCurrent(expected);
      for (const item of items) {
        const imageType = item.types.find((type) => type.startsWith("image/"));
        if (!imageType) continue;
        const payload = await item.getType(imageType);
        roles.requireCurrent(expected);
        const buffer =
          payload && typeof payload === "object" && "arrayBuffer" in payload
            ? await payload.arrayBuffer()
            : undefined;
        roles.requireCurrent(expected);
        if (!buffer) continue;
        if (buffer.byteLength > FEED_MAX_IMAGE_BYTES) {
          return { ok: false, message: "剪贴板里的图片太大了，最多 8 MB" };
        }
        let bytes = new Uint8Array(buffer);
        let mime = imageType;
        if (!(FEED_IMAGE_MIME_TYPES as readonly string[]).includes(mime)) {
          // 剪贴板可能给出 TIFF 等格式，转成 PNG 后再进投喂校验。
          try {
            const image = nativeImage.createFromBuffer(Buffer.from(bytes));
            if (image.isEmpty()) continue;
            bytes = new Uint8Array(image.toPNG());
            mime = "image/png";
          } catch {
            continue;
          }
        }
        if (bytes.byteLength > FEED_MAX_IMAGE_BYTES) {
          return {
            ok: false,
            message: `剪贴板里的图片太大了，最多 ${Math.round(
              FEED_MAX_IMAGE_BYTES / (1024 * 1024),
            )} MB`,
          };
        }
        if (bytes.byteLength > 0) {
          return {
            ok: true,
            kind: "image",
            name: "剪贴板图片",
            mime,
            dataBase64: Buffer.from(bytes).toString("base64"),
          };
        }
      }
      const text = await clipboard.readText();
      roles.requireCurrent(expected);
      if (typeof text === "string" && text.trim()) return { ok: true, kind: "text", text };
      return { ok: false, message: "剪贴板里没有文字或图片" };
    } catch {
      const roleChanged = !roles.isCurrent(expected);
      return { ok: false, message: roleChanged ? feedRoleChanged : "读取剪贴板失败" };
    }
  }

  ipcMain.handle("feed:clipboard", (_event, expected: unknown) => readClipboardForFeed(expected));

  ipcMain.handle("feed:open-link", async (_e, rawId: unknown, expected: unknown): Promise<boolean> => {
    if (typeof rawId !== "string" || !rawId) return false;
    try {
      const stamp = roles.requireCurrent(expected);
      const url = await feed.linkOf(stamp.roleId, rawId);
      roles.requireCurrent(stamp);
      if (!url) return false;
      await shell.openExternal(url);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle("debug:status", () => status());

  ipcMain.handle("debug:import", async () => {
    if (!panel) return { ok: false, message: "面板未就绪" };
    const r = await panel.pickAndImport();
    if (r.ok) await characterUpdates.invalidatePending(r.meta?.id ?? r.meta?.packId);
    return r;
  });

  // ── IPC：面板视图与设置 ──────────────────────────────
  ipcMain.handle("panel:view", async (_e, view: unknown) => {
    if (isPanelView(view)) panel?.setView(view);
    return status();
  });

  /** 状态树：读任意已装角色（不必切换它），并记住观察对象。 */
  ipcMain.handle("characters:detail", async (_e, id: unknown) => {
    if (typeof id !== "string") return undefined;
    const character = await loadById(id);
    return character?.view;
  });

  ipcMain.handle("characters:open-tree", async (_e, id: unknown) => {
    if (typeof id === "string") {
      const found = (await listCharacters()).some((c) => c.id === id);
      if (found) {
        panel?.setTreeCharacter(id);
        panel?.setView("tree");
      }
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:theme", async (_e, theme: unknown) => {
    if (isThemePref(theme)) {
      settings.setTheme(theme);
      // 桌宠页不在面板里，必须单独通知，否则只有面板变、悬停按钮不变。
      pet?.send({ type: "set-theme", theme });
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:appearance", async (_e, patch: unknown) => {
    let appearanceBefore: ReturnType<typeof settings.all>["appearance"] | undefined;
    if (patch && typeof patch === "object" && !Array.isArray(patch)) {
      const next = patch as {
        skin?: unknown;
        pattern?: unknown;
        themeId?: unknown;
        mode?: unknown;
        accentId?: unknown;
        density?: unknown;
        motion?: unknown;
      };
      if (isSkinPref(next.skin)) settings.setSkin(next.skin);
      if (isPatternPref(next.pattern)) settings.setPattern(next.pattern);
      if (
        next.themeId !== undefined ||
        next.mode !== undefined ||
        next.accentId !== undefined ||
        next.density !== undefined ||
        next.motion !== undefined
      ) {
        appearanceBefore = settings.all().appearance;
        settings.setAppearance({
          themeId: next.themeId as never,
          mode: next.mode as never,
          accentId: typeof next.accentId === "string" ? next.accentId : undefined,
          density: next.density as never,
          motion: next.motion as never,
        });
        const changed = JSON.stringify(appearanceBefore) !== JSON.stringify(settings.all().appearance);
        if (changed && !(await settings.flush())) {
          settings.restoreAppearance(appearanceBefore);
          panel?.toast("外观未保存，已保留原来的设置", "error");
        } else if (changed) {
          // 用户手动选主题/强调色/明暗 = 不再跟随角色包的建议。
          settings.setFollowRoleAppearance(false);
          sendPetAppearance();
        }
      }
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:follow-role-appearance", async (_e, on: unknown) => {
    if (typeof on === "boolean") settings.setFollowRoleAppearance(on);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:use-role-appearance", async () => {
    const hint = host.getCharacter()?.appearance;
    const next = applyCharacterAppearanceHint(settings.all().appearance, hint);
    if (!next) {
      if (hint) {
        // 已经是同一套主题：这次点击表达的是「以后也跟随它」。
        settings.setFollowRoleAppearance(true);
        panel?.toast("已跟随当前角色的主题");
      } else {
        panel?.toast("这个角色包没有附带主题");
      }
      await panel?.pushStatus();
      return status();
    }
    const before = settings.all().appearance;
    settings.setAppearance(next);
    if (!(await settings.flush())) {
      settings.restoreAppearance(before);
      panel?.toast("外观未保存，已保留原来的设置", "error");
    } else {
      settings.setFollowRoleAppearance(true);
      sendPetAppearance();
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:scale", async (_e, pos: unknown) => {
    if (typeof pos === "number" && Number.isFinite(pos)) {
      // 用户主动调比例：按中心锚点缩放，不再套用启动恢复位置。
      restorePos = undefined;
      settings.setScale(pos);
      pet?.send({ type: "set-scale", maxEdge: settings.edge() });
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:autostart", async (_e, on: unknown) => {
    if (typeof on === "boolean") {
      applyAutostart(on);
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:show-pet", async (_e, on: unknown) => {
    if (typeof on === "boolean") setPetVisible(on);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:tray", async (_e, on: unknown) => {
    if (typeof on === "boolean") {
      settings.setTray(on);
      applyTray();
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:preview-collapsed", async (_e, on: unknown) => {
    if (typeof on === "boolean") settings.setPreviewCollapsed(on);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:retry-save", async () => {
    await settings.flush();
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:auto-play", async (_e, on: unknown) => {
    if (typeof on === "boolean") settings.setAutoPlay(on);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:proactive", async (_e, on: unknown): Promise<DebugStatus> => {
    if (typeof on === "boolean") settings.setProactive(on);
    companion.configure();
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:screen-observation", async (_e, on: unknown): Promise<DebugStatus> => {
    if (typeof on === "boolean") settings.setScreenObservation(on);
    companion.invalidateObservation();
    observations.invalidate();
    await reconcileObservations();
    companion.configure();
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:proactive-interval", async (_e, minutes: unknown): Promise<DebugStatus> => {
    if (typeof minutes === "number") settings.setProactiveIntervalMin(minutes);
    companion.configure();
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle(
    "settings:lifecycle-observer",
    async (_e, stageRaw: unknown, patchRaw: unknown): Promise<DebugStatus> => {
      const stages: readonly LifecycleObserverStage[] = ["observe", "model", "decide", "act"];
      if (
        typeof stageRaw !== "string" ||
        !(stages as readonly string[]).includes(stageRaw)
      ) {
        throw new Error("生命周期节点不合法");
      }
      const stage = stageRaw as LifecycleObserverStage;
      const raw =
        patchRaw && typeof patchRaw === "object" && !Array.isArray(patchRaw)
          ? (patchRaw as Record<string, unknown>)
          : {};
      const patch: {
        enabled?: boolean;
        detail?: "summary" | "full";
      } = {};
      if (typeof raw.enabled === "boolean") patch.enabled = raw.enabled;
      if (raw.detail === "summary" || raw.detail === "full") patch.detail = raw.detail;
      settings.setLifecycleObserver(stage, patch);
      await panel?.pushStatus();
      return status();
    },
  );

  ipcMain.handle("mcp:add", async (_e, raw: unknown): Promise<DebugStatus> => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("MCP 配置格式不合法");
    }
    const input = raw as Record<string, unknown>;
    await mcpConfig.add({
      name: typeof input.name === "string" ? input.name : "",
      transport: input.transport === "stdio" ? "stdio" : "http",
      endpoint: typeof input.endpoint === "string" ? input.endpoint : "",
      ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
    });
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle(
    "mcp:update",
    async (_e, idRaw: unknown, raw: unknown): Promise<DebugStatus> => {
      const id = typeof idRaw === "string" ? idRaw.trim() : "";
      if (!id) throw new Error("缺少 MCP 配置 id");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("MCP 配置格式不合法");
      }
      const input = raw as Record<string, unknown>;
      const patch: McpServerPatch = {};
      if (typeof input.name === "string") patch.name = input.name;
      if (input.transport === "http" || input.transport === "stdio") {
        patch.transport = input.transport;
      }
      if (typeof input.endpoint === "string") patch.endpoint = input.endpoint;
      if (typeof input.enabled === "boolean") patch.enabled = input.enabled;
      await mcpConfig.update(id, patch);
      await panel?.pushStatus();
      return status();
    },
  );

  ipcMain.handle("mcp:remove", async (_e, idRaw: unknown): Promise<DebugStatus> => {
    const id = typeof idRaw === "string" ? idRaw.trim() : "";
    if (!id) throw new Error("缺少 MCP 配置 id");
    await mcpConfig.remove(id);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("mcp:verify", async (_e, idRaw: unknown): Promise<McpVerificationResult> => {
    const id = typeof idRaw === "string" ? idRaw.trim() : "";
    if (!id) throw new Error("缺少 MCP 配置 id");
    const server = mcpConfig.list().find((item) => item.id === id);
    if (!server) throw new Error("MCP 配置不存在");
    return verifyMcpServer(server);
  });

  ipcMain.handle("proactive:pause", async (_e, paused: unknown, expected: unknown): Promise<DebugStatus> => {
    roles.requireCurrent(expected);
    if (typeof paused === "boolean") companion.pause(paused);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("proactive:ignore", async (_event, expected: unknown): Promise<DebugStatus> => {
    roles.requireCurrent(expected);
    companion.ignore();
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("proactive:stop-observe", async (): Promise<DebugStatus> => {
    companion.invalidateObservation();
    await authorizations.revokeObservations(currentRoleId());
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("settings:update-prefs", async (_e, patch: unknown) => {
    if (patch && typeof patch === "object") {
      const p = patch as Record<string, unknown>;
      settings.setUpdatePrefs({
        updateCheck: typeof p.updateCheck === "boolean" ? p.updateCheck : undefined,
        updateBehavior: isUpdateBehavior(p.updateBehavior) ? p.updateBehavior : undefined,
      });
      if (settings.all().updateCheck) characterUpdates.start();
      else characterUpdates.stop();
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("import:url", async (_e, url: unknown): Promise<ImportResult> => {
    if (typeof url !== "string" || !url.trim()) {
      return { ok: false, code: "BAD_URL", message: "地址为空", warnings: [] };
    }
    const r = await importFromUrl(url.trim());
    panel?.open("library");
    panel?.toast(r.message, r.ok ? "ok" : "error");
    return r;
  });

  ipcMain.handle("characters:check-updates", async () => {
    const s = await characterUpdates.check(true);
    await panel?.pushStatus();
    return s;
  });

  ipcMain.handle("characters:check-update", async (_e, id: unknown) => {
    if (typeof id !== "string") return characterUpdates.status();
    const s = await characterUpdates.checkOne(id);
    await panel?.pushStatus();
    return s;
  });

  ipcMain.handle("characters:update-source", async (_e, id: unknown, url: unknown) => {
    if (typeof id !== "string") return status();
    const summary = (await listCharacters()).find((c) => c.id === id);
    if (!summary) return status();
    const raw = typeof url === "string" ? url.trim() : "";
    if (raw) {
      try {
        assertHttps(raw);
      } catch (e) {
        panel?.toast(e instanceof Error ? e.message : "更新地址不合法", "error");
        return status();
      }
    }
    settings.setCharacterUpdateSource(summary.meta.packId ?? summary.id, raw);
    await characterUpdates.invalidatePending(summary.id);
    panel?.invalidateCharacters();
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("characters:import-update", async (_e, id: unknown): Promise<ImportResult> => {
    if (typeof id !== "string") {
      return { ok: false, code: "BAD_ID", message: "角色 id 非法", warnings: [] };
    }
    const summary = (await listCharacters()).find((c) => c.id === id);
    if (!summary) {
      return { ok: false, code: "NOT_FOUND", message: "找不到这个角色", warnings: [] };
    }
    const r = await panel?.pickAndImportUpdate(summary) ?? {
      ok: false,
      code: "NO_PANEL",
      message: "面板未就绪",
      warnings: [],
    };
    if (r.ok) await characterUpdates.invalidatePending(id);
    panel?.invalidateCharacters();
    await panel?.pushStatus();
    return r;
  });

  ipcMain.handle("characters:apply-update", async (_e, id: unknown): Promise<ImportResult> => {
    if (typeof id !== "string") {
      return { ok: false, code: "BAD_ID", message: "角色 id 非法", warnings: [] };
    }
    const r = await characterUpdates.apply(id);
    if (r.ok) panel?.invalidateCharacters();
    await panel?.pushStatus();
    return r;
  });

  ipcMain.handle("characters:rollback", async (_e, id: unknown): Promise<ImportResult> => {
    if (typeof id !== "string") {
      return { ok: false, code: "BAD_ID", message: "角色 id 非法", warnings: [] };
    }
    try {
      const restored = await rollbackInstalled(charactersRoot, id);
      if (!restored) {
        return { ok: false, code: "NO_PREVIOUS", message: "没有可回退的上一版", warnings: [] };
      }
      if (host.getView()?.id === id) await roles.refresh(restored);
      await characterUpdates.invalidatePending(id);
      panel?.invalidateCharacters();
      await panel?.pushStatus();
      return {
        ok: true,
        code: "ROLLED_BACK",
        message: `已回退到 ${restored.meta.version ?? "上一版"}`,
        meta: restored.meta,
        warnings: restored.warnings,
      };
    } catch (e) {
      return toImportResult(e);
    }
  });

  ipcMain.handle("characters:skill", async () => {
    const res = await loadSkillResource(characterSkillFile);
    return res.info;
  });

  ipcMain.handle("characters:copy-skill", async (_e, targetId: unknown) => {
    try {
      const res = await loadSkillResource(characterSkillFile);
      let content = res.content;
      if (typeof targetId === "string" && targetId.trim()) {
        const character = await loadById(targetId.trim());
        content = skillWithCharacterContext(content, character?.view);
      }
      clipboard.writeText(content);
      return { ok: true, chars: content.length, message: `已复制完整规则（${content.length} 字）` };
    } catch (e) {
      return { ok: false, chars: 0, message: `复制规则失败：${e instanceof Error ? e.message : String(e)}` };
    }
  });

  ipcMain.handle("characters:create-scaffold", async (_e, raw: unknown) => {
    if (!raw || typeof raw !== "object") {
      return { ok: false, message: "输入无效", warnings: [] };
    }
    const inputRaw = raw as Record<string, unknown>;
    const input = {
      id: typeof inputRaw.id === "string" ? inputRaw.id.trim() : "",
      ...(typeof inputRaw.name === "string" ? { name: inputRaw.name } : {}),
      ...(typeof inputRaw.description === "string" ? { description: inputRaw.description } : {}),
      ...(typeof inputRaw.author === "string" ? { author: inputRaw.author } : {}),
      ...(typeof inputRaw.license === "string" ? { license: inputRaw.license } : {}),
      ...(typeof inputRaw.version === "string" ? { version: inputRaw.version } : {}),
      kind: inputRaw.kind === "repo" ? ("repo" as const) : ("pack" as const),
      ...(typeof inputRaw.repo === "string" && inputRaw.repo.trim() ? { repo: inputRaw.repo.trim() } : {}),
    };
    const problem = validateScaffoldInput(input);
    if (problem) return { ok: false, message: problem, warnings: [] };
    const picked = await dialog.showOpenDialog({
      title: "选择输出目录",
      buttonLabel: "生成到这里",
      properties: ["openDirectory", "createDirectory"],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, message: "已取消", warnings: [] };
    }
    const skill = await loadSkillResource(characterSkillFile);
    const result = await createCharacterScaffold({
      input,
      outDir: picked.filePaths[0]!,
      templateDir: characterTemplateDir,
      skillContent: skill.content,
    });
    if (result.ok) panel?.toast(result.message, "ok");
    return result;
  });

  ipcMain.handle("characters:create-repo", async (_e, id: unknown) => {
    if (typeof id !== "string" || !id.trim()) {
      return { ok: false, message: "角色 id 非法", warnings: [] };
    }
    const character = await loadById(id.trim());
    if (!character) return { ok: false, message: "找不到这个角色", warnings: [] };
    const picked = await dialog.showOpenDialog({
      title: "选择角色 Git 仓库输出目录",
      buttonLabel: "生成到这里",
      properties: ["openDirectory", "createDirectory"],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, message: "已取消", warnings: [] };
    }
    const skill = await loadSkillResource(characterSkillFile);
    const result = await createRepoFromCharacter({
      character,
      outDir: picked.filePaths[0]!,
      skillContent: skill.content,
    });
    if (result.ok) panel?.toast(result.message, "ok");
    return result;
  });

  ipcMain.on("characters:show-folder", async (_e, id: unknown) => {
    if (typeof id !== "string" || !id.trim()) return;
    const character = await loadById(id.trim());
    if (!character) return;
    const statesFile = path.join(character.dir, "states.json");
    if (existsSync(statesFile)) shell.showItemInFolder(statesFile);
    else void shell.openPath(character.dir);
  });

  ipcMain.handle("characters:export", async (_e, id: unknown): Promise<ExportResult> => {
    if (typeof id !== "string") {
      return { ok: false, message: "角色 id 非法", warnings: [] };
    }
    try {
      return (
        (await panel?.exportCharacter(id)) ?? {
          ok: false,
          message: "面板未就绪",
          warnings: [],
        }
      );
    } catch (e) {
      return {
        ok: false,
        message: e instanceof Error ? e.message : String(e),
        warnings: [],
      };
    }
  });

  // ── GitHub 多端同步 ──────────────────────────────────────
  const syncConfigOf = (v: unknown): GitHubSyncConfig | undefined => {
    if (!v || typeof v !== "object") return undefined;
    const c = v as Record<string, unknown>;
    if (
      typeof c.owner !== "string" ||
      typeof c.repo !== "string" ||
      typeof c.branch !== "string"
    ) {
      return undefined;
    }
    const ref = parseRepoAddress(`${c.owner.trim()}/${c.repo.trim()}`);
    const branch = c.branch.trim() || "main";
    if (!ref || /[\s~^:?*[\]\\]/.test(branch) || branch.length > 250) return undefined;
    return {
      enabled: typeof c.enabled === "boolean" ? c.enabled : false,
      syncSettings: typeof c.syncSettings === "boolean" ? c.syncSettings : true,
      syncCharacters: typeof c.syncCharacters === "boolean" ? c.syncCharacters : true,
      owner: ref.owner,
      repo: ref.repo,
      branch,
    };
  };

  ipcMain.handle("sync:connect", async () => {
    const s = await sync.connect();
    await panel?.pushStatus();
    return s;
  });
  ipcMain.handle("sync:poll", async () => {
    const s = await sync.poll();
    await panel?.pushStatus();
    return s;
  });
  ipcMain.handle("sync:set-token", async (_e, token: unknown) => {
    const s = typeof token === "string" ? await sync.setToken(token) : sync.getStatus();
    await panel?.pushStatus();
    return s;
  });
  ipcMain.handle("sync:test", async (_e, input: unknown) => {
    if (!input || typeof input !== "object") return sync.getStatus();
    const raw = input as Record<string, unknown>;
    const repoUrl = typeof raw.repoUrl === "string" ? raw.repoUrl : "";
    const branch = typeof raw.branch === "string" ? raw.branch : "main";
    const token = typeof raw.token === "string" ? raw.token : undefined;
    if (!parseRepoAddress(repoUrl)) {
      panel?.toast("仓库地址应形如 https://github.com/owner/repo", "error");
      return sync.getStatus();
    }
    const typed: GitHubSyncTestInput = { repoUrl, branch, token };
    const s = await sync.test(typed);
    await panel?.pushStatus();
    return s;
  });
  ipcMain.handle("sync:config", async (_e, cfg: unknown) => {
    const parsed = syncConfigOf(cfg);
    if (!parsed) {
      panel?.toast("仓库地址或分支不合法，未保存同步配置", "error");
      await panel?.pushStatus();
      return status();
    }
    await sync.configure(parsed);
    await panel?.pushStatus();
    return status();
  });
  ipcMain.handle("sync:now", async () => {
    const s = await sync.syncNow();
    await refreshAfterSync();
    return s;
  });
  ipcMain.handle("sync:disconnect", async () => {
    await sync.disconnect();
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("action:play", async (_e, actionId: unknown) => {
    if (typeof actionId === "string") host.playAction(actionId);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("characters:use", async (_e, id: unknown) => {
    if (typeof id === "string") {
      try {
        await roles.activatePackage(id);
      } catch (error) {
        diagnostics.warn("character-use-failed", { id });
        panel?.toast(error instanceof Error ? error.message : "角色切换失败，还在用上一只", "error");
      }
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("roles:create", async (_e, raw: unknown): Promise<DebugStatus> => {
    const packageId = typeof raw === "string" ? raw.trim() : "";
    if (!packageId) throw new Error("缺少角色包");
    const loaded = await loadById(packageId);
    if (!loaded) throw new Error("角色包不存在或无法读取");
    const personaPreset = loaded.view.defaultPersona;
    await characterProfiles.createCharacter(
      packageId,
      personaPreset ? { preset: personaPreset } : {},
    );
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("roles:use", async (_e, raw: unknown): Promise<DebugStatus> => {
    const roleId = typeof raw === "string" ? raw.trim() : "";
    const loaded = await roles.activate(roleId);
    const identity = characterProfiles.identityForRole(roleId);
    lifecycle.record(
      {
        stage: "system",
        status: "success",
        title: "切换当前数字人",
        detail: `${loaded.view.name}${identity ? ` · ${identity.name}` : ""}`,
      },
      { id: roleId, ...(identity ? { name: identity.name } : {}) },
    );
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("roles:delete", async (_e, raw: unknown): Promise<DebugStatus> => {
    const roleId = typeof raw === "string" ? raw.trim() : "";
    await roles.remove(roleId);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("roles:bind-package", async (_e, roleIdRaw: unknown, packageRaw: unknown) => {
    const roleId = typeof roleIdRaw === "string" ? roleIdRaw.trim() : "";
    const packageId = typeof packageRaw === "string" ? packageRaw.trim() : "";
    const loaded = await roles.bindPackage(roleId, packageId);
    lifecycle.record(
      {
        stage: "system",
        status: "success",
        title: "切换数字人角色包",
        detail: loaded.view.name,
      },
      lifecycleActor(),
    );
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("identity:create", async (_e, raw: unknown): Promise<string> => {
    const input = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
    const patch: IdentityPatch = {};
    for (const key of ["name", "title", "description", "style"] as const) {
      if (typeof input[key] === "string") patch[key] = input[key];
    }
    if (!patch.name?.trim()) patch.name = "新身份";
    const identity = await characterProfiles.createIdentityProfile(patch);
    await panel?.pushStatus();
    return identity.id;
  });

  ipcMain.handle("identity:update", async (_e, identityIdRaw: unknown, raw: unknown) => {
    const identityId = typeof identityIdRaw === "string" ? identityIdRaw.trim() : "";
    if (!identityId) throw new Error("缺少身份配置");
    const input = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
    const patch: IdentityPatch = {};
    for (const key of ["name", "title", "description", "style"] as const) {
      if (typeof input[key] === "string") patch[key] = input[key];
    }
    const identity = await characterProfiles.updateIdentityProfile(identityId, patch);
    lifecycle.record(
      {
        stage: "system",
        status: "success",
        title: "更新身份配置",
        detail: identity.name,
      },
      lifecycleActor(),
    );
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("identity:delete", async (_e, identityIdRaw: unknown) => {
    const identityId = typeof identityIdRaw === "string" ? identityIdRaw.trim() : "";
    if (!identityId) throw new Error("缺少身份配置");
    await characterProfiles.deleteIdentityProfile(identityId);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("roles:bind-identity", async (_e, roleIdRaw: unknown, identityIdRaw: unknown) => {
    const roleId = typeof roleIdRaw === "string" ? roleIdRaw.trim() : "";
    if (!roleId) throw new Error("缺少数字人实例");
    if (
      identityIdRaw !== null &&
      (typeof identityIdRaw !== "string" || !identityIdRaw.trim())
    ) {
      throw new Error("身份配置不合法");
    }
    await characterProfiles.bindIdentityToCharacter(
      roleId,
      identityIdRaw === null ? null : identityIdRaw.trim(),
    );
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("persona:create", async (_e, input: unknown) => {
    if (input !== undefined && input !== null && typeof input !== "object") {
      throw new Error("性格创建参数不合法");
    }
    const value = (input ?? {}) as { preset?: unknown; name?: unknown };
    if (value.preset !== undefined && !isPersonaType(value.preset)) {
      throw new Error("未知性格类型");
    }
    if (value.name !== undefined && typeof value.name !== "string") {
      throw new Error("性格名称不合法");
    }
    const persona = await characterProfiles.createPersona(
      isPersonaType(value.preset) ? value.preset : "ENFP",
      typeof value.name === "string" ? value.name : undefined,
    );
    await panel?.pushStatus();
    return persona.id;
  });

  ipcMain.handle("persona:rename", async (_e, personaId: unknown, name: unknown) => {
    if (typeof personaId !== "string" || !personaId.trim()) throw new Error("缺少性格档案");
    if (typeof name !== "string" || !name.trim()) throw new Error("性格名称不能为空");
    await characterProfiles.renamePersona(personaId, name);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("persona:delete", async (_e, personaId: unknown) => {
    if (typeof personaId !== "string" || !personaId.trim()) throw new Error("缺少性格档案");
    await characterProfiles.deletePersona(personaId);
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("persona:bind", async (_e, packageId: unknown, personaId: unknown) => {
    if (typeof packageId !== "string" || !packageId.trim()) throw new Error("缺少角色包");
    if (personaId !== null && (typeof personaId !== "string" || !personaId.trim())) {
      throw new Error("性格档案不合法");
    }
    await characterProfiles.bindPersona(
      packageId,
      personaId === null ? null : personaId.trim(),
    );
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("roles:bind-persona", async (_e, roleId: unknown, personaId: unknown) => {
    if (typeof roleId !== "string" || !roleId.trim()) throw new Error("缺少数字人实例");
    if (personaId !== null && (typeof personaId !== "string" || !personaId.trim())) {
      throw new Error("性格档案不合法");
    }
    await characterProfiles.bindPersonaToCharacter(
      roleId.trim(),
      personaId === null ? null : personaId.trim(),
    );
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("persona:set", async (_e, update: unknown) => {
    if (!update || typeof update !== "object") throw new Error("性格设置格式不合法");
    const value = update as { personaId?: unknown; preset?: unknown; traits?: unknown };
    if (typeof value.personaId !== "string" || !value.personaId.trim()) {
      throw new Error("缺少性格档案");
    }
    if (isPersonaType(value.preset)) {
      await characterProfiles.setPersonaPreset(value.personaId, value.preset);
    } else {
      const patch = parsePersonaTraitsPatch(value.traits);
      if (!patch) throw new Error("性格数值不合法");
      await characterProfiles.updatePersonaTraits(value.personaId, patch);
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("app:version", () => ({ app: APP_VERSION, effective: updates.get().current }));

  // ── IPC：Agent 接入（单 Agent 链接） ─────────────────────
  ipcMain.handle("agents:set-enabled", async (_e, on: unknown) => {
    invalidateAgentPlugins();
    if (typeof on === "boolean") {
      settings.setAgentsEnabled(on);
      await applyAgentSettings();
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("agents:set-link", async (_e, adapterId: unknown) => {
    invalidateAgentPlugins();
    if (adapterId === null) {
      settings.setAgentLink(null);
      await applyAgentSettings();
    } else if (typeof adapterId === "string" && adapterId.trim()) {
      const result = await agentPluginLifecycle.connect(adapterId.trim());
      if (!result.ok) throw new Error(result.message);
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("agents:adapter-enabled", async (_e, id: unknown, on: unknown) => {
    invalidateAgentPlugins();
    if (typeof id === "string" && typeof on === "boolean") {
      if (on) {
        const result = await agentPluginLifecycle.connect(id);
        if (!result.ok) throw new Error(result.message);
      } else if (settings.all().agents?.linkedAdapterId === id) {
        settings.setAgentLink(null);
        await applyAgentSettings();
      }
    }
    await panel?.pushStatus();
    return status();
  });

  ipcMain.handle("agents:catalog", async () => {
    const { state: agentState, observedAt } = await agentWorkState(true);
    return buildHostAgentCatalogSnapshot({
      now: Date.now(),
      platform: agentPlatformForNode(process.platform),
      status: agentState,
      plugins: agentState.plugins,
      pluginsObservedAt: observedAt,
    });
  });

  ipcMain.handle("work:history", async (_event, expected: unknown): Promise<WorkHistoryResult> => {
    const stamp = roles.current()?.stamp;
    if (!stamp || !roles.isCurrent(expected)) return { kind: "role-changed" };
    try {
      const projection = await work.readProjection(stamp);
      if (!projection.ok || !roles.isCurrent(stamp)) return { kind: "role-changed" };
      return buildWorkHistory(stamp, projection.value);
    } catch {
      return { kind: roles.isCurrent(stamp) ? "error" : "role-changed" };
    }
  });

  ipcMain.handle("agents:recommend", async (_e, raw: unknown) => {
    const expected =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as { expectedRoleStamp?: unknown }).expectedRoleStamp
        : undefined;
    roles.requireCurrent(expected);
    const request = normalizeAgentRecommendationRequest(raw);
    if (!request) throw new Error("推荐条件不合法，请检查任务、范围与预算");
    const { state: agentState, observedAt } = await agentWorkState();
    roles.requireCurrent(expected);
    return recommendHostAgents({
      request,
      now: Date.now(),
      platform: agentPlatformForNode(process.platform),
      status: agentState,
      plugins: agentState.plugins,
      pluginsObservedAt: observedAt,
    });
  });

  ipcMain.handle(
    "agents:copy-task-draft",
    async (_e, text: unknown, expected: unknown) => {
      roles.requireCurrent(expected);
      const invalid = validateAgentTaskDraftText(text);
      if (invalid) return { ok: false, message: invalid };
      roles.requireCurrent(expected);
      try {
        await clipboard.writeText(text as string);
      } catch (error) {
        return {
          ok: false,
          message: `复制任务说明失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
      return { ok: true, message: "已复制任务说明；未创建任务，也未发送给 Agent" };
    },
  );

  ipcMain.handle(
    "agents:plugin-action",
    async (_e, id: unknown, action: unknown, payload: unknown) => {
      if (typeof id !== "string" || !isAgentPluginActionId(action)) {
        return { ok: false, message: "插件或动作参数不合法" };
      }
      const result =
        action === "uninstall"
          ? await agentPluginLifecycle.uninstall(id)
          : await dispatchAgentPluginAction(
              agents.pluginDefinitions(),
              id,
              action,
              payload && typeof payload === "object"
                ? (payload as AgentPluginActionPayload)
                : undefined,
            );
      await panel?.pushStatus();
      return result;
    },
  );

  // ── IPC：应用本体自动更新 ───────────────────────────────
  ipcMain.handle("app-update:check", async () => {
    const s = await appUpdate.check();
    await panel?.pushStatus();
    return s;
  });

  ipcMain.handle("app-update:download", async () => {
    const s = await appUpdate.download();
    await panel?.pushStatus();
    return s;
  });

  ipcMain.handle("app-update:install", async () => {
    const ok = await appUpdate.install();
    await panel?.pushStatus();
    return ok;
  });

  ipcMain.on("app-update:open-release", () => {
    void shell.openExternal(appUpdate.status().releaseUrl);
  });

  ipcMain.handle("settings:app-auto-update", async (_e, on: unknown) => {
    if (typeof on === "boolean") {
      settings.setAppAutoUpdate(on);
      appUpdate.syncSchedule();
    }
    await panel?.pushStatus();
    return status();
  });

  // ── IPC：用户模型与凭据 ──────────────────────────────────
  ipcMain.handle("model:config", async (_e, input: unknown) => {
    companion.interrupt();
    const previous = model.targetFingerprint();
    await model.saveConfig(input);
    if (previous !== model.targetFingerprint()) {
      companion.interrupt();
      const role = roles.current()?.role;
      if (role) invalidateChatMemories(role.id);
      chat.clear();
      httpChat.clear();
      if (composing) pet?.send({ type: "set-composer", open: false });
      await reconcileObservations();
    }
    void panel?.pushStatus();
    return status();
  });

  ipcMain.handle("model:credential", async (_e, credential: unknown) => {
    companion.interrupt();
    await model.setCredential(credential);
    void panel?.pushStatus();
    return status();
  });

  ipcMain.handle("model:credential-clear", async () => {
    companion.interrupt();
    await model.clearCredential();
    void panel?.pushStatus();
    return status();
  });

  ipcMain.handle("chat:get", async (): Promise<ChatView> => chatView());

  ipcMain.handle("chat:send", (_event, raw: unknown) => sendDesktopChat(raw));

  ipcMain.handle("chat:clear", async (_event, expected: unknown): Promise<ChatView> => {
    roles.requireCurrent(expected);
    chat.clear(currentActor());
    return chatView();
  });

  ipcMain.handle("identity:save", async (_e, raw: unknown, expected: unknown): Promise<DebugStatus> => {
    roles.requireCurrent(expected);
    const role = currentRole();
    if (!role) throw new Error("还没有角色");
    const input = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
    const patch: IdentityPatch = {};
    for (const key of ["name", "title", "description", "style"] as const) {
      if (typeof input[key] === "string") patch[key] = input[key];
    }
    await characterProfiles.updateIdentityForRole(role.id, patch);
    lifecycle.record(
      {
        stage: "system",
        status: "success",
        title: "更新数字人身份",
        detail: patch.name ? `身份名：${patch.name}` : "身份设定已保存",
      },
      lifecycleActor(),
    );
    return status();
  });

  ipcMain.handle("model:check", async (_e, capability: unknown, image: unknown) => {
    await model.checkCapability(capability, image);
    void panel?.pushStatus();
    return status();
  });

  ipcMain.handle("model:connection", async (_e, image: unknown) => {
    await model.checkConnection(image);
    void panel?.pushStatus();
    return status();
  });

  ipcMain.handle("model:list-models", async (_e, input: unknown) => {
    return model.listModels(input);
  });

  ipcMain.handle("update:check", () =>
    updates.runFlow(async () => {
      await updates.check();
      await panel?.pushStatus();
      return status();
    }),
  );

  /**
   * 应用更新。这是"不关程序"的实现点：
   *  - 只换渲染层 → 两个窗口 loadFile 一次，进程不动；
   *  - 动了主进程 → app.relaunch()，如实重启。
   */
  ipcMain.handle("update:apply", () => applyUpdateFlow());

  ipcMain.on("update:open-folder", () => {
    void shell.openPath(updates.get().inboxDir);
  });
  ipcMain.on("diagnostics:open-folder", () => {
    diagnostics.info("diagnostics-open-requested");
    void shell.openPath(diagnostics.directory);
  });
  ipcMain.handle("diagnostics:export", async (): Promise<DiagnosticsExportResult> => {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const options = {
        title: "导出诊断包",
        defaultPath: path.join(app.getPath("downloads"), `lingwu-diagnostics-${stamp}.zip`),
        filters: [{ name: "诊断包", extensions: ["zip"] }],
      };
      const focused = BrowserWindow.getFocusedWindow();
      const picked = focused
        ? await dialog.showSaveDialog(focused, options)
        : await dialog.showSaveDialog(options);
      if (picked.canceled || !picked.filePath) {
        diagnostics.info("diagnostics-export-cancelled");
        return { ok: false, cancelled: true, message: "已取消导出" };
      }
      const target = /\.zip$/i.test(picked.filePath) ? picked.filePath : `${picked.filePath}.zip`;
      await diagnostics.flush();
      const bundle = await diagnostics.exportZip(target, {
        appVersion: APP_VERSION,
        effectiveVersion: updates.get().current,
        packaged: app.isPackaged,
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron,
        node: process.versions.node,
      });
      const fileName = path.basename(target);
      diagnostics.info("diagnostics-exported", {
        fileName,
        bytes: bundle.bytes,
        entries: bundle.entries,
      });
      return {
        ok: true,
        fileName,
        bytes: bundle.bytes,
        message: `已导出 ${fileName}`,
      };
    } catch (error) {
      diagnostics.error("diagnostics-export-failed", error);
      return { ok: false, error: describeDiagnosticError(error).message };
    }
  });

  ipcMain.on("shell:open-external", (_e, url: unknown) => {
    if (typeof url === "string" && /^https:\/\//i.test(url)) void shell.openExternal(url);
  });

  // 固定跳转到 macOS 的“屏幕录制”隐私面板，不接受渲染层传入 URL。
  ipcMain.on("system:open-screen-settings", () => {
    if (process.platform !== "darwin") return;
    void shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    );
  });

  /**
   * 手动回滚到上一版。
   *
   * 渲染层路径变了，已加载的页面不会自己换，所以这里必须重启——是全面板
   * 唯一一个“点了就得重启”的操作，文案要说清楚。
   */
  ipcMain.handle("update:rollback", (): Promise<ApplyResult> =>
    updates.runFlow(async () => {
      const prev = updates.get().previous;
      if (!prev) {
        return { ok: false, phase: "idle", message: "没有可回退的上一版", restarted: false };
      }
      const back = await updates.rollbackWithResult(`手动回退到 ${prev.version}`);
      if (!back.ok) {
        await panel?.pushStatus();
        return { ok: false, phase: "error", message: back.message, restarted: false };
      }
      await settings.flush();
      app.relaunch();
      app.exit(0);
      return {
        ok: true,
        phase: "applied",
        message: `已回退到 ${back.version}，正在重启`,
        restarted: true,
      };
    }),
  );

  ipcMain.on("panel:minimize", () => panel?.minimize());
  ipcMain.on("panel:close", () => panel?.close());

  ipcMain.on("app:quit", () => {
    void settings.flush().finally(() => app.quit());
  });

  // ── IPC：桌宠页回执 ──────────────────────────────────
  ipcMain.on("pet:content-size", (_e, rawSize: unknown, rawAnchor: unknown) => {
    // 尺寸来自渲染层：非法值直接丢弃，合法值夹进 64–4096，避免把窗口拉爆。
    const size = parseContentSize(rawSize);
    if (!size) return;
    const anchor = parseContentAnchor(rawAnchor);
    // 对话框展开用 bottom 锚点：它是运行期交互，不能被启动恢复位置拉回去。
    if (anchor === "bottom") {
      pet?.setContentSize(size, "bottom");
      perception?.notifyPetChanged();
      return;
    }
    pet?.setContentSize(size, anchor ?? (restorePos ? "topLeft" : "center"));
    if (restorePos) pet?.moveTo(restorePos);
    perception?.notifyPetChanged();
  });

  ipcMain.on("pet:video-hitbox", (_e, rawHitbox: unknown) => {
    const hitbox = parseHitbox(rawHitbox);
    pet?.setVideoHitbox(hitbox);
    perception?.notifyPetChanged();
  });

  ipcMain.on("pet:drag-begin", () => {
    companion.cancel();
    pet?.beginDrag();
    perception?.notifyPetChanged();
  });
  ipcMain.on("pet:drag-move", () => {
    pet?.dragMove();
    perception?.notifyPetChanged();
  });
  ipcMain.on("pet:drag-end", () => {
    restorePos = undefined;
    pet?.endDrag();
    // 位置不是设置项，是它自己的记性：松手就记，不清空
    const b = pet?.win.getBounds();
    if (b) settings.setPosition({ x: b.x, y: b.y });
    // 松手立刻推一次，不等 100ms 节流。
    perception?.refreshDisplays();
  });

  ipcMain.on("pet:open-menu", () => {
    if (!pet) return;
    const stamp = roles.current()?.stamp;
    const hasAvailAuth = stamp
      ? authorizations
          .list(stamp.roleId)
          .some((item) => item.status === "available" && item.actionId === "window.observe")
      : false;
    pet.popupMenu([
      { label: "打开面板…", click: () => panel?.open("panel") },
      {
        label: "粘贴投喂",
        enabled: !!stamp,
        click: () => {
          if (!stamp) return;
          void petFeed.paste(stamp).then(feedback => {
            if (roles.isCurrent(stamp)) pet?.send({ type: "feed-feedback", stamp, feedback });
          });
        },
      },
      { label: "查看收藏…", click: () => panel?.open("feed") },
      { label: "角色…", click: () => panel?.open("library") },
      {
        label: initiatives.isPaused() ? "恢复主动" : "暂停主动",
        click: () => {
          if (!roles.isCurrent(stamp)) return;
          companion.pause(!initiatives.isPaused());
          void panel?.pushStatus();
        },
      },
      { label: "忽略这次", click: () => { if (roles.isCurrent(stamp)) companion.ignore(); void panel?.pushStatus(); } },
      ...(hasAvailAuth
        ? [
            {
              label: "停止观察",
              click: () => {
                void (async () => {
                  if (roles.isCurrent(stamp)) {
                    companion.invalidateObservation();
                    await authorizations.revokeObservations(stamp.roleId);
                  }
                  await panel?.pushStatus();
                })();
              },
            },
          ]
        : []),
      {
        label: "隐藏桌宠",
        click: () => hidePet(true),
      },
      {
        label: "导入角色包…",
        click: () => {
          void (async () => {
            const p = panel;
            if (!p) return;
            const r = await p.pickAndImport();
            if (r.message === "已取消") return;
            if (r.ok) await characterUpdates.invalidatePending(r.meta?.id ?? r.meta?.packId);
            p.open("library");
            p.toast(r.message, r.ok ? "ok" : "error");
          })();
        },
      },
      { label: "设置…", click: () => panel?.open("settings") },
      { type: "separator" },
      { label: "退出", role: "quit" },
    ]);
  });

  ipcMain.on("pet:open-panel", (_e, view: unknown) => {
    if (isPanelView(view)) panel?.open(view);
  });

  ipcMain.on("pet:hide", () => hidePet(false));

  // 桌面对话框：与面板复用同一条会话，回复仍会走 StateHost 上气泡。
  ipcMain.on("pet:composer-open", (_e, open: unknown) => {
    composing = open === true;
    if (composing) companion.cancel();
    // 渲染层是开合的发起点；主进程只负责切可聚焦/穿透，不回推指令以免自激。
    pet?.setComposerOpen(open === true);
    perception?.notifyPetChanged();
  });

  ipcMain.handle("pet:chat", async (): Promise<ChatView> => chatView());

  ipcMain.handle("pet:chat-send", (_event, raw: unknown) => sendDesktopChat(raw));

  function setPetVisible(visible: boolean): void {
    if (!visible) {
      composing = false;
      companion.cancel();
    }
    settings.setShowPet(visible);
    pet?.setVisible(visible);
    host.setAutoEnv({ visible });
    tray?.refreshMenu();
  }

  function hidePet(openSettings: boolean): void {
    setPetVisible(false);
    if (openSettings) panel?.open("settings");
    panel?.toast("桌宠已隐藏，可在「设置 → 在桌面显示」重新打开");
    void panel?.pushStatus();
  }

  function applyTray(): void {
    if (!tray) return;
    if (settings.all().tray) {
      if (!tray.create()) {
        console.warn("[tray] 创建失败，已跳过");
        diagnostics.warn("tray-create-failed");
      }
    } else {
      tray.destroy();
    }
  }

  function trayMenu(): MenuItemConstructorOptions[] {
    const visible = settings.all().showPet;
    return [
      { label: "打开面板…", click: () => panel?.open("panel") },
      { label: "查看收藏…", click: () => panel?.open("feed") },
      { label: "角色…", click: () => panel?.open("library") },
      {
        label: visible ? "隐藏桌宠" : "显示桌宠",
        click: () => {
          setPetVisible(!settings.all().showPet);
          void panel?.pushStatus();
        },
      },
      { label: "设置…", click: () => panel?.open("settings") },
      { type: "separator" },
      { label: "退出", click: () => app.quit() },
    ];
  }

  ipcMain.handle("pet:character", () => host.getView());

  ipcMain.handle("pet:feed-role", () => roles.isChanging() ? undefined : roles.current()?.stamp);
  ipcMain.handle("pet:feed-drop", (_event, inputs: unknown, stamp: unknown) => petFeed.drop(inputs, stamp));
  ipcMain.handle("pet:feed-paste", (_event, stamp: unknown) => petFeed.paste(stamp));

  app.on("window-all-closed", () => {
    host.stop();
    void settings.flush();
    if (process.platform !== "darwin") app.quit();
  });
}
