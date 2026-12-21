/**
 * 面板入口。
 *
 * 八个视图 + 空态都由 `views.ts` 里的组件构建；这里只负责：
 *  1. 选真实 IPC 桥或浏览器预览桥；
 *  2. 切视图、更新左栏、更新横幅；
 *  3. 提供 toast / 导入 / 更新这三个跨视图动作。
 */

import type {
  ActionView,
  AppUpdateStatus,
  DebugStatus,
  PanelSettings,
  PanelView,
  ThemePref,
} from "../../shared/ipc";
import {
  applyAppearanceVariables,
  migrateLegacyAppearance,
  resolveAppearance,
} from "../../shared/appearance";
import { getDebugBridge } from "./preview";
import { isAgentIconDataUrl } from "../../shared/agent-icons";
import { createCapabilitiesViewV2 } from "./capabilities-view";
import { createFeedView } from "./feed-view";
import type { IconName } from "./components";
import {
  createChatView,
  createEmptyView,
  createIdentityView,
  createLibraryView,
  createPanelView,
  createPluginsView,
  createScenesView,
  createSettingsView,
  createTreeView,
  STATE_LABEL,
  type ViewContext,
  type ViewInstance,
} from "./views";

const { bridge, preview } = getDebugBridge();

const stageImage = must<HTMLImageElement>("portrait");
const stageVideo = must<HTMLVideoElement>("stage-video");
const stageEmpty = must("stage-empty");
const stageName = must("stage-name");
const stageMeta = must("stage-meta");
const previewChip = must("preview-chip");
const stageBubble = must("stage-bubble");
const stageBubbleIcon = must<HTMLImageElement>("stage-bubble-icon");
const stageBubbleSource = must("stage-bubble-source");
const stageBubbleTitle = must("stage-bubble-title");
const stageBubbleDetail = must("stage-bubble-detail");
const previewToggle = must<HTMLButtonElement>("preview-toggle");
const previewToggleLabel = must("preview-toggle-label");
const titleVersion = must("tb-version");
const titleUpdate = must<HTMLButtonElement>("tb-update");
const titleUpdateLabel = must("tb-update-label");
const titleUpdateDot = must("tb-update-dot");
const appShellEl = document.querySelector<HTMLElement>(".app-shell");
if (!appShellEl) throw new Error("缺元素 .app-shell");
const appShell = appShellEl;
const viewRoot = must("view-root");
const primaryNav = must("primary-nav");
const navActiveRole = must("nav-active-role");
const navActiveState = must("nav-active-state");
const navActiveIcon = must("nav-active-role").previousElementSibling?.querySelector("use");
const primaryNavItems = [
  ...primaryNav.querySelectorAll<HTMLButtonElement>(".primary-nav-item"),
];
const navLibraryUpdateDot = must("nav-library-update-dot");
const navUpdateDot = must("nav-update-dot");
const toastEl = must("toast");
const updateBar = must("update-bar");
const updateText = must("update-text");
const updateNotes = must("update-notes");
const appUpdateLayer = must("app-update-layer");
const appUpdateDialog = must("app-update-dialog");
const appUpdateKicker = must("app-update-kicker");
const appUpdateTitle = must("app-update-title");
const appUpdateSummary = must("app-update-summary");
const appUpdateMeta = must("app-update-meta");
const appUpdateNotes = must("app-update-notes");
const appUpdateRelease = must<HTMLButtonElement>("app-update-release");
const appUpdateClose = must<HTMLButtonElement>("app-update-close");
const appUpdateCancel = must<HTMLButtonElement>("app-update-cancel");
const appUpdateConfirm = must<HTMLButtonElement>("app-update-confirm");
const appUpdateBackdropTargets = [
  document.querySelector<HTMLElement>(".titlebar"),
  document.querySelector<HTMLElement>(".stage"),
  document.querySelector<HTMLElement>(".workbench"),
].filter((el): el is HTMLElement => el !== null);

let latest: DebugStatus | undefined;
let shown: PanelView | "empty" | undefined;
let toastTimer: number | undefined;
let previousUpdatePhase: DebugStatus["update"]["phase"] | undefined;
let suppressUpdateToast = false;
type AppUpdatePending = "check" | "download" | "install";
let appUpdatePending: AppUpdatePending | undefined;
let reportedAppUpdateError: string | undefined;
let lastAppUpdatePhase: AppUpdateStatus["phase"] | undefined;
let lastAppUpdateError: string | undefined;
let retryErrorToastPending = false;
type AppUpdateDialogAction = "download" | "install" | "open";
interface AppUpdateDialogState {
  action: AppUpdateDialogAction;
  version: string | undefined;
  canInstall: boolean;
  trigger: HTMLElement | null;
}
let updateDialogState: AppUpdateDialogState | undefined;
/** 哪一段视频加载失败过；失败时退回静态母图，不让舞台空掉。 */
let videoFailedFor: string | undefined;

