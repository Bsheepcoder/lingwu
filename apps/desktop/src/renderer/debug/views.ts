/**
 * 六个视图 + 空态。
 *
 * 每个视图都返回 `{ el, update(status) }`：结构只建一次，状态推送只改文本、
 * 属性和列表内容。这样滑条拖动不会被 100ms 一次的状态推送重建。
 */

import type {
  CharacterSummary,
  CharacterUpdateBehavior,
  CharacterUpdateEntry,
  DebugBridge,
  DebugStatus,
  GitHubSyncConfig,
  PanelView,
  SceneView,
  ThemePref,
  UnifiedState,
} from "../../shared/ipc";
import {
  badge,
  button,
  card,
  divider,
  dot,
  emptyState,
  h,
  icon,
  iconButton,
  linkRow,
  navTile,
  pageHeader,
  rowButton,
  sectionLabel,
  segmented,
  settingRow,
  slider,
  textField,
  toggle,
} from "./components";

export interface ViewContext {
  bridge: DebugBridge;
  toast: (text: string, kind?: "ok" | "error") => void;
  go: (view: PanelView) => void;
  importPack: () => Promise<void>;
  /** 打开目录 / 应用已发现的更新，两件事由它自己分派。 */
  runUpdate: () => Promise<void>;
  /** 回到上一版（会重启）。 */
  rollbackUpdate: () => Promise<void>;
}

export interface ViewInstance {
  el: HTMLElement;
  update: (status: DebugStatus) => void;
}

export const STATE_LABEL: Record<UnifiedState, { name: string; gloss: string }> = {
  offline: { name: "未连接", gloss: "还没有 Agent 接入" },
  idle: { name: "待机", gloss: "没新消息，就坐着" },
  thinking: { name: "思考", gloss: "在琢磨，别催" },
  working: { name: "干活", gloss: "真的在忙" },
  waiting: { name: "等你", gloss: "它需要你" },
  done: { name: "完成", gloss: "刚收尾" },
  paused: { name: "暂停", gloss: "被叫停了" },
  error: { name: "出错", gloss: "出事了" },
};

const GROUP_LABEL: Record<string, string> = {
  idle: "待机",
  think: "思考",
  work: "工作",
  rest: "休息",
  alert: "反馈",
  done: "完成",
  error: "出错",
  offline: "未连接",
};

const GROUP_ORDER = ["idle", "think", "work", "rest", "alert", "done", "error", "offline"];

const groupLabel = (group: string): string => GROUP_LABEL[group] ?? group;

const groupOrder = (group: string): number => {
  const index = GROUP_ORDER.indexOf(group);
  return index === -1 ? GROUP_ORDER.length : index;
};

const sortGroups = (groups: string[]): string[] => [...groups].sort((a, b) => groupOrder(a) - groupOrder(b));

const makeView = (view: PanelView): HTMLElement =>
  h("section", { class: `view view-${view}`, dataset: { view } });

const listFor = (status: DebugStatus): CharacterSummary[] =>
  [...status.characters].sort((a, b) => Number(b.builtin) - Number(a.builtin) || Number(b.active) - Number(a.active));

function thumbnail(summary: CharacterSummary): HTMLElement {
  if (summary.portrait) {
    const img = h("img", { class: "entry-thumb" });
    img.src = summary.portrait;
    img.alt = "";
    return img;
  }
  const placeholder = h("span", { class: "entry-thumb entry-thumb-empty" });
  placeholder.append(icon("paw", 24));
  return placeholder;
}

function characterEntry(summary: CharacterSummary, ctx: ViewContext): HTMLButtonElement {
  const row = rowButton({
    class: `entry${summary.active ? " active" : ""}`,
    label: `${summary.name}${summary.active ? "，正在使用" : "，切换到这个角色"}`,
  });
  row.append(thumbnail(summary));

  const sourceLabel =
    summary.meta.source === "builtin"
      ? "内置角色"
      : summary.meta.source === "sync"
        ? "同步"
        : summary.meta.source === "remote"
          ? "远程更新"
          : "已导入";
  const version = summary.meta.version ? ` v${summary.meta.version}` : "";
  const copy = h("span", { class: "entry-copy" });
  copy.append(h("span", { class: "entry-name", text: summary.name }));
  copy.append(
    h("span", {
      class: "entry-note",
      text: `${sourceLabel}${version} · ${
        summary.groups.length ? sortGroups(summary.groups).map(groupLabel).join(" / ") : "没有动作"
      }`,
    }),
  );
  copy.append(
    h("span", {
      class: "entry-stats",
      text: `${summary.sceneCount} 个场景 · ${summary.actions} 段动作${summary.canRollback ? " · 可回退" : ""}`,
    }),
  );
  row.append(copy);

  if (summary.active) {
    const live = h("span", { class: "entry-live" });
    live.append(dot("live"));
    live.append(h("span", { text: "使用中" }));
    row.append(live);
  } else {
    row.append(h("span", { class: "entry-switch", text: "切换" }));
    row.append(icon("right", 14));
    row.addEventListener("click", () => void ctx.bridge.useCharacter(summary.id));
  }
  return row;
}