const lightQuery = window.matchMedia("(prefers-color-scheme: light)");

function effectiveTheme(pref: ThemePref): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  return lightQuery.matches ? "light" : "dark";
}

function applyTheme(pref: ThemePref): void {
  document.documentElement.classList.toggle("light", effectiveTheme(pref) === "light");
}

let lastAppearanceKey = "";
function applyAppearance(settings: Pick<PanelSettings, "skin" | "pattern">): void {
  const root = document.documentElement;
  const full = settings as PanelSettings;
  const preferences =
    full.appearance ?? migrateLegacyAppearance(full.theme ?? "auto", full.skin ?? "jade", !lightQuery.matches);
  const pattern = settings.pattern ?? "none";
  // 每次状态推送都重写几十个 CSS 变量很贵；键不变就直接跳过。
  const key = `${JSON.stringify(preferences)}|${pattern}|${lightQuery.matches ? 1 : 0}`;
  if (key === lastAppearanceKey && !root.classList.contains("appearance-pending")) {
    return;
  }
  lastAppearanceKey = key;
  const resolved = resolveAppearance(preferences, !lightQuery.matches);
  applyAppearanceVariables(root, resolved);
  root.classList.remove("appearance-pending");
  root.classList.toggle("light", resolved.mode === "light");
  if (pattern === "none") delete root.dataset.pattern;
  else root.dataset.pattern = pattern;
}

lightQuery.addEventListener("change", () => {
  if (latest) applyAppearance(latest.settings);
});

// 面板隐藏/最小化时停掉舞台视频解码，重新可见时恢复；省后台 GPU/CPU。
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stageVideo.pause();
  } else if (!stageVideo.hidden && stageVideo.getAttribute("src")) {
    void stageVideo.play().catch(() => undefined);
  }
});

function must<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺元素 #${id}`);
  return el as T;
}

function toast(text: string, kind: "ok" | "error" = "ok"): void {
  toastEl.textContent = text;
  toastEl.dataset.kind = kind;
  toastEl.hidden = false;
  toastEl.dataset.on = "0";
  void toastEl.offsetWidth;
  toastEl.dataset.on = "1";
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(
    () => {
      toastEl.dataset.on = "0";
      toastEl.hidden = true;
    },
    kind === "error" ? 8000 : 4000,
  );
}

async function importPack(): Promise<void> {
  const result = await bridge.importPack();
  if (result.ok) {
    toast(result.warnings[0] ? `${result.message} · ${result.warnings[0]}` : result.message);
  } else if (!/已取消/.test(result.message)) {
    toast(result.message, "error");
  }
  render(await bridge.getStatus());
}

async function runUpdate(): Promise<void> {
  const button = document.getElementById("s-update-action") as HTMLButtonElement | null;
  if (!button || button.disabled) return;
  button.disabled = true;
  suppressUpdateToast = true;
  try {
    const checked = await bridge.checkUpdate();
    if (checked.update.blocked) {
      toast(checked.update.error ?? "更新已暂停，请先处理上次未完成的恢复事务", "error");
      render(checked);
      return;
    }
    const phase = checked.update.phase;
    if (phase === "error") {
      toast(
        checked.update.error ? `检查更新失败：${checked.update.error}` : "检查更新失败",
        "error",
      );
      render(checked);
      return;
    }
    if (phase === "available" || phase === "needs-restart") {
      const result = await bridge.applyUpdate();
      if (result.restarted) return;
      toast(result.message, result.ok ? "ok" : "error");
      render(await bridge.getStatus());
    } else {
      bridge.openUpdateFolder();
      render(checked);
    }
  } finally {
    suppressUpdateToast = false;
  }
  button.disabled = false;
}

/**
 * 回到上一版。
 *
 * 主进程会自己重启，所以这里不可能拿到“成功”之后的渲染时机；
 * 只在失败时给一句回执。
 */
async function rollbackUpdate(): Promise<void> {
  const result = await bridge.rollbackUpdate();
  if (result.restarted) return;
  if (!result.ok) toast(result.message, "error");
  render(await bridge.getStatus());
}

/**
 * 更新中每秒重渲染一次。
 *
 * 主进程只在阶段变化时推送，而界面上要显示“已用时 N 秒”——没有这个定时器，
 * 秒数会永远停在阶段切换那一刻，反而更像卡死了。
 */
let applyingTicker: number | undefined;
function syncApplyingTicker(running: boolean): void {
  if (running && applyingTicker === undefined) {
    applyingTicker = window.setInterval(() => {
      if (latest) viewCache.get("settings")?.update(latest);
    }, 1000);
  } else if (!running && applyingTicker !== undefined) {
    window.clearInterval(applyingTicker);
    applyingTicker = undefined;
  }
}

let navigationSequence = 0;
let lastPrimaryView: PanelView | undefined;