function formatTime(ts: number | undefined): string {
  return ts ? new Date(ts).toLocaleString() : "—";
}

/** 标题在上、控件在下：给输入框较多的设置用，避免标题被挤成竖排。 */
function fieldBlock(title: string, sub: string | undefined, ...controls: (Node | string)[]): HTMLElement {
  const el = h("div", { class: "setting-block" });
  const copy = h("div", { class: "setting-copy" });
  copy.append(h("p", { class: "setting-title", text: title }));
  if (sub !== undefined) copy.append(h("p", { class: "setting-sub", text: sub }));
  const row = h("div", { class: "field-row" });
  for (const c of controls) if (c) row.append(c);
  el.append(copy, row);
  return el;
}

async function copyText(text: string, ctx: ViewContext): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    ctx.toast("已复制");
  } catch {
    ctx.toast("复制失败，请手动选择", "error");
  }
}

/** 一条"可更新角色"：名字/版本 + 当前阶段 + 操作按钮。 */
function characterUpdateRow(entry: CharacterUpdateEntry, ctx: ViewContext): HTMLElement {
  const row = h("div", { class: "char-update-row" });
  const copy = h("div", { class: "char-update-copy" });
  copy.append(h("span", { class: "char-update-name", text: `${entry.name} ${entry.version}` }));
  const detail =
    entry.error ??
    (entry.phase === "downloading"
      ? "正在下载"
      : entry.phase === "ready"
        ? "已下载，可以安装"
        : entry.phase === "applying"
          ? "正在安装"
          : entry.phase === "checking"
            ? "检查中"
            : (entry.notes[0] ?? "有新版本"));
  copy.append(h("span", { class: "char-update-note", text: detail }));
  row.append(copy);

  if (entry.phase === "available" || entry.phase === "ready" || entry.phase === "error") {
    const label = entry.phase === "error" ? "重试" : entry.phase === "ready" ? "安装" : "更新";
    const btn = button({
      label,
      variant: "field",
      onClick: () => {
        btn.disabled = true;
        void ctx.bridge.applyCharacterUpdate(entry.id).then((r) => {
          ctx.toast(r.message, r.ok ? "ok" : "error");
          btn.disabled = false;
        });
      },
    });
    row.append(btn);
  } else {
    row.append(h("span", { class: "char-update-phase", text: "处理中" }));
  }
  return row;
}

function sceneCard(
  scene: SceneView,
  activeId: string | undefined,
  onPlay: (actionId: string) => void,
): HTMLElement {
  const el = h("section", { class: `scene-card${scene.required ? "" : " custom"}` });
  const head = h("header", { class: "scene-head" });
  head.append(h("h2", { class: "scene-title", text: scene.label }));
  head.append(badge(scene.required ? "必备" : "自定义", scene.required ? "default" : "muted"));
  head.append(h("span", { class: "scene-count", text: `${scene.actions.length} 段` }));
  el.append(head);

  if (scene.actions.length === 0) {
    const empty = h("div", { class: "scene-blank" });
    empty.append(h("p", { class: "scene-blank-title", text: "此场景暂无动作" }));
    empty.append(
      h("p", {
        class: "scene-blank-note",
        text: scene.required ? "运行时自动回落到待机" : "自定义场景不会被路由选中",
      }),
    );
    el.append(empty);
    return el;
  }

  const list = h("div", { class: "scene-actions" });
  for (const action of scene.actions) {
    const playing = activeId === action.id;
    const row = h("button", {
      class: `scene-action${playing ? " active" : ""}`,
      type: "button",
      ariaLabel: `试播「${action.name}」`,
      title: "点击试播，面板与桌面角色一起切换",
    });
    row.addEventListener("click", () => onPlay(action.id));
    row.append(icon("play", 12));
    const name = h("span", { class: "scene-action-name", text: action.name });
    row.append(name);
    if (playing) {
      const live = h("span", { class: "scene-live" });
      live.append(dot("live"));
      live.append(h("span", { text: "正在播" }));
      row.append(live);
    }
    row.append(h("span", { class: "scene-loop", text: action.loop ? "循环" : "单次" }));
    list.append(row);
  }
  el.append(list);
  return el;
}

// ── 面板 ────────────────────────────────────────────────