function goTo(view: PanelView, section?: string): void {
  const sequence = ++navigationSequence;
  void bridge.navigate(view)
    .then((status) => {
      if (sequence !== navigationSequence || status.view !== view) return;
      render(status);
      if (section) activeView()?.openSection?.(section);
    })
    .catch((error) => {
      if (sequence !== navigationSequence) return;
      toast(error instanceof Error ? error.message : "页面切换失败", "error");
    });
}

function goBack(fallback: PanelView, section?: string): void {
  const target = lastPrimaryView ?? fallback;
  goTo(target, target === fallback ? section : undefined);
}

const ctx: ViewContext = {
  bridge,
  toast,
  preview,
  go: goTo,
  back: goBack,
  importPack,
  runUpdate,
  rollbackUpdate,
};

const viewFactories: Record<PanelView, () => ViewInstance> = {
  panel: () => createPanelView(ctx),
  chat: () => createChatView(ctx),
  library: () => createLibraryView(ctx),
  tree: () => createTreeView(ctx),
  plugins: () => createPluginsView(ctx),
  scenes: () => createScenesView(ctx),
  identity: () => createIdentityView(ctx),
  capabilities: () => createCapabilitiesViewV2(ctx),
  feed: () => createFeedView(ctx),
  settings: () => createSettingsView(ctx),
};
const viewCache = new Map<PanelView, ViewInstance>();
const emptyView = createEmptyView(ctx);
emptyView.el.hidden = true;
viewRoot.append(emptyView.el);

/** 视图懒创建：首次访问才构建 DOM 与绑定事件，避免启动时把九个视图全建出来。 */
function viewOf(name: PanelView): ViewInstance {
  let instance = viewCache.get(name);
  if (!instance) {
    instance = viewFactories[name]();
    instance.el.hidden = true;
    viewRoot.append(instance.el);
    viewCache.set(name, instance);
  }
  return instance;
}

function targetFor(status: DebugStatus): ViewInstance | undefined {
  if (status.view === "panel" && !status.character) return emptyView;
  if (status.view === "identity") return viewOf("library");
  return viewOf(status.view);
}

function show(next: PanelView | "empty"): void {
  activeView()?.deactivate?.();
  shown = next;
  document.body.dataset.view = next;
  for (const [name, view] of viewCache) view.el.hidden = name !== next;
  emptyView.el.hidden = next !== "empty";
}

function activeView(): ViewInstance | undefined {
  if (!shown || shown === "empty") return undefined;
  return viewCache.get(shown);
}

let closePending = false;
async function closePanelSafely(): Promise<void> {
  if (closePending) return;
  closePending = true;
  try {
    const view = activeView();
    if (view?.flushDrafts) {
      const saved = await view.flushDrafts();
      if (!saved) return;
    }
    bridge.closePanel();
  } finally {
    closePending = false;
  }
}

function actionFor(character: NonNullable<DebugStatus["character"]>): ActionView | undefined {
  if (character.actionId) {
    const hit = character.actions.find((a) => a.id === character.actionId);
    if (hit) return hit;
  }
  if (character.actionFile) {
    const hit = character.actions.find((a) => a.name === character.actionFile);
    if (hit) return hit;
  }
  return character.actions.find((a) => a.group === "idle") ?? character.actions[0];
}

let stageBubbleId: string | undefined;
let stageBubbleTimer: number | undefined;

function renderStageBubble(bubble: DebugStatus["bubble"]): void {
  if (!bubble) {
    stageBubbleId = undefined;
    if (stageBubbleTimer !== undefined) window.clearTimeout(stageBubbleTimer);
    stageBubbleTimer = undefined;
    stageBubble.dataset.show = "0";
    stageBubbleIcon.removeAttribute("src");
    return;
  }
  if (bubble.id === stageBubbleId) return;
  stageBubbleId = bubble.id;
  if (stageBubbleTimer !== undefined) window.clearTimeout(stageBubbleTimer);
  stageBubbleTimer = undefined;
  const source = bubble.source?.trim() || "";
  stageBubbleTitle.textContent = bubble.title;
  stageBubbleSource.textContent = source;
  stageBubbleSource.hidden = !source;
  if (isAgentIconDataUrl(bubble.icon)) {
    stageBubbleIcon.src = bubble.icon;
    stageBubbleIcon.alt = source ? `${source} 标识` : "Agent 标识";
    stageBubbleIcon.hidden = false;
  } else {
    stageBubbleIcon.removeAttribute("src");
    stageBubbleIcon.alt = "";
    stageBubbleIcon.hidden = true;
  }
  stageBubble.dataset.agent = String(Boolean(source || bubble.icon));
  stageBubbleDetail.textContent = bubble.detail ?? "";
  stageBubbleDetail.hidden = !bubble.detail;
  stageBubble.dataset.tone = bubble.tone;
  stageBubble.dataset.show = "1";
  if (!bubble.persistent && bubble.autoHideMs && bubble.autoHideMs > 0) {
    stageBubbleTimer = window.setTimeout(() => {
      stageBubbleTimer = undefined;
      stageBubble.dataset.show = "0";
    }, bubble.autoHideMs);
  }
}