export function createPanelView(ctx: ViewContext): ViewInstance {
  const el = makeView("panel");
  const body = h("div", { class: "panel-body" });

  const hero = h("header", { class: "panel-hero" });
  const statusLine = h("div", { class: "status-line" });
  const statusDot = dot();
  statusLine.append(statusDot, h("span", { id: "p-state", class: "status-name", text: "未连接" }));
  statusLine.append(h("span", { id: "p-gloss", class: "status-gloss", text: "还没有 Agent 接入" }));
  hero.append(statusLine);
  hero.append(h("h1", { id: "p-name", class: "hero-title", text: "—" }));
  hero.append(h("p", { id: "p-meta", class: "hero-meta", text: "内测版" }));
  hero.append(h("p", { id: "p-desc", class: "hero-desc", text: "" }));
  body.append(hero);

  const now = h("section", { class: "now-strip" });
  const nowLive = dot("live");
  now.append(nowLive, h("span", { class: "now-label", text: "正在播" }));
  now.append(h("span", { id: "p-now", class: "now-value", text: "—" }));
  now.append(h("span", { id: "p-now-group", class: "now-group", text: "" }));
  body.append(now);

  const nav = h("nav", { class: "nav-grid", ariaLabel: "面板入口" });
  const library = navTile({
    view: "library",
    icon: "library",
    label: "角色库",
    note: "1 个角色",
    noteId: "p-count",
    onClick: () => ctx.go("library"),
  });
  const scenes = navTile({
    view: "scenes",
    icon: "scene",
    label: "场景动作",
    note: "—",
    noteId: "p-scenes",
    onClick: () => ctx.go("scenes"),
  });
  const plugins = navTile({
    view: "plugins",
    icon: "puzzle",
    label: "插件",
    note: "即将开放",
    onClick: () => ctx.go("plugins"),
  });
  const settingsTile = navTile({
    view: "settings",
    icon: "sliders",
    label: "设置",
    note: "外观与调试",
    noteId: "p-settings-note",
    dotId: "p-update-dot",
    onClick: () => ctx.go("settings"),
  });
  nav.append(library.el, scenes.el, plugins.el, settingsTile.el);
  body.append(nav);
  el.append(body);

  return {
    el,
    update(status: DebugStatus) {
      const label = STATE_LABEL[status.state];
      statusDot.classList.toggle("live", status.state !== "offline");
      $text("p-state", label.name);
      $text("p-gloss", label.gloss);

      const character = status.character;
      const summary = character ? status.characters.find((c) => c.id === character.id) : undefined;
      $text("p-name", character?.name ?? "—");
      $text(
        "p-meta",
        character ? (summary?.builtin ? "内置角色 · 内测版" : "已导入 · 内测版") : "还没有角色",
      );
      $text(
        "p-desc",
        character
          ? status.state === "offline"
            ? "还没接入 Agent，先按待机动画演示；拖到哪儿就记在哪儿。"
            : "住在桌面右下角，拖到哪儿就记在哪儿。"
          : "导入一个角色包，它就会出现在桌面上。",
      );
      $text("p-now", character ? status.actionFile ?? "—" : "—");
      $text("p-now-group", status.group ? groupLabel(status.group) : "");

      library.setNote(`${status.characters.length} 个角色`);
      scenes.setNote(character ? `${character.scenes.length} 个场景` : "先导入角色");
      const hasUpdate = status.update.phase === "available";
      settingsTile.setNote(hasUpdate ? "有更新" : "外观与调试");
      settingsTile.setDot(hasUpdate);
    },
  };
}

// ── 角色库 ──────────────────────────────────────────────

export function createLibraryView(ctx: ViewContext): ViewInstance {
  const el = makeView("library");
  const header = pageHeader({
    title: "角色库",
    note: "—",
    backLabel: "面板",
    onBack: () => ctx.go("panel"),
  });
  const list = h("div", { id: "l-list", class: "view-scroll library-list" });
  const foot = h("p", {
    class: "view-foot",
    text: "导入的包优先于内置角色；导入失败不会改变当前正在用的角色。",
  });
  el.append(header.el, list, foot);

  return {
    el,
    update(status: DebugStatus) {
      header.setNote(`${status.characters.length} 个 · 内置 ${status.characters.filter((c) => c.builtin).length}`);
      list.textContent = "";
      for (const summary of listFor(status)) list.append(characterEntry(summary, ctx));

      const importRow = rowButton({
        class: "entry entry-import",
        label: "导入角色包",
        onClick: () => void ctx.importPack(),
      });
      const plus = h("span", { class: "entry-thumb entry-thumb-empty" });
      plus.append(icon("plus", 24));
      importRow.append(plus);
      const copy = h("span", { class: "entry-copy" });
      copy.append(h("span", { class: "entry-name", text: "导入角色包" }));
      copy.append(h("span", { class: "entry-note", text: "选一个 zip 或 petpkg，立刻换成本人" }));
      importRow.append(copy, h("span", { class: "entry-tail", text: "zip / petpkg" }));
      list.append(importRow);
    },
  };
}

// ── 场景动作 ────────────────────────────────────────────

export function createScenesView(ctx: ViewContext): ViewInstance {
  const el = makeView("scenes");
  const header = pageHeader({
    title: "场景动作",
    note: "—",
    backLabel: "面板",
    onBack: () => ctx.go("panel"),
  });
  const list = h("div", { id: "sc-list", class: "view-scroll scene-list" });
  const foot = h("p", {
    class: "view-foot",
    text: "四个基础场景会随包提供；某个场景没有动作时，会自动回落到待机。一个场景可以挂多段动作，运行时从中挑一段播放。",
  });
  el.append(header.el, list, foot);

  return {
    el,
    update(status: DebugStatus) {
      const character = status.character;
      if (!character) {
        header.setNote("—");
        list.textContent = "";
        list.append(
          emptyState({
            icon: "scene",
            title: "还没有角色",
            note: "先导入一个角色包，这里才会列出它的场景。",
          }),
        );
        return;
      }
      header.setNote(`${character.scenes.length} 个场景 · ${character.actions.length} 段动作`);
      list.textContent = "";
      for (const scene of character.scenes) {
        list.append(sceneCard(scene, status.actionId, (id) => void ctx.bridge.playAction(id)));
      }
    },
  };
}