function renderStage(status: DebugStatus): void {
  renderStageBubble(status.bubble);
  const character = status.character;
  if (!character) {
    stageVideo.pause();
    stageVideo.hidden = true;
    stageImage.hidden = true;
    stageEmpty.hidden = false;
    stageName.textContent = "没有角色";
    stageMeta.textContent = "等待一个角色包";
    return;
  }

  stageEmpty.hidden = true;
  stageName.textContent = character.name;
  stageImage.alt = character.name;
  stageMeta.textContent = status.settings.showPet ? "桌面常驻 · 右下角" : "桌面已隐藏 · 只在面板里";

  const action = actionFor(character);
  const videoUrl = action?.url ?? "";
  const canPlay = videoUrl.length > 0 && videoFailedFor !== videoUrl;

  if (canPlay) {
    if (stageVideo.getAttribute("src") !== videoUrl) {
      // 先换 poster 再换 src：新视频首帧到达前不会闪一块黑。
      stageVideo.poster = character.portrait ?? "";
      stageVideo.src = videoUrl;
      stageVideo.loop = action?.loop ?? true;
    }
    stageVideo.hidden = false;
    stageImage.hidden = true;
    if (stageVideo.paused) void stageVideo.play().catch(() => undefined);
    return;
  }

  stageVideo.pause();
  stageVideo.hidden = true;
  stageImage.hidden = false;
  if (character.portrait) {
    if (stageImage.getAttribute("src") !== character.portrait) stageImage.src = character.portrait;
  } else {
    stageImage.removeAttribute("src");
  }
}

function renderUpdate(status: DebugStatus): void {
  const update = status.update;
  const action = document.getElementById("s-update-action") as HTMLButtonElement | null;
  const label = document.getElementById("s-update-action-label");
  const dot = document.getElementById("s-update-dot");

  if (action && label && dot) {
    action.dataset.phase = update.phase;
    action.disabled = update.phase === "applying" || update.phase === "applied";
    label.textContent = {
      idle: "打开目录",
      available: "立即更新",
      applying: "更新中",
      applied: "已生效",
      "needs-restart": "重启",
      "needs-install": "打开目录",
      error: "重试",
    }[update.phase];
    dot.hidden = update.phase !== "available";
  }

  updateBar.dataset.phase = update.phase;
  updateBar.hidden = update.phase === "idle" || update.phase === "applied";
  updateNotes.hidden = true;

  if (update.phase === "idle") {
    previousUpdatePhase = update.phase;
    return;
  }

  switch (update.phase) {
    case "available":
      updateText.textContent = `发现 ${update.version}（当前 ${update.current}）· 到「设置 → 软件更新」安装`;
      updateNotes.textContent = "";
      for (const line of update.notes) {
        updateNotes.append(Object.assign(document.createElement("p"), { textContent: line }));
      }
      updateNotes.hidden = update.notes.length === 0;
      break;
    case "applying":
      updateText.textContent = "正在更新…";
      break;
    case "applied":
      updateText.textContent = `已更新到 ${update.current}，无需重启`;
      break;
    case "needs-restart":
      updateText.textContent = `${update.version} 需要重启一次`;
      break;
    case "needs-install":
      updateText.textContent = "这个包改动了主程序，请换安装包";
      break;
    case "error":
      updateText.textContent = update.blocked
        ? `更新已暂停：${update.error ?? "恢复事务尚未完成"}`
        : update.error
          ? `更新失败：${update.error}`
          : "更新失败";
      break;
  }

  if (update.phase === "available" && previousUpdatePhase !== "available" && !suppressUpdateToast) {
    toast(`发现 ${update.version}，可在「设置 → 软件更新」安装`);
  }
  previousUpdatePhase = update.phase;
}

function reportAppUpdateError(message: string): void {
  if (reportedAppUpdateError === message) return;
  reportedAppUpdateError = message;
  toast(message, "error");
}

function observeAppUpdateStatus(app: AppUpdateStatus | undefined): void {
  if (!app) return;
  if (app.phase !== "error") {
    reportedAppUpdateError = undefined;
    retryErrorToastPending = false;
    lastAppUpdatePhase = app.phase;
    lastAppUpdateError = undefined;
    if (appUpdatePending === "install" && app.phase !== "ready" && app.phase !== "installing") {
      appUpdatePending = undefined;
    }
    return;
  }
  appUpdatePending = undefined;
  const changed =
    lastAppUpdatePhase !== "error" || lastAppUpdateError !== app.error || retryErrorToastPending;
  if (changed) reportAppUpdateError(`更新失败：${app.error ?? "未知错误"}`);
  retryErrorToastPending = false;
  lastAppUpdatePhase = app.phase;
  lastAppUpdateError = app.error;
}