// ── 插件 ────────────────────────────────────────────────

export function createPluginsView(ctx: ViewContext): ViewInstance {
  const el = makeView("plugins");
  const header = pageHeader({
    title: "插件",
    note: "暂未开放",
    backLabel: "面板",
    onBack: () => ctx.go("panel"),
  });
  const body = h("div", { class: "view-scroll plugin-body" });
  body.append(
    emptyState({
      icon: "puzzle",
      title: "还没有插件",
      note: "接入 Agent 之后，可以在这里管理你的插件。现在不需要配置。",
    }),
  );
  const foot = h("p", {
    class: "view-foot",
    text: "插件功能还未开放。这里不会出现商店、下载或需要登录的入口。",
  });
  el.append(header.el, body, foot);
  return { el, update: () => undefined };
}

// ── 设置 ────────────────────────────────────────────────

const UPDATE_LABEL: Record<DebugStatus["update"]["phase"], string> = {
  idle: "打开目录",
  available: "立即更新",
  applying: "更新中",
  applied: "已生效",
  "needs-restart": "重启",
  "needs-install": "打开目录",
  error: "重试",
};

/**
 * 阶段名。"更新中"这三个字在卡住时什么都不说明，所以 applying 时换成具体一步。
 * 对照 open-vetta：它把“90% 之后是本地准备而非网络”写进产物语义，
 * 目的是让用户报告的问题能直接定位到某一层。
 */
const STAGE_LABEL: Record<NonNullable<DebugStatus["update"]["stage"]>, string> = {
  extract: "解压文件",
  characters: "安装角色",
  swap: "替换渲染层",
  state: "收尾",
};