function setUpdateDialogBackgroundInert(inert: boolean): void {
  for (const target of appUpdateBackdropTargets) {
    if (inert) target.setAttribute("inert", "");
    else target.removeAttribute("inert");
  }
}

function appendInlineReleaseText(parent: HTMLElement, text: string): void {
  const tokenPattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let cursor = 0;
  for (const match of text.matchAll(tokenPattern)) {
    const index = match.index ?? 0;
    if (index > cursor) parent.append(document.createTextNode(text.slice(cursor, index)));
    const token = match[0];
    if (token.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else {
      const strong = document.createElement("strong");
      appendInlineReleaseText(strong, token.slice(2, -2));
      parent.append(strong);
    }
    cursor = index + token.length;
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

function renderReleaseNotes(notes: string | undefined): void {
  appUpdateNotes.replaceChildren();
  const text = notes?.trim();
  if (!text) {
    const empty = document.createElement("p");
    empty.className = "app-update-notes-empty";
    empty.textContent = "该版本未附带详细更新说明，可前往发布页查看完整内容。";
    appUpdateNotes.append(empty);
    return;
  }

  let paragraph: string[] = [];
  let list: HTMLElement | undefined;
  let listTag: "ul" | "ol" | undefined;
  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    const p = document.createElement("p");
    appendInlineReleaseText(p, paragraph.join(" "));
    appUpdateNotes.append(p);
    paragraph = [];
  };
  const flushList = (): void => {
    list = undefined;
    listTag = undefined;
  };

  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trimEnd();
    if (/^\s*```/.test(line)) {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (heading) {
      flushParagraph();
      flushList();
      const el = document.createElement(
        heading[0].trimStart().startsWith("# ") || heading[0].trimStart().startsWith("## ")
          ? "h4"
          : "h5",
      );
      appendInlineReleaseText(el, heading[1] ?? "");
      appUpdateNotes.append(el);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    const bullet = line.match(/^\s{0,3}[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s{0,3}\d+[.)]\s+(.+)$/);
    if (bullet || ordered) {
      flushParagraph();
      const tag = bullet ? "ul" : "ol";
      if (!list || listTag !== tag) {
        list = document.createElement(tag);
        listTag = tag;
        appUpdateNotes.append(list);
      }
      const li = document.createElement("li");
      appendInlineReleaseText(li, (bullet?.[1] ?? ordered?.[1]) ?? "");
      list.append(li);
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushList();
}

function formatReleaseDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(date);
}

function dialogActionFor(app: AppUpdateStatus): AppUpdateDialogAction | undefined {
  if (app.phase === "available") return "download";
  if (app.phase === "ready") return app.canInstall ? "install" : "open";
  return undefined;
}

function dialogActionIsCurrent(app: AppUpdateStatus, state: AppUpdateDialogState): boolean {
  if (dialogActionFor(app) !== state.action) return false;
  if (app.canInstall !== state.canInstall) return false;
  return (app.latestVersion ?? undefined) === (state.version ?? undefined);
}

function openAppUpdateDialog(app: AppUpdateStatus): void {
  const action = dialogActionFor(app);
  if (!action || updateDialogState) return;
  updateDialogState = {
    action,
    version: app.latestVersion,
    canInstall: app.canInstall,
    trigger: titleUpdate,
  };
  const version = app.latestVersion ? `v${app.latestVersion}` : "更新";
  appUpdateKicker.textContent = action === "download" ? "应用更新" : "更新已下载";
  appUpdateTitle.textContent =
    action === "download"
      ? `发现新版本 ${version}`
      : action === "install"
        ? `重启并安装 ${version}`
        : `打开 ${version} 安装包`;
  appUpdateSummary.textContent =
    action === "download"
      ? `当前版本 v${app.currentVersion}。确认后会开始下载更新，完成后还会再次确认是否重启安装。`
      : action === "install"
        ? `${version} 已下载完成。确认后灵坞将退出并自动完成安装，随后启动新版本。`
        : `${version} 已下载完成。确认后会打开安装包，请按安装向导完成更新。`;
  const meta: string[] = [];
  if (app.latestVersion) meta.push(`目标版本 v${app.latestVersion}`);
  meta.push(`当前版本 v${app.currentVersion}`);
  if (app.releaseName) meta.push(app.releaseName);
  const releaseDate = formatReleaseDate(app.releaseDate);
  if (releaseDate) meta.push(`发布于 ${releaseDate}`);
  appUpdateMeta.textContent = meta.join(" · ");
  appUpdateMeta.hidden = meta.length === 0;
  appUpdateConfirm.textContent =
    action === "download" ? "下载更新" : action === "install" ? "重启并安装" : "打开安装包";
  appUpdateConfirm.disabled = false;
  renderReleaseNotes(app.releaseNotes);

  appUpdateLayer.hidden = false;
  setUpdateDialogBackgroundInert(true);
  titleUpdate.setAttribute("aria-expanded", "true");
  appUpdateCancel.focus();
}

function closeAppUpdateDialog(restoreFocus: boolean): void {
  if (!updateDialogState) return;
  const { trigger } = updateDialogState;
  updateDialogState = undefined;
  appUpdateLayer.hidden = true;
  appUpdateConfirm.disabled = false;
  setUpdateDialogBackgroundInert(false);
  titleUpdate.setAttribute("aria-expanded", "false");
  if (restoreFocus && trigger?.isConnected) trigger.focus();
}

function syncAppUpdateDialog(app: AppUpdateStatus | undefined): void {
  const state = updateDialogState;
  if (!state) return;
  if (app && dialogActionIsCurrent(app, state)) return;
  const restoreFocus = appUpdateDialog.contains(document.activeElement);
  closeAppUpdateDialog(restoreFocus);
}

function focusableDialogControls(): HTMLButtonElement[] {
  return [...appUpdateDialog.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
}

function handleUpdateDialogKeydown(event: KeyboardEvent): void {
  if (!updateDialogState) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeAppUpdateDialog(true);
    return;
  }
  if (event.key !== "Tab") return;
  const controls = focusableDialogControls();
  if (controls.length === 0) {
    event.preventDefault();
    appUpdateDialog.focus();
    return;
  }
  const first = controls[0]!;
  const last = controls[controls.length - 1]!;
  if (document.activeElement === appUpdateDialog) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function confirmAppUpdateDialog(): void {
  const state = updateDialogState;
  if (!state || appUpdatePending) return;
  const app = latest?.appUpdate;
  if (!app || !dialogActionIsCurrent(app, state)) {
    closeAppUpdateDialog(true);
    if (app) applyAppUpdate(app);
    return;
  }
  appUpdateConfirm.disabled = true;
  closeAppUpdateDialog(false);
  void runTitlebarUpdate(state.action === "download" ? "download" : "install");
}

function applyAppUpdate(next: AppUpdateStatus | undefined): void {
  if (!next || !latest) return;
  latest = { ...latest, appUpdate: next };
  observeAppUpdateStatus(next);
  syncAppUpdateDialog(next);
  renderTitlebar(latest);
}

function render(status: DebugStatus): void {
  if (status.statusRevision !== undefined && latest?.statusRevision !== undefined && status.statusRevision < latest.statusRevision) return;
  latest = status;
  applyTheme(status.settings.theme);
  applyAppearance(status.settings);
  renderStage(status);
  // 放在 renderStage 之后：收起时要压住刚被 renderStage 重新播放的视频
  applyPreviewCollapsed(status.settings.previewCollapsed === true);
  renderUpdate(status);
  observeAppUpdateStatus(status.appUpdate);
  syncAppUpdateDialog(status.appUpdate);
  renderTitlebar(status);
  renderPrimaryNav(status);
  // 更新中要让“已用时”每秒跳动，否则秒数停在阶段切换那一刻，看着像卡死
  syncApplyingTicker(status.update.phase === "applying");


  const target = targetFor(status);
  if (!target) return;
  const key =
    target === emptyView
      ? "empty"
      : target === viewCache.get("library")
        ? "library"
        : status.view;
  if (shown !== key) show(key);
  target.update(status);
  if (shown === "chat") {
    void target.refresh?.();
  }
  (window as unknown as { __PANEL_BOOTED__: boolean }).__PANEL_BOOTED__ = true;
}

function renderPrimaryNav(status: DebugStatus): void {
  // 深层页沿用父级入口：状态树属于角色库，免得主导航突然全部失焦。
  const activeView: PanelView =
    status.view === "tree" || status.view === "identity" ? "library" : status.view;
  if (activeView !== "scenes") lastPrimaryView = activeView;
  for (const item of primaryNavItems) {
    const active = item.dataset.primaryNav === activeView;
    item.classList.toggle("active", active);
    if (active) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  navLibraryUpdateDot.hidden = !status.characterUpdates.entries.some(
    (entry) => entry.phase === "available" || entry.phase === "ready",
  );
  navUpdateDot.hidden = status.update.phase !== "available";
  const activeRole = status.roleInstances?.find((item) => item.active);
  navActiveRole.textContent =
    activeRole?.identityName || activeRole?.packageName || status.character?.name || "未激活数字人";
  navActiveState.textContent = activeRole
    ? `${activeRole.personaName ?? "未设性格"} · ${STATE_LABEL[status.state]?.name ?? status.state}`
    : "选择一个数字人开始";
  const roleIcon: IconName = activeRole?.identityId ? "user" : "paw";
  navActiveIcon?.setAttribute("href", `#i-${roleIcon}`);
}

/**
 * 标题栏里的版本号与更新按钮。
 *
 * 这两样以前散在设置的「关于」「更新」里；放到标题栏后任何页面都能看到当前版本
 * 与是否有新版本，点按钮即可检查 / 下载 / 重启安装。
 */
function renderTitlebar(status: DebugStatus): void {
  const version = status.effectiveVersion ?? status.appVersion;
  titleVersion.textContent = version ? `v${version}` : "";
  titleVersion.hidden = !version;

  const app = status.appUpdate;
  if (!app) {
    titleUpdate.hidden = true;
    return;
  }
  titleUpdate.hidden = false;
  titleUpdateDot.hidden = app.phase !== "available" || appUpdatePending !== undefined;

  let label = "检查更新";
  let hint = "检查应用更新";
  let disabled = false;
  switch (app.phase) {
    case "checking":
      label = "检查中";
      hint = "正在检查更新…";
      disabled = true;
      break;
    case "available":
      label = `更新 v${app.latestVersion ?? ""}`.trim();
      hint = "发现新版本，点击查看更新内容并确认下载";
      break;
    case "downloading":
      label = `下载中 ${app.progress ?? 0}%`;
      hint = "正在下载更新";
      disabled = true;
      break;
    case "ready":
      label = app.canInstall ? "重启安装" : "打开安装包";
      hint = app.canInstall
        ? "更新已下载，点击查看更新内容并确认重启安装"
        : "更新已下载到“下载”，点击查看更新内容并确认打开安装包";
      break;
    case "installing":
      label = "安装中";
      hint = "正在重启安装…";
      disabled = true;
      break;
    case "not-available":
      label = "已是最新";
      hint = "已是最新版本，点击重新检查";
      break;
    case "error":
      label = "重试";
      hint = `更新失败：${app.error ?? "未知错误"}`;
      break;
  }
  if (appUpdatePending === "check") {
    label = "检查中";
    hint = "正在检查更新…";
  } else if (appUpdatePending === "download" && app.phase === "available") {
    label = "准备下载";
    hint = "正在准备下载更新…";
  } else if (appUpdatePending === "install" && app.phase !== "installing") {
    label = app.canInstall ? "安装中" : "正在打开";
    hint = app.canInstall ? "正在启动安装器并重启…" : "正在打开安装包…";
  }
  if (appUpdatePending !== undefined) disabled = true;
  titleUpdateLabel.textContent = label;
  titleUpdate.title = hint;
  titleUpdate.dataset.phase = app.phase;
  titleUpdate.setAttribute(
    "aria-haspopup",
    app.phase === "available" || app.phase === "ready" ? "dialog" : "false",
  );
  titleUpdate.setAttribute("aria-expanded", String(updateDialogState !== undefined));
  titleUpdate.disabled = disabled;
}

/** 收起/展开左侧角色预览；视频只在展开时播放，收起后不白耗解码。 */
function applyPreviewCollapsed(collapsed: boolean): void {
  appShell.classList.toggle("preview-collapsed", collapsed);
  previewToggle.setAttribute("aria-pressed", String(collapsed));
  const label = collapsed ? "展开角色预览" : "收起角色预览";
  previewToggle.setAttribute("aria-label", label);
  previewToggle.title = label;
  previewToggleLabel.textContent = collapsed ? "展开预览" : "收起预览";
  if (collapsed) {
    stageVideo.pause();
  } else if (!stageVideo.hidden && stageVideo.getAttribute("src")) {
    void stageVideo.play().catch(() => undefined);
  }
}

function wire(): void {
  for (const item of primaryNavItems) {
    item.addEventListener("click", () => {
      const view = item.dataset.primaryNav as PanelView | undefined;
      if (view) goTo(view);
    });
  }
  primaryNav.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const current = primaryNavItems.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? primaryNavItems.length - 1
          : (current + (event.key === "ArrowRight" ? 1 : -1) + primaryNavItems.length) %
            primaryNavItems.length;
    primaryNavItems[next]?.focus();
  });
  titleUpdate.addEventListener("click", handleTitlebarUpdateClick);
  appUpdateClose.addEventListener("click", () => closeAppUpdateDialog(true));
  appUpdateCancel.addEventListener("click", () => closeAppUpdateDialog(true));
  appUpdateConfirm.addEventListener("click", confirmAppUpdateDialog);
  appUpdateRelease.addEventListener("click", () => bridge.openAppRelease());
  appUpdateLayer.addEventListener("click", (event) => {
    if (event.target === appUpdateLayer) closeAppUpdateDialog(true);
  });
  appUpdateLayer.addEventListener("keydown", handleUpdateDialogKeydown);
  must<HTMLButtonElement>("win-minimize").addEventListener("click", () => bridge.minimizePanel());
  must<HTMLButtonElement>("win-close").addEventListener("click", () => {
    void closePanelSafely();
  });
  previewToggle.addEventListener("click", () => {
    const next = !(latest?.settings.previewCollapsed ?? false);
    if (latest) latest = { ...latest, settings: { ...latest.settings, previewCollapsed: next } };
    applyPreviewCollapsed(next);
    void bridge.setPreviewCollapsed(next);
  });
  previewChip.hidden = !preview;
  if (preview) {
    previewChip.textContent = "浏览器预览 · 交互为模拟";
    document.documentElement.dataset.preview = "1";
    const fitPreview = (): void => {
      const scale = Math.min(1, window.innerWidth / 1000, window.innerHeight / 640);
      appShell.style.setProperty("zoom", String(scale));
    };
    fitPreview();
    window.addEventListener("resize", fitPreview);
  }
  stageVideo.addEventListener("error", () => {
    const failed = stageVideo.getAttribute("src") ?? "";
    if (!failed) return;
    videoFailedFor = failed;
    stageVideo.pause();
    stageVideo.hidden = true;
    const character = latest?.character;
    if (character?.portrait && stageImage.getAttribute("src") !== character.portrait) {
      stageImage.src = character.portrait;
    }
    stageImage.hidden = false;
  });
}

function handleTitlebarUpdateClick(): void {
  const app = latest?.appUpdate;
  if (!app || titleUpdate.disabled || appUpdatePending !== undefined || updateDialogState) return;
  if (app.phase === "checking" || app.phase === "downloading" || app.phase === "installing") return;
  if (app.phase === "available" || app.phase === "ready") {
    openAppUpdateDialog(app);
    return;
  }
  void runTitlebarUpdate();
}

async function runTitlebarUpdate(requestedAction?: AppUpdatePending): Promise<void> {
  const app = latest?.appUpdate;
  if (!app || titleUpdate.disabled || appUpdatePending !== undefined) return;
  if (app.phase === "checking" || app.phase === "downloading" || app.phase === "installing") return;

  const action: AppUpdatePending =
    requestedAction ??
    (app.phase === "available" ? "download" : app.phase === "ready" ? "install" : "check");
  appUpdatePending = action;
  if (app.phase === "error") retryErrorToastPending = true;
  reportedAppUpdateError = undefined;
  if (latest) renderTitlebar(latest);

  let keepPending = false;
  try {
    if (action === "install") {
      const ok = await bridge.installAppUpdate();
      if (ok) {
        let fresh: DebugStatus | undefined;
        try {
          fresh = await bridge.getStatus();
        } catch {
          /* 成功退出期间查询可能中断，按原平台语义收尾 */
        }
        if (fresh) {
          appUpdatePending = undefined;
          render(fresh);
          return;
        }
        if (!app.canInstall) {
          appUpdatePending = undefined;
          if (latest) renderTitlebar(latest);
          return;
        }
        // 安装器启动后应用很快退出；若状态查询来不及完成，先用本地锁阻止重复点击，
        // 真正的 error 推送仍会由 observeAppUpdateStatus 解除锁。
        keepPending = true;
        if (latest?.appUpdate) {
          latest = {
            ...latest,
            appUpdate: { ...latest.appUpdate, phase: "installing", error: undefined },
          };
        }
        if (latest) renderTitlebar(latest);
        return;
      }
      appUpdatePending = undefined;
      let fresh: DebugStatus | undefined;
      try {
        fresh = await bridge.getStatus();
      } catch {
        /* 状态查询失败时仍要把操作锁释放掉 */
      }
      if (fresh) render(fresh);
      else if (latest) renderTitlebar(latest);
      const current = (fresh ?? latest)?.appUpdate;
      if (!preview && current?.phase !== "error") {
        reportAppUpdateError(current?.error ? `安装失败：${current.error}` : "安装失败：安装器没有启动，请重试");
      }
      return;
    }

    const next = action === "download" ? await bridge.downloadAppUpdate() : await bridge.checkAppUpdate();
    if (appUpdatePending === action) appUpdatePending = undefined;
    if (next) applyAppUpdate(next);
    else if (latest) renderTitlebar(latest);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const label = action === "download" ? "下载失败" : action === "install" ? "安装失败" : "检查更新失败";
    reportAppUpdateError(`${label}：${reason}`);
  } finally {
    if (!keepPending && appUpdatePending === action) {
      appUpdatePending = undefined;
      if (latest) renderTitlebar(latest);
    }
  }
}

async function boot(): Promise<void> {
  wire();
  window.addEventListener("beforeunload", (event) => {
    if (activeView()?.hasUnsavedDrafts?.()) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  const stopStatus = bridge.onStatus((status) => render(status));
  const stopToast = bridge.onToast((entry) => toast(entry.text, entry.kind));
  window.addEventListener("pagehide", () => {
    stopStatus();
    stopToast();
  }, { once: true });
  render(await bridge.getStatus());
}

// UI 审计与预览脚本共用这两个钩子。
(window as unknown as { __toast?: typeof toast }).__toast = toast;
(window as unknown as { __PREVIEW__?: boolean }).__PREVIEW__ = preview;

void boot();