export function createSettingsView(ctx: ViewContext): ViewInstance {
  const el = makeView("settings");
  const header = pageHeader({
    title: "设置",
    note: "外观、桌面行为与更新",
    backLabel: "面板",
    onBack: () => ctx.go("panel"),
  });

  const theme = segmented<ThemePref>({
    value: "auto",
    ariaLabel: "外观",
    options: [
      { value: "auto", label: "跟随", icon: "monitor" },
      { value: "light", label: "亮", icon: "sun" },
      { value: "dark", label: "暗", icon: "moon" },
    ],
    onChange: (value) => void ctx.bridge.setTheme(value),
  });
  const themeRow = settingRow({
    id: "s-theme",
    title: "外观",
    sub: "跟随系统时，随系统深浅自动切换",
    control: theme.el,
  });

  const scale = slider({
    id: "s-scale",
    label: "角色比例",
    value: 50,
    onInput: (value) => void ctx.bridge.setScale(value),
    onCommit: (value) => void ctx.bridge.setScale(value),
  });
  const scaleControl = h("div", { class: "range-control" });
  scaleControl.append(h("span", { class: "range-end", text: "小" }), scale.el, h("span", { class: "range-end", text: "大" }));

  let autostart!: { el: HTMLButtonElement; set: (on: boolean) => void };
  let last: DebugStatus | undefined;
  autostart = toggle({
    id: "s-autostart",
    label: "开机自启",
    onChange: (on) => {
      if (!last?.autostartEffective) {
        autostart.set(!on);
        ctx.toast("安装版才能设置开机自启", "error");
        return;
      }
      void ctx.bridge.setAutostart(on);
    },
  });
  const autostartSub = h("p", { id: "s-autostart-sub", class: "setting-sub", text: "安装版可用" });
  const autostartRow = settingRow({ title: "开机自启", control: autostart.el });
  autostartRow.querySelector(".setting-copy")!.append(autostartSub);

  const tray = toggle({
    id: "s-tray",
    label: "显示托盘图标",
    onChange: (on) => void ctx.bridge.setTray(on),
  });
  const traySub = h("p", {
    id: "s-tray-sub",
    class: "setting-sub",
    text: "关掉后从桌宠右键菜单退出",
  });
  const trayRow = settingRow({ title: "托盘图标", control: tray.el });
  trayRow.querySelector(".setting-copy")!.append(traySub);

  const showPet = toggle({
    id: "s-show-pet",
    label: "在桌面显示",
    onChange: (on) => void ctx.bridge.setShowPet(on),
  });
  const showPetSub = h("p", {
    id: "s-show-pet-sub",
    class: "setting-sub",
    text: "关闭后桌面上不显示，面板里照常播放",
  });
  const showPetRow = settingRow({ title: "在桌面显示", control: showPet.el });
  showPetRow.querySelector(".setting-copy")!.append(showPetSub);

  const appearance = card(
    "settings-group",
    themeRow,
    divider(),
    settingRow({ title: "比例", sub: "默认是它原来的大小", control: scaleControl }),
    divider(),
    showPetRow,
    divider(),
    autostartRow,
    divider(),
    trayRow,
  );

  // ── 角色更新 ──────────────────────────────────────────
  const charCheck = toggle({
    id: "s-char-check",
    label: "自动检查角色更新",
    onChange: (on) => void ctx.bridge.setUpdatePrefs({ updateCheck: on }),
  });
  const charBehavior = segmented<CharacterUpdateBehavior>({
    value: "download",
    ariaLabel: "发现更新后",
    options: [
      { value: "notify", label: "仅提醒" },
      { value: "download", label: "自动下载" },
      { value: "auto", label: "自动安装" },
    ],
    onChange: (value) => void ctx.bridge.setUpdatePrefs({ updateBehavior: value }),
  });
  // 三个中文标签比默认分段控件宽，给足最小宽度避免换行
  charBehavior.el.classList.add("segmented-fit");
  const charSource = textField({
    id: "s-char-source",
    label: "角色更新源",
    placeholder: "https://…/lingwu.json（可选）",
    onCommit: (value) => void ctx.bridge.setUpdatePrefs({ updateSourceUrl: value }),
  });
  const charCheckBtn = button({
    id: "s-char-check-now",
    label: "立即检查",
    variant: "field",
    onClick: () => {
      void ctx.bridge.checkCharacterUpdates().then((s) => {
        const count = s.entries.filter((e) => e.phase !== "error").length;
        ctx.toast(count ? `发现 ${count} 个角色更新` : "角色已是最新", "ok");
      });
    },
  });
  const charStatus = h("p", { id: "s-char-status", class: "setting-sub", text: "还没有检查" });
  const charList = h("div", { id: "s-char-list", class: "char-update-list" });
  const charRow = settingRow({ title: "角色更新", sub: "检查已安装角色的远程版本", control: charCheckBtn });
  charRow.querySelector(".setting-copy")!.append(charStatus);
  const charSourceRow = fieldBlock(
    "更新源（可选）",
    "角色包自带的更新地址优先；这里填 registry 或清单地址",
    charSource.el,
  );
  const charCard = card(
    "settings-group",
    charRow,
    divider(),
    settingRow({ title: "自动检查", sub: "启动时和每隔一段时间检查一次", control: charCheck.el }),
    divider(),
    settingRow({ title: "发现更新后", control: charBehavior.el }),
    divider(),
    charSourceRow,
    divider(),
    charList,
  );

  // ── 多端同步（GitHub）──────────────────────────────────
  let syncConfig: GitHubSyncConfig = {
    enabled: true,
    owner: "",
    repo: "lingwu-sync",
    branch: "main",
    deviceName: "我的电脑",
  };
  let syncTimer: number | undefined;

  const commitSync = (): void => {
    void ctx.bridge.setSyncConfig({ ...syncConfig });
  };
  const stopSyncPoll = (): void => {
    if (syncTimer !== undefined) window.clearInterval(syncTimer);
    syncTimer = undefined;
  };
  const startSyncPoll = (): void => {
    if (syncTimer !== undefined) return;
    syncTimer = window.setInterval(() => {
      void ctx.bridge.syncPoll().then((s) => {
        if (s.connected || s.error || !s.pending) stopSyncPoll();
      });
    }, 5000);
  };

  const syncOwner = textField({
    id: "s-sync-owner",
    label: "GitHub 用户",
    placeholder: "github 用户名",
    onCommit: (v) => {
      syncConfig = { ...syncConfig, owner: v };
      commitSync();
    },
  });
  const syncRepo = textField({
    id: "s-sync-repo",
    label: "同步仓库",
    placeholder: "lingwu-sync",
    onCommit: (v) => {
      syncConfig = { ...syncConfig, repo: v };
      commitSync();
    },
  });
  const syncBranch = textField({
    id: "s-sync-branch",
    label: "分支",
    placeholder: "main",
    onCommit: (v) => {
      syncConfig = { ...syncConfig, branch: v || "main" };
      commitSync();
    },
  });
  const syncDevice = textField({
    id: "s-sync-device",
    label: "设备名",
    placeholder: "我的电脑",
    onCommit: (v) => {
      syncConfig = { ...syncConfig, deviceName: v || "我的电脑" };
      commitSync();
    },
  });
  const syncToken = textField({
    id: "s-sync-token",
    label: "GitHub Token",
    type: "password",
    placeholder: "没有 OAuth App 时粘贴 PAT",
  });

  const syncConnectBtn = button({
    id: "s-sync-connect",
    label: "连接 GitHub",
    variant: "field",
    onClick: () => {
      commitSync();
      void ctx.bridge.syncConnect().then((s) => {
        if (s.pending) {
          startSyncPoll();
          ctx.toast("在 GitHub 输入设备码完成授权", "ok");
        } else if (s.error) {
          ctx.toast(s.error, "error");
        }
      });
    },
  });
  const syncTokenBtn = button({
    id: "s-sync-token-btn",
    label: "用 Token 连接",
    variant: "ghost",
    onClick: () => {
      commitSync();
      const token = syncToken.el.value.trim();
      if (!token) {
        ctx.toast("先粘贴 Token", "error");
        return;
      }
      void ctx.bridge.syncSetToken(token).then((s) => {
        ctx.toast(s.error ?? `已连接 ${s.user ?? "GitHub"}`, s.error ? "error" : "ok");
      });
    },
  });
  const syncNowBtn = button({
    id: "s-sync-now",
    label: "立即同步",
    variant: "field",
    onClick: () => {
      commitSync();
      void ctx.bridge.syncNow().then((s) => {
        ctx.toast(s.error ?? s.summary ?? "同步完成", s.error ? "error" : "ok");
      });
    },
  });
  const syncOffBtn = button({
    id: "s-sync-off",
    label: "断开连接",
    variant: "ghost",
    onClick: () => {
      void ctx.bridge.syncDisconnect().then(() => ctx.toast("已断开同步"));
    },
  });
  const syncStatus = h("p", { id: "s-sync-status", class: "setting-sub", text: "未连接" });
  const syncDeviceBox = h("div", { id: "s-sync-device-box", class: "sync-device" });
  const syncHelp = h("p", {
    class: "setting-sub",
    text: "会同步：主题、比例、显示/自启、当前角色、角色包。窗口位置和 GitHub 令牌不会同步。",
  });

  const syncActions = h("div", { class: "field-row" });
  syncActions.append(syncNowBtn, syncOffBtn);
  const syncTokenBlock = fieldBlock(
    "Token 兜底",
    "没有配置 OAuth App 时粘贴 PAT；只存本机钥匙串",
    syncToken.el,
    syncTokenBtn,
  );
  const syncConnectRow = settingRow({
    title: "连接",
    sub: "授权只读写一个仓库；没有 OAuth App 时用下方 Token 兜底",
    control: syncConnectBtn,
  });
  syncConnectRow.querySelector(".setting-copy")!.append(syncStatus);
  const syncCard = card(
    "settings-group",
    settingRow({ title: "多设备同步 · GitHub", sub: "把设置与角色包同步到你的其他电脑" }),
    divider(),
    fieldBlock("同步仓库", "建议私有仓库；只读写这一个仓库", syncOwner.el, syncRepo.el),
    divider(),
    fieldBlock("分支 / 设备名", "每台设备用不同名字，便于看同步记录", syncBranch.el, syncDevice.el),
    divider(),
    syncConnectRow,
    syncDeviceBox,
    divider(),
    syncTokenBlock,
    divider(),
    syncHelp,
    syncActions,
  );

  const updateDir = h("p", { id: "s-update-dir", class: "setting-sub", text: "把更新包放进这个文件夹" });
  const updateDot = h("span", { id: "s-update-dot", class: "update-dot", hidden: true });
  const updateLabel = h("span", { id: "s-update-action-label", text: "打开目录" });
  // 设置行右侧的操作：用统一的 field 变体，不自己拼一套按钮
  const updateAction = button({
    id: "s-update-action",
    label: "",
    variant: "field",
    extra: h("span", { class: "update-action-inner" }),
    onClick: () => {
      if (!updateAction.disabled) void ctx.runUpdate();
    },
  });
  updateAction.querySelector(".update-action-inner")!.append(updateDot, updateLabel);
  const updateRow = settingRow({ title: "软件更新", control: updateAction });
  updateRow.querySelector(".setting-copy")!.append(updateDir);
  const updateCard = card("settings-group", updateRow);

  // 回退：只有真的有上一版时才出现。它必须重启，文案要说清楚。
  const rollbackRow = linkRow({
    id: "s-rollback",
    title: "回到上一版",
    sub: "滚回更新前的版本，会重启应用",
    action: "回退",
    onClick: () => {
      if (rollbackRow.disabled) return;
      rollbackRow.disabled = true;
      void ctx.rollbackUpdate().finally(() => {
        rollbackRow.disabled = false;
      });
    },
  });
  rollbackRow.hidden = true;
  updateCard.append(divider(), rollbackRow);

  const debugRow = linkRow({
    title: "调试视图",
    sub: "内部状态、回落链与事件",
    action: "打开",
    onClick: () => ctx.go("debug"),
  });
  const debugCard = card("settings-group", debugRow);

  const version = h("span", { id: "version", class: "version", text: "内测版" });
  const quit = button({ id: "s-quit", label: "退出", variant: "link", onClick: () => ctx.bridge.quit() });
  const footer = h("footer", { class: "settings-footer" }, version, quit);

  const settingsBody = h("div", { class: "view-scroll settings-body" });
  settingsBody.append(appearance, charCard, syncCard, updateCard, debugCard, footer);
  el.append(header.el, settingsBody);

  return {
    el,
    update(status: DebugStatus) {
      last = status;
      theme.set(status.settings.theme);
      scale.set(status.settings.scale);
      showPet.set(status.settings.showPet);
      tray.set(status.settings.tray);
      autostart.set(status.settings.autostart);
      autostartSub.textContent = status.autostartEffective ? "开机后自己出现" : "安装版可用";

      updateDir.textContent = "把更新包放进这个文件夹";
      updateDir.title = status.update.inboxDir;
      const phase = status.update.phase;
      const stage = status.update.stage;
      const stuck = status.update.stuck;

      // applying 时说清楚在哪一步：卡住时这一句就是唯一的排障信息
      updateLabel.textContent =
        phase === "applying" && stage ? STAGE_LABEL[stage] : UPDATE_LABEL[phase];
      updateAction.dataset.phase = phase;
      updateAction.disabled = phase === "applying" || phase === "applied";
      updateDot.hidden = phase !== "available";

      if (phase === "applying") {
        const secs = status.update.stageStartedAt
          ? Math.max(1, Math.round((Date.now() - status.update.stageStartedAt) / 1000))
          : 0;
        updateDir.textContent = stuck
          ? `已在「${stage ? STAGE_LABEL[stage] : "更新"}」停留 ${secs} 秒，可能卡住了 · 重启应用即可恢复`
          : secs > 0
            ? `${STAGE_LABEL[stage ?? "extract"]} · 已用时 ${secs} 秒`
            : "正在应用更新";
      }

      // 回退行只在真的有上一版、且当前不是 applying 时出现
      const prev = status.update.previous;
      const canRollback = Boolean(prev) && phase !== "applying";
      rollbackRow.hidden = !canRollback;
      if (prev) rollbackRow.title = `上一版 v${prev.version}`;

      // ── 角色更新 ──
      charCheck.set(status.settings.updateCheck);
      charBehavior.set(status.settings.updateBehavior);
      charSource.set(status.settings.updateSourceUrl ?? "");
      charStatus.textContent = status.characterUpdates.lastCheckAt
        ? `上次检查：${formatTime(status.characterUpdates.lastCheckAt)}`
        : status.characterUpdates.enabled
          ? "还没有检查"
          : "自动检查已关闭";
      charList.textContent = "";
      if (status.characterUpdates.entries.length === 0) {
        charList.append(h("p", { class: "setting-sub", text: "没有待更新的角色。" }));
      } else {
        for (const entry of status.characterUpdates.entries) {
          charList.append(characterUpdateRow(entry, ctx));
        }
      }

      // ── 同步 ──
      const sync = status.settings.sync;
      if (sync) syncConfig = { ...sync };
      syncOwner.set(syncConfig.owner);
      syncRepo.set(syncConfig.repo);
      syncBranch.set(syncConfig.branch);
      syncDevice.set(syncConfig.deviceName);

      const syncState = status.sync;
      syncConnectBtn.hidden = syncState.connected;
      syncNowBtn.disabled = !syncState.connected || syncState.syncing;
      syncOffBtn.hidden = !syncState.connected;
      syncTokenBlock.hidden = syncState.connected;
      syncStatus.textContent = syncState.connected
        ? `已连接 ${syncState.user ?? "GitHub"}${syncState.lastSyncAt ? ` · 上次同步 ${formatTime(syncState.lastSyncAt)}` : ""}`
        : syncState.error
          ? syncState.error
          : "未连接";
      if (syncState.error && syncState.connected) syncStatus.textContent += ` · ${syncState.error}`;
      if (syncState.summary) syncStatus.textContent += ` · ${syncState.summary}`;

      syncDeviceBox.textContent = "";
      const pending = syncState.pending;
      if (pending && !syncState.connected) {
        const code = h("span", { class: "sync-code", text: pending.userCode });
        const copy = button({
          label: "复制代码",
          variant: "ghost",
          onClick: () => void copyText(pending.userCode, ctx),
        });
        const open = button({
          label: "打开 GitHub 授权页",
          variant: "field",
          onClick: () => ctx.bridge.openExternal(pending.verificationUri),
        });
        const line = h("div", { class: "field-row" });
        line.append(code, copy, open);
        syncDeviceBox.append(
          h("p", {
            class: "setting-sub",
            text: `在浏览器输入下面的代码完成授权（${Math.round(pending.expiresIn / 60)} 分钟内有效）`,
          }),
          line,
        );
      } else {
        syncDeviceBox.hidden = true;
      }
      syncDeviceBox.hidden = !pending || syncState.connected;

      const effective = status.effectiveVersion ?? status.appVersion;
      version.textContent = effective ? `v${effective} · 内测` : "内测版";
    },
  };
}

// ── 调试 ────────────────────────────────────────────────

const RUNGS: { key: UnifiedState; n: number }[] = [
  { key: "waiting", n: 7 },
  { key: "error", n: 6 },
  { key: "paused", n: 5 },
  { key: "working", n: 4 },
  { key: "thinking", n: 3 },
  { key: "done", n: 2 },
  { key: "idle", n: 1 },
  { key: "offline", n: 0 },
];

const LOG_LIMIT = 30;

export function createDebugView(ctx: ViewContext): ViewInstance {
  const el = makeView("debug");
  const header = pageHeader({
    title: "调试",
    note: "内部状态 · 事件回放",
    backLabel: "设置",
    onBack: () => ctx.go("settings"),
  });

  const grid = h("div", { class: "debug-grid" });
  const ladderCard = card("ladder-card");
  ladderCard.append(sectionLabel("状态优先级"));
  const ladder = h("div", { id: "d-ladder", class: "ladder" });
  const rungs = new Map<UnifiedState, HTMLButtonElement>();
  for (const rung of RUNGS) {
    const btn = rowButton({
      class: "rung",
      label: `${STATE_LABEL[rung.key].name}，优先级 ${rung.n}`,
      dataset: { state: rung.key, on: "0" },
      onClick: () => ctx.bridge.setState(rung.key),
    });
    const bar = h("span", { class: "rung-bar" });
    bar.style.width = `${30 + rung.n * 11}px`;
    bar.append(h("span", { text: rung.key === "offline" ? "离线" : STATE_LABEL[rung.key].name }));
    btn.append(bar, h("span", { class: "rung-num", text: String(rung.n) }));
    btn.append(h("span", { class: "rung-key", text: rung.key }));
    ladder.append(btn);
    rungs.set(rung.key, btn);
  }
  ladderCard.append(ladder);

  const detailCard = card("detail-card");
  const detailHead = h("div", { class: "detail-head" });
  detailHead.append(sectionLabel("为什么播这个"));
  const stateBadge = h("span", { class: "state-badge", text: "idle" });
  detailHead.append(stateBadge);
  detailCard.append(detailHead);
  const chain = h("div", { id: "d-chain", class: "chain" });
  const note = h("p", { id: "d-note", class: "chain-note" });
  detailCard.append(chain, note);
  const kv = h("div", { id: "d-kv", class: "kv" });
  detailCard.append(kv);
  grid.append(ladderCard, detailCard);

  const logCard = card("log-card");
  const logHead = h("div", { class: "log-head" });
  logHead.append(sectionLabel("事件"), h("span", { id: "d-log-count", class: "log-count", text: "0 / 30" }));
  const log = h("div", { id: "d-log", class: "log" });
  logCard.append(logHead, log);

  el.append(header.el, grid, logCard);

  return {
    el,
    update(status: DebugStatus) {
      const label = STATE_LABEL[status.state];
      header.setNote(
        status.character
          ? status.character.groups.length
            ? status.character.groups.map(groupLabel).join(" / ")
            : "包里没有可用组"
          : "无角色",
      );

      for (const [key, btn] of rungs) btn.dataset.on = key === status.state ? "1" : "0";

      stateBadge.textContent = status.state;
      stateBadge.classList.toggle("offline", status.state === "offline");
      chain.textContent = "";
      const tried = status.tried.length ? status.tried : [status.group ?? "—"];
      tried.forEach((group, index) => {
        if (index > 0) chain.append(h("span", { class: "chain-arrow", text: "→" }));
        const chip = h("span", { class: "chip", text: group });
        if (group === status.group && status.group !== undefined) chip.classList.add("won");
        chain.append(chip);
      });

      if (!status.character) {
        note.textContent = "还没有角色。导入一个包，这条链才有意义。";
      } else if (!status.group) {
        note.textContent = "包里的组一个都对不上，首帧会被冻住。";
      } else if (status.group !== tried[0]) {
        note.textContent = `「${label.name}」要 ${tried[0]}，包里没有；掉到 ${status.group}。`;
      } else {
        note.textContent = `「${label.name}」直接有 ${status.group} 这个组。`;
      }

      kv.textContent = "";
      const rows: [string, string][] = [
        ["状态", `${label.name}（${status.state}）`],
        ["排队", status.pending ? `${STATE_LABEL[status.pending].name}（${status.pending}）` : "无"],
        ["动作组", status.group ?? "无可用组"],
        ["动作", status.actionFile ?? "—"],
        ["已有组", status.character ? status.character.groups.join(" / ") : "—"],
      ];
      for (const [key, value] of rows) {
        const row = h("div", { class: "kv-row" });
        row.append(h("span", { class: "kv-key", text: key }), h("span", { class: "kv-val", text: value, title: value }));
        kv.append(row);
      }

      $text("d-log-count", `${status.log.length} / ${LOG_LIMIT}`);
      log.textContent = "";
      if (status.log.length === 0) {
        log.append(h("p", { class: "log-empty", text: "还没有事件。点左边那根梯子试试。" }));
      } else {
        status.log.forEach((entry, index) => {
          const row = h("div", { class: "log-row", dataset: index === 0 ? { fresh: "1" } : {} });
          row.append(h("span", { class: "log-at", text: clock(entry.at) }));
          row.append(h("span", { class: "log-move", text: `${entry.from} → ${entry.to}` }));
          row.append(h("span", { class: "log-why", text: entry.reason }));
          log.append(row);
        });
      }
    },
  };
}

// ── 空态 ────────────────────────────────────────────────

export function createEmptyView(ctx: ViewContext): ViewInstance {
  const el = makeView("panel");
  el.classList.remove("view-panel");
  el.classList.add("view-empty");
  el.dataset.view = "empty";
  const body = h("div", { class: "empty-view-body" });
  body.append(
    emptyState({
      icon: "paw",
      title: "桌面上还什么都没有",
      note: "正常的安装包里会自带一只。如果你是自己跑起来的，先导入一个角色包试试。",
      action: button({
        id: "e-import",
        label: "导入角色包",
        variant: "primary",
        icon: "archive",
        onClick: () => void ctx.importPack(),
      }),
    }),
  );
  el.append(body);
  return { el, update: () => undefined };
}

// ── 小工具 ──────────────────────────────────────────────

function $text(id: string, value: string): void {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function clock(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
