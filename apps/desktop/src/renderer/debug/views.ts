/**
 * 六个视图 + 空态。
 *
 * 每个视图都返回 `{ el, update(status) }`：结构只建一次，状态推送只改文本、
 * 属性和列表内容。这样滑条拖动不会被 100ms 一次的状态推送重建。
 */

import type {
  ActionView,
  AgentPluginActionId,
  AgentPluginKind,
  AgentPluginView,
  AgentSessionSummary,
  AppearancePatch,
  AuthorizationView,
  CapabilityOverview,
  CharacterView,
  ChatView,
  IdentityView,
  ObservationView,
  ProactiveStatus,
  CharacterSummary,
  CharacterUpdateBehavior,
  CharacterUpdateEntry,
  DebugBridge,
  DebugStatus,
  GitHubSyncConfig,
  ModelCapabilityKey,
  ModelImageInput,
  ModelImageMimeType,
  ModelStatus,
  PanelView,
  PatternPref,
  SceneView,
  UnifiedState,
  WindowSourceView,
} from "../../shared/ipc";
import {
  DEFAULT_APPEARANCE,
  OFFICIAL_THEMES,
  applyAppearanceVariables,
  normalizeAppearance,
  resolveAppearance,
  type AppearanceDensity,
  type AppearanceMode,
  type AppearanceMotion,
  type OfficialTheme,
  type OfficialThemeId,
} from "../../shared/appearance";
import {
  STATE_LABEL,
  buildStateTree,
  chainOf,
  describeHit,
  type StateBranch,
  type StateTree,
} from "../../shared/state-tree";
import {
  badge,
  button,
  card,
  divider,
  dot,
  emptyState,
  h,
  icon,
  linkRow,
  pageHeader,
  rowButton,
  sectionLabel,
  segmented,
  settingRow,
  slider,
  textField,
  toggle,
} from "./components";
import { parseRepoAddress, repoAddressOf } from "../../shared/repo-address";
import { desktopBounds, type PetPresence } from "../../shared/perception";
import { createLibraryView as createLibraryViewImpl } from "./library-view";
import { createTypewriter } from "./typewriter";

export interface ViewContext {
  bridge: DebugBridge;
  toast: (text: string, kind?: "ok" | "error") => void;
  go: (view: PanelView) => void;
  /** 浏览器 Demo 才显示仅供演示的模拟入口，正式应用不出现。 */
  preview?: boolean;
  importPack: () => Promise<void>;
  /** 打开目录 / 应用已发现的更新，两件事由它自己分派。 */
  runUpdate: () => Promise<void>;
  /** 回到上一版（会重启）。 */
  rollbackUpdate: () => Promise<void>;
}

export interface ViewInstance {
  el: HTMLElement;
  update: (status: DebugStatus) => void;
  hasUnsavedDrafts?: () => boolean;
  flushDrafts?: () => Promise<boolean>;
}

export { STATE_LABEL };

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

interface CharacterCard {
  el: HTMLElement;
  update: (summary: CharacterSummary, update?: CharacterUpdateEntry) => void;
}

/**
 * 一个角色一张卡：版本、来源和"这个角色自己的更新通道"都在卡里。
 *
 * 点主体进入这个角色的状态树；右侧明确分成「创造数字人 / 导出 / 更新」三个动作，
 * 不让"点一下到底会切换还是展开"靠猜。输入框与展开状态留在同一份 DOM 上，
 * 状态推送不会把用户正在编辑的地址冲掉。
 */
function createCharacterCard(ctx: ViewContext): CharacterCard {
  let current: CharacterSummary | undefined;
  let latestEntry: CharacterUpdateEntry | undefined;
  let expanded = false;
  let savingSource = false;
  let sourceDirty = false;
  let portrait: string | undefined;

  const el = h("article", { class: "character-card" });
  const head = h("div", { class: "character-head" });
  const main = h("button", { class: "character-main", type: "button" });
  const thumb = h("span", { class: "character-thumb" });
  const copy = h("div", { class: "entry-copy character-copy" });
  const nameRow = h("div", { class: "character-name-row" });
  const name = h("span", { class: "entry-name", text: "—" });
  const versionBadge = badge("无版本", "muted");
  versionBadge.classList.add("character-version");
  nameRow.append(name, versionBadge);
  const note = h("span", { class: "entry-note" });
  const stats = h("span", { class: "entry-stats" });
  copy.append(nameRow, note, stats);

  const tail = h("span", { class: "character-tail" });
  const live = h("span", { class: "entry-live", hidden: true });
  live.append(dot("live"), h("span", { text: "使用中" }));
  const switchHint = h("span", { class: "entry-switch" });
  switchHint.append(h("span", { text: "状态树" }), icon("right", 14));
  tail.append(live, switchHint);
  main.append(thumb, copy, tail);
  main.addEventListener("click", () => {
    if (current) void ctx.bridge.openCharacterTree(current.id);
  });

  const actions = h("div", { class: "character-actions" });
  const createRoleBtn = button({
    label: "创造数字人",
    variant: "field",
    onClick: () => {
      const packageId = current?.id;
      if (!packageId || createRoleBtn.disabled) return;
      createRoleBtn.disabled = true;
      void ctx.bridge
        .getStatus()
        .then(async (before) => {
          const beforeIds = new Set((before.roleInstances ?? []).map((item) => item.roleId));
          const next = await ctx.bridge.createRoleInstance(packageId);
          const created = (next.roleInstances ?? []).find(
            (item) => item.packageId === packageId && !beforeIds.has(item.roleId),
          );
          if (!created) throw new Error("数字人已创建，但没有找到新的实例");
          await ctx.bridge.useRoleInstance(created.roleId);
          ctx.toast(`已用「${current?.name ?? "角色包"}」创造并切换到新的数字人`, "ok");
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "创造数字人失败", "error"))
        .finally(() => {
          createRoleBtn.disabled = false;
        });
    },
  });
  createRoleBtn.classList.add("character-use");
  createRoleBtn.title = "复制默认性格与身份，创造一位可独立调整的数字人";
  const updateBadge = badge("", "warning");
  updateBadge.classList.add("character-update-badge");
  updateBadge.hidden = true;
  const manageBtn = button({
    label: "更新",
    icon: "sliders",
    variant: "field",
    onClick: () => {
      expanded = !expanded;
      panel.hidden = !expanded;
      manageBtn.setAttribute("aria-expanded", String(expanded));
    },
  });
  manageBtn.title = "配置这个角色自己的更新通道";
  manageBtn.setAttribute("aria-label", "配置这个角色自己的更新通道");
  manageBtn.setAttribute("aria-expanded", "false");
  const exportBtn = button({
    label: "导出",
    icon: "archive",
    variant: "field",
    onClick: () => {
      if (!current || exportBtn.disabled) return;
      exportBtn.disabled = true;
      void ctx.bridge
        .exportCharacter(current.id)
        .then((r) => {
          const extra = r.warnings[0] ? ` · ${r.warnings[0]}` : "";
          ctx.toast(`${r.message}${extra}`, r.ok ? "ok" : "error");
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "导出失败", "error"))
        .finally(() => {
          exportBtn.disabled = false;
        });
    },
  });
  exportBtn.classList.add("character-export");
  actions.append(updateBadge, createRoleBtn, exportBtn, manageBtn);
  head.append(main, actions);

  const panel = h("div", { class: "character-update-panel", hidden: true });
  const panelHead = h("div", { class: "character-panel-head" });
  const panelCopy = h("div");
  panelCopy.append(
    h("p", { class: "setting-title", text: "更新通道" }),
    h("p", { class: "setting-sub", text: "只对这个角色生效，可填清单地址或 registry" }),
  );
  panelHead.append(panelCopy);

  const source = textField({
    id: "",
    label: "角色更新地址",
    placeholder: "https://…/manifest.json",
  });
  source.el.classList.add("character-source-input");
  source.el.addEventListener("input", () => {
    sourceDirty = true;
  });
  const saveBtn = button({
    label: "保存地址",
    variant: "field",
    onClick: () => {
      if (!current) return;
      if (!current.meta.packId) {
        ctx.toast("这个角色包没有 id/version，无法保存更新地址；请手动导入新版本", "error");
        return;
      }
      savingSource = true;
      saveBtn.disabled = true;
      const url = source.el.value.trim();
      void ctx.bridge
        .setCharacterUpdateSource(current.id, url)
        .then(() => {
          sourceDirty = false;
          ctx.toast(url ? "已保存这个角色的更新地址" : "已清除本机地址，恢复跟随角色包", "ok");
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "保存失败", "error"))
        .finally(() => {
          savingSource = false;
          saveBtn.disabled = !current?.meta.packId;
        });
    },
  });
  const sourceRow = h("div", { class: "character-source-row" });
  sourceRow.append(source.el, saveBtn);
  const sourceHint = h("p", { class: "character-source-hint", text: "" });

  const checkBtn = button({
    label: "检查更新",
    variant: "field",
    icon: "repeat",
    onClick: () => {
      if (!current) return;
      if (!current.meta.packId) {
        ctx.toast("这个角色包没有 id/version，无法远程检查；请手动导入新版本", "error");
        return;
      }
      if (latestEntry?.phase === "checking") {
        ctx.toast("正在检查这个角色，请稍候", "ok");
        return;
      }
      if (!current.updateSource) {
        ctx.toast("先给这个角色配置更新地址，或者手动导入新版本", "error");
        return;
      }
      checkBtn.disabled = true;
      void ctx.bridge
        .checkCharacterUpdate(current.id)
        .then((s) => {
          const entry = s.entries.find((e) => e.id === current?.id);
          if (entry?.phase === "error") ctx.toast(entry.error ?? "检查失败", "error");
          else if (entry) ctx.toast(`发现 ${current?.name ?? "角色"} ${entry.version}`, "ok");
          else ctx.toast("这个角色已是最新", "ok");
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "检查失败", "error"))
        .finally(() => {
          checkBtn.disabled = !current?.meta.packId || !current?.updateSource;
        });
    },
  });
  const importBtn = button({
    label: "手动导入",
    variant: "ghost",
    icon: "download",
    onClick: () => {
      if (!current) return;
      importBtn.disabled = true;
      void ctx.bridge
        .importCharacterUpdate(current.id)
        .then((r) => {
          if (!/已取消/.test(r.message)) ctx.toast(r.message, r.ok ? "ok" : "error");
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "导入失败", "error"))
        .finally(() => {
          importBtn.disabled = false;
        });
    },
  });
  const applyLabel = h("span", { text: "更新" });
  const applyBtn = button({
    label: "",
    variant: "field",
    extra: applyLabel,
    onClick: () => {
      if (!current) return;
      applyBtn.disabled = true;
      void ctx.bridge
        .applyCharacterUpdate(current.id)
        .then((r) => ctx.toast(r.message, r.ok ? "ok" : "error"))
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "更新失败", "error"))
        .finally(() => {
          applyBtn.disabled = false;
        });
    },
  });
  applyBtn.classList.add("character-apply");
  applyBtn.hidden = true;
  const rollbackBtn = button({
    label: "回退上一版",
    variant: "ghost",
    icon: "left",
    onClick: () => {
      if (!current || rollbackBtn.disabled) return;
      rollbackBtn.disabled = true;
      void ctx.bridge
        .rollbackCharacter(current.id)
        .then((r) => ctx.toast(r.message, r.ok ? "ok" : "error"))
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "回退失败", "error"))
        .finally(() => {
          rollbackBtn.disabled = false;
        });
    },
  });
  rollbackBtn.classList.add("character-rollback");
  const copySkillBtn = button({
    label: "复制规则",
    variant: "ghost",
    onClick: () => {
      if (!current) return;
      void ctx.bridge
        .copyCharacterSkill(current.id)
        .then((r) => ctx.toast(r.message, r.ok ? "ok" : "error"))
        .catch(() => ctx.toast("复制规则失败", "error"));
    },
  });
  const repoBtn = button({
    label: "生成 Git 仓库",
    variant: "ghost",
    onClick: () => {
      if (!current || repoBtn.disabled) return;
      repoBtn.disabled = true;
      void ctx.bridge
        .createCharacterRepoFrom(current.id)
        .then((r) => {
          if (r.ok && r.dir) {
            ctx.toast(`${r.message}：${r.dir}${r.warnings[0] ? ` · ${r.warnings[0]}` : ""}`, "ok");
            panelStatus.textContent = `已生成：${r.dir}${r.packPath ? ` · ${r.packPath}` : ""}`;
          } else if (!/已取消/.test(r.message)) {
            ctx.toast(r.message, "error");
          }
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "生成仓库失败", "error"))
        .finally(() => {
          repoBtn.disabled = false;
        });
    },
  });
  const panelActions = h("div", { class: "field-row character-panel-actions" });
  panelActions.append(checkBtn, importBtn, applyBtn, rollbackBtn, copySkillBtn, repoBtn);
  const panelStatus = h("p", { class: "character-panel-status", text: "" });
  panel.append(panelHead, sourceRow, sourceHint, panelActions, panelStatus);
  el.append(head, panel);

  const update = (summary: CharacterSummary, updateEntry?: CharacterUpdateEntry): void => {
    current = summary;
    latestEntry = updateEntry;
    const canRemoteUpdate = Boolean(summary.meta.packId);
    if (portrait !== summary.portrait) {
      portrait = summary.portrait;
      thumb.textContent = "";
      thumb.append(thumbnail(summary));
    }

    el.classList.toggle("active", summary.active);
    main.disabled = false;
    main.setAttribute(
      "aria-label",
      `${summary.name}${summary.active ? "（使用中）" : ""}，查看状态树`,
    );
    main.title = "查看这个角色的状态树";
    createRoleBtn.title = summary.active
      ? "当前已有使用这个角色包的数字人；仍可再创造一位"
      : "复制默认性格与身份，创造一位可独立调整的数字人";
    name.textContent = summary.name;
    versionBadge.textContent = summary.meta.version ? `v${summary.meta.version}` : "无版本";
    versionBadge.className = `badge ${
      summary.meta.version ? "default" : "muted"
    } character-version`;
    live.hidden = !summary.active;
    switchHint.hidden = summary.active;

    const sourceLabel =
      summary.meta.source === "builtin"
        ? "内置角色"
        : summary.meta.source === "sync"
          ? "同步"
          : summary.meta.source === "remote"
            ? "远程更新"
            : "已导入";
    const channelLabel = !canRemoteUpdate
      ? "不支持远程更新"
      : summary.updateSourceOverride
        ? "本机更新地址"
        : summary.updateSource
          ? "包内更新地址"
          : "未配置更新通道";
    note.textContent = `${sourceLabel} · ${
      summary.groups.length ? sortGroups(summary.groups).map(groupLabel).join(" / ") : "没有动作"
    }`;
    stats.textContent = `${channelLabel} · ${summary.sceneCount} 个场景 · ${summary.actions} 段动作${
      summary.canRollback ? " · 可回退" : ""
    }`;

    updateBadge.hidden = !(
      canRemoteUpdate &&
      updateEntry &&
      (updateEntry.phase === "available" || updateEntry.phase === "ready")
    );
    if (updateEntry && !updateBadge.hidden) {
      updateBadge.textContent =
        updateEntry.phase === "ready" ? "已下载" : `可更新 v${updateEntry.version}`;
    }

    source.el.id = `l-char-source-${summary.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    if (!sourceDirty) {
      source.set(canRemoteUpdate && summary.updateSourceOverride ? summary.updateSource ?? "" : "");
    }
    source.el.disabled = !canRemoteUpdate;
    saveBtn.disabled = !canRemoteUpdate || savingSource;
    source.el.placeholder = !canRemoteUpdate
      ? "该角色包没有 id/version"
      : summary.meta.updateUrl
        ? `包内地址：${summary.meta.updateUrl}`
        : "https://…/manifest.json";
    sourceHint.textContent = !canRemoteUpdate
      ? "这个角色包没有 id/version，无法使用地址更新；可以先导出再导入升级为 v2，或直接手动导入新版本。"
      : summary.updateSourceOverride
        ? "当前使用本机地址；清空后保存会恢复跟随角色包。"
        : summary.meta.updateUrl
          ? "当前跟随角色包内的 update.url；填写地址可覆盖它。"
          : "还没有配置更新地址。仍可手动导入新版本。";

    checkBtn.disabled =
      !canRemoteUpdate || !summary.updateSource || updateEntry?.phase === "checking";
    importBtn.disabled =
      updateEntry?.phase === "downloading" || updateEntry?.phase === "applying";
    const canApply =
      canRemoteUpdate &&
      (updateEntry?.phase === "available" || updateEntry?.phase === "ready");
    applyBtn.hidden = !canApply;
    if (canApply) applyLabel.textContent = updateEntry?.phase === "ready" ? "安装" : "更新";
    rollbackBtn.hidden = !summary.canRollback;
    rollbackBtn.disabled =
      updateEntry?.phase === "downloading" || updateEntry?.phase === "applying";

    const detail =
      updateEntry?.error ??
      (!canRemoteUpdate
        ? "此角色不支持远程检查；点「手动导入」可以直接换上新版本。"
        : updateEntry?.phase === "downloading"
        ? "正在下载新版本"
        : updateEntry?.phase === "ready"
          ? "已下载，可以安装"
          : updateEntry?.phase === "applying"
            ? "正在安装新版本"
            : updateEntry?.phase === "checking"
              ? "正在检查这个角色的更新通道"
              : updateEntry
                ? `${updateEntry.notes[0] ?? "发现新版本"}（v${updateEntry.version}）`
                : summary.updateSource
                  ? "还没有检查。点「检查更新」读取这个角色自己的通道。"
                  : "未配置更新地址，可直接手动导入新版本。");
    panelStatus.textContent = detail;
    panelStatus.classList.toggle("error", Boolean(updateEntry?.error));
  };

  return { el, update };
}

function formatTime(ts: number | undefined): string {
  return ts ? new Date(ts).toLocaleString() : "—";
}

function timeOf(ts: number): string {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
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

function sceneCard(
  scene: SceneView,
  activeId: string | undefined,
  onPlay: (actionId: string) => void,
): HTMLElement {
  const el = h("section", { class: `scene-card${scene.required ? "" : " custom"}` });
  const head = h("header", { class: "scene-head" });
  head.append(h("h2", { class: "scene-title", text: scene.label }));
  head.append(badge(scene.required ? "必备" : "自定义", scene.required ? "default" : "muted"));
  if (!scene.required) {
    const bound = scene.binds?.length ? `绑定 ${scene.binds.join(" / ")}` : "仅手动";
    head.append(badge(bound, scene.binds?.length ? "default" : "muted"));
  }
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
    const meta: string[] = [];
    if (action.states !== undefined) {
      const tags = action.states.join("/");
      meta.push(
        action.states.length
          ? tags.length <= 16
            ? `状态 ${tags}`
            : `状态 ${action.states.length} 项`
          : "状态非法·仅手动",
      );
    }
    if (action.autoDuration) meta.push(`自动 ${Math.round(action.autoDuration[0] / 1000)}–${Math.round(action.autoDuration[1] / 1000)}s`);
    meta.push(action.loop ? "循环" : "单次");
    row.append(h("span", { class: "scene-loop", text: meta.join(" · ") }));
    list.append(row);
  }
  el.append(list);
  return el;
}

// ── 面板 ────────────────────────────────────────────────

/**
 * 「它在哪里」：一张缩略图 + 一行坐标。
 *
 * 缩略图按虚拟桌面整体等比缩放，用 CSS 绝对定位摆放屏幕矩形和角色圆点，
 * 不引 canvas/svg——这点信息量用不上。没有快照时整卡隐藏，首启不占位。
 */
function placeCard(): {
  el: HTMLElement;
  update: (status: DebugStatus) => void;
} {
  const el = h("section", { class: "place-card", hidden: true });
  const head = h("header", { class: "place-head" });
  head.append(h("span", { class: "place-title", text: "它在哪里" }));
  const where = h("span", { class: "place-display", text: "—" });
  head.append(where);
  el.append(head);

  const map = h("div", { class: "place-map" });
  const screens = h("div", { class: "place-screens" });
  const dotEl = h("span", { class: "place-dot" });
  map.append(screens, dotEl);
  el.append(map);

  const note = h("p", { class: "place-note", text: "" });
  el.append(note);

  return {
    el,
    update(status) {
      const snapshot = status.perception;
      el.hidden = !snapshot;
      if (!snapshot) return;

      const { pet, displays } = snapshot;
      const desktop = desktopBounds(displays);
      const display = displays.find((d) => d.id === pet.displayId);
      where.textContent = display
        ? `${display.label} · ${Math.round(display.bounds.width)}×${Math.round(
            display.bounds.height,
          )} · ${Math.round(display.scaleFactor * 100)}%`
        : "未知屏幕";

      // 屏幕矩形：按虚拟桌面整体缩放，负坐标自然落在左上。
      screens.textContent = "";
      for (const d of displays) {
        const box = h("span", {
          class: `place-screen${d.id === pet.displayId ? " current" : ""}`,
        });
        box.style.left = `${((d.bounds.x - desktop.x) / desktop.width) * 100}%`;
        box.style.top = `${((d.bounds.y - desktop.y) / desktop.height) * 100}%`;
        box.style.width = `${(d.bounds.width / desktop.width) * 100}%`;
        box.style.height = `${(d.bounds.height / desktop.height) * 100}%`;
        screens.append(box);
      }

      const cx = pet.bounds.x + pet.bounds.width / 2;
      const cy = pet.bounds.y + pet.bounds.height / 2;
      dotEl.style.left = `${((cx - desktop.x) / desktop.width) * 100}%`;
      dotEl.style.top = `${((cy - desktop.y) / desktop.height) * 100}%`;
      dotEl.hidden = false;

      note.textContent = `x ${Math.round(pet.bounds.x)}  y ${Math.round(
        pet.bounds.y,
      )} · ${edgeText(pet)}`;
      note.title = display
        ? `${display.label} 缩放 ${Math.round(display.scaleFactor * 100)}%，工作区 ${Math.round(
            display.workArea.width,
          )}×${Math.round(display.workArea.height)}`
        : "";
    },
  };
}

/** 贴边的一句话说明；没有贴边就说"屏幕内"。 */
function edgeText(pet: PetPresence): string {
  if (pet.corner) return `在角落（${CORNER_LABEL[pet.corner] ?? pet.corner}）`;
  const { horizontal, vertical } = pet.edges;
  if (horizontal) {
    const side = horizontal === "left" ? "左" : "右";
    return `贴${side}边缘 ${Math.max(0, Math.round(pet.margins[horizontal]))}px`;
  }
  if (vertical) {
    const side = vertical === "top" ? "上" : "下";
    return `贴${side}边缘 ${Math.max(0, Math.round(pet.margins[vertical]))}px`;
  }
  return "屏幕内";
}

const CORNER_LABEL: Record<string, string> = {
  tl: "左上",
  tr: "右上",
  bl: "左下",
  br: "右下",
};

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
  const heroActions = h("div", { class: "hero-actions" });
  heroActions.append(
    button({
      label: "切换数字人",
      variant: "field",
      icon: "capability",
      onClick: () => ctx.go("library"),
    }),
    button({
      label: "和它说句话",
      variant: "ghost",
      icon: "chat",
      onClick: () => ctx.go("chat"),
    }),
  );
  hero.append(heroActions);
  body.append(hero);

  const lifecycleCard = h("section", { class: "lifecycle-card" });
  const lifecycleHead = h("div", { class: "lifecycle-head" });
  const lifecycleHeadCopy = h("div", { class: "lifecycle-head-copy" });
  const lifecycleTitle = h("p", { class: "lifecycle-title", text: "数字人生命周期" });
  const lifecycleSub = h("p", {
    id: "p-lifecycle-sub",
    class: "lifecycle-sub",
    text: "从观察、理解、裁决到行动，一眼看清它此刻如何活着。",
  });
  lifecycleHeadCopy.append(lifecycleTitle, lifecycleSub);
  const lifecycleTokens = h("span", {
    id: "p-lifecycle-tokens",
    class: "lifecycle-tokens",
    text: "0 token",
  });
  lifecycleHead.append(lifecycleHeadCopy, lifecycleTokens);

  const flowTrack = h("div", {
    class: "lifecycle-flow",
    role: "list",
    ariaLabel: "生命周期阶段",
  });
  const FLOW_STAGES: {
    stage: "observe" | "model" | "decide" | "act";
    label: string;
    note: string;
  }[] = [
    { stage: "observe", label: "观察", note: "事实与窗口" },
    { stage: "model", label: "理解", note: "模型方案" },
    { stage: "decide", label: "裁决", note: "性格权重" },
    { stage: "act", label: "行动", note: "气泡与表现" },
  ];
  type FlowStage = "observe" | "model" | "decide" | "act";
  let selectedObserverStage: FlowStage | undefined;
  let lastLifecycleStatus: DebugStatus | undefined;
  const flowNodes = new Map<
    FlowStage,
    { el: HTMLButtonElement; status: HTMLElement; flag: HTMLElement }
  >();
  FLOW_STAGES.forEach((item, index) => {
    const node = h("button", {
      class: "flow-node",
      type: "button",
      role: "listitem",
      ariaPressed: "false",
      dataset: { stage: item.stage, state: "idle" },
    });
    const rail = h("span", { class: "flow-node-rail", ariaHidden: "true" });
    const marker = h("span", { class: "flow-node-marker", text: String(index + 1) });
    if (index < FLOW_STAGES.length - 1) rail.append(marker, h("span", { class: "flow-node-line" }));
    else rail.append(marker);
    const copy = h("div", { class: "flow-node-copy" });
    const nameRow = h("span", { class: "flow-node-name-row" });
    const name = h("span", { class: "flow-node-name", text: item.label });
    const flag = h("span", { class: "flow-node-observer", text: "已关闭", hidden: true });
    nameRow.append(name, flag);
    const status = h("span", { class: "flow-node-status", text: item.note });
    copy.append(nameRow, status);
    node.append(rail, copy);
    node.addEventListener("click", () => {
      selectedObserverStage = selectedObserverStage === item.stage ? undefined : item.stage;
      if (lastLifecycleStatus) renderLifecycle(lastLifecycleStatus);
    });
    flowNodes.set(item.stage, { el: node, status, flag });
    flowTrack.append(node);
  });
  const lifecycleObserverHost = h("div", {
    id: "p-lifecycle-observer",
    class: "lifecycle-observer-host",
  });
  lifecycleCard.append(lifecycleHead, flowTrack, lifecycleObserverHost);

  const observeGrid = h("div", { class: "lifecycle-now-grid" });
  const observeNow = h("article", { class: "lifecycle-now-card observe-now" });
  const observeNowHead = h("div", { class: "lifecycle-now-head" });
  observeNowHead.append(
    h("span", { class: "lifecycle-now-kicker", text: "现在正在观察" }),
    h("span", { class: "lifecycle-now-dot", ariaHidden: "true" }),
  );
  const observeSummary = h("p", {
    id: "p-observe-summary",
    class: "lifecycle-now-title",
    text: "还没有观察授权",
  });
  const observeSource = h("p", {
    id: "p-observe-source",
    class: "lifecycle-now-note",
    text: "系统事实默认可用；窗口需要你授予一次机会。",
  });
  const observeTools = h("p", {
    id: "p-observe-tools",
    class: "lifecycle-tool-line",
    text: "系统事实 0 · 窗口授权 0 · 视觉模型未就绪",
  });
  observeNow.append(observeNowHead, observeSummary, observeSource, observeTools);

  const modelNow = h("article", { class: "lifecycle-now-card model-now" });
  const modelNowHead = h("div", { class: "lifecycle-now-head" });
  modelNowHead.append(h("span", { class: "lifecycle-now-kicker", text: "思考和表达配置" }));
  const modelNowTitle = h("p", {
    id: "p-model-now",
    class: "lifecycle-now-title",
    text: "模型未配置",
  });
  const modelNowPersona = h("p", {
    id: "p-persona-now",
    class: "lifecycle-now-note",
    text: "性格未关联 · 身份未定义",
  });
  const modelNowFoot = h("div", { class: "lifecycle-now-footer" });
  modelNowFoot.append(
    button({
      label: "模型设置",
      variant: "link",
      onClick: () => ctx.go("settings"),
    }),
    button({
      label: "能力授权",
      variant: "link",
      onClick: () => ctx.go("capabilities"),
    }),
  );
  modelNow.append(modelNowHead, modelNowTitle, modelNowPersona, modelNowFoot);
  observeGrid.append(observeNow, modelNow);
  lifecycleCard.append(observeGrid);

  const lifecycleLogHead = h("div", { class: "lifecycle-log-head" });
  lifecycleLogHead.append(
    h("span", { class: "lifecycle-log-title", text: "事件流" }),
    h("span", { class: "lifecycle-log-note", text: "本次运行 · 最新在上" }),
  );
  const lifecycleList = h("div", {
    id: "p-lifecycle-list",
    class: "lifecycle-list",
    ariaLive: "polite",
  });
  lifecycleCard.append(lifecycleLogHead, lifecycleList);
  body.append(lifecycleCard);

  const now = h("section", { class: "now-strip" });
  const nowLive = dot("live");
  now.append(nowLive, h("span", { class: "now-label", text: "正在播" }));
  now.append(h("span", { id: "p-now", class: "now-value", text: "—" }));
  now.append(h("span", { id: "p-now-group", class: "now-group", text: "" }));
  body.append(now);

  type ReadinessAction = "library" | "settings" | "capabilities";
  interface ReadinessItem {
    el: HTMLElement;
    badge: HTMLSpanElement;
    note: HTMLElement;
    action: HTMLButtonElement;
    actionLabel: HTMLSpanElement;
  }
  const readinessCard = h("section", {
    class: "readiness-card",
    ariaLabel: "运行准备度",
  });
  const readinessHead = h("div", { class: "readiness-head" });
  const readinessHeadCopy = h("div", { class: "readiness-head-copy" });
  readinessHeadCopy.append(
    h("p", { class: "readiness-title", text: "运行准备度" }),
    h("p", {
      class: "readiness-sub",
      text: "组合、对话、主动与观察都就绪后，数字人才能完整地陪着你。",
    }),
  );
  const readinessSummary = h("span", {
    id: "p-readiness-summary",
    class: "readiness-summary",
    text: "检查中",
  });
  readinessHead.append(readinessHeadCopy, readinessSummary);

  const readinessGrid = h("div", { class: "readiness-grid" });
  const createReadinessItem = (
    id: string,
    title: string,
    actionText: string,
    target: ReadinessAction,
  ): ReadinessItem => {
    const el = h("article", {
      class: "readiness-item",
      dataset: { readiness: id, state: "checking" },
    });
    const top = h("div", { class: "readiness-item-head" });
    const stateBadge = badge("读取中", "muted");
    top.append(h("span", { class: "readiness-item-title", text: title }), stateBadge);
    const note = h("p", { class: "readiness-item-note", text: "正在读取状态…" });
    const action = button({
      id: `p-ready-${id}-action`,
      label: actionText,
      variant: "link",
      onClick: () => ctx.go(target),
    });
    const actionLabel = action.querySelector<HTMLSpanElement>("span");
    if (!actionLabel) throw new Error("缺准备度按钮文案");
    el.append(top, note, action);
    readinessGrid.append(el);
    return { el, badge: stateBadge, note, action, actionLabel };
  };
  const readyRole = createReadinessItem("role", "数字人组合", "选择数字人", "library");
  const readyModel = createReadinessItem("model", "模型", "模型设置", "settings");
  const readyProactive = createReadinessItem("proactive", "主动性", "主动性设置", "capabilities");
  const readyObserve = createReadinessItem("observe", "窗口观察", "授权与能力", "capabilities");
  readinessCard.append(readinessHead, readinessGrid);
  body.append(readinessCard);

  const setReadinessItem = (
    item: ReadinessItem,
    ready: boolean,
    stateText: string,
    noteText: string,
  ): void => {
    item.el.dataset.state = ready ? "ready" : "warning";
    item.badge.textContent = stateText;
    item.badge.className = `badge ${ready ? "accent" : "warning"}`;
    item.note.textContent = noteText;
  };
  const readinessReason: Record<string, string> = {
    below_threshold: "性格阈值没有通过",
    proposal_declined: "模型这次选择不行动",
    no_action: "模型这次选择不行动",
    paused: "本次会话已暂停",
    silent: "正在安静",
    interacting: "你正在交互",
    ignored: "刚被忽略",
    cooldown: "还在冷却",
    unauthorized: "没有可用的窗口授权",
    unavailable: "能力暂时不可用",
    stale: "这次机会已经过期",
    vision_unavailable: "视觉能力未通过检查",
    observe_not_connected: "观察链路未接通",
    target_invalid: "授权窗口已关闭",
    timeout: "模型响应超时",
    unavailable_model: "模型不可用",
  };

  const where = placeCard();
  body.append(where.el);

  const next = h("section", { class: "next-step" });
  const nextCopy = h("div", { class: "next-step-copy" });
  const nextTitle = h("p", { id: "p-next-title", class: "next-step-title", text: "接入 Agent" });
  const nextNote = h("p", {
    id: "p-next-note",
    class: "next-step-note",
    text: "接入后，角色会跟着会话状态自动切换动作。",
  });
  nextCopy.append(
    h("p", { class: "next-step-label", text: "下一步" }),
    nextTitle,
    nextNote,
  );
  let nextTarget: PanelView = "plugins";
  const nextBtn = button({
    id: "p-next-action",
    label: "接入 Agent",
    variant: "primary",
    extra: icon("right", 14),
    onClick: () => ctx.go(nextTarget),
  });
  const nextBtnLabel = nextBtn.querySelector<HTMLSpanElement>("span");
  if (!nextBtnLabel) throw new Error("缺下一步按钮文案");
  next.append(nextCopy, nextBtn);
  body.append(next);
  el.append(body);

  const stageLabel: Record<string, string> = {
    observe: "观察",
    model: "模型",
    decide: "裁决",
    act: "行动",
    chat: "对话",
    system: "系统",
  };
  const stageTone: Record<string, string> = {
    observe: "observe",
    model: "model",
    decide: "decide",
    act: "act",
    chat: "act",
    system: "system",
  };
  const statusText: Record<string, string> = {
    success: "完成",
    skipped: "跳过",
    failed: "未完成",
    running: "进行中",
  };
  let lifecycleKey = "";

  const renderLifecycle = (status: DebugStatus): void => {
    lastLifecycleStatus = status;
    const life = status.lifecycle;
    const events = life?.events ?? [];
    const observers = life?.observers ?? [];
    const latest = events[0];
    const latestFlow =
      latest?.stage === "observe" ||
      latest?.stage === "model" ||
      latest?.stage === "decide" ||
      latest?.stage === "act"
        ? latest.stage
        : latest?.stage === "chat"
          ? "act"
          : undefined;
    for (const stage of ["observe", "model", "decide", "act"] as const) {
      const node = flowNodes.get(stage);
      if (!node) continue;
      const hit = events.find((event) => {
        if (stage === "act" && event.stage === "chat") return true;
        return event.stage === stage;
      });
      node.el.dataset.state = hit ? hit.status : "idle";
      node.el.classList.toggle("active", latestFlow === stage);
      node.status.textContent = hit
        ? hit.status === "failed"
          ? "本次未完成"
          : hit.title
        : FLOW_STAGES.find((item) => item.stage === stage)?.note ?? "";
      const observer = observers.find((item) => item.stage === stage);
      const enabled = observer?.enabled !== false;
      node.flag.textContent = "已关闭";
      node.flag.hidden = enabled;
      node.flag.classList.toggle("off", !enabled);
      node.el.classList.toggle("observer-off", !enabled);
      node.el.classList.toggle("selected", selectedObserverStage === stage);
      node.el.setAttribute("aria-pressed", String(selectedObserverStage === stage));
    }

    const selectedObserver = observers.find((item) => item.stage === selectedObserverStage);
    lifecycleObserverHost.replaceChildren();
    lifecycleObserverHost.hidden = !selectedObserver;
    if (selectedObserver) {
      const enabled = selectedObserver.enabled;
      const head = h("div", { class: "observer-detail-head" });
      const headCopy = h("div", { class: "observer-detail-copy" });
      headCopy.append(
        h("p", {
          class: "observer-detail-kicker",
          text: `${selectedObserver.label}观察器`,
        }),
        h("p", { class: "observer-detail-title", text: selectedObserver.description }),
      );
      const detailSwitch = toggle({
        id: "lifecycle-observer-enabled",
        label: `${selectedObserver.label}观察器`,
        onChange: (on) => {
          void ctx.bridge
            .setLifecycleObserver(selectedObserver.stage, { enabled: on })
            .then((next) => {
              if (lastLifecycleStatus) lastLifecycleStatus = next;
              renderLifecycle(next);
            })
            .catch((error) => {
              ctx.toast(
                `切换观察器失败：${error instanceof Error ? error.message : String(error)}`,
                "error",
              );
              if (lastLifecycleStatus) renderLifecycle(lastLifecycleStatus);
            });
        },
      });
      detailSwitch.set(enabled);
      head.append(headCopy, detailSwitch.el);

      const info = h("div", { class: "observer-info-grid" });
      const infoItem = (label: string, value: string): HTMLElement => {
        const item = h("div", { class: "observer-info-item" });
        item.append(
          h("span", { class: "observer-info-label", text: label }),
          h("span", { class: "observer-info-value", text: value }),
        );
        return item;
      };
      info.append(
        infoItem("来源", selectedObserver.source),
        infoItem("输入", selectedObserver.input),
        infoItem("输出", selectedObserver.output),
        infoItem(
          "最近记录",
          selectedObserver.lastAt
            ? `${formatTime(selectedObserver.lastAt)} · ${selectedObserver.eventCount} 条事件`
            : "还没有事件",
        ),
      );

      const controls = h("div", { class: "observer-detail-controls" });
      const detailLabel = h("span", { class: "observer-control-label", text: "记录级别" });
      const detailChoices = h("div", {
        class: "observer-segmented",
        role: "group",
        ariaLabel: "观察器记录级别",
      });
      const detailOptions = [
        { value: "summary" as const, label: "摘要" },
        { value: "full" as const, label: "完整" },
      ];
      for (const option of detailOptions) {
        const choice = h("button", {
          class: `observer-segment${selectedObserver.detail === option.value ? " selected" : ""}`,
          type: "button",
          text: option.label,
          ariaPressed: String(selectedObserver.detail === option.value),
          disabled: !enabled || selectedObserver.detail === option.value,
        });
        choice.addEventListener("click", () => {
          void ctx.bridge
            .setLifecycleObserver(selectedObserver.stage, { detail: option.value })
            .then((next) => renderLifecycle(next))
            .catch((error) => {
              ctx.toast(
                `调整记录级别失败：${error instanceof Error ? error.message : String(error)}`,
                "error",
              );
            });
        });
        detailChoices.append(choice);
      }
      const targetView: PanelView =
        selectedObserver.configTarget === "model"
          ? "settings"
          : selectedObserver.configTarget === "personas"
            ? "library"
            : "capabilities";
      const configure = button({
        label:
          targetView === "settings"
            ? "配置模型"
            : targetView === "library"
              ? "配置性格"
              : "配置信息源与能力",
        variant: "link",
        onClick: () => ctx.go(targetView),
      });
      controls.append(detailLabel, detailChoices, configure);
      const note = h("p", {
        class: "observer-detail-note",
        text: enabled
          ? "观察器只决定是否记录与展示，不改变观察、决策和执行结果。"
          : "已关闭：这个节点仍会正常工作，只是不再写入事件流。",
      });
      lifecycleObserverHost.append(head, info, controls, note);
    }

    const totals = life?.totals;
    lifecycleTokens.textContent = totals?.totalTokens
      ? `${totals.totalTokens.toLocaleString()} token · ${totals.calls} 次`
      : "尚未消耗 token";
    lifecycleSub.textContent = latest
      ? `最近一步：${stageLabel[latest.stage] ?? latest.stage} · ${latest.title}`
      : "从观察、理解、裁决到行动，一眼看清它此刻如何活着。";

    const observing = life?.observing;
    const availableAuth = status.capabilities?.window.available ?? 0;
    const facts = status.capabilities?.facts.length ?? 0;
    const visionReady = status.model?.capabilities.vision.status === "verified";
    if (observing) {
      observeSummary.textContent = `正在看「${observing.targetName ?? observing.target}」`;
      observeSource.textContent = `画面摘要：${observing.summary}`;
    } else if (availableAuth > 0) {
      observeSummary.textContent = `已有 ${availableAuth} 次窗口观察机会`;
      observeSource.textContent = "角色选择观察时才会消耗；不观察不会用掉授权。";
    } else {
      observeSummary.textContent = "还没有可用的窗口观察机会";
      observeSource.textContent = "系统时间与空闲事实默认提供；窗口需要你授予一次机会。";
    }
    observeTools.textContent = `系统事实 ${facts} · 窗口授权 ${availableAuth} · 视觉模型${
      visionReady ? "已就绪" : "未就绪"
    }`;

    const config = status.model?.config;
    const textReady = status.model?.capabilities.text.status === "verified";
    const structuredReady = status.model?.capabilities.structured.status === "verified";
    modelNowTitle.textContent = config
      ? `${config.model} · ${textReady && structuredReady ? "已连通" : "待测试"}`
      : "模型未配置";
    const activeRole = status.roleInstances?.find((item) => item.active);
    modelNowPersona.textContent = activeRole
      ? `${activeRole.personaName ? `性格 ${activeRole.personaName}${activeRole.personaType ? ` · ${activeRole.personaType}` : ""}` : "性格未关联"} · ${activeRole.identityName ? `身份 ${activeRole.identityName}` : "身份未定义"}`
      : "还没有激活的数字人";

    const nextKey = events
      .slice(0, 14)
      .map((event) => `${event.id}:${event.status}`)
      .join("|");
    if (nextKey === lifecycleKey) return;
    lifecycleKey = nextKey;
    lifecycleList.replaceChildren();
    if (events.length === 0) {
      const empty = h("div", { class: "lifecycle-empty" });
      empty.append(
        h("span", { class: "lifecycle-empty-mark", text: "◌" }),
        h("div", {},
          h("p", { class: "lifecycle-empty-title", text: "生命还没有留下这一步" }),
          h("p", {
            class: "lifecycle-empty-note",
            text: "去对话发一句，或开启主动性；观察、模型思考、裁决与行动会依次出现在这里。",
          }),
        ),
      );
      lifecycleList.append(empty);
      return;
    }
    for (const event of events.slice(0, 14)) {
      const row = h("article", {
        class: "lifecycle-event",
        dataset: { stage: stageTone[event.stage] ?? "system", status: event.status },
      });
      const marker = h("span", { class: "lifecycle-event-marker", ariaHidden: "true" });
      marker.append(h("span", { class: "lifecycle-event-dot" }));
      const copy = h("div", { class: "lifecycle-event-copy" });
      const head = h("div", { class: "lifecycle-event-head" });
      head.append(
        h("span", { class: "lifecycle-event-stage", text: stageLabel[event.stage] ?? event.stage }),
        h("span", { class: "lifecycle-event-title", text: event.title }),
        h("span", {
          class: `lifecycle-event-status ${event.status}`,
          text: statusText[event.status] ?? event.status,
        }),
        h("span", { class: "lifecycle-event-time", text: formatTime(event.at) }),
      );
      copy.append(head);
      if (event.detail) {
        copy.append(h("p", { class: "lifecycle-event-detail", text: event.detail }));
      }
      const metaParts: string[] = [];
      if (event.actionId) metaParts.push(event.actionId);
      if (event.model) metaParts.push(event.model);
      if (event.usage) {
        metaParts.push(
          `↑${event.usage.promptTokens} ↓${event.usage.completionTokens} · ${event.usage.totalTokens} token`,
        );
      }
      if (metaParts.length) {
        copy.append(h("p", { class: "lifecycle-event-meta", text: metaParts.join(" · ") }));
      }
      row.append(marker, copy);
      lifecycleList.append(row);
    }
  };

  return {
    el,
    update(status: DebugStatus) {
      const label = STATE_LABEL[status.state];
      const character = status.character;
      const summary = character ? status.characters.find((c) => c.id === character.id) : undefined;
      const activeRole = status.roleInstances?.find((item) => item.active);
      const displayLabel =
        activeRole && status.state === "offline"
          ? { name: "待机", gloss: "按自己的节奏陪着你" }
          : label;
      statusDot.classList.toggle("live", status.state !== "offline" || Boolean(activeRole));
      $text("p-state", displayLabel.name);
      $text("p-gloss", displayLabel.gloss);
      $text(
        "p-name",
        activeRole?.identityName || character?.name || "—",
      );
      $text(
        "p-meta",
        activeRole
          ? `数字人 · ${activeRole.packageName}${activeRole.personaName ? ` · ${activeRole.personaName}${activeRole.personaType ? ` (${activeRole.personaType})` : ""}` : ""}`
          : character
            ? summary?.builtin
              ? "内置角色包 · 尚未创建数字人"
              : "已导入角色包 · 尚未创建数字人"
            : "还没有角色",
      );
      $text(
        "p-desc",
        character
          ? status.state === "offline"
            ? activeRole
              ? "现在就陪在桌面上；接入 Agent 后，还能跟随工作状态切换动作。"
              : "先按待机动画陪着你；接入 Agent 后可随工作状态切换动作。"
            : "住在桌面右下角，拖到哪儿就记在哪儿。"
          : "导入一个角色包，它就会出现在桌面上。",
      );
      $text("p-now", character ? status.actionFile ?? "—" : "—");
      $text("p-now-group", status.group ? groupLabel(status.group) : "");

      renderLifecycle(status);
      where.update(status);

      const proactive = status.proactive;
      const config = status.model?.config;
      const textReady = status.model?.capabilities.text.status === "verified";
      const structuredReady = status.model?.capabilities.structured.status === "verified";
      const visionReady = status.model?.capabilities.vision.status === "verified";
      const modelReady = Boolean(config && textReady && structuredReady);
      const availableAuth = status.capabilities?.window.available ?? 0;
      const factCount = status.capabilities?.facts.length ?? 0;
      const observing = status.lifecycle?.observing;

      const missingParts = [
        !activeRole?.personaId ? "性格" : "",
        !activeRole?.identityId ? "身份" : "",
      ].filter(Boolean);
      const comboReady = Boolean(activeRole && missingParts.length === 0);
      readyRole.actionLabel.textContent = activeRole ? "完善组合" : "选择数字人";
      setReadinessItem(
        readyRole,
        comboReady,
        !activeRole ? "未选择" : comboReady ? "已就绪" : `缺${missingParts.join("、")}`,
        activeRole
          ? `${activeRole.packageName} · ${activeRole.personaName ?? "未关联性格"} · ${activeRole.identityName ?? "未定义身份"}`
          : "先选择或创造一位数字人，再组合身体、性格与身份。",
      );

      setReadinessItem(
        readyModel,
        modelReady,
        !config ? "未配置" : modelReady ? "可对话" : "待测试",
        config
          ? `${config.model} · 文本${textReady ? "已通过" : "待测试"} · 结构化${structuredReady ? "已通过" : "待测试"} · 视觉${visionReady ? "已通过" : "待测试"}`
          : "连接你自己的模型后才能理解情境与主动规划。",
      );

      const proactiveEnabled = proactive?.enabled ?? false;
      const proactiveReady = proactiveEnabled && !proactive?.paused && modelReady;
      let proactiveState = "已关闭";
      let proactiveDetail = "开启后，数字人才会在合适的时机靠近、观察或开口。";
      if (!proactiveEnabled) {
        proactiveState = "已关闭";
      } else if (proactive?.paused) {
        proactiveState = "已暂停";
        proactiveDetail = "本次会话不会主动；恢复或重启后重新开始。";
      } else if (!modelReady) {
        proactiveState = "等待模型";
        proactiveDetail = "模型通过对话与结构化测试后，才会请求主动方案。";
      } else if (proactive?.last && !proactive.last.ok) {
        proactiveState = "已开启";
        proactiveDetail = `上次 ${timeOf(proactive.last.at)} 未行动：${
          readinessReason[proactive.last.reason] ?? proactive.last.reason
        }。`;
      } else {
        proactiveState = "已开启";
        proactiveDetail = proactive?.last?.summary
          ? `上次主动：${proactive.last.summary}`
          : "会在合适的时机主动，不需要你反复下指令。";
      }
      setReadinessItem(
        readyProactive,
        proactiveReady,
        proactiveState,
        proactiveDetail,
      );

      const observeReady = visionReady && (availableAuth > 0 || Boolean(observing));
      let observeState = "缺授权";
      let observeDetail = `系统事实 ${factCount} 条 · 窗口授权 ${availableAuth} 次 · 视觉模型${
        visionReady ? "已就绪" : "待测试"
      }。`;
      if (!visionReady) {
        observeState = "缺视觉模型";
      } else if (observing) {
        observeState = "正在观察";
        observeDetail = `正在看「${observing.targetName ?? observing.target}」，画面只保留在本次运行内存里。`;
      } else if (availableAuth <= 0) {
        observeState = "缺授权";
      } else {
        observeState = "可观察";
      }
      setReadinessItem(readyObserve, observeReady, observeState, observeDetail);

      const readyCount = [comboReady, modelReady, proactiveReady, observeReady].filter(Boolean).length;
      readinessSummary.textContent = `${readyCount}/4 就绪`;
      readinessSummary.classList.toggle("ready", readyCount === 4);

      const linkedAgent = status.agents?.linkedAdapterId;
      if (!activeRole) {
        nextTitle.textContent = "选择一位数字人";
        nextNote.textContent = "从角色包创造数字人，再为它组合性格与身份。";
        nextBtnLabel.textContent = "选择数字人";
        nextTarget = "library";
      } else if (!comboReady) {
        nextTitle.textContent = "补全数字人的组合";
        nextNote.textContent = `当前还缺少${missingParts.join("、")}；配齐后对话与主动链路才会完整。`;
        nextBtnLabel.textContent = "完善组合";
        nextTarget = "library";
      } else if (!modelReady) {
        nextTitle.textContent = config ? "完成模型测试" : "连接你自己的模型";
        nextNote.textContent = config
          ? "分别确认文本、结构化与视觉能力；未通过的能力会自动关闭。"
          : "模型是理解情境、规划表达与决定是否主动的入口。";
        nextBtnLabel.textContent = config ? "继续测试" : "配置模型";
        nextTarget = "settings";
      } else if (!proactiveEnabled || proactive?.paused) {
        nextTitle.textContent = proactive?.paused ? "恢复本次主动" : "开启数字人的主动性";
        nextNote.textContent = "主动性开启后，它才会在合适的时机观察、靠近或开口。";
        nextBtnLabel.textContent = proactive?.paused ? "去恢复主动" : "主动性设置";
        nextTarget = "capabilities";
      } else if (!linkedAgent) {
        nextTitle.textContent = "连接一个 Agent（可选）";
        nextNote.textContent = "数字人已经能对话与主动陪伴；接入后还会跟随工作状态切换动作。";
        nextBtnLabel.textContent = "接入 Agent";
        nextTarget = "plugins";
      } else if (status.state === "offline") {
        if (!observeReady) {
          nextTitle.textContent = visionReady ? "授予一次窗口观察机会" : "完成视觉能力测试";
          nextNote.textContent = visionReady
            ? "授权只等待生命周期观察节点调用，选择不观察不会消耗。"
            : "窗口观察需要模型确认能够理解图片，否则不会退回整屏或自动重试。";
          nextBtnLabel.textContent = visionReady ? "授权与能力" : "模型设置";
          nextTarget = visionReady ? "capabilities" : "settings";
        } else {
          nextTitle.textContent = "数字人正在待机";
          nextNote.textContent = "Agent 暂时没有活动会话；它仍会按主动性设置陪伴你。";
          nextBtnLabel.textContent = "查看场景动作";
          nextTarget = "scenes";
        }
      } else {
        nextTitle.textContent = `角色正在响应「${label.name}」`;
        nextNote.textContent = `当前动作 ${status.actionFile ?? "—"}，也可以去场景里手动试播。`;
        nextBtnLabel.textContent = "查看场景动作";
        nextTarget = "scenes";
      }
    },
  };
}

// ── 角色库 ──────────────────────────────────────────────

export function createLibraryView(ctx: ViewContext): ViewInstance {
  return createLibraryViewImpl(ctx, {
    createCharacterCard,
    listFor,
    thumbnail,
    formatTime,
    fieldBlock,
  });
}

// ── 状态树 ──────────────────────────────────────────────

/**
 * 状态树：这个角色包「拥有哪些状态」和「现在走到哪」。
 *
 * 两层树（8 个运行状态 → 映射链上的场景），选中的分支在原位展开详情，
 * 不再另起右栏——面板内容区只有 ~520px，双栏会把两边都挤窄。选中分支时
 * 展开的详情里可以直接试播动作；能改运行状态的入口仍是面板首页。
 */
export function createTreeView(ctx: ViewContext): ViewInstance {
  const el = makeView("tree");
  const header = pageHeader({
    title: "状态树",
    note: "—",
    backLabel: "角色",
    onBack: () => ctx.go("library"),
  });
  const hint = h("p", {
    class: "tree-hint",
    text: "点任一状态展开：看它按什么顺序找场景，并可直接试播该场景下的动作。",
  });

  let currentId: string | undefined;
  let detail: CharacterView | undefined;
  let tree: StateTree | undefined;
  let selectedState: UnifiedState | undefined;
  let loadToken = 0;
  let treeKey = "";
  let lastStatus: DebugStatus | undefined;

  const body = h("div", { class: "view-scroll tree-body" });
  const canvas = h("div", { class: "tree-canvas" });
  body.append(canvas);
  el.append(header.el, hint, body);

  const empty = emptyState({
    icon: "paw",
    title: "还没有选角色",
    note: "从角色页点一个角色，这里会画出它的状态树。",
  });
  const loading = emptyState({
    icon: "paw",
    title: "正在读取角色…",
    note: "状态树要用包里的场景与动作，读完就画。",
  });
  canvas.append(empty);

  const renderTree = (): void => {
    canvas.textContent = "";
    if (!tree || !detail) {
      canvas.append(currentId ? loading : empty);
      return;
    }

    const root = h("div", { class: "tree-root" });
    const rootRow = h("div", { class: "tree-root-row" });
    const nameRow = h("span", { class: "tree-root-title" });
    nameRow.append(h("span", { class: "tree-root-name", text: tree.characterName }));
    if (tree.currentState) {
      nameRow.append(
        h("span", {
          class: "tree-root-now",
          text: `现在 · ${STATE_LABEL[tree.currentState].name}`,
        }),
      );
    }
    rootRow.append(nameRow);
    rootRow.append(
      h("span", {
        class: "tree-root-note",
        text: `拥有 ${tree.covered}/${tree.total} 个状态 · ${detail.scenes.length} 个场景`,
      }),
    );
    root.append(rootRow);

    const branches = h("div", { class: "tree-branches" });
    for (const branch of tree.branches) {
      const node = treeBranchNode(
        branch,
        (state) => {
          selectedState = selectedState === state ? undefined : state;
          treeKey = "";
          renderTree();
        },
        branch.state === selectedState
          ? treeBranchDetail(branch, detail, ctx, tree.active)
          : undefined,
      );
      branches.append(node);
    }
    root.append(branches);
    canvas.append(root);

    if (tree.customScenes.length) {
      const custom = h("div", { class: "tree-custom" });
      custom.append(h("p", { class: "tree-section", text: "未被路由的自定义场景" }));
      for (const item of tree.customScenes) {
        const row = h("div", { class: "tree-custom-row" });
        row.append(h("span", { class: "tree-custom-name", text: item.label }));
        row.append(h("span", { class: "tree-custom-note", text: `${item.key} · ${item.actions} 段` }));
        custom.append(row);
      }
      canvas.append(custom);
    }
  };

  const load = (id: string | undefined): void => {
    if (!id) {
      currentId = undefined;
      detail = undefined;
      tree = undefined;
      renderTree();
      return;
    }
    if (id === currentId && detail) return;
    // 换角色时先丢掉旧详情：否则新角色的树会拿上一个包的动作来画。
    if (id !== currentId) {
      detail = undefined;
      tree = undefined;
      treeKey = "";
      renderTree();
    }
    currentId = id;
    const token = ++loadToken;
    void ctx.bridge
      .loadCharacterDetail(id)
      .then((view) => {
        if (token !== loadToken || currentId !== id) return;
        detail = view;
        // 详情是异步回来的：这里必须自己重算一次，否则会一直停在空态。
        sync(lastStatus);
      })
      .catch((e) => {
        if (token !== loadToken) return;
        canvas.textContent = "";
        canvas.append(
          emptyState({
            icon: "paw",
            title: "读取角色失败",
            note: e instanceof Error ? e.message : String(e),
          }),
        );
      });
  };

  /** 状态或详情任一变化都从这里重建；没有变化不重绘。 */
  const sync = (status: DebugStatus | undefined): void => {
    if (!status) return;
    const id = status.treeCharacterId ?? status.character?.id;
    const summary = status.characters.find((c) => c.id === id);
    if (!detail || !summary) return;

    const isCurrent = summary.active && status.character?.id === summary.id;
    const nextTree = buildStateTree({
      characterId: summary.id,
      characterName: summary.name,
      scenes: detail.scenes,
      actions: detail.actions,
      ...(isCurrent ? { current: { state: status.state, group: status.group } } : {}),
    });
    if (selectedState && !nextTree.branches.some((b) => b.state === selectedState)) {
      selectedState = undefined;
    }
    // 状态每变一次才重建树；重复推送不重置用户正在点的分支与焦点。
    const nextKey = `${summary.id}|${isCurrent ? status.state : ""}|${
      isCurrent ? status.group ?? "" : ""
    }|${selectedState ?? ""}|${detail.scenes.length}|${detail.actions.length}`;
    tree = nextTree;
    if (nextKey !== treeKey) {
      treeKey = nextKey;
      renderTree();
    }
  };

  return {
    el,
    update(status: DebugStatus) {
      const id = status.treeCharacterId ?? status.character?.id;
      const summary = status.characters.find((c) => c.id === id);
      header.setNote(summary ? `${summary.name} · 状态与场景` : "—");
      lastStatus = status;
      load(id);
      sync(status);
    },
  };
}

function treeActionRow(action: ActionView, ctx: ViewContext): HTMLButtonElement {
  const row = h("button", {
    class: "tree-action",
    type: "button",
    ariaLabel: `试播「${action.name}」`,
    title: "点击试播；下一次状态变化会照常路由回去",
  });
  row.addEventListener("click", () => {
    void ctx.bridge.playAction(action.id);
  });
  row.append(icon("play", 12), h("span", { class: "tree-action-name", text: action.name }));
  row.append(h("span", { class: "tree-action-loop", text: action.loop ? "循环" : "单次" }));
  return row;
}

function treeBranchNode(
  branch: StateBranch,
  onSelect: (state: UnifiedState) => void,
  detail?: HTMLElement,
): HTMLElement {
  const node = h("div", {
    class: `tree-branch${branch.current ? " current" : ""}${branch.group ? "" : " empty"}`,
  });
  const row = h("button", {
    class: "tree-branch-row",
    type: "button",
    ariaLabel: `${branch.name}，${describeHit(branch)}`,
  });
  row.setAttribute("aria-expanded", String(Boolean(detail)));
  row.addEventListener("click", () => onSelect(branch.state));
  const marker = h("span", { class: "tree-node-dot" });
  if (branch.current) marker.classList.add("live");
  row.append(marker);
  row.append(h("span", { class: "tree-branch-name", text: branch.name }));
  row.append(h("code", { class: "tree-branch-state", text: branch.state }));
  const hit = h("span", {
    class: "tree-hit",
    text: branch.group ?? "未覆盖",
  });
  if (branch.hitStep > 0) hit.classList.add("fallback");
  if (!branch.group) hit.classList.add("missing");
  row.append(hit);
  if (branch.current) row.append(h("span", { class: "tree-now", text: "现在" }));
  node.append(row);

  const leaves = h("div", { class: "tree-leaves" });
  for (const leaf of branch.leaves) {
    const leafEl = h("div", {
      class: `tree-leaf${leaf.current ? " current" : ""}${leaf.skipped ? " skipped" : ""}${
        leaf.actions === 0 ? " blank" : ""
      }`,
    });
    leafEl.append(h("span", { class: "tree-leaf-line" }));
    leafEl.append(h("span", { class: "tree-leaf-name", text: leaf.label }));
    leafEl.append(h("code", { class: "tree-leaf-group", text: leaf.group }));
    leafEl.append(
      h("span", { class: "tree-leaf-count", text: leaf.actions ? `${leaf.actions} 段` : "缺素材" }),
    );
    if (leaf.current) leafEl.append(h("span", { class: "tree-leaf-badge", text: "命中" }));
    leaves.append(leafEl);
  }
  node.append(leaves);
  if (detail) node.append(detail);
  return node;
}

/**
 * 选中分支的详情：查找顺序、命中方式、可试播动作。
 *
 * 放在分支下面而不是右栏：树的宽度要留给分支名与组名，详情才 3~5 行，
 * 横向再切一刀只会让两边都读不全。
 */
function treeBranchDetail(
  branch: StateBranch,
  detail: CharacterView,
  ctx: ViewContext,
  canPlay: boolean,
): HTMLElement {
  const el = h("div", { class: "tree-branch-detail" });
  const head = h("div", { class: "tree-branch-summary" });
  head.append(h("span", { class: "tree-chain", text: chainOf(branch) }));
  head.append(h("span", { class: "tree-hit-note", text: describeHit(branch) }));
  el.append(head);

  const scene = branch.group ? detail.scenes.find((s) => s.group === branch.group) : undefined;
  const actions = branch.group ? detail.actions.filter((a) => a.group === branch.group) : [];
  if (!scene || actions.length === 0) {
    el.append(
      h("p", {
        class: "tree-branch-empty",
        text: branch.group
          ? `${branch.group} 组是空的，运行到这个状态会继续回落或冻结首帧。`
          : "主组和必备组在包里都没有素材，运行到这个状态会冻结首帧。",
      }),
    );
    return el;
  }

  if (!canPlay) {
    el.append(
      h("p", {
        class: "tree-branch-note",
        text: "这个角色当前没有在使用；切到它之后才能从面板试播动作。",
      }),
    );
    return el;
  }

  const list = h("div", { class: "tree-actions" });
  for (const action of actions) {
    list.append(treeActionRow(action, ctx));
  }
  el.append(list);
  return el;
}

// ── 场景动作 ────────────────────────────────────────────

export function createScenesView(ctx: ViewContext): ViewInstance {
  const el = makeView("scenes");
  const header = pageHeader({
    title: "场景动作",
    note: "—",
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

// ── Agent 接入 ──────────────────────────────────────────

/**
 * Agent 接入：统一列表 + 插件详情。
 *
 * 列表按「观察者插件 / 主动上报插件」分组：前者在连接时按需安装到灵坞，
 * 后者由某个 Agent 自己的桥接插件主动上报（例如 open-vetta）。
 * 每个 Agent 自己声明安装、连接方式与动作，灵坞用同一份接口展示和执行。
 */
export function createPluginsView(ctx: ViewContext): ViewInstance {
  const el = makeView("plugins");
  const header = pageHeader({
    title: "Agent 接入",
    note: "同一时间只链接一个 Agent",
  });
  const body = h("div", { class: "view-scroll plugin-body" });
  el.append(header.el, body);

  let selected: string | undefined;
  let sig = "";
  let current: DebugStatus | undefined;

  const runPluginAction = (
    p: AgentPluginView,
    action: AgentPluginActionId,
    label: string,
    trigger: HTMLButtonElement,
  ): void => {
    trigger.disabled = true;
    void ctx.bridge
      .runAgentPluginAction(p.id, action)
      .then((res) => ctx.toast(res.message, res.ok ? "ok" : "error"))
      .catch((error) => ctx.toast(pluginErrorText(error, `执行「${label}」失败`), "error"))
      .finally(() => {
        trigger.disabled = false;
      });
  };

  const copyPromptButton = (
    p: AgentPluginView,
    variant: "primary" | "field" | "ghost",
  ): HTMLButtonElement => {
    const label = pluginActionLabel(p, "copy-prompt");
    let copy: HTMLButtonElement;
    copy = button({
      label,
      variant,
      icon: "copy",
      onClick: () => runPluginAction(p, "copy-prompt", label, copy),
    });
    return copy;
  };

  const startConnect = (p: AgentPluginView, trigger: HTMLButtonElement): void => {
    trigger.disabled = true;
    if (p.install.type === "prompt") {
      void ctx.bridge
        .setAgentLink(p.id)
        .then(async () => {
          if (!p.actions.includes("copy-prompt")) {
            ctx.toast(`已启用 ${p.name} 接入`, "ok");
            return;
          }
          try {
            const copied = await ctx.bridge.runAgentPluginAction(p.id, "copy-prompt");
            ctx.toast(
              copied.ok
                ? `已启用 ${p.name} 接入，${copied.message}`
                : `已启用 ${p.name} 接入，但${copied.message}`,
              copied.ok ? "ok" : "error",
            );
          } catch (error) {
            ctx.toast(
              `已启用 ${p.name} 接入，但${pluginErrorText(error, "复制安装提示词失败")}`,
              "error",
            );
          }
        })
        .catch((error) => ctx.toast(pluginErrorText(error, `${p.name} 连接失败`), "error"))
        .finally(() => {
          trigger.disabled = false;
        });
      return;
    }
    void ctx.bridge
      .setAgentLink(p.id)
      .then(() =>
        ctx.toast(
          p.installed ? `已启用 ${p.name} 接入` : `已安装并启用 ${p.name} 接入`,
          "ok",
        ),
      )
      .catch((error) => ctx.toast(pluginErrorText(error, `${p.name} 连接失败`), "error"))
      .finally(() => {
        trigger.disabled = false;
      });
  };

  const startDisconnect = (p: AgentPluginView, trigger?: HTMLButtonElement): void => {
    if (trigger) trigger.disabled = true;
    void ctx.bridge
      .setAgentLink(null)
      .then(() => ctx.toast(`已断开 ${p.name}`, "ok"))
      .catch((error) => ctx.toast(pluginErrorText(error, `${p.name} 断开失败`), "error"))
      .finally(() => {
        if (trigger) trigger.disabled = false;
      });
  };

  const startUninstall = (p: AgentPluginView, trigger: HTMLButtonElement): void => {
    trigger.disabled = true;
    void ctx.bridge
      .runAgentPluginAction(p.id, "uninstall")
      .then((result) => ctx.toast(result.message, result.ok ? "ok" : "error"))
      .catch((error) => ctx.toast(pluginErrorText(error, `${p.name} 卸载失败`), "error"))
      .finally(() => {
        trigger.disabled = false;
      });
  };

  const openList = (): void => {
    selected = undefined;
    sig = "";
    if (current) render(current);
  };

  const openDetail = (id: string): void => {
    selected = id;
    sig = "";
    if (current) render(current);
  };

  const render = (status: DebugStatus): void => {
    current = status;
    const agents = status.agents;
    const linkedId = agents?.linkedAdapterId ?? null;
    const nextSig = JSON.stringify({ selected, agents: agents ?? null });
    if (nextSig === sig) return;
    sig = nextSig;
    body.replaceChildren();

    if (!agents) {
      header.setNote("尚未初始化");
      body.append(
        emptyState({ icon: "puzzle", title: "Agent 未就绪", note: "主进程还没装配 Agent 接入。" }),
      );
      return;
    }

    const chosen = selected ? agents.plugins.find((p) => p.id === selected) : undefined;
    if (chosen) {
      header.setNote(`${chosen.name} · ${chosen.kind === "observer" ? "只读观察" : "主动上报"}`);
      renderDetail(status, chosen);
      return;
    }
    selected = undefined;

    header.setNote(
      agents.enabled
        ? linkedId
          ? `已链接 ${agents.adapters.find((a) => a.id === linkedId)?.displayName ?? linkedId}`
          : "未链接 Agent · 自动流转"
        : "已关闭",
    );
    renderList(status);
  };

  const renderList = (status: DebugStatus): void => {
    const agents = status.agents!;
    const linkedId = agents.linkedAdapterId ?? null;

    const master = toggle({
      label: "启用 Agent 接入",
      onChange: (on) => {
        void ctx.bridge.setAgentsEnabled(on).catch(() => ctx.toast("切换失败", "error"));
      },
    });
    master.set(agents.enabled);
    const installedCount = agents.plugins.filter(
      (p) => p.install.type === "local" && p.installed,
    ).length;
    const linkedSummary = !agents.enabled
      ? "总闸已关闭，不会启动任何接入插件"
      : linkedId
        ? `当前链接：${agents.adapters.find((a) => a.id === linkedId)?.displayName ?? linkedId}`
        : installedCount > 0
          ? `已安装 ${installedCount} 个插件，当前未连接 Agent`
          : "尚未启用接入插件；连接时按各插件自己的方式准备";
    body.append(
      card("agent-hero", settingRow({ title: "Agent 接入", sub: linkedSummary, control: master.el })),
    );

    const groups: { kind: AgentPluginKind; label: string; note: string }[] = [
      {
        kind: "observer",
        label: "观察者插件",
        note: "连接时按需安装到灵坞，只读观察，不改 Agent",
      },
      {
        kind: "reporter",
        label: "主动上报插件",
        note: "由对应 Agent 自己的插件主动上报，连接方式由该插件声明",
      },
    ];
    for (const group of groups) {
      const items = agents.plugins.filter((p) => p.kind === group.kind);
      if (items.length === 0) continue;
      body.append(sectionLabel(`${group.label} · ${group.note}`));
      const list = h("div", { class: "agent-link-list" });
      for (const p of items) list.append(pluginRow(p, status));
      body.append(list);
    }

  };

  /** 一行插件：名称 + 类型 + 状态；点整行进详情，行尾只放最常用的动作。 */
  const pluginRow = (p: AgentPluginView, status: DebugStatus): HTMLElement => {
    const agents = status.agents!;
    const row = h("div", { class: `agent-link-card${p.linked ? " active" : ""}` });
    const copy = h("div", { class: "agent-link-copy" });
    const titleRow = h("div", { class: "agent-link-title-row" });
    const state = pluginStatusState(p, agents.enabled);
    titleRow.append(
      h("span", { class: "agent-link-name", text: p.name }),
      badge(p.kind === "observer" ? "观察者" : "主动上报", p.kind === "observer" ? "muted" : "default"),
      badge(state.text, state.tone),
    );
    copy.append(titleRow, h("p", { class: "agent-link-state", text: p.status }));

    const tail = h("div", { class: "agent-row-actions" });
    if (p.linked && p.actions.includes("unlink")) {
      if (p.install.type === "prompt" && p.actions.includes("copy-prompt")) {
        tail.append(copyPromptButton(p, "primary"));
      }
      let disconnect: HTMLButtonElement;
      disconnect = button({
        label: "断开",
        variant: "field",
        onClick: () => startDisconnect(p, disconnect),
      });
      tail.append(disconnect);
    } else if (!p.linked && p.actions.includes("link")) {
      let link: HTMLButtonElement;
      link = agents.enabled
        ? button({
            label: pluginConnectLabel(p),
            variant: p.installed ? "field" : "primary",
            onClick: () => startConnect(p, link),
          })
        : button({
            label: "先开启总闸",
            variant: "field",
            disabled: true,
            onClick: () => {},
          });
      tail.append(link);
    } else if (!agents.enabled) {
      tail.append(button({ label: "先开启总闸", variant: "field", disabled: true, onClick: () => {} }));
    }

    tail.append(
      button({ label: "详情", variant: "ghost", icon: "right", onClick: () => openDetail(p.id) }),
    );
    // 整行可点：把点击从按钮冒泡上去会重复触发，所以只让空白区域进详情。
    row.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("button")) return;
      openDetail(p.id);
    });
    row.append(agentBadge(p, "md"), copy, tail);
    return row;
  };

  const renderDetail = (status: DebugStatus, p: AgentPluginView): void => {
    const agents = status.agents!;
    body.append(
      h(
        "div",
        { class: "agent-detail-back" },
        button({
          label: "返回插件列表",
          variant: "ghost",
          icon: "left",
          onClick: openList,
        }),
      ),
    );
    const titleRow = h("div", { class: "agent-link-title-row" });
    const installState = p.installed
      ? { text: p.install.type === "prompt" ? "Agent 已安装" : "已安装", tone: "muted" as const }
      : {
          text: p.install.type === "prompt" ? "待 Agent 安装" : "未安装",
          tone: p.install.type === "prompt" ? ("default" as const) : ("muted" as const),
        };
    const connectionState = pluginConnectionState(p, agents.enabled);
    titleRow.append(
      h("span", { class: "agent-detail-name", text: p.name }),
      badge(p.kind === "observer" ? "观察者插件" : "主动上报插件", p.kind === "observer" ? "muted" : "default"),
      badge(installState.text, installState.tone),
      badge(connectionState.text, connectionState.tone),
    );
    const head = h(
      "div",
      { class: "agent-detail-head" },
      agentBadge(p, "lg"),
      h(
        "div",
        { class: "agent-detail-main" },
        titleRow,
        h("p", { class: "agent-detail-summary", text: p.summary }),
      ),
    );
    body.append(head);

    if (p.error) {
      body.append(card("plugin-card", h("p", { class: "plugin-error", text: p.error })));
    }

    body.append(agentOverview(p));

    const appendGuide = (): void => {
      if (p.install.type === "prompt") {
        if (!p.connected) {
          body.append(sectionLabel("安装方式 · 复制提示词交给 Agent"));
          const steps = h("ol", { class: "agent-steps" });
          for (const step of p.install.steps) steps.append(h("li", { text: step }));
          body.append(steps);
          const prompt = h("pre", { class: "plugin-prompt" });
          prompt.textContent = p.install.prompt;
          body.append(prompt);
          body.append(
            h("p", {
              class: "setting-sub plugin-hint",
              text: "灵坞不会下载或写入插件包。请把提示词粘贴给对应 Agent，由它完成下载、安装与授权；插件握手成功后会自动连接，卸载与更新请在对应 Agent 中管理。",
            }),
          );
          return;
        }
        body.append(sectionLabel("插件维护"));
        body.append(
          h("p", {
            class: "setting-sub agent-plugin-guide",
            text: p.updateAvailable
              ? "插件已连接。新版本由对应 Agent 侧安装，可点上方「复制更新提示词」交给它处理。"
              : "插件已连接。安装、更新与卸载均由对应 Agent 自行管理。",
          }),
        );
        return;
      }

      const hasOptionalBridge =
        p.actions.includes("check") || p.actions.includes("install");
      body.append(
        sectionLabel(hasOptionalBridge ? "连接方式 · 按需安装只读观察" : "安装方式 · 按需安装到灵坞"),
      );
      body.append(
        h("p", {
          class: "setting-sub agent-plugin-guide",
          text: hasOptionalBridge
            ? p.installed
              ? "只读观察插件已安装；桥接插件是可选增强，可按需检查或安装，不会改动 Agent 的会话数据。卸载连接插件不会自动卸载已安装的桥接增强。"
              : "连接时会先安装只读观察插件到灵坞；桥接插件是可选增强，不会自动安装。"
            : p.installed
              ? "只读观察插件已安装，只读取 Agent 的会话状态，不会修改 Agent 配置。"
              : "连接时会按需安装只读观察插件到灵坞；安装前不会启动观察，也不会修改 Agent 文件。",
        }),
      );
    };

    const guideFirst =
      p.install.type === "prompt" ? !p.connected : !p.installed || !p.connected;
    if (p.sessions.length > 0) {
      body.append(appendSessionSection(p, agents.focusKey, ctx));
    }

    const acts = h("div", { class: "field-row plugin-actions" });
    actionsFor(p, acts, agents.enabled);
    if (acts.childNodes.length) body.append(acts);

    if (guideFirst) appendGuide();
    if (p.sessions.length === 0) {
      body.append(appendSessionSection(p, agents.focusKey, ctx));
    }
    if (!guideFirst) appendGuide();
  };

  /** 详情页操作全部由插件描述里的 actions 驱动，渲染层不认识具体 Agent。 */
  const actionsFor = (p: AgentPluginView, host: HTMLElement, enabled: boolean): void => {
    if (p.actions.includes("link") && !p.linked) {
      let link: HTMLButtonElement;
      link = button({
        label: enabled ? pluginConnectLabel(p) : "先开启 Agent 接入",
        variant: "primary",
        disabled: !enabled,
        onClick: () => {
          if (enabled) startConnect(p, link);
        },
      });
      host.append(link);
    }
    if (p.actions.includes("unlink") && p.linked) {
      let disconnect: HTMLButtonElement;
      disconnect = button({
        label: "断开",
        variant: "field",
        onClick: () => startDisconnect(p, disconnect),
      });
      host.append(disconnect);
    }
    if (p.actions.includes("uninstall") && p.installed) {
      let uninstall: HTMLButtonElement;
      uninstall = button({
        label: p.linked ? "断开并卸载" : "卸载插件",
        variant: "ghost",
        onClick: () => startUninstall(p, uninstall),
      });
      host.append(uninstall);
    }

    for (const action of ["check", "install", "copy-prompt", "open", "open-folder"] as const) {
      if (!p.actions.includes(action)) continue;
      const label = pluginActionLabel(p, action);
      const install = action === "install";
      const copy = action === "copy-prompt";
      let btn: HTMLButtonElement;
      btn = button({
        label,
        variant: copy
          ? p.linked && !p.connected
            ? "primary"
            : "field"
          : action === "check"
            ? "field"
            : install
              ? "field"
              : "ghost",
        icon:
          action === "check" ? "repeat" : install ? "download" : copy ? "copy" : undefined,
        onClick: () => {
          runPluginAction(p, action, label, btn);
        },
      });
      host.append(btn);
    }
  };

  return { el, update: (status) => render(status) };
}

type PluginBadgeTone = "default" | "accent" | "muted" | "warning";

function pluginStatusState(
  p: AgentPluginView,
  enabled: boolean,
): { text: string; tone: PluginBadgeTone } {
  if (!enabled) return { text: "已暂停", tone: "muted" };
  if (p.install.type === "prompt") {
    if (p.connected) return { text: "已连接", tone: "accent" };
    if (p.linked) return { text: "等待连接", tone: "default" };
    return { text: "待启用", tone: "muted" };
  }
  if (!p.installed) return { text: "未安装", tone: "muted" };
  if (!p.available && !p.connected) return { text: "不可用", tone: "warning" };
  if (p.linked && p.connected) return { text: "已连接", tone: "accent" };
  if (p.linked && p.restartRequired) return { text: "待重启", tone: "warning" };
  if (p.linked) return { text: "等待连接", tone: "default" };
  if (p.restartRequired) return { text: "待重启", tone: "warning" };
  return { text: "已安装", tone: "muted" };
}

function pluginConnectionState(
  p: AgentPluginView,
  enabled: boolean,
): { text: string; tone: PluginBadgeTone } {
  if (!enabled) return { text: "已暂停", tone: "muted" };
  if (p.install.type === "prompt") {
    if (p.connected) return { text: "已连接", tone: "accent" };
    if (p.linked) return { text: "等待连接", tone: "default" };
    return { text: "未连接", tone: "muted" };
  }
  if (p.linked && !p.available && !p.connected) return { text: "不可用", tone: "warning" };
  if (p.linked && p.connected) return { text: "已连接", tone: "accent" };
  if (p.linked && p.restartRequired) return { text: "待重启", tone: "warning" };
  if (p.linked) return { text: "等待连接", tone: "default" };
  if (p.restartRequired) return { text: "待重启", tone: "warning" };
  return { text: "未连接", tone: "muted" };
}

function pluginConnectLabel(p: AgentPluginView): string {
  if (p.install.type === "prompt") return "启用并复制提示词";
  if (p.installed) return "连接";
  return "连接并安装";
}

function agentBadge(p: AgentPluginView, size: "md" | "lg"): HTMLElement {
  const host = h("span", {
    class: `agent-icon agent-icon-${size}${p.icon ? "" : " fallback"}`,
  });
  host.setAttribute("aria-hidden", "true");
  const glyph = (): Element => icon("puzzle", size === "lg" ? 24 : 16);
  if (p.icon) {
    const img = h("img", { class: "agent-icon-image" });
    img.addEventListener(
      "error",
      () => {
        host.classList.add("fallback");
        host.replaceChildren(glyph());
      },
      { once: true },
    );
    img.src = p.icon;
    img.alt = "";
    img.draggable = false;
    host.append(img);
  } else {
    host.append(glyph());
  }
  return host;
}

function pluginErrorText(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "")
    .replace(/^Error:\s*/, "")
    .trim();
  return cleaned || fallback;
}

function pluginActionLabel(p: AgentPluginView, action: AgentPluginActionId): string {
  const custom = p.actionLabels?.[action];
  if (action === "copy-prompt") {
    if (p.updateAvailable && p.latestVersion) return "复制更新提示词";
    return custom ?? "复制安装提示词";
  }
  if (action === "install") {
    if (p.updateAvailable && p.latestVersion) {
      return `更新到 v${p.latestVersion}`;
    }
    if (p.version && custom) return custom.replace(/^安装/, "重新安装");
    return custom ?? "安装插件";
  }
  if (action === "check") return custom ?? "检查插件更新";
  if (action === "open") return custom ?? "打开";
  if (action === "open-folder") return custom ?? "打开所在文件夹";
  return custom ?? action;
}

const CONFIDENCE_LABEL: Record<AgentSessionSummary["confidence"], string> = {
  observed: "直接观测",
  inferred: "状态推断",
  presence: "在线信号",
};

const EVIDENCE_KIND_LABEL: Record<string, string> = {
  jsonl: "会话日志",
  snapshot: "会话快照",
  plugin: "插件上报",
};

function agentFact(
  label: string,
  value: string,
  opts: { wide?: boolean; mono?: boolean } = {},
): HTMLElement {
  return h(
    "div",
    { class: `agent-fact${opts.wide ? " wide" : ""}` },
    h("dt", { text: label }),
    h("dd", { class: opts.mono ? "agent-fact-mono" : "", text: value }),
  );
}

function agentOverview(p: AgentPluginView): HTMLElement {
  const facts = h("dl", { class: "agent-fact-grid" });
  facts.append(agentFact("运行状态", p.status, { wide: true }));
  if (p.version) facts.append(agentFact("已装版本", p.version));
  if (p.updateAvailable && p.latestVersion) {
    facts.append(agentFact("可更新版本", `最新 v${p.latestVersion}`));
  }
  if (p.location) {
    facts.append(
      agentFact(p.kind === "observer" ? "观察位置" : "接入位置", p.location, {
        wide: true,
        mono: true,
      }),
    );
  }
  const next: string[] = [];
  if (p.install.type === "prompt" && !p.connected) {
    next.push(
      p.linked
        ? "复制安装提示词交给对应 Agent，安装并授权插件后会自动连接。"
        : "先启用接入，再复制安装提示词交给对应 Agent。",
    );
  }
  if (p.restartRequired) next.push("重启对应 Agent 后插件更新才会生效。");
  if (next.length) facts.append(agentFact("下一步", next.join(" "), { wide: true }));
  return card("agent-overview", facts);
}

function appendSessionSection(
  p: AgentPluginView,
  focusKey: string | undefined,
  ctx: ViewContext,
): HTMLElement {
  const section = h("section", { class: "agent-session-section" });
  section.append(sectionLabel(`会话解析 · ${p.sessions.length}`));
  const approvals = p.approvals ?? [];
  const matchedApprovalIds = new Set<string>();

  if (p.sessions.length === 0) {
    section.append(
      h("div", {
        class: "agent-session-empty",
        text:
          p.install.type === "prompt"
            ? p.linked
              ? "复制安装提示词交给对应 Agent；插件安装并握手后，上报的会话会出现在这里。"
              : "先启用接入并复制安装提示词，Agent 侧插件连接后会话会出现在这里。"
            : !p.installed
              ? "先连接并安装插件，建立连接后再让 Agent 运行任务，会话会出现在这里。"
              : "让 Agent 跑一次任务，这里就会出现它的会话。",
      }),
    );
  } else {
    const list = h("div", { class: "agent-session-list" });
    for (const s of p.sessions) {
      const related = approvals.filter((ap) => approvalMatchesSession(ap, s));
      for (const ap of related) matchedApprovalIds.add(ap.id);
      list.append(sessionCard(p, s, focusKey, ctx, related));
    }
    section.append(list);
  }

  const orphanApprovals = approvals.filter((ap) => !matchedApprovalIds.has(ap.id));
  if (orphanApprovals.length > 0) {
    const pending = h("div", { class: "agent-approval-section" });
    pending.append(sectionLabel(`待审批 · ${orphanApprovals.length}`));
    const list = h("div", { class: "agent-approval-list" });
    for (const ap of orphanApprovals) list.append(approvalCard(p, ap, ctx, true));
    pending.append(list);
    section.append(pending);
  }
  return section;
}

function sessionIdOf(s: AgentSessionSummary): string {
  return s.key.startsWith(`${s.adapterId}:`) ? s.key.slice(s.adapterId.length + 1) : s.key;
}

function shortSessionId(id: string): string {
  return id.trim().replace(/^session-/, "");
}

function approvalMatchesSession(
  ap: NonNullable<AgentPluginView["approvals"]>[number],
  s: AgentSessionSummary,
): boolean {
  if (ap.sessionId === s.key) return true;
  return shortSessionId(ap.sessionId) === shortSessionId(sessionIdOf(s));
}

function sessionSourceLabel(s: AgentSessionSummary): string {
  const kind = s.evidenceKind
    ? (EVIDENCE_KIND_LABEL[s.evidenceKind] ?? s.evidenceKind)
    : undefined;
  return [kind, s.evidenceSource].filter(Boolean).join(" · ") || "Agent 会话摘要";
}

function sessionCard(
  p: AgentPluginView,
  s: AgentSessionSummary,
  focusKey: string | undefined,
  ctx: ViewContext,
  approvals: NonNullable<AgentPluginView["approvals"]>,
): HTMLElement {
  const stateTone: PluginBadgeTone =
    s.state === "waiting" || s.state === "error"
      ? "warning"
      : s.state === "working"
        ? "accent"
        : s.state === "thinking" || s.state === "done"
          ? "default"
          : "muted";
  const cardEl = h("article", {
    class: `agent-session-card${s.key === focusKey ? " focused" : ""}`,
  });
  const head = h("header", { class: "agent-session-head" });
  const identity = h("div", { class: "agent-session-identity" });
  const titleRow = h("div", { class: "agent-session-title-row" });
  titleRow.append(
    h("h3", { class: "agent-session-title", text: s.label || s.key }),
    badge(STATE_LABEL[s.state].name, stateTone),
  );
  if (s.key === focusKey) titleRow.append(badge("上屏", "accent"));
  titleRow.append(badge(CONFIDENCE_LABEL[s.confidence], "muted"));
  identity.append(titleRow);
  if (s.label) {
    identity.append(h("p", { class: "agent-session-key", text: s.key, title: "会话标识" }));
  }
  head.append(identity);

  const actions = h("div", { class: "agent-session-actions" });
  if (p.actions.includes("open")) {
    actions.append(
      button({
        label: "打开",
        variant: "field",
        onClick: () => {
          void ctx.bridge
            .runAgentPluginAction(p.id, "open")
            .then((res) => ctx.toast(res.message, res.ok ? "ok" : "error"))
            .catch(() => ctx.toast("打开 Agent 失败", "error"));
        },
      }),
    );
  }
  if (s.active && p.canCancelSessions === true) {
    const sid = sessionIdOf(s);
    const cancel = button({
      label: "终止",
      variant: "field",
      onClick: () => {
        cancel.disabled = true;
        void ctx.bridge
          .runAgentPluginAction(p.id, "cancel-session", { sessionId: sid })
          .then((res) => ctx.toast(res.message, res.ok ? "ok" : "error"))
          .catch(() => ctx.toast("终止会话失败", "error"))
          .finally(() => {
            cancel.disabled = false;
          });
      },
    });
    actions.append(cancel);
  }
  if (actions.childNodes.length > 0) head.append(actions);
  cardEl.append(head);

  if (s.evidence) {
    const evidence = h("div", { class: "agent-session-evidence" });
    evidence.append(
      h("span", { class: "agent-session-eyebrow", text: "解析依据" }),
      h("p", { class: "agent-session-evidence-text", text: s.evidence }),
    );
    cardEl.append(evidence);
  }

  const facts = h("dl", { class: "agent-fact-grid agent-session-facts" });
  facts.append(
    agentFact("解析来源", sessionSourceLabel(s)),
    agentFact("最近更新", formatTime(s.updatedAt)),
  );
  if (s.cwd) {
    facts.append(agentFact("工作目录", s.cwd, { wide: true, mono: true }));
  }
  cardEl.append(facts);
  for (const ap of approvals) cardEl.append(approvalCard(p, ap, ctx, false));
  return cardEl;
}

function approvalCard(
  p: AgentPluginView,
  ap: NonNullable<AgentPluginView["approvals"]>[number],
  ctx: ViewContext,
  showSession: boolean,
): HTMLElement {
  const el = h("div", { class: "agent-approval-card" });
  const head = h("div", { class: "agent-approval-head" });
  head.append(
    h("p", {
      class: "agent-approval-title",
      text: ap.title || `等待审批 · ${ap.toolName}`,
    }),
  );
  if (ap.title) head.append(badge(ap.toolName, "warning"));
  if (p.actions.includes("open")) {
    head.append(
      button({
        label: "去处理",
        variant: "field",
        onClick: () => {
          void ctx.bridge
            .runAgentPluginAction(p.id, "open")
            .then((res) => ctx.toast(res.message, res.ok ? "ok" : "error"))
            .catch(() => ctx.toast("打开失败", "error"));
        },
      }),
    );
  }
  el.append(head);
  if (ap.detail) el.append(h("p", { class: "agent-approval-detail", text: ap.detail }));
  if (ap.reason) {
    el.append(h("p", { class: "agent-approval-reason", text: `原因：${ap.reason}` }));
  }
  const meta: string[] = [];
  if (showSession) meta.push(`会话 ${ap.sessionId}`);
  if (ap.cwd) meta.push(ap.cwd);
  meta.push(`请求于 ${formatTime(ap.askedAt)}`);
  el.append(h("p", { class: "agent-approval-meta", text: meta.join(" · ") }));
  return el;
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

const PATTERN_OPTIONS: readonly { value: PatternPref; label: string; note: string }[] = [
  { value: "none", label: "留白", note: "干净无纹" },
  { value: "dots", label: "点阵", note: "细密颗粒" },
  { value: "grid", label: "方格", note: "纸稿秩序" },
  { value: "waves", label: "水波", note: "柔和涟漪" },
  { value: "diagonal", label: "斜纹", note: "织物质感" },
  { value: "aurora", label: "雾光", note: "流动氛围" },
];

export function createSettingsView(ctx: ViewContext): ViewInstance {
  const el = makeView("settings");
  const header = pageHeader({
    title: "设置",
    note: "外观、模型、桌面行为、同步、更新与关于",
  });

  const saveErrorDetail = h("p", {
    id: "s-save-error-detail",
    class: "save-error-note",
    text: "",
  });
  const saveErrorCopy = h("div", { class: "save-error-copy" });
  saveErrorCopy.append(
    h("p", { class: "save-error-title", text: "设置尚未写入磁盘" }),
    saveErrorDetail,
  );
  const saveRetryLabel = h("span", { text: "重试保存" });
  let retryingSave = false;
  const saveRetry = button({
    id: "s-save-retry",
    label: "",
    variant: "field",
    extra: saveRetryLabel,
    onClick: () => {
      if (retryingSave) return;
      retryingSave = true;
      saveRetry.disabled = true;
      saveRetry.setAttribute("aria-busy", "true");
      saveRetryLabel.textContent = "正在重试…";
      void ctx.bridge
        .retrySaveSettings()
        .then((next) => {
          renderSaveError(next.settingsSaveError);
          if (next.settingsSaveError) {
            ctx.toast("设置仍未保存，请检查磁盘权限或剩余空间", "error");
          } else {
            ctx.toast("设置已保存");
          }
        })
        .catch((error) => {
          ctx.toast(error instanceof Error ? error.message : "重试保存失败", "error");
        })
        .finally(() => {
          retryingSave = false;
          saveRetry.disabled = false;
          saveRetry.removeAttribute("aria-busy");
          saveRetryLabel.textContent = "重试保存";
        });
    },
  });
  const saveError = h(
    "div",
    { id: "s-save-error", class: "save-error", role: "alert", hidden: true },
    saveErrorCopy,
    saveRetry,
  );
  const renderSaveError = (message: string | undefined): void => {
    saveError.hidden = !message;
    saveErrorDetail.textContent = message
      ? `${message}。本次修改仍保留在当前会话中，重试保存后再关闭应用。`
      : "";
  };
  renderSaveError(undefined);

  const themeCards = new Map<
    OfficialThemeId,
    { el: HTMLButtonElement; set: (on: boolean) => void }
  >();
  const createThemeCard = (
    theme: OfficialTheme,
  ): { el: HTMLButtonElement; set: (on: boolean) => void } => {
    const el = h("button", {
      class: "official-theme-card",
      type: "button",
      ariaLabel: `${theme.name} ${theme.englishName}，${theme.description}`,
      ariaPressed: "false",
      dataset: { themeCard: theme.id },
    });
    const mini = h("span", { class: "theme-mini" });
    const resolved = resolveAppearance(
      {
        ...DEFAULT_APPEARANCE,
        themeId: theme.id,
        mode: theme.primaryMode,
        accentId: theme.defaultAccent,
      },
      theme.primaryMode === "dark",
    );
    applyAppearanceVariables(mini, resolved);
    const miniNav = h("span", { class: "theme-mini-nav" });
    miniNav.append(
      h("span", { class: "theme-mini-logo" }),
      h("span", { class: "theme-mini-nav-line" }),
      h("span", { class: "theme-mini-nav-line short" }),
      h("span", { class: "theme-mini-nav-line" }),
    );
    const miniMain = h("span", { class: "theme-mini-main" });
    const miniTop = h("span", { class: "theme-mini-top" });
    miniTop.append(h("span", { class: "theme-mini-title" }), h("span", { class: "theme-mini-pill" }));
    const miniCards = h("span", { class: "theme-mini-cards" });
    for (let index = 0; index < 2; index += 1) {
      const item = h("span", { class: "theme-mini-card" });
      item.append(
        h("span", { class: "theme-mini-card-title" }),
        h("span", { class: "theme-mini-card-line" }),
        h("span", { class: "theme-mini-card-line short" }),
      );
      miniCards.append(item);
    }
    miniMain.append(miniTop, miniCards);
    mini.append(miniNav, miniMain);
    const copy = h("span", { class: "official-theme-copy" });
    const heading = h("span", { class: "official-theme-heading" });
    heading.append(h("span", { class: "official-theme-name", text: theme.name }));
    const english = h("span", { class: "official-theme-english", text: theme.englishName });
    if (theme.id === "native") heading.append(h("span", { class: "official-theme-default", text: "默认" }));
    copy.append(
      heading,
      english,
      h("span", {
        class: "official-theme-concept",
        text: `${theme.concept} · ${theme.keywords.join(" / ")}`,
      }),
      h("span", { class: "official-theme-desc", text: theme.description }),
    );
    const swatches = h("span", { class: "official-theme-swatches" });
    swatches.setAttribute("aria-hidden", "true");
    for (const name of ["--panel", "--primary", "--fg"]) {
      const swatch = h("span", { class: "official-theme-swatch" });
      swatch.style.background = resolved.variables[name] ?? "";
      swatches.append(swatch);
    }
    copy.append(swatches);
    el.append(mini, copy);
    el.addEventListener("click", () => {
      void ctx.bridge.setAppearance({ themeId: theme.id });
    });
    return {
      el,
      set(on) {
        el.classList.toggle("selected", on);
        el.setAttribute("aria-pressed", String(on));
      },
    };
  };
  const officialThemeGrid = h("div", {
    class: "official-theme-grid",
    role: "group",
    ariaLabel: "官方主题",
  });
  for (const theme of OFFICIAL_THEMES) {
    const control = createThemeCard(theme);
    themeCards.set(theme.id, control);
    officialThemeGrid.append(control.el);
  }
  const currentThemeText = h("span", {
    class: "appearance-current-text",
    text: "当前体验：原生 · 安静的系统级工具",
  });
  const restoreTheme = button({
    label: "恢复默认",
    variant: "field",
    onClick: () => {
      void ctx.bridge.setAppearance({
        themeId: "native",
        mode: "system",
        accentId: "cobalt",
      });
    },
  });
  const currentTheme = h(
    "div",
    { class: "appearance-current" },
    currentThemeText,
    restoreTheme,
  );

  const roleAppearance = h("div", { class: "appearance-role" });
  const roleAppearanceCopy = h("div", { class: "appearance-role-copy" });
  const roleAppearanceLabel = h("span", {
    class: "appearance-role-label",
    text: "角色定调",
  });
  const roleAppearanceName = h("span", {
    class: "appearance-role-name",
    text: "当前还没有数字人",
  });
  roleAppearanceName.id = "appearance-role-name";
  const roleAppearanceHint = h("span", {
    class: "appearance-role-hint",
    text: "角色包可以建议一套世界气质；它只引用官方主题，不会写入任意颜色。",
  });
  roleAppearanceCopy.append(roleAppearanceLabel, roleAppearanceName, roleAppearanceHint);
  const roleAppearanceSwatches = h("span", {
    class: "appearance-role-swatches",
    ariaHidden: "true",
  });
  const roleAppearanceUse = button({
    label: "使用它的主题",
    variant: "field",
    onClick: () => {
      void ctx.bridge.useRoleAppearance();
    },
  });
  roleAppearanceUse.classList.add("appearance-role-use");
  const followRole = toggle({
    id: "s-follow-role",
    label: "切换数字人时跟随角色定调",
    onChange: (on) => void ctx.bridge.setFollowRoleAppearance(on),
  });
  const followRoleRow = h("div", { class: "appearance-role-follow" });
  const followRoleCopy = h("div");
  followRoleCopy.append(
    h("p", { class: "appearance-role-follow-title", text: "切换数字人时跟随" }),
    h("p", {
      class: "appearance-role-follow-note",
      text: "只在本机生效；手动改主题会自动关闭跟随。",
    }),
  );
  followRoleRow.append(followRoleCopy, followRole.el);
  roleAppearance.append(
    h(
      "div",
      { class: "appearance-role-head" },
      roleAppearanceCopy,
      roleAppearanceSwatches,
      roleAppearanceUse,
    ),
    followRoleRow,
  );
  const renderRoleAppearance = (status: DebugStatus): void => {
    const activeRole = status.roleInstances?.find((item) => item.active);
    const name =
      activeRole?.identityName ||
      activeRole?.packageName ||
      status.character?.name ||
      "当前还没有数字人";
    roleAppearanceName.textContent = name;
    const hint = status.character?.appearance;
    const theme = hint
      ? OFFICIAL_THEMES.find((item) => item.id === hint.themeId)
      : undefined;
    if (!hint || !theme) {
      roleAppearanceHint.textContent =
        "这个角色包没有附带世界气质，仍可使用下面的六套官方主题。";
      roleAppearanceSwatches.replaceChildren();
      roleAppearanceUse.disabled = true;
      followRole.set(false);
      followRole.el.disabled = true;
      return;
    }
    const accent = theme.accents.find((item) => item.id === hint.accentId);
    const resolved = resolveAppearance(
      {
        ...DEFAULT_APPEARANCE,
        themeId: theme.id,
        mode: theme.primaryMode,
        accentId: accent?.id ?? theme.defaultAccent,
      },
      theme.primaryMode === "dark",
    );
    roleAppearanceHint.textContent = `建议 ${theme.name} · ${
      accent?.label ?? theme.defaultAccent
    }${hint.mode ? ` · ${hint.mode === "dark" ? "深色" : "浅色"}` : ""}`;
    roleAppearanceSwatches.replaceChildren(
      ...["--panel", "--primary", "--fg"].map((token) => {
        const swatch = h("span", { class: "appearance-role-swatch" });
        swatch.style.background = resolved.variables[token] ?? "";
        return swatch;
      }),
    );
    // 同一套主题时按钮仍有意义：它表示「以后也跟随这个角色」。
    roleAppearanceUse.disabled = false;
    followRole.set(status.settings.followRoleAppearance === true);
    followRole.el.disabled = false;
  };

  const modeControl = segmented<AppearanceMode>({
    value: "system",
    ariaLabel: "明暗模式",
    options: [
      { value: "system", label: "跟随系统", icon: "monitor" },
      { value: "light", label: "浅色", icon: "sun" },
      { value: "dark", label: "深色", icon: "moon" },
    ],
    onChange: (value) => void ctx.bridge.setAppearance({ mode: value }),
  });
  const modeNote = h("p", { class: "setting-sub", text: "此主题同时提供浅色与深色设计" });
  const modeRow = settingRow({
    id: "s-theme",
    title: "明暗模式",
    sub: "",
    control: modeControl.el,
  });
  modeRow.querySelector(".setting-copy")!.append(modeNote);

  const accentGrid = h("div", {
    class: "theme-accent-grid",
    role: "group",
    ariaLabel: "官方强调色",
  });
  const accentSection = h("div", { class: "appearance-custom-block" });
  accentSection.append(
    h("h3", { class: "appearance-section-title", text: "强调色" }),
    h("p", { class: "appearance-section-note", text: "每个色组都与当前主题的文字和状态色搭配审核。" }),
    accentGrid,
  );
  let accentThemeId: OfficialThemeId | undefined;
  let accentControls: HTMLButtonElement[] = [];
  const renderAccents = (
    theme: OfficialTheme,
    mode: "light" | "dark",
    selectedId: string,
  ): void => {
    if (accentThemeId === theme.id) {
      for (const control of accentControls) {
        const on = control.dataset.accent === selectedId;
        control.classList.toggle("selected", on);
        control.setAttribute("aria-pressed", String(on));
      }
      return;
    }
    accentThemeId = theme.id;
    accentControls = [];
    accentGrid.replaceChildren();
    for (const accent of theme.accents) {
      const control = h("button", {
        class: "theme-accent-option",
        type: "button",
        ariaLabel: `${accent.label}强调色`,
        ariaPressed: String(accent.id === selectedId),
        dataset: { accent: accent.id },
      });
      const dot = h("span", { class: "theme-accent-dot" });
      const sample = resolveAppearance(
        { ...DEFAULT_APPEARANCE, themeId: theme.id, mode, accentId: accent.id },
        mode === "dark",
      );
      dot.style.background = sample.variables["--primary"] ?? "";
      control.append(dot, h("span", { text: accent.label }));
      control.addEventListener("click", () => {
        void ctx.bridge.setAppearance({ accentId: accent.id });
      });
      accentControls.push(control);
      accentGrid.append(control);
    }
  };

  const densityControl = segmented<AppearanceDensity>({
    value: "comfortable",
    ariaLabel: "界面密度",
    options: [
      { value: "comfortable", label: "舒适" },
      { value: "compact", label: "紧凑" },
    ],
    onChange: (value) => void ctx.bridge.setAppearance({ density: value }),
  });
  const motionControl = segmented<AppearanceMotion>({
    value: "standard",
    ariaLabel: "动效偏好",
    options: [
      { value: "standard", label: "标准" },
      { value: "reduce", label: "减少动效" },
    ],
    onChange: (value) => void ctx.bridge.setAppearance({ motion: value }),
  });
  const customizationGrid = h("div", { class: "appearance-control-grid" });
  customizationGrid.append(
    modeRow,
    settingRow({ title: "界面密度", sub: "只调整留白与控件高度", control: densityControl.el }),
    settingRow({ title: "动效", sub: "减少装饰性位移，不影响状态反馈", control: motionControl.el }),
  );

  const patternOptions = new Map<PatternPref, { el: HTMLButtonElement; set: (on: boolean) => void }>();
  const createAppearanceOption = <T extends string>(
    value: T,
    label: string,
    note: string,
    kind: "pattern",
    onSelect: () => void,
  ): { el: HTMLButtonElement; set: (on: boolean) => void } => {
    const el = h("button", {
      class: `appearance-option ${kind}-option`,
      type: "button",
      ariaLabel: `${label}，${note}`,
      ariaPressed: "false",
    });
    const preview = h("span", { class: "appearance-preview" });
    preview.setAttribute("aria-hidden", "true");
    preview.append(
      h("span", {
        class: "pattern-swatch",
        dataset: { patternPreview: value },
      }),
    );
    const copy = h("span", { class: "appearance-option-copy" });
    copy.append(
      h("span", { class: "appearance-option-name", text: label }),
      h("span", { class: "appearance-option-note", text: note }),
    );
    el.append(preview, copy);
    el.addEventListener("click", onSelect);
    return {
      el,
      set(on) {
        el.classList.toggle("selected", on);
        el.setAttribute("aria-pressed", String(on));
      },
    };
  };

  const patternGrid = h("div", {
    class: "appearance-grid pattern-grid",
    role: "group",
    ariaLabel: "背景纹理",
  });
  for (const option of PATTERN_OPTIONS) {
    const control = createAppearanceOption(
      option.value,
      option.label,
      option.note,
      "pattern",
      () => {
        const patch: AppearancePatch = { pattern: option.value };
        void ctx.bridge.setAppearance(patch);
      },
    );
    patternOptions.set(option.value, control);
    patternGrid.append(control.el);
  }
  const appearancePicker = h("div", { class: "appearance-picker" });
  const themeSection = h("section", { class: "appearance-section" });
  themeSection.append(
    h("h3", { class: "appearance-section-title", text: "官方主题" }),
    h("p", {
      class: "appearance-section-note",
      text: "主题改变表面的层次、边界与气质；布局和功能始终一致。点击即可切换。",
    }),
    currentTheme,
    roleAppearance,
    officialThemeGrid,
    h("h3", { class: "appearance-section-title appearance-custom-title", text: "个性化" }),
    h("p", { class: "appearance-section-note", text: "首屏只需选主题；以下选项按需调整。" }),
    customizationGrid,
    accentSection,
  );
  const patternSection = h("section", { class: "appearance-section" });
  patternSection.append(
    h("h3", { class: "appearance-section-title", text: "背景纹理" }),
    h("p", {
      class: "appearance-section-note",
      text: "颜色跟随主题，只出现在留白处，不干扰阅读。",
    }),
    patternGrid,
  );
  const appearanceMore = h("details", { class: "appearance-more" });
  appearanceMore.append(h("summary", { text: "纹理与更多外观" }), patternSection);
  appearancePicker.append(themeSection, appearanceMore);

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

  const autoPlay = toggle({
    id: "s-auto-play",
    label: "自动换动作",
    onChange: (on) => void ctx.bridge.setAutoPlay(on),
  });
  const autoPlaySub = h("p", {
    id: "s-auto-play-sub",
    class: "setting-sub",
    text: "没有 Agent 忙碌时，按时段轮换基础场景动作",
  });
  const autoPlayRow = settingRow({ title: "自动换动作", control: autoPlay.el });
  autoPlayRow.querySelector(".setting-copy")!.append(autoPlaySub);

  const appearance = card(
    "settings-group",
    appearancePicker,
    divider(),
    settingRow({ title: "比例", sub: "默认是它原来的大小", control: scaleControl }),
    divider(),
    showPetRow,
    divider(),
    autoPlayRow,
    divider(),
    autostartRow,
    divider(),
    trayRow,
  );

  // ── 用户模型 ─────────────────────────────────────────────
  type ModelAction = "config" | "credential" | "clear" | "models" | "connect" | "vision";
  const emptyModelStatus = (): ModelStatus => ({
    configured: false,
    hasCredential: false,
    credentialState: "missing",
    capabilities: {
      text: { status: "unverified" },
      structured: { status: "unverified" },
      vision: { status: "unverified" },
    },
  });
  let modelState = emptyModelStatus();
  let modelAction: ModelAction | undefined;
  let modelBaseDirty = false;
  let modelNameDirty = false;
  let readingVision = false;
  let modelList: string[] = [];
  let modelListBase = "";
  const modelConfigDirty = (): boolean => modelBaseDirty || modelNameDirty;

  const modelBaseInput = textField({
    id: "s-model-base-url",
    label: "模型服务地址",
    placeholder: "https://api.example.com/v1",
  });
  const modelNameInput = textField({
    id: "s-model-name",
    label: "模型名",
    placeholder: "模型服务提供的模型名",
  });
  const modelKeyInput = textField({
    id: "s-model-key",
    label: "模型凭据",
    type: "password",
    placeholder: "输入 API Key（不会回显）",
  });

  const modelStatusDot = dot();
  const modelStatusTitle = h("p", {
    id: "s-model-status",
    class: "sync-status-title",
    text: "尚未配置用户模型",
  });
  const modelStatusNote = h("p", {
    id: "s-model-status-note",
    class: "sync-status-note",
    text: "由你提供兼容 OpenAI 的服务、模型和凭据；灵坞不内置模型，也不会自动切换到别家服务。",
  });
  const modelStatusHead = h("div", { class: "sync-status-head" });
  modelStatusHead.append(modelStatusDot, modelStatusTitle);
  const modelFlowStep = (text: string): HTMLElement =>
    h("li", { class: "model-flow-step", text });
  const modelFlowConfig = modelFlowStep("1 保存地址与模型");
  const modelFlowCredential = modelFlowStep("2 保存凭据");
  const modelFlowTest = modelFlowStep("3 连通测试");
  const modelFlow = h(
    "ol",
    { id: "s-model-flow", class: "model-flow", ariaLabel: "模型配置步骤" },
    modelFlowConfig,
    modelFlowCredential,
    modelFlowTest,
  );
  const modelStatusPanel = h(
    "div",
    { class: "sync-status-panel model-status-panel" },
    modelStatusHead,
    modelStatusNote,
    modelFlow,
  );

  const modelSaveBtn = button({
    id: "s-model-save",
    label: "保存配置",
    variant: "primary",
    onClick: () => saveModelConfig(),
  });
  let modelAddressArmed = false;
  let modelAddressTimer: number | undefined;
  const setModelSaveLabel = (text: string): void => {
    const label = modelSaveBtn.querySelector<HTMLSpanElement>("span");
    if (label) label.textContent = text;
    else modelSaveBtn.textContent = text;
  };
  const resetModelAddressArm = (): void => {
    modelAddressArmed = false;
    if (modelAddressTimer !== undefined) {
      window.clearTimeout(modelAddressTimer);
      modelAddressTimer = undefined;
    }
    setModelSaveLabel("保存配置");
  };
  const modelKeySaveBtn = button({
    id: "s-model-key-save",
    label: "保存凭据",
    variant: "field",
    onClick: () => saveModelCredential(),
  });
  const modelKeyClearBtn = button({
    id: "s-model-key-clear",
    label: "移除凭据",
    variant: "ghost",
    onClick: () => clearModelCredential(),
  });
  let modelClearArmed = false;
  let modelClearTimer: number | undefined;
  const setModelClearLabel = (text: string): void => {
    const label = modelKeyClearBtn.querySelector<HTMLSpanElement>("span");
    if (label) label.textContent = text;
    else modelKeyClearBtn.textContent = text;
  };
  const resetModelClearArm = (): void => {
    modelClearArmed = false;
    if (modelClearTimer !== undefined) {
      window.clearTimeout(modelClearTimer);
      modelClearTimer = undefined;
    }
    setModelClearLabel("移除凭据");
  };
  const modelFetchModelsBtn = button({
    id: "s-model-models-fetch",
    label: "获取模型列表",
    variant: "field",
    icon: "repeat",
    onClick: () => void fetchModelList(),
  });
  const modelListSelect = h("select", {
    id: "s-model-models",
    class: "text-input model-list-select",
    ariaLabel: "从服务模型列表选择",
    hidden: true,
  });
  modelListSelect.addEventListener("change", () => {
    const chosen = modelListSelect.value;
    if (!chosen) return;
    modelNameInput.set(chosen);
    modelNameDirty = true;
    refreshModelControls();
    ctx.toast(`已选择模型「${chosen}」，保存配置后生效`);
  });
  const modelConnectBtn = button({
    id: "s-model-check-connect",
    label: "连通测试",
    variant: "primary",
    icon: "capability",
    onClick: () => runConnectionCheck(),
  });
  const modelVisionBtn = button({
    id: "s-model-check-vision",
    label: "测试看图",
    variant: "field",
    onClick: () => chooseVisionImage(),
  });
  const modelVisionFile = h("input", { type: "file", hidden: true });
  modelVisionFile.accept = "image/png,image/jpeg,image/webp";

  const modelTextDetail = h("p", {
    class: "model-capability-detail",
    text: "用一句消息确认能不能正常交流",
  });
  const modelStructuredDetail = h("p", {
    class: "model-capability-detail",
    text: "确认能不能按约定理解情境并提出方案",
  });
  const modelVisionDetail = h("p", {
    class: "model-capability-detail",
    text: "用你选择的测试图确认能不能看图；不会自动截取桌面",
  });
  const modelCapabilityRow = (
    title: string,
    detail: HTMLElement,
    controls: HTMLElement,
  ): HTMLElement => {
    const copy = h("div", { class: "model-capability-copy" });
    copy.append(h("p", { class: "setting-title", text: title }), detail);
    return h("div", { class: "model-capability-row" }, copy, controls);
  };
  const modelCapabilityTag = (text: string): HTMLElement =>
    h("span", { class: "model-capability-tag", text });
  const modelTextTag = modelCapabilityTag("待测试");
  const modelStructuredTag = modelCapabilityTag("待测试");
  const modelVisionTag = modelCapabilityTag("待测试");
  const modelConnectBar = h("div", { class: "model-connect-bar" });
  modelConnectBar.append(
    h("p", {
      class: "model-help",
      text: "连通测试先确认文字对话与情境理解；选择测试图后再确认看图。缺少哪项，对应功能保持关闭。",
    }),
    modelConnectBtn,
  );
  const modelCapabilityList = h("div", { class: "model-capability-list" });
  modelCapabilityList.append(
    modelCapabilityRow("文字对话", modelTextDetail, modelTextTag),
    divider(),
    modelCapabilityRow("情境理解", modelStructuredDetail, modelStructuredTag),
    divider(),
    modelCapabilityRow(
      "看图",
      modelVisionDetail,
      h(
        "div",
        { class: "model-vision-control" },
        modelVisionTag,
        modelVisionBtn,
        modelVisionFile,
      ),
    ),
  );

  const canCheckModel = (): boolean =>
    Boolean(
      modelState.configured &&
        modelState.hasCredential &&
        !modelState.configError &&
        !modelConfigDirty(),
    );

  const refreshModelControls = (): void => {
    const busy = modelAction !== undefined || readingVision;
    if (!modelState.hasCredential && modelClearArmed) resetModelClearArm();
    const configReady = Boolean(modelState.configured && !modelConfigDirty());
    const credentialReady = Boolean(configReady && modelState.hasCredential);
    const capabilities = modelState.capabilities;
    const testReady = Boolean(
      credentialReady &&
        capabilities.text.status === "verified" &&
        capabilities.structured.status === "verified",
    );
    modelFlowConfig.dataset.state = configReady ? "done" : "active";
    modelFlowCredential.dataset.state = credentialReady
      ? "done"
      : configReady
        ? "active"
        : "pending";
    modelFlowTest.dataset.state = testReady
      ? "done"
      : credentialReady
        ? "active"
        : "pending";
    modelSaveBtn.disabled = busy;
    modelKeySaveBtn.disabled =
      busy || !modelState.configured || modelConfigDirty();
    modelKeyClearBtn.disabled = busy || !modelState.hasCredential;
    const blocked = busy || !canCheckModel();
    const baseUrl = modelBaseInput.el.value.trim();
    const inlineKey = modelKeyInput.el.value.trim();
    const addressChanged = baseUrl !== (modelState.config?.baseUrl ?? "");
    const canFetchList =
      Boolean(baseUrl) &&
      (Boolean(inlineKey) || (modelState.hasCredential && !addressChanged));
    modelFetchModelsBtn.disabled = busy || !canFetchList;
    modelFetchModelsBtn.title = canFetchList
      ? "从当前服务地址读取可用模型列表"
      : "填写服务地址和凭据后获取模型列表";
    modelListSelect.disabled = busy || modelList.length === 0;
    modelListSelect.hidden = modelList.length === 0;
    modelConnectBtn.disabled = blocked;
    modelVisionBtn.disabled = blocked;
    modelVisionBtn.title = canCheckModel()
      ? "选择本机测试图，不上传桌面截图"
      : "先保存服务配置和凭据";
  };

  function saveModelConfig(): void {
    if (modelAction) return;
    const baseUrl = modelBaseInput.el.value.trim();
    const modelName = modelNameInput.el.value.trim();
    if (!baseUrl || !modelName) {
      ctx.toast("请填写服务地址和模型名", "error");
      (baseUrl ? modelNameInput : modelBaseInput).el.focus();
      return;
    }
    const hadCredential = modelState.hasCredential;
    const previousBase = modelState.config?.baseUrl;
    const changesAddress = Boolean(previousBase && baseUrl !== previousBase);
    if (hadCredential && changesAddress && !modelAddressArmed) {
      modelAddressArmed = true;
      setModelSaveLabel("确认更换并清除凭据");
      modelAddressTimer = window.setTimeout(() => {
        resetModelAddressArm();
      }, 5000);
      ctx.toast("更换服务地址会清除旧凭据；再点一次确认保存", "ok");
      return;
    }
    resetModelAddressArm();
    modelAction = "config";
    refreshModelControls();
    void ctx.bridge
      .saveModelConfig({ baseUrl, model: modelName })
      .then((next) => {
        modelBaseDirty = false;
        modelNameDirty = false;
        const config = next.model?.config;
        if (config) {
          modelBaseInput.set(config.baseUrl);
          modelNameInput.set(config.model);
        }
        const credentialCleared = Boolean(
          hadCredential &&
            previousBase &&
            config &&
            config.baseUrl !== previousBase &&
            !next.model?.hasCredential,
        );
        ctx.toast(
          credentialCleared
            ? "已保存；服务地址已更换，旧凭据已清除，请重新填写"
            : "模型配置已保存",
        );
      })
      .catch((e) =>
        ctx.toast(e instanceof Error ? e.message : "保存模型配置失败", "error"),
      )
      .finally(() => {
        modelAction = undefined;
        refreshModelControls();
      });
  }

  function saveModelCredential(): void {
    if (modelAction) return;
    if (!modelState.configured || modelConfigDirty()) {
      ctx.toast("请先保存模型服务地址和模型名", "error");
      return;
    }
    const credential = modelKeyInput.el.value.trim();
    if (!credential) {
      ctx.toast("请输入模型凭据", "error");
      modelKeyInput.el.focus();
      return;
    }
    modelAction = "credential";
    refreshModelControls();
    void ctx.bridge
      .setModelCredential(credential)
      .then(() => {
        modelKeyInput.set("");
        ctx.toast("模型凭据已保存到本机安全存储");
      })
      .catch((e) =>
        ctx.toast(e instanceof Error ? e.message : "保存模型凭据失败", "error"),
      )
      .finally(() => {
        modelAction = undefined;
        refreshModelControls();
      });
  }

  function clearModelCredential(): void {
    if (modelAction || !modelState.hasCredential) return;
    if (!modelClearArmed) {
      modelClearArmed = true;
      setModelClearLabel("再点一次移除");
      modelClearTimer = window.setTimeout(() => {
        resetModelClearArm();
      }, 3200);
      ctx.toast("再点一次确认移除本机保存的模型凭据；随时可以重新填写", "ok");
      return;
    }
    resetModelClearArm();
    modelAction = "clear";
    refreshModelControls();
    void ctx.bridge
      .clearModelCredential()
      .then(() => ctx.toast("已移除本机保存的模型凭据"))
      .catch((e) =>
        ctx.toast(e instanceof Error ? e.message : "移除模型凭据失败", "error"),
      )
      .finally(() => {
        modelAction = undefined;
        refreshModelControls();
      });
  }

  async function fetchModelList(): Promise<void> {
    if (modelAction || readingVision) return;
    const baseUrl = modelBaseInput.el.value.trim();
    const inlineKey = modelKeyInput.el.value.trim();
    if (!baseUrl) {
      ctx.toast("请先填写模型服务地址", "error");
      modelBaseInput.el.focus();
      return;
    }
    const addressChanged = baseUrl !== (modelState.config?.baseUrl ?? "");
    if (!inlineKey && (!modelState.hasCredential || addressChanged)) {
      ctx.toast(
        addressChanged
          ? "更换服务地址后，请填写新凭据再获取模型列表"
          : "请先填写模型凭据，再获取模型列表",
        "error",
      );
      modelKeyInput.el.focus();
      return;
    }
    modelAction = "models";
    refreshModelControls();
    try {
      const result = await ctx.bridge.listModels({
        baseUrl,
        ...(inlineKey ? { credential: inlineKey } : {}),
      });
      if (!result.ok || result.models.length === 0) {
        modelList = [];
        modelListBase = "";
        modelListSelect.replaceChildren();
        modelListSelect.hidden = true;
        ctx.toast(result.message ?? "没有取得可用模型", "error");
        return;
      }
      modelList = [...result.models];
      modelListBase = baseUrl;
      modelListSelect.replaceChildren();
      const placeholder = h("option", { text: `选择模型（${modelList.length} 个可用）` });
      placeholder.value = "";
      modelListSelect.append(placeholder);
      for (const model of modelList) {
        const option = h("option", { text: model });
        option.value = model;
        modelListSelect.append(option);
      }
      const current = modelNameInput.el.value.trim();
      modelListSelect.value = modelList.includes(current) ? current : "";
      modelListSelect.hidden = false;
      ctx.toast(`已获取 ${modelList.length} 个模型，可在下方选择`, "ok");
    } catch (error) {
      ctx.toast(
        error instanceof Error ? error.message : "获取模型列表失败",
        "error",
      );
    } finally {
      modelAction = undefined;
      refreshModelControls();
    }
  }

  function runConnectionCheck(image?: ModelImageInput): void {
    if (modelAction || readingVision) return;
    if (!canCheckModel()) {
      ctx.toast(
        modelConfigDirty()
          ? "请先保存模型配置"
          : "请先保存模型配置和凭据，或检查系统安全存储",
        "error",
      );
      return;
    }
    modelAction = image ? "vision" : "connect";
    refreshModelControls();
    void ctx.bridge
      .testModelConnection(image)
      .then((next) => {
        if (next.model) renderModel(next.model);
        const caps = next.model?.capabilities;
        const keys: ModelCapabilityKey[] = image
          ? ["text", "structured", "vision"]
          : ["text", "structured"];
        const labels: Record<ModelCapabilityKey, string> = {
          text: "文字对话",
          structured: "情境理解",
          vision: "看图",
        };
        const failed = keys.filter((key) => caps?.[key].status !== "verified");
        if (failed.length === 0) {
          ctx.toast(
            image
              ? "连通测试通过：现在可以对话、理解情境与看图"
              : "连通测试通过：现在可以对话与理解情境",
            "ok",
          );
        } else {
          const firstError = caps?.[failed[0]!]?.error;
          ctx.toast(
            `连通测试未全部通过：${failed.map((key) => labels[key]).join("、")}${firstError ? `（${firstError}）` : ""}`,
            "error",
          );
        }
      })
      .catch((e) =>
        ctx.toast(e instanceof Error ? e.message : "连通测试失败", "error"),
      )
      .finally(() => {
        modelAction = undefined;
        renderModel(modelState);
      });
  }

  function chooseVisionImage(): void {
    if (modelAction || readingVision) return;
    if (!canCheckModel()) {
      ctx.toast("请先保存模型配置和凭据", "error");
      return;
    }
    modelVisionFile.click();
  }

  const isModelImageMime = (value: string): value is ModelImageMimeType =>
    value === "image/png" || value === "image/jpeg" || value === "image/webp";

  modelVisionFile.addEventListener("change", () => {
    const file = modelVisionFile.files?.[0];
    modelVisionFile.value = "";
    if (!file) return;
    if (!isModelImageMime(file.type)) {
      ctx.toast("测试图只支持 PNG、JPEG 或 WebP", "error");
      return;
    }
    if (file.size <= 0 || file.size > 5 * 1024 * 1024) {
      ctx.toast("测试图需要大于 0 且不超过 5 MB", "error");
      return;
    }
    readingVision = true;
    refreshModelControls();
    modelVisionBtn.setAttribute("aria-busy", "true");
    const reader = new FileReader();
    reader.onerror = () => {
      readingVision = false;
      modelVisionBtn.removeAttribute("aria-busy");
      refreshModelControls();
      ctx.toast("读取测试图失败，请重新选择", "error");
    };
    reader.onload = () => {
      readingVision = false;
      modelVisionBtn.removeAttribute("aria-busy");
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
      if (!match || !isModelImageMime(match[1] ?? "")) {
        refreshModelControls();
        ctx.toast("测试图编码无效，请重新选择", "error");
        return;
      }
      runConnectionCheck({
        mimeType: match[1] as ModelImageMimeType,
        dataBase64: match[2] ?? "",
      });
    };
    reader.readAsDataURL(file);
  });

  modelBaseInput.el.addEventListener("input", () => {
    modelBaseDirty = true;
    if (modelAddressArmed) resetModelAddressArm();
    if (modelListBase && modelBaseInput.el.value.trim() !== modelListBase) {
      modelList = [];
      modelListBase = "";
      modelListSelect.replaceChildren();
      modelListSelect.hidden = true;
    }
    refreshModelControls();
  });
  modelNameInput.el.addEventListener("input", () => {
    modelNameDirty = true;
    if (modelAddressArmed) resetModelAddressArm();
    refreshModelControls();
  });
  modelKeyInput.el.addEventListener("input", refreshModelControls);

  const paintCapability = (
    detail: HTMLElement,
    base: string,
    key: ModelCapabilityKey,
    tag: HTMLElement,
  ): void => {
    const state = modelState.capabilities[key];
    detail.classList.toggle("error", state.status === "failed");
    const checking =
      (modelAction === "connect" && (key === "text" || key === "structured")) ||
      (modelAction === "vision" && key === "vision");
    const passedText: Record<ModelCapabilityKey, string> = {
      text: "现在可以对话",
      structured: "现在可以理解情境",
      vision: "现在可以看图",
    };
    if (checking) {
      detail.textContent = `${base} · 正在检查…`;
      tag.textContent = "检查中";
      tag.classList.remove("verified", "error");
      return;
    }
    if (state.status === "verified") {
      detail.textContent = `${base} · ${passedText[key]}${
        state.checkedAt ? ` · ${formatTime(state.checkedAt)} 通过` : ""
      }`;
      tag.textContent = "已通过";
      tag.classList.add("verified");
      tag.classList.remove("error");
      return;
    }
    if (state.status === "failed") {
      detail.textContent = `${base} · 暂不可用${state.error ? `：${state.error}` : ""}`;
      tag.textContent = "未通过";
      tag.classList.add("error");
      tag.classList.remove("verified");
      return;
    }
    detail.textContent = `${base} · 尚未测试`;
    tag.textContent = "待测试";
    tag.classList.remove("verified", "error");
  };
  const renderModel = (next: ModelStatus | undefined): void => {
    modelState = next ?? emptyModelStatus();
    const config = modelState.config;
    if (!modelBaseDirty) modelBaseInput.set(config?.baseUrl ?? "");
    if (!modelNameDirty) modelNameInput.set(config?.model ?? "");
    modelKeyInput.el.placeholder = modelState.hasCredential
      ? "已保存，输入新值可替换"
      : "输入 API Key（不会回显）";

    const hasError = Boolean(
      modelState.configError ||
        modelState.credentialError ||
        modelState.credentialState === "unavailable" ||
        modelState.credentialState === "error",
    );
    modelStatusDot.classList.toggle(
      "live",
      Boolean(modelState.configured && modelState.hasCredential),
    );
    modelStatusDot.classList.toggle("danger", hasError);
    if (modelState.configError) {
      modelStatusTitle.textContent = "模型配置不可用";
      modelStatusNote.textContent = modelState.configError;
    } else if (!modelState.configured) {
      modelStatusTitle.textContent = "尚未配置用户模型";
      modelStatusNote.textContent =
        "由你提供兼容 OpenAI 的服务、模型和凭据；灵坞不内置模型，也不会自动切换到别家服务。";
    } else if (!modelState.hasCredential) {
      modelStatusTitle.textContent = "模型配置已保存，等待凭据";
      modelStatusNote.textContent = modelState.credentialError
        ? modelState.credentialError
        : `${config?.model ?? ""} · ${config?.baseUrl ?? ""} · 凭据只保存在本机安全存储`;
    } else {
      modelStatusTitle.textContent = "模型配置已就绪";
      modelStatusNote.textContent = `${config?.model ?? ""} · ${config?.baseUrl ?? ""} · 凭据已加密保存，不会进入同步或诊断`;
    }
    modelStatusNote.classList.toggle("error", hasError);

    paintCapability(
      modelTextDetail,
      "用一句消息确认能不能正常交流",
      "text",
      modelTextTag,
    );
    paintCapability(
      modelStructuredDetail,
      "确认能不能按约定理解情境并提出方案",
      "structured",
      modelStructuredTag,
    );
    paintCapability(
      modelVisionDetail,
      "用你选择的测试图确认能不能看图；不会自动截取桌面",
      "vision",
      modelVisionTag,
    );
    refreshModelControls();
  };

  const modelActions = h("div", { class: "field-row model-actions" }, modelSaveBtn);
  const modelNameControls = h(
    "div",
    { class: "model-name-controls" },
    modelNameInput.el,
    modelFetchModelsBtn,
    modelListSelect,
  );
  const modelBody = h("div", { class: "model-body" });
  modelBody.append(
    sectionLabel("模型服务"),
    fieldBlock(
      "服务地址",
      "OpenAI-compatible 基址，例如 https://api.example.com/v1；远程需 HTTPS，本机回环可用 HTTP",
      modelBaseInput.el,
    ),
    divider(),
    fieldBlock(
      "模型名",
      "可手动填写，或从服务端读取模型列表后选择；更换后需要重新测试",
      modelNameControls,
    ),
    modelActions,
    divider(),
    fieldBlock(
      "模型凭据",
      "API Key 只存本机安全存储；不回显、不同步、不进入诊断或模型上下文",
      modelKeyInput.el,
      modelKeySaveBtn,
      modelKeyClearBtn,
    ),
    divider(),
    sectionLabel("连通与能力"),
    modelConnectBar,
    modelCapabilityList,
    divider(),
    h("p", {
      class: "model-help model-help-bottom",
      text: "模型只能看到性格行为说明、有效事实、已登记动作和约束；不能访问存储、MCP 或原始工具。服务地址、模型或凭据变化后，旧检查结果会失效。",
    }),
  );
  const modelCard = card(
    "settings-group model-card",
    modelStatusPanel,
    modelBody,
  );

  // ── 窗口观察授权 ───────────────────────────────────────
  let windowItems: WindowSourceView[] = [];
  let authorizationItems: AuthorizationView[] = [];
  let selectedWindow: string | undefined;
  let authorizationBusy = false;

  const windowSelect = h("select", {
    id: "s-window-target",
    class: "binding-select",
    ariaLabel: "可观察窗口",
  });
  const windowRefresh = button({
    id: "s-window-refresh",
    label: "刷新窗口",
    variant: "field",
    onClick: () => void refreshWindows(),
  });
  const windowGrant = button({
    id: "s-window-grant",
    label: "授予一次",
    variant: "primary",
    disabled: true,
    onClick: () => void grantSelectedWindow(),
  });
  const windowPicker = h("div", { class: "window-picker" }, windowSelect, windowRefresh, windowGrant);
  const authorizationFeedback = h("p", {
    id: "s-authorization-feedback",
    class: "diagnostics-feedback",
    role: "status",
    hidden: true,
  });
  const authorizationList = h("div", { class: "authorization-list", id: "s-authorization-list" });
  const authorizationRefresh = button({
    id: "s-authorization-refresh",
    label: "刷新授权记录",
    variant: "link",
    onClick: () => void refreshAuthorizations(),
  });
  const authorizationCard = card(
    "settings-group",
    h("div", { class: "authorization-head" }, sectionLabel("窗口观察")),
    h("p", {
      class: "model-help",
      text: "授权只对所选窗口生效一次：灵坞不会截取整屏，授权用掉、撤销或窗口关闭后都不能再用。",
    }),
    windowPicker,
    authorizationFeedback,
    divider(),
    h(
      "div",
      { class: "authorization-head" },
      sectionLabel("授权记录"),
      authorizationRefresh,
    ),
    authorizationList,
  );

  const setAuthorizationBusy = (busy: boolean): void => {
    authorizationBusy = busy;
    windowRefresh.disabled = busy;
    windowGrant.disabled = busy || !selectedWindow;
    authorizationRefresh.disabled = busy;
  };
  const showAuthorizationFeedback = (text: string, tone?: "ok" | "error"): void => {
    authorizationFeedback.textContent = text;
    authorizationFeedback.classList.toggle("ok", tone === "ok");
    authorizationFeedback.classList.toggle("error", tone === "error");
    authorizationFeedback.hidden = !text;
  };
  const authError = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  const renderWindowOptions = (): void => {
    windowSelect.replaceChildren();
    if (windowItems.length === 0) {
      const empty = h("option", { text: "还没有可观察窗口" });
      empty.value = "";
      empty.disabled = true;
      windowSelect.append(empty);
      windowSelect.disabled = true;
      selectedWindow = undefined;
      windowGrant.disabled = true;
      return;
    }
    windowSelect.disabled = false;
    if (!selectedWindow || !windowItems.some((item) => item.id === selectedWindow)) {
      selectedWindow = windowItems[0]!.id;
    }
    for (const item of windowItems) {
      const option = h("option", { text: item.name });
      option.value = item.id;
      if (item.id === selectedWindow) option.selected = true;
      windowSelect.append(option);
    }
    windowGrant.disabled = authorizationBusy;
  };

  const statusText: Record<AuthorizationView["status"], string> = {
    available: "已配置",
    consumed: "已使用",
    revoked: "已撤销",
    expired: "已失效",
  };
  const statusTone: Record<AuthorizationView["status"], "accent" | "muted" | "warning"> = {
    available: "accent",
    consumed: "muted",
    revoked: "warning",
    expired: "muted",
  };

  const renderAuthorizations = (): void => {
    authorizationList.replaceChildren();
    if (authorizationItems.length === 0) {
      authorizationList.append(
        h("p", { class: "model-help", text: "还没有授权记录。选中窗口后点「授予一次」。" }),
      );
      return;
    }
    for (const item of authorizationItems) {
      const copy = h("div", { class: "authorization-copy" });
      copy.append(
        h("p", {
          class: "setting-title",
          text: item.targetName ?? "目标窗口（当前不可见）",
        }),
      );
      copy.append(
        h("p", {
          class: "setting-sub",
          text:
            item.status === "available"
              ? "只可观察一次；窗口关闭后自动失效"
              : item.status === "consumed"
                ? "这次机会已经用掉"
                : item.status === "revoked"
                  ? "已由你撤销"
                  : "窗口关闭或授权已过期",
        }),
      );
      const row = h("div", { class: "authorization-row", dataset: { status: item.status } });
      row.append(
        copy,
        h("div", { class: "authorization-actions" }, badge(statusText[item.status], statusTone[item.status])),
      );
      if (item.status === "available") {
        const revoke = button({
          label: "撤销",
          variant: "link",
          onClick: () => void revokeAuthorization(item),
        });
        row.lastElementChild!.append(revoke);
      }
      authorizationList.append(row);
    }
  };

  async function refreshWindows(): Promise<void> {
    setAuthorizationBusy(true);
    showAuthorizationFeedback("");
    try {
      windowItems = await ctx.bridge.listWindows();
      renderWindowOptions();
      await refreshAuthorizations();
      if (windowItems.length === 0) {
        showAuthorizationFeedback("没有读到可观察窗口；请确认系统屏幕录制权限。", "error");
      }
    } catch (error) {
      showAuthorizationFeedback(`无法读取窗口列表：${authError(error)}`, "error");
    } finally {
      setAuthorizationBusy(false);
    }
  }

  async function refreshAuthorizations(): Promise<void> {
    try {
      authorizationItems = await ctx.bridge.listAuthorizations();
      renderAuthorizations();
    } catch (error) {
      showAuthorizationFeedback(`无法读取授权记录：${authError(error)}`, "error");
    }
  }

  async function grantSelectedWindow(): Promise<void> {
    if (!selectedWindow) return;
    setAuthorizationBusy(true);
    showAuthorizationFeedback("");
    try {
      const granted = await ctx.bridge.grantWindowAuthorization(selectedWindow);
      showAuthorizationFeedback(`已为「${granted.targetName ?? granted.target}」授予一次观察机会。`, "ok");
      await refreshAuthorizations();
    } catch (error) {
      showAuthorizationFeedback(`授予失败：${authError(error)}`, "error");
    } finally {
      setAuthorizationBusy(false);
      renderWindowOptions();
    }
  }

  async function revokeAuthorization(item: AuthorizationView): Promise<void> {
    setAuthorizationBusy(true);
    try {
      await ctx.bridge.revokeAuthorization(item.id);
      showAuthorizationFeedback("已撤销这次观察授权。", "ok");
      await refreshAuthorizations();
    } catch (error) {
      showAuthorizationFeedback(`撤销失败：${authError(error)}`, "error");
    } finally {
      setAuthorizationBusy(false);
    }
  }

  windowSelect.addEventListener("change", () => {
    selectedWindow = windowSelect.value || undefined;
    windowGrant.disabled = authorizationBusy || !selectedWindow;
  });
  renderWindowOptions();
  renderAuthorizations();

  // ── 多端同步（GitHub）──────────────────────────────────
  let syncConfig: GitHubSyncConfig = {
    enabled: false,
    syncSettings: true,
    syncCharacters: true,
    owner: "",
    repo: "",
    branch: "main",
  };
  let syncTesting = false;
  let repoDirty = false;
  let branchDirty = false;
  let syncState: DebugStatus["sync"] | undefined;

  const repoInput = textField({
    id: "s-sync-repo-url",
    label: "仓库地址",
    placeholder: "https://github.com/owner/repo",
  });
  const syncBranch = textField({
    id: "s-sync-branch",
    label: "分支",
    placeholder: "main",
  });
  const syncToken = textField({
    id: "s-sync-token",
    label: "GitHub Token",
    type: "password",
    placeholder: "github_pat_…（只存本机钥匙串）",
  });

  /** 把输入框里的仓库地址固化进配置；地址不合法时返回 undefined。 */
  const applyRepoDraft = (): { owner: string; repo: string } | undefined => {
    const ref = parseRepoAddress(repoInput.el.value);
    if (!ref) return undefined;
    syncConfig = {
      ...syncConfig,
      owner: ref.owner,
      repo: ref.repo,
      branch: syncBranch.el.value.trim() || "main",
    };
    return ref;
  };
  const showInvalidRepo = (): void => {
    ctx.toast("仓库地址应形如 https://github.com/owner/repo", "error");
    repoInput.el.focus();
  };
  const saveSyncConfig = (patch: Partial<GitHubSyncConfig> = {}): boolean => {
    if (!applyRepoDraft()) {
      showInvalidRepo();
      return false;
    }
    syncConfig = { ...syncConfig, ...patch };
    void ctx.bridge
      .setSyncConfig({ ...syncConfig })
      .catch((e) => ctx.toast(e instanceof Error ? e.message : "保存同步配置失败", "error"));
    return true;
  };

  const syncEnabled = toggle({
    id: "s-sync-enabled",
    label: "开启多设备同步",
    onChange: (on) => {
      const previous = syncConfig.enabled;
      if (!saveSyncConfig({ enabled: on })) syncEnabled.set(previous);
    },
  });
  const syncEnabledState = h("span", { class: "switch-field-state", text: "已关闭" });
  const syncSettingsToggle = toggle({
    id: "s-sync-settings",
    label: "同步设置",
    onChange: (on) => {
      const previous = syncConfig.syncSettings;
      if (!saveSyncConfig({ syncSettings: on })) syncSettingsToggle.set(previous);
    },
  });
  const syncCharactersToggle = toggle({
    id: "s-sync-characters",
    label: "同步角色",
    onChange: (on) => {
      const previous = syncConfig.syncCharacters;
      if (!saveSyncConfig({ syncCharacters: on })) syncCharactersToggle.set(previous);
    },
  });

  const syncTestBtn = button({
    id: "s-sync-test",
    label: "保存并测试",
    variant: "primary",
    icon: "repeat",
    onClick: () => {
      if (!repoInput.el.value.trim()) {
        ctx.toast("请填写仓库地址", "error");
        return;
      }
      const ref = parseRepoAddress(repoInput.el.value);
      if (!ref) {
        ctx.toast("仓库地址应形如 https://github.com/owner/repo", "error");
        return;
      }
      const token = syncToken.el.value.trim();
      if (!token && !syncState?.connected) {
        ctx.toast("先填写 GitHub Token", "error");
        return;
      }
      syncTesting = true;
      syncTestBtn.disabled = true;
      void ctx.bridge
        .syncTest({
          repoUrl: repoInput.el.value.trim(),
          branch: syncBranch.el.value.trim(),
          token,
        })
        .then((s) => {
          if (s.error) {
            ctx.toast(s.error, "error");
          } else {
            repoDirty = false;
            branchDirty = false;
            syncToken.set("");
            ctx.toast(s.summary ?? "连接正常，配置已保存", "ok");
          }
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "连接测试失败", "error"))
        .finally(() => {
          syncTesting = false;
          refreshTestAvailability();
        });
    },
  });
  const refreshTestAvailability = (): void => {
    // 地址不合法也允许点：点击后弹出具体原因，而不是让用户对着灰按钮猜。
    syncTestBtn.disabled = syncTesting;
  };
  repoInput.el.addEventListener("input", () => {
    repoDirty = true;
    refreshTestAvailability();
  });
  syncBranch.el.addEventListener("input", () => {
    branchDirty = true;
  });
  refreshTestAvailability();
  const syncRefreshBtn = button({
    id: "s-sync-now",
    label: "立即同步",
    variant: "field",
    icon: "repeat",
    onClick: () => {
      if (!applyRepoDraft()) {
        ctx.toast("仓库地址应形如 https://github.com/owner/repo", "error");
        return;
      }
      syncRefreshBtn.disabled = true;
      void ctx.bridge
        .setSyncConfig({ ...syncConfig })
        .then(() => {
          repoDirty = false;
          branchDirty = false;
          return ctx.bridge.syncNow();
        })
        .then((s) => {
          ctx.toast(s.error ?? s.summary ?? "同步完成", s.error ? "error" : "ok");
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "同步失败", "error"))
        .finally(() => {
          syncRefreshBtn.disabled = false;
        });
    },
  });
  let syncDisconnectArmed = false;
  let syncDisconnectTimer: number | undefined;
  const setSyncDisconnectLabel = (text: string): void => {
    const label = syncOffBtn.querySelector<HTMLSpanElement>("span");
    if (label) label.textContent = text;
    else syncOffBtn.textContent = text;
  };
  const resetSyncDisconnectArm = (): void => {
    syncDisconnectArmed = false;
    if (syncDisconnectTimer !== undefined) {
      window.clearTimeout(syncDisconnectTimer);
      syncDisconnectTimer = undefined;
    }
    setSyncDisconnectLabel("断开连接");
  };
  const syncOffBtn = button({
    id: "s-sync-off",
    label: "断开连接",
    variant: "ghost",
    onClick: () => {
      if (!syncDisconnectArmed) {
        syncDisconnectArmed = true;
        setSyncDisconnectLabel("再点一次断开");
        syncDisconnectTimer = window.setTimeout(() => {
          resetSyncDisconnectArm();
        }, 3200);
        ctx.toast("再点一次确认断开；只清除本机连接和令牌，云端数据不会删除", "ok");
        return;
      }
      resetSyncDisconnectArm();
      void ctx.bridge
        .syncDisconnect()
        .then(() => {
          repoDirty = false;
          branchDirty = false;
          syncToken.set("");
          ctx.toast("已断开同步");
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "断开失败", "error"));
    },
  });

  const syncStatusDot = dot();
  const syncStatusTitle = h("p", {
    id: "s-sync-status",
    class: "sync-status-title",
    text: "未连接 GitHub",
  });
  const syncStatusNote = h("p", { class: "sync-status-note", text: "" });
  const syncStatusHead = h("div", { class: "sync-status-head" });
  syncStatusHead.append(syncStatusDot, syncStatusTitle);
  const syncStatusPanel = h("div", { class: "sync-status-panel" });
  syncStatusPanel.append(syncStatusHead, syncStatusNote);

  const syncSelectionHint = h("p", {
    class: "sync-selection-hint",
    text: "至少选择一项同步内容，否则不会发起同步。",
  });
  const syncHelp = h("p", {
    class: "setting-sub sync-help",
    text: "Token 只存本机钥匙串；窗口位置不同步；关闭总开关时不会发起网络请求。",
  });

  const syncActions = h("div", { class: "field-row sync-actions" });
  syncActions.append(syncTestBtn, syncRefreshBtn, syncOffBtn);

  const syncEnabledRow = settingRow({
    title: "多设备同步 · GitHub",
    sub: "关闭后不会上传或下载任何内容",
    control: h("div", { class: "switch-field" }, syncEnabledState, syncEnabled.el),
  });
  const syncEnabledSub = syncEnabledRow.querySelector(".setting-sub")!;
  const syncBody = h("div", { class: "sync-body" });
  syncBody.append(
    sectionLabel("同步内容"),
    settingRow({
      title: "设置同步",
      sub: "外观、比例、显示、自启与当前角色",
      control: syncSettingsToggle.el,
    }),
    divider(),
    settingRow({
      title: "角色同步",
      sub: "角色包与版本；内置角色不上传",
      control: syncCharactersToggle.el,
    }),
    syncSelectionHint,
    divider(),
    sectionLabel("仓库连接"),
    fieldBlock("仓库地址", "只读写这一个仓库，建议用私有仓库", repoInput.el),
    divider(),
    fieldBlock("分支", "留空默认 main", syncBranch.el),
    divider(),
    fieldBlock("GitHub Token", "留空则沿用本机已保存的令牌", syncToken.el),
    syncActions,
    syncStatusPanel,
    divider(),
    syncHelp,
  );
  const syncCard = card(
    "settings-group sync-card",
    syncEnabledRow,
    syncBody,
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

  // ── 自动检查更新：版本号与「检查更新」按钮已移到标题栏，这里只留开关 ──
  const appAutoToggle = toggle({
    id: "s-app-auto-update",
    label: "自动检查应用更新",
    onChange: (on) => {
      void ctx.bridge.setAppAutoUpdate(on).catch(() => ctx.toast("切换失败", "error"));
    },
  });
  const appAutoCard = card(
    "settings-group",
    settingRow({ title: "自动检查更新", sub: "启动后与每 6 小时检查一次", control: appAutoToggle.el }),
  );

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

  const version = h("span", { id: "version", class: "version", text: "内测版" });
  const quit = button({ id: "s-quit", label: "退出", variant: "link", onClick: () => ctx.bridge.quit() });
  const footer = h(
    "footer",
    { class: "settings-footer" },
    h("span", { class: "setting-sub", text: "灵坞 Lumi" }),
    quit,
  );
  const diagnosticsRow = linkRow({
    id: "s-diagnostics",
    title: "诊断记录",
    sub: "异常与关键操作的本地日志，仅在排查问题时提供",
    action: "打开目录",
    onClick: () => ctx.bridge.openDiagnosticsFolder(),
  });
  const diagnosticsFeedback = h("p", {
    id: "s-diagnostics-feedback",
    class: "diagnostics-feedback",
    role: "status",
    hidden: true,
  });
  const setDiagnosticsFeedback = (
    text: string,
    tone: "ok" | "error" | "muted",
  ): void => {
    diagnosticsFeedback.textContent = text;
    diagnosticsFeedback.className = `diagnostics-feedback ${tone}`;
    diagnosticsFeedback.hidden = false;
  };
  const diagnosticsExportLabel = h("span", { text: "导出诊断包" });
  let exportingDiagnostics = false;
  const diagnosticsExportBtn = button({
    id: "s-diagnostics-export",
    label: "",
    variant: "field",
    icon: "download",
    extra: diagnosticsExportLabel,
    onClick: () => {
      if (exportingDiagnostics) return;
      exportingDiagnostics = true;
      diagnosticsExportBtn.disabled = true;
      diagnosticsExportBtn.setAttribute("aria-busy", "true");
      diagnosticsExportLabel.textContent = "正在导出…";
      void ctx.bridge
        .exportDiagnostics()
        .then((result) => {
          if (result.cancelled) {
            setDiagnosticsFeedback("已取消导出诊断包", "muted");
            return;
          }
          if (!result.ok) {
            const reason = result.error || result.message || "未知错误";
            setDiagnosticsFeedback(`导出失败：${reason}`, "error");
            ctx.toast(`导出失败：${reason}`, "error");
            return;
          }
          const name = result.fileName || "诊断包";
          const size =
            typeof result.bytes === "number" ? `（${formatSize(result.bytes)}）` : "";
          setDiagnosticsFeedback(`已导出 ${name}${size}`, "ok");
          ctx.toast(result.message || `已导出 ${name}`);
        })
        .catch((error) => {
          const reason = error instanceof Error ? error.message : "未知错误";
          setDiagnosticsFeedback(`导出失败：${reason}`, "error");
          ctx.toast(`导出失败：${reason}`, "error");
        })
        .finally(() => {
          exportingDiagnostics = false;
          diagnosticsExportBtn.disabled = false;
          diagnosticsExportBtn.removeAttribute("aria-busy");
          diagnosticsExportLabel.textContent = "导出诊断包";
        });
    },
  });
  const diagnosticsExportRow = settingRow({
    id: "s-diagnostics-export-row",
    title: "导出诊断包",
    sub: "脱敏日志与环境信息，不含令牌和本机用户名",
    control: diagnosticsExportBtn,
  });
  const aboutBrand = h(
    "div",
    { class: "about-brand" },
    h("div", { class: "about-brand-name", text: "灵坞 Lumi" }),
    h("div", { class: "about-brand-line", text: "A little world of digital life." }),
  );
  const aboutCard = card(
    "settings-group",
    aboutBrand,
    divider(),
    settingRow({ title: "版本", sub: "更新后会显示实际生效的版本", control: version }),
    divider(),
    diagnosticsRow,
    divider(),
    diagnosticsExportRow,
    diagnosticsFeedback,
  );

  const settingsBody = h("div", { class: "view-scroll settings-body" });
  const tabSpecs = [
    { key: "appearance", label: "外观", icon: "monitor" },
    { key: "model", label: "模型", icon: "sliders" },
    { key: "sync", label: "同步", icon: "repeat" },
    { key: "update", label: "更新", icon: "download" },
    { key: "about", label: "关于", icon: "paw" },
  ] as const;
  type SettingsTab = (typeof tabSpecs)[number]["key"];

  const panels: Record<SettingsTab, HTMLElement> = {
    appearance: h("section", {
      id: "settings-panel-appearance",
      class: "settings-panel",
      role: "tabpanel",
      dataset: { settingsPanel: "appearance" },
    }),
    model: h("section", {
      id: "settings-panel-model",
      class: "settings-panel",
      role: "tabpanel",
      dataset: { settingsPanel: "model" },
    }),
    sync: h("section", {
      id: "settings-panel-sync",
      class: "settings-panel",
      role: "tabpanel",
      dataset: { settingsPanel: "sync" },
    }),
    update: h("section", {
      id: "settings-panel-update",
      class: "settings-panel",
      role: "tabpanel",
      dataset: { settingsPanel: "update" },
    }),
    about: h("section", {
      id: "settings-panel-about",
      class: "settings-panel",
      role: "tabpanel",
      dataset: { settingsPanel: "about" },
    }),
  };
  panels.appearance.append(appearance);
  panels.model.append(modelCard);
  panels.sync.append(syncCard);
  panels.update.append(appAutoCard, updateCard);
  panels.about.append(aboutCard, footer);

  const tabButtons = new Map<SettingsTab, HTMLButtonElement>();
  const tabDots = new Map<SettingsTab, HTMLSpanElement>();
  let activeTab: SettingsTab = "appearance";

  const activate = (tab: SettingsTab, focus = false): void => {
    activeTab = tab;
    if (tab === "model") void refreshAuthorizations();
    for (const spec of tabSpecs) {
      const buttonEl = tabButtons.get(spec.key);
      const on = spec.key === tab;
      if (buttonEl) {
        buttonEl.setAttribute("aria-selected", String(on));
        buttonEl.tabIndex = on ? 0 : -1;
        if (on && focus) buttonEl.focus();
      }
      panels[spec.key].hidden = !on;
    }
  };

  const rail = h("nav", { class: "settings-rail", role: "tablist", ariaLabel: "设置分类" });
  rail.setAttribute("aria-orientation", "vertical");
  tabSpecs.forEach((spec, index) => {
    const buttonEl = h("button", {
      class: "settings-tab",
      type: "button",
      role: "tab",
      ariaLabel: spec.label,
      dataset: { settingsTab: spec.key },
    });
    buttonEl.id = `settings-tab-${spec.key}`;
    buttonEl.append(icon(spec.icon, 14), h("span", { class: "settings-tab-label", text: spec.label }));
    buttonEl.setAttribute("aria-controls", panels[spec.key].id);
    panels[spec.key].setAttribute("aria-labelledby", buttonEl.id);
    const tabDot = h("span", { class: "settings-tab-dot", hidden: true });
    buttonEl.append(tabDot);
    buttonEl.addEventListener("click", () => activate(spec.key));
    buttonEl.addEventListener("keydown", (event) => {
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        activate(tabSpecs[event.key === "Home" ? 0 : tabSpecs.length - 1]!.key, true);
        return;
      }
      const step =
        event.key === "ArrowDown" || event.key === "ArrowRight"
          ? 1
          : event.key === "ArrowUp" || event.key === "ArrowLeft"
            ? -1
            : 0;
      if (step === 0) return;
      event.preventDefault();
      const next = tabSpecs[(index + step + tabSpecs.length) % tabSpecs.length]!;
      activate(next.key, true);
    });
    rail.append(buttonEl);
    tabButtons.set(spec.key, buttonEl);
    tabDots.set(spec.key, tabDot);
  });
  activate(activeTab);

  const layout = h("div", { class: "settings-layout" });
  const settingsMain = h("div", { class: "settings-main" });
  settingsMain.append(saveError, settingsBody);
  layout.append(rail, settingsMain);
  settingsBody.append(panels.appearance, panels.model, panels.sync, panels.update, panels.about);
  el.append(header.el, layout);

  return {
    el,
    update(status: DebugStatus) {
      last = status;
      renderSaveError(status.settingsSaveError);
      renderModel(status.model);
      const modelTabDot = tabDots.get("model");
      if (modelTabDot) {
        const attention = Boolean(
          status.model?.configError ||
            status.model?.credentialError ||
            status.model?.credentialState === "unavailable" ||
            status.model?.credentialState === "error",
        );
        modelTabDot.hidden = !attention;
        modelTabDot.classList.toggle("danger", attention);
      }
      const appearancePrefs = normalizeAppearance(status.settings.appearance);
      const activeTheme =
        OFFICIAL_THEMES.find((item) => item.id === appearancePrefs.themeId) ?? OFFICIAL_THEMES[0]!;
      renderRoleAppearance(status);
      for (const [value, control] of themeCards) {
        control.set(value === appearancePrefs.themeId);
      }
      currentThemeText.textContent = `当前体验：${activeTheme.name} · ${activeTheme.concept}`;
      restoreTheme.disabled =
        appearancePrefs.themeId === DEFAULT_APPEARANCE.themeId &&
        appearancePrefs.mode === DEFAULT_APPEARANCE.mode &&
        appearancePrefs.accentId === DEFAULT_APPEARANCE.accentId;
      const supportsBothModes = activeTheme.supportedModes.length > 1;
      modeControl.set(appearancePrefs.mode);
      modeControl.el.querySelectorAll("button").forEach((control) => {
        control.disabled = !supportsBothModes;
      });
      modeNote.textContent = supportsBothModes
        ? "可以跟随系统，也可以固定浅色或深色"
        : `${activeTheme.name}提供固定的${activeTheme.primaryMode === "dark" ? "深色" : "浅色"}外观`;
      const effectiveMode =
        appearancePrefs.mode === "system"
          ? window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light"
          : appearancePrefs.mode;
      renderAccents(activeTheme, effectiveMode, appearancePrefs.accentId);
      densityControl.set(appearancePrefs.density);
      motionControl.set(appearancePrefs.motion);
      for (const [value, control] of patternOptions) {
        control.set(value === (status.settings.pattern ?? "none"));
      }
      scale.set(status.settings.scale);
      showPet.set(status.settings.showPet);
      autoPlay.set(status.settings.autoPlay !== false);
      tray.set(status.settings.tray);
      autostart.set(status.settings.autostart);
      autostartSub.textContent = status.autostartEffective ? "开机后自己出现" : "安装版可用";

      updateDir.textContent = "把更新包放进这个文件夹";
      updateDir.title = status.update.inboxDir;
      const phase = status.update.phase;
      const stage = status.update.stage;
      const stuck = status.update.stuck;

      const blocked = status.update.blocked === true;
      // applying 时说清楚在哪一步：卡住时这一句就是唯一的排障信息
      updateLabel.textContent = blocked
        ? "已阻断"
        : phase === "applying" && stage
          ? STAGE_LABEL[stage]
          : UPDATE_LABEL[phase];
      updateAction.dataset.phase = phase;
      updateAction.disabled = blocked || phase === "applying" || phase === "applied";
      updateDot.hidden = blocked || phase !== "available";
      updateDir.classList.toggle("error", blocked);

      if (blocked) {
        updateDir.textContent =
          status.update.error ?? "上次操作未安全结束，已停止更新并保留现场";
        updateDir.title = updateDir.textContent;
      } else if (phase === "applying") {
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
      const canRollback = Boolean(prev) && phase !== "applying" && !blocked;
      rollbackRow.hidden = !canRollback;
      if (prev) rollbackRow.title = `上一版 v${prev.version}`;

      // ── 同步 ──
      const sync = status.settings.sync;
      if (sync) {
        syncConfig = {
          ...syncConfig,
          ...sync,
          syncSettings: typeof sync.syncSettings === "boolean" ? sync.syncSettings : true,
          syncCharacters: typeof sync.syncCharacters === "boolean" ? sync.syncCharacters : true,
        };
      } else {
        syncConfig = {
          enabled: false,
          syncSettings: true,
          syncCharacters: true,
          owner: "",
          repo: "",
          branch: "main",
        };
      }
      syncEnabled.set(syncConfig.enabled);
      syncEnabledState.textContent = syncConfig.enabled ? "已开启" : "已关闭";
      syncEnabledState.classList.toggle("on", syncConfig.enabled);
      syncSettingsToggle.set(syncConfig.syncSettings);
      syncCharactersToggle.set(syncConfig.syncCharacters);
      syncEnabledSub.textContent = syncConfig.enabled
        ? "已开启；启动时会自动同步一次"
        : "关闭后不会上传或下载任何内容";
      if (!repoDirty) repoInput.set(repoAddressOf(syncConfig.owner, syncConfig.repo));
      if (!branchDirty) syncBranch.set(syncConfig.branch);
      syncState = status.sync;
      const selection = syncConfig.syncSettings || syncConfig.syncCharacters;
      syncSelectionHint.hidden = selection;
      refreshTestAvailability();
      syncRefreshBtn.disabled =
        !syncConfig.enabled || !syncState.connected || syncState.syncing || !selection;
      syncOffBtn.hidden = !syncState.connected;
      syncStatusDot.classList.toggle("live", syncState.connected);
      syncStatusTitle.textContent = syncState.connected
        ? `已连接 ${syncState.user ?? "GitHub"}`
        : syncState.error
          ? "连接失败"
          : "未连接 GitHub";
      const statusNotes = [
        syncState.error,
        syncState.summary,
        syncState.lastSyncAt ? `上次同步 ${formatTime(syncState.lastSyncAt)}` : undefined,
        syncConfig.owner && syncConfig.repo
          ? `${syncConfig.owner}/${syncConfig.repo}@${syncConfig.branch}`
          : undefined,
      ].filter((note): note is string => Boolean(note));
      syncStatusNote.textContent =
        statusNotes.join(" · ") ||
        (syncState.connected ? "已就绪，可以点「立即同步」" : "填写仓库地址、分支和 Token 后测试连接");
      syncStatusNote.classList.toggle("error", Boolean(syncState.error));

      const updateTabDot = tabDots.get("update");
      if (updateTabDot) updateTabDot.hidden = phase !== "available";
      const syncTabDot = tabDots.get("sync");
      if (syncTabDot) {
        const attention = Boolean(syncState.error) || (syncConfig.enabled && !syncState.connected);
        syncTabDot.hidden = !attention;
        syncTabDot.classList.toggle("danger", Boolean(syncState.error));
      }

      const app = status.appUpdate;
      if (app) appAutoToggle.set(app.enabled);

      const effective = status.effectiveVersion ?? status.appVersion;
      version.textContent = effective ? `v${effective} · 内测` : "内测版";
    },
  };
}

// ── 空态 ────────────────────────────────────────────────

// ── 身份 ──────────────────────────────────────────────

export function createIdentityView(ctx: ViewContext): ViewInstance {
  const el = makeView("identity");
  const header = pageHeader({
    title: "身份",
    note: "当前角色的自我设定",
  });
  const body = h("div", { class: "view-scroll identity-body" });

  const meta = h("div", { class: "identity-meta" });
  const metaCharacter = h("span", { class: "badge accent", text: "未选择角色" });
  const metaPack = h("span", { class: "setting-sub" });
  const metaPersona = h("span", { class: "setting-sub" });
  meta.append(metaCharacter, metaPack, metaPersona);

  const nameField = textField({
    id: "identity-name",
    label: "身份名",
    placeholder: "例如：小助手",
  });
  const titleField = textField({
    id: "identity-title",
    label: "一句话身份",
    placeholder: "例如：陪你写代码的桌面伙伴",
  });
  const description = h("textarea", {
    id: "identity-description",
    class: "identity-textarea",
    ariaLabel: "背景设定",
  });
  description.rows = 4;
  description.placeholder = "它是谁、从哪里来、在意什么。只进入当前角色的对话，不影响其他角色。";
  const style = h("textarea", {
    id: "identity-style",
    class: "identity-textarea",
    ariaLabel: "说话方式",
  });
  style.rows = 3;
  style.placeholder = "例如：简短、直白，偶尔用一点比喻。";

  const save = button({
    id: "identity-save",
    label: "保存身份",
    variant: "primary",
    onClick: () => void saveIdentity(),
  });
  const feedback = h("p", {
    id: "identity-feedback",
    class: "diagnostics-feedback",
    role: "status",
    hidden: true,
  });
  const field = (label: string, control: HTMLElement): HTMLElement =>
    h("div", { class: "identity-field" },
      h("p", { class: "setting-title", text: label }),
      control,
    );

  const cardEl = card(
    "settings-group identity-card",
    h("div", { class: "authorization-head" }, sectionLabel("身份设定"), save),
    h("p", {
      class: "model-help",
      text: "身份只属于当前角色；切换角色、重启或换角色包都不会串到别处。它只进入对话提示词，不包含截图或窗口内容。",
    }),
    meta,
    divider(),
    field("身份名", nameField.el),
    field("一句话身份", titleField.el),
    field("背景设定", description),
    field("说话方式", style),
    feedback,
  );

  const empty = emptyState({
    icon: "paw",
    title: "还没有角色",
    note: "先在角色页选择一个角色，再回来写它的身份。",
    action: button({
      label: "去角色页",
      variant: "primary",
      onClick: () => ctx.go("library"),
    }),
  });

  body.append(cardEl, empty);
  el.append(header.el, body);

  let currentRoleId: string | undefined;
  let dirty = false;
  const markDirty = (): void => {
    dirty = true;
  };
  nameField.el.addEventListener("input", markDirty);
  titleField.el.addEventListener("input", markDirty);
  description.addEventListener("input", markDirty);
  style.addEventListener("input", markDirty);

  const applyIdentity = (identity: IdentityView | undefined): void => {
    if (!identity) {
      currentRoleId = undefined;
      cardEl.hidden = true;
      empty.hidden = false;
      header.setNote("还没有角色");
      return;
    }
    cardEl.hidden = false;
    empty.hidden = true;
    header.setNote(`${identity.characterName} · ${identity.name ?? "未命名身份"}`);
    metaCharacter.textContent = identity.characterName;
    metaPack.textContent = `角色包：${identity.packageId}`;
    metaPersona.textContent = identity.personaName
      ? `性格：${identity.personaName}${identity.personaType ? ` · ${identity.personaType}` : ""}`
      : "性格：未关联";
    if (currentRoleId !== identity.roleId || !dirty) {
      currentRoleId = identity.roleId;
      dirty = false;
      nameField.set(identity.name ?? "");
      titleField.set(identity.title ?? "");
      description.value = identity.description ?? "";
      style.value = identity.style ?? "";
    }
  };

  const setFeedback = (text: string, tone?: "ok" | "error"): void => {
    feedback.textContent = text;
    feedback.classList.toggle("ok", tone === "ok");
    feedback.classList.toggle("error", tone === "error");
    feedback.hidden = !text;
  };

  async function saveIdentity(): Promise<void> {
    if (!currentRoleId) return;
    save.disabled = true;
    setFeedback("");
    try {
      const status = await ctx.bridge.saveIdentity({
        name: nameField.el.value.trim(),
        title: titleField.el.value.trim(),
        description: description.value.trim(),
        style: style.value.trim(),
      });
      dirty = false;
      applyIdentity(status.identity);
      setFeedback("身份已保存，下一句对话就会带上它。", "ok");
    } catch (error) {
      setFeedback(`保存失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      save.disabled = false;
    }
  }

  return {
    el,
    update(status: DebugStatus) {
      applyIdentity(status.identity);
    },
  };
}

// ── 能力（信息源 / 能力清单 / MCP）────────────────────

export function createCapabilitiesView(ctx: ViewContext): ViewInstance {
  const el = makeView("capabilities");
  const header = pageHeader({
    title: "能力",
    note: "信息源 · 能力清单 · MCP",
  });
  const body = h("div", { class: "view-scroll capability-body" });

  const proactiveToggle = toggle({
    id: "cap-proactive",
    label: "允许角色主动行动",
    onChange: (on) => {
      proactiveToggle.el.disabled = true;
      void ctx.bridge
        .setProactive(on)
        .then((status) => {
          if (status.proactive) applyProactive(status.proactive);
        })
        .catch((error) => {
          proactiveToggle.set(!on);
          ctx.toast(`切换主动性失败：${error instanceof Error ? error.message : String(error)}`, "error");
        })
        .finally(() => {
          proactiveToggle.el.disabled = false;
        });
    },
  });
  const proactiveNote = h("p", {
    id: "cap-proactive-note",
    class: "model-help",
    text: "默认关闭。开启后，角色在“刚回来”等确定性机会里才会尝试行动；没有模型或授权时会明确停在不可用状态。",
  });
  const proactiveFeedback = h("p", {
    id: "cap-proactive-feedback",
    class: "diagnostics-feedback",
    role: "status",
    hidden: true,
  });
  const proactivePause = button({
    id: "cap-proactive-pause",
    label: "暂停本次主动",
    variant: "field",
    onClick: () => {
      if (proactiveToggle.el.disabled) return;
      proactivePause.disabled = true;
      void ctx.bridge
        .setProactivePaused(!proactivePaused)
        .then((status) => {
          if (status.proactive) applyProactive(status.proactive);
        })
        .catch((error) => {
          proactiveFeedback.textContent = `切换暂停失败：${error instanceof Error ? error.message : String(error)}`;
          proactiveFeedback.className = "diagnostics-feedback error";
          proactiveFeedback.hidden = false;
        })
        .finally(() => {
          proactivePause.disabled = false;
        });
    },
  });
  const proactiveIgnore = button({
    id: "cap-proactive-ignore",
    label: "忽略这次",
    variant: "field",
    onClick: () => {
      proactiveIgnore.disabled = true;
      void ctx.bridge
        .ignoreProactive()
        .then((status) => {
          if (status.proactive) applyProactive(status.proactive);
          proactiveFeedback.textContent = "已忽略这次机会，稍后再试。";
          proactiveFeedback.className = "diagnostics-feedback ok";
          proactiveFeedback.hidden = false;
        })
        .catch((error) => {
          proactiveFeedback.textContent = `忽略失败：${error instanceof Error ? error.message : String(error)}`;
          proactiveFeedback.className = "diagnostics-feedback error";
          proactiveFeedback.hidden = false;
        })
        .finally(() => {
          proactiveIgnore.disabled = false;
        });
    },
  });
  const proactiveActions = h("div", { class: "proactive-actions" }, proactivePause, proactiveIgnore);
  const proactiveCard = card(
    "settings-group",
    h("div", { class: "authorization-head" },
      sectionLabel("主动性"),
      proactiveToggle.el,
    ),
    proactiveNote,
    proactiveActions,
    proactiveFeedback,
  );

  let proactivePaused = false;
  const proactiveReasonText: Record<string, string> = {
    accepted: "已通过",
    below_threshold: "性格阈值没有通过",
    proposal_declined: "模型这次选择不行动",
    no_action: "模型这次选择不行动",
    paused: "本次会话已暂停",
    silent: "正在安静",
    interacting: "你正在交互",
    ignored: "刚被忽略",
    cooldown: "还在冷却",
    unauthorized: "没有可用的窗口授权",
    unavailable: "能力暂时不可用",
    stale: "这次机会已经过期",
    vision_unavailable: "视觉能力未通过检查",
    observe_not_connected: "观察链路未接通",
    target_invalid: "授权窗口已关闭",
    target_unknown: "暂时无法确认窗口",
    provider_failed: "窗口画面获取失败",
    ignored_by_user: "你刚刚忽略了这次",
    timeout: "模型响应超时",
    unavailable_model: "模型不可用",
  };
  const applyProactive = (proactive: ProactiveStatus): void => {
    proactivePaused = proactive.paused;
    proactiveToggle.set(proactive.enabled);
    proactivePause.disabled = !proactive.enabled;
    proactivePause.querySelector("span")!.textContent = proactive.paused ? "恢复主动" : "暂停本次主动";
    proactiveIgnore.disabled = !proactive.enabled;
    if (!proactive.enabled) {
      proactiveNote.textContent = "已关闭：角色不会主动观察或开口。";
      return;
    }
    if (proactive.paused) {
      proactiveNote.textContent = "本次会话已暂停：不会再主动；重启或恢复后重新开始。";
      return;
    }
    if (!proactive.last) {
      proactiveNote.textContent = "已开启：等待下一次“刚回来”的机会。";
      return;
    }
    const at = timeOf(proactive.last.at);
    const reason = proactiveReasonText[proactive.last.reason] ?? proactive.last.reason;
    proactiveNote.textContent = proactive.last.ok
      ? `已开启 · 上次 ${at} 主动执行了 ${proactive.last.actionId ?? "一个动作"}${proactive.last.summary ? `：${proactive.last.summary}` : "。"}`
      : `已开启 · 上次 ${at} 没有行动：${reason}。`;
  };

  // ── 窗口授权（从设置 → 模型迁入）────────────────────
  let windowItems: WindowSourceView[] = [];
  let authorizationItems: AuthorizationView[] = [];
  let selectedWindow: string | undefined;
  let authBusy = false;
  const capWindowSelect = h("select", {
    id: "cap-window-target",
    class: "binding-select",
    ariaLabel: "可观察窗口",
  });
  const capWindowRefresh = button({
    id: "cap-window-refresh",
    label: "刷新窗口",
    variant: "field",
    onClick: () => void refreshWindows(),
  });
  const capWindowGrant = button({
    id: "cap-window-grant",
    label: "授予一次",
    variant: "primary",
    disabled: true,
    onClick: () => void grantSelectedWindow(),
  });
  const capWindowPicker = h("div", { class: "window-picker" }, capWindowSelect, capWindowRefresh, capWindowGrant);
  const capAuthFeedback = h("p", {
    id: "cap-authorization-feedback",
    class: "diagnostics-feedback",
    role: "status",
    hidden: true,
  });
  const capAuthList = h("div", { class: "authorization-list", id: "cap-authorization-list" });
  const capAuthCard = card(
    "settings-group",
    h("div", { class: "authorization-head" }, sectionLabel("窗口授权")),
    h("p", {
      class: "model-help",
      text: "授权只对所选窗口生效一次：灵坞不会截取整屏，授权用掉、撤销或窗口关闭后都不能再用。",
    }),
    capWindowPicker,
    capAuthFeedback,
    divider(),
    capAuthList,
  );

  const capStatusText: Record<AuthorizationView["status"], string> = {
    available: "已配置",
    consumed: "已使用",
    revoked: "已撤销",
    expired: "已失效",
  };
  const capStatusTone: Record<AuthorizationView["status"], "accent" | "muted" | "warning"> = {
    available: "accent",
    consumed: "muted",
    revoked: "warning",
    expired: "muted",
  };
  const setAuthFeedback = (text: string, tone?: "ok" | "error"): void => {
    capAuthFeedback.textContent = text;
    capAuthFeedback.classList.toggle("ok", tone === "ok");
    capAuthFeedback.classList.toggle("error", tone === "error");
    capAuthFeedback.hidden = !text;
  };
  const renderCapWindows = (): void => {
    capWindowSelect.replaceChildren();
    if (windowItems.length === 0) {
      const empty = h("option", { text: "还没有可观察窗口" });
      empty.value = "";
      empty.disabled = true;
      capWindowSelect.append(empty);
      capWindowSelect.disabled = true;
      selectedWindow = undefined;
      capWindowGrant.disabled = true;
      return;
    }
    capWindowSelect.disabled = false;
    if (!selectedWindow || !windowItems.some((item) => item.id === selectedWindow)) {
      selectedWindow = windowItems[0]!.id;
    }
    for (const item of windowItems) {
      const option = h("option", { text: item.name });
      option.value = item.id;
      if (item.id === selectedWindow) option.selected = true;
      capWindowSelect.append(option);
    }
    capWindowGrant.disabled = authBusy;
  };
  const renderCapAuthorizations = (): void => {
    capAuthList.replaceChildren();
    if (authorizationItems.length === 0) {
      capAuthList.append(
        h("p", { class: "model-help", text: "还没有授权记录。选中窗口后点「授予一次」。" }),
      );
      return;
    }
    for (const item of authorizationItems) {
      const copy = h("div", { class: "authorization-copy" });
      copy.append(
        h("p", { class: "setting-title", text: item.targetName ?? "目标窗口（当前不可见）" }),
        h("p", {
          class: "setting-sub",
          text:
            item.status === "available"
              ? "只可观察一次；窗口关闭后自动失效"
              : item.status === "consumed"
                ? "这次机会已经用掉"
                : item.status === "revoked"
                  ? "已由你撤销"
                  : "窗口关闭或授权已过期",
        }),
      );
      const actions = h("div", { class: "authorization-actions" });
      actions.append(badge(capStatusText[item.status], capStatusTone[item.status]));
      if (item.status === "available") {
        actions.append(
          button({ label: "撤销", variant: "link", onClick: () => void revokeCapAuthorization(item) }),
        );
      }
      const row = h("div", { class: "authorization-row", dataset: { status: item.status } });
      row.append(copy, actions);
      capAuthList.append(row);
    }
  };
  const refreshCapAuthorizations = async (): Promise<void> => {
    try {
      authorizationItems = await ctx.bridge.listAuthorizations();
      renderCapAuthorizations();
    } catch (error) {
      setAuthFeedback(`无法读取授权记录：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };
  const refreshWindows = async (): Promise<void> => {
    authBusy = true;
    capWindowRefresh.disabled = true;
    setAuthFeedback("");
    try {
      windowItems = await ctx.bridge.listWindows();
      renderCapWindows();
      await refreshCapAuthorizations();
      if (windowItems.length === 0) {
        setAuthFeedback("没有读到可观察窗口；请确认系统屏幕录制权限。", "error");
      }
    } catch (error) {
      setAuthFeedback(`无法读取窗口列表：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      authBusy = false;
      capWindowRefresh.disabled = false;
      renderCapWindows();
    }
  };
  const grantSelectedWindow = async (): Promise<void> => {
    if (!selectedWindow) return;
    authBusy = true;
    capWindowGrant.disabled = true;
    setAuthFeedback("");
    try {
      const granted = await ctx.bridge.grantWindowAuthorization(selectedWindow);
      setAuthFeedback(`已为「${granted.targetName ?? granted.target}」授予一次观察机会。`, "ok");
      await refreshCapAuthorizations();
    } catch (error) {
      setAuthFeedback(`授予失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      authBusy = false;
      renderCapWindows();
    }
  };
  const revokeCapAuthorization = async (item: AuthorizationView): Promise<void> => {
    authBusy = true;
    try {
      await ctx.bridge.revokeAuthorization(item.id);
      setAuthFeedback("已撤销这次观察授权。", "ok");
      await refreshCapAuthorizations();
    } catch (error) {
      setAuthFeedback(`撤销失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      authBusy = false;
    }
  };
  capWindowSelect.addEventListener("change", () => {
    selectedWindow = capWindowSelect.value || undefined;
    capWindowGrant.disabled = authBusy || !selectedWindow;
  });
  renderCapWindows();
  renderCapAuthorizations();
  void refreshCapAuthorizations();

  let latestObservation: ObservationView | undefined;
  let capabilityState: CapabilityOverview | undefined;
  let observationBusy = false;
  const observationImage = h("img", {
    class: "observation-image",
    id: "cap-observation-image",
  });
  observationImage.alt = "已授权窗口画面";
  observationImage.hidden = true;
  const observationSummary = h("p", { class: "setting-title", id: "cap-observation-summary" });
  const observationMeta = h("p", { class: "setting-sub", id: "cap-observation-meta" });
  const observationEmpty = h("p", {
    class: "model-help",
    id: "cap-observation-empty",
    text: "还没有观察记录。需要先在设置 → 模型里授予一次窗口观察机会。",
  });
  const observationFeedback = h("p", {
    class: "diagnostics-feedback",
    id: "cap-observation-feedback",
    role: "status",
    hidden: true,
  });
  const observationCapture = button({
    id: "cap-observation-capture",
    label: "观察一次",
    variant: "field",
    onClick: () => void captureObservation(),
  });
  const observationCard = card(
    "settings-group",
    h("div", { class: "authorization-head" },
      sectionLabel("最近观察"),
      observationCapture,
    ),
    h("p", {
      class: "model-help",
      text: "只观察你在设置 → 模型中授予过的那个窗口；画面只留在本次运行内存里，不落盘、不进入日志。",
    }),
    observationImage,
    observationSummary,
    observationMeta,
    observationEmpty,
    observationFeedback,
  );

  const factsList = h("div", { class: "capability-list", id: "cap-facts" });
  const factsCard = card(
    "settings-group",
    h("div", { class: "authorization-head" }, sectionLabel("信息源")),
    h("p", {
      class: "model-help",
      text: "只读、带有效期；不包含窗口内容、截图或键盘输入。过期事实不会进入下一次判断。",
    }),
    divider(),
    factsList,
  );

  const actionsList = h("div", { class: "capability-list", id: "cap-actions" });
  const windowNote = h("p", { class: "model-help", id: "cap-window-note" });
  const actionsCard = card(
    "settings-group",
    h("div", { class: "authorization-head" }, sectionLabel("能力清单")),
    h("p", {
      class: "model-help",
      text: "模型只能从已登记动作里选择，不能发明动作或指定窗口。需要授权的动作必须先在设置 → 模型中授予。",
    }),
    divider(),
    actionsList,
    windowNote,
  );

  const mcpCard = card(
    "settings-group",
    h("div", { class: "authorization-head" }, sectionLabel("MCP")),
    h("div", { class: "capability-row" },
      h("div", { class: "capability-copy" },
        h("p", { class: "setting-title", text: "本机窗口观察网关" }),
        h("p", { class: "setting-sub", text: "官方只读能力：只观察已授权窗口，不提供整屏或原始工具" }),
      ),
      badge("已接入", "accent"),
    ),
    h("div", { class: "capability-row" },
      h("div", { class: "capability-copy" },
        h("p", { class: "setting-title", text: "第三方 MCP 服务器" }),
        h("p", { class: "setting-sub", text: "当前不开放；外部写操作同样不开放" }),
      ),
      badge("未开放", "muted"),
    ),
  );

  const infoPanel = h("div", { class: "capability-info" }, observationCard, factsCard);
  const panels = {
    info: infoPanel,
    capability: actionsCard,
    authorization: capAuthCard,
    mcp: mcpCard,
  };
  const showPanel = (key: keyof typeof panels): void => {
    for (const [name, panel] of Object.entries(panels)) panel.hidden = name !== key;
  };
  const tabs = segmented({
    value: "info" as "info" | "capability" | "authorization" | "mcp",
    ariaLabel: "能力分层",
    options: [
      { value: "info", label: "信息源" },
      { value: "capability", label: "能力" },
      { value: "authorization", label: "授权" },
      { value: "mcp", label: "MCP" },
    ],
    onChange: showPanel,
  });
  showPanel("info");

  body.append(
    proactiveCard,
    h("div", { class: "capability-tabs" }, tabs.el),
    infoPanel,
    actionsCard,
    capAuthCard,
    mcpCard,
  );
  el.append(header.el, body);

  const kindLabel: Record<string, string> = {
    time: "时间",
    idle: "空闲",
    returned: "刚回来",
  };
  const actionKindLabel: Record<string, string> = {
    observe: "观察",
    connect: "连接",
    play: "玩耍",
  };
  const timeOf = (ts: number): string => {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };

  const renderFacts = (cap: CapabilityOverview): void => {
    factsList.replaceChildren();
    if (cap.facts.length === 0) {
      factsList.append(h("p", { class: "model-help", text: "此刻没有有效事实。" }));
      return;
    }
    for (const fact of cap.facts) {
      const row = h("div", { class: "capability-row" });
      const copy = h("div", { class: "capability-copy" });
      copy.append(h("p", { class: "setting-title", text: fact.summary }));
      copy.append(
        h("p", {
          class: "setting-sub",
          text: `${kindLabel[fact.kind] ?? fact.kind} · ${timeOf(fact.observedAt)} 取得 · ${timeOf(fact.expiresAt)} 失效`,
        }),
      );
      row.append(copy, badge("有效", "accent"));
      factsList.append(row);
    }
  };

  const renderActions = (cap: CapabilityOverview): void => {
    actionsList.replaceChildren();
    for (const action of cap.actions) {
      const row = h("div", { class: "capability-row" });
      const copy = h("div", { class: "capability-copy" });
      copy.append(h("p", { class: "setting-title", text: action.label }));
      copy.append(
        h("p", {
          class: "setting-sub",
          text: `${action.id} · ${actionKindLabel[action.kind] ?? action.kind}`,
        }),
      );
      const tags = h("div", { class: "capability-tags" });
      tags.append(badge(action.available ? "可用" : "不可用", action.available ? "accent" : "muted"));
      if (action.requiresAuthorization) tags.append(badge("需授权", "warning"));
      row.append(copy, tags);
      actionsList.append(row);
    }
    windowNote.textContent = `窗口授权：可用 ${cap.window.available} 次，已使用 ${cap.window.consumed} 次。真实捕获仍由主进程执行，渲染层不直接调用 desktopCapturer。`;
  };

  const renderObservation = (observation: ObservationView | undefined): void => {
    latestObservation = observation;
    if (!observation) {
      observationImage.hidden = true;
      observationSummary.textContent = "";
      observationMeta.textContent = "";
      observationEmpty.hidden = false;
      return;
    }
    observationEmpty.hidden = true;
    observationSummary.textContent = observation.targetName ?? "已授权窗口";
    observationMeta.textContent = `${observation.summary} · ${timeOf(observation.observedAt)} 取得 · ${
      observation.expiresAt <= Date.now() ? "已过期" : `${timeOf(observation.expiresAt)} 失效`
    }`;
    if (observation.imageDataUrl) {
      observationImage.src = observation.imageDataUrl;
      observationImage.hidden = false;
    } else {
      observationImage.hidden = true;
    }
  };

  async function loadObservation(): Promise<void> {
    try {
      renderObservation(await ctx.bridge.getLatestObservation());
    } catch {
      renderObservation(undefined);
    }
  }

  async function captureObservation(): Promise<void> {
    if (observationBusy) return;
    observationBusy = true;
    observationCapture.disabled = true;
    observationFeedback.hidden = true;
    try {
      const result = await ctx.bridge.captureWindowObservation();
      if (result.ok && result.observation) {
        renderObservation(result.observation);
        observationFeedback.textContent = "已观察一次；画面只在本次运行内存里。";
        observationFeedback.className = "diagnostics-feedback ok";
        observationFeedback.hidden = false;
        const fresh = await ctx.bridge.getStatus();
        if (fresh.capabilities) {
          capabilityState = fresh.capabilities;
          renderFacts(fresh.capabilities);
          renderActions(fresh.capabilities);
        }
      } else {
        observationFeedback.textContent = result.message ?? "这次没有观察到窗口";
        observationFeedback.className = "diagnostics-feedback error";
        observationFeedback.hidden = false;
      }
    } catch (error) {
      observationFeedback.textContent = `观察失败：${error instanceof Error ? error.message : String(error)}`;
      observationFeedback.className = "diagnostics-feedback error";
      observationFeedback.hidden = false;
    } finally {
      observationBusy = false;
      observationCapture.disabled = (capabilityState?.window.available ?? 0) <= 0;
    }
  }

  void loadObservation();

  return {
    el,
    update(status: DebugStatus) {
      if (status.proactive) applyProactive(status.proactive);
      const cap = status.capabilities;
      if (!cap) return;
      capabilityState = cap;
      renderFacts(cap);
      renderActions(cap);
      observationCapture.disabled = cap.window.available <= 0 || observationBusy;
    },
  };
}

// ── 对话 ──────────────────────────────────────────────

export function createChatView(ctx: ViewContext): ViewInstance {
  const el = makeView("chat");
  const clear = button({
    id: "chat-clear",
    label: "清空对话",
    variant: "link",
    onClick: () => openClearConfirm(),
  });
  const header = pageHeader({
    title: "对话",
    note: "本次会话 · 切换角色或重启会清空",
    actions: clear,
  });
  const hint = h("p", {
    id: "chat-hint",
    class: "chat-hint",
    text: "正在读取模型状态…",
  });
  const castBar = h("div", { class: "chat-cast" });
  const castOrb = h("span", { class: "chat-cast-orb", ariaHidden: "true" });
  castOrb.append(h("span", { class: "chat-cast-core" }));
  const castCopy = h("div", { class: "chat-cast-copy" });
  const castLabel = h("span", { class: "chat-cast-label", text: "正在对话的数字人" });
  const castSelect = h("select", {
    id: "chat-role-select",
    class: "text-input chat-role-select",
    ariaLabel: "切换对话中的数字人",
  });
  castCopy.append(castLabel, castSelect);
  const castHint = h("span", {
    id: "chat-role-note",
    class: "chat-cast-note",
    text: "切换后会清空本次对话",
  });
  castBar.append(castOrb, castCopy, castHint);
  const castConfirm = h("div", {
    id: "chat-role-confirm",
    class: "chat-role-confirm",
    role: "alert",
    hidden: true,
  });
  const castConfirmCopy = h("p", {
    id: "chat-role-confirm-copy",
    class: "chat-role-confirm-copy",
  });
  const castConfirmCancel = button({
    id: "chat-role-cancel",
    label: "留在当前对话",
    variant: "field",
    onClick: () => cancelRoleSwitch(),
  });
  const castConfirmSwitch = button({
    id: "chat-role-confirm-switch",
    label: "切换并清空",
    variant: "primary",
    onClick: () => confirmRoleSwitch(),
  });
  const castConfirmActions = h("div", { class: "chat-role-confirm-actions" });
  castConfirmActions.append(castConfirmCancel, castConfirmSwitch);
  castConfirm.append(castConfirmCopy, castConfirmActions);
  const clearConfirm = h("div", {
    id: "chat-clear-confirm",
    class: "chat-role-confirm",
    role: "alert",
    hidden: true,
  });
  const clearConfirmCopy = h("p", {
    id: "chat-clear-confirm-copy",
    class: "chat-role-confirm-copy",
  });
  const clearConfirmCancel = button({
    id: "chat-clear-cancel",
    label: "保留对话",
    variant: "field",
    onClick: () => closeClearConfirm(),
  });
  const clearConfirmRun = button({
    id: "chat-clear-confirm-button",
    label: "清空对话",
    variant: "primary",
    onClick: () => void clearChat(),
  });
  const clearConfirmActions = h("div", { class: "chat-role-confirm-actions" });
  clearConfirmActions.append(clearConfirmCancel, clearConfirmRun);
  clearConfirm.append(clearConfirmCopy, clearConfirmActions);
  const contextBar = h("div", {
    id: "chat-context",
    class: "chat-context",
    hidden: true,
  });
  const log = h("div", { class: "view-scroll chat-log", id: "chat-log" });
  const typingStatus = h("div", {
    id: "chat-typing",
    class: "chat-typing",
    role: "status",
    ariaHidden: "true",
  });
  typingStatus.append(
    h("span", { class: "chat-typing-dot" }),
    h("span", { class: "chat-typing-dot" }),
    h("span", { class: "chat-typing-dot" }),
    h("span", { class: "chat-typing-label", id: "chat-typing-label", text: "正在想…" }),
  );
  const feedback = h("p", {
    id: "chat-feedback",
    class: "diagnostics-feedback",
    role: "status",
    hidden: true,
  });
  const input = h("textarea", {
    id: "chat-input",
    class: "chat-input",
    ariaLabel: "对话输入",
  });
  input.placeholder = "和它说句话…（Enter 发送，Shift+Enter 换行）";
  input.rows = 2;
  const send = button({
    id: "chat-send",
    label: "发送",
    variant: "primary",
    onClick: () => void sendMessage(),
  });
  const composer = h("div", { class: "chat-composer" }, input, send);
  el.append(
    header.el,
    castBar,
    castConfirm,
    hint,
    contextBar,
    clearConfirm,
    log,
    typingStatus,
    feedback,
    composer,
  );

  let current: ChatView = { messages: [], modelReady: false };
  let busy = false;
  let switchingRole = false;
  let pendingRoleId: string | undefined;
  let clearPending = false;
  let latestStatus: DebugStatus | undefined;
  let lastChatKey = "";
  let lastIdentityAt: number | undefined;
  let sendLabel: HTMLSpanElement | undefined = send.querySelector("span") ?? undefined;
  /** 逐字输出：同一时间只有一条在铺，发新消息会打断上一条。 */
  const typewriter = createTypewriter();
  clear.disabled = true;

  /** "打字中"一行分两段：等模型回是"正在想"，铺字是"正在说"。 */
  const typingLabel = typingStatus.querySelector<HTMLSpanElement>("#chat-typing-label");
  const setTyping = (on: boolean, phase: "thinking" | "speaking" = "speaking"): void => {
    typingStatus.dataset.on = on ? "1" : "0";
    typingStatus.setAttribute("aria-hidden", on ? "false" : "true");
    if (typingLabel) typingLabel.textContent = phase === "thinking" ? "正在想…" : "正在说…";
  };

  const syncCast = (status: DebugStatus): void => {
    const instances = status.roleInstances ?? [];
    const active = instances.find((item) => item.active);
    const nextKey = instances
      .map(
        (item) =>
          `${item.roleId}|${item.active ? 1 : 0}|${item.packageName}|${item.identityName ?? ""}|${item.personaName ?? ""}`,
      )
      .join("~");
    if (castSelect.dataset.optionsKey !== nextKey) {
      castSelect.dataset.optionsKey = nextKey;
      castSelect.replaceChildren();
      if (instances.length === 0) {
        const empty = h("option", { text: "还没有数字人" });
        empty.value = "";
        castSelect.append(empty);
      }
      for (const item of instances) {
        const name = item.identityName || item.packageName;
        const option = h("option", {
          text: item.personaName ? `${name} · ${item.personaName}` : name,
        });
        option.value = item.roleId;
        castSelect.append(option);
      }
    }
    if (pendingRoleId && !instances.some((item) => item.roleId === pendingRoleId)) {
      pendingRoleId = undefined;
      castConfirm.hidden = true;
    }
    castSelect.value = active?.roleId ?? "";
    castSelect.disabled = switchingRole || Boolean(pendingRoleId) || instances.length <= 1;
    castHint.textContent =
      instances.length <= 1
        ? "再创造一位数字人后可在这里切换"
        : switchingRole
          ? "正在切换…"
          : pendingRoleId
            ? "等待确认是否清空对话"
            : "切换后会清空本次对话";
  };

  castSelect.addEventListener("change", () => {
    const roleId = castSelect.value;
    if (!roleId || switchingRole) return;
    const activeId = latestStatus?.roleInstances?.find((item) => item.active)?.roleId;
    if (roleId === activeId) return;
    if (current.messages.length > 0) {
      const target = latestStatus?.roleInstances?.find((item) => item.roleId === roleId);
      const name = target?.identityName || target?.packageName || "新的数字人";
      pendingRoleId = roleId;
      castConfirmCopy.textContent = `切换到「${name}」会开始一段新对话；当前 ${current.messages.length} 条消息将被清空。`;
      castConfirm.hidden = false;
      if (latestStatus) syncCast(latestStatus);
      castConfirmCancel.focus();
      return;
    }
    switchRole(roleId);
  });

  function cancelRoleSwitch(): void {
    pendingRoleId = undefined;
    castConfirm.hidden = true;
    if (latestStatus) syncCast(latestStatus);
    castSelect.focus();
  }

  function confirmRoleSwitch(): void {
    const roleId = pendingRoleId;
    pendingRoleId = undefined;
    castConfirm.hidden = true;
    if (roleId) switchRole(roleId);
  }

  function switchRole(roleId: string): void {
    if (switchingRole) return;
    switchingRole = true;
    if (latestStatus) syncCast(latestStatus);
    showFeedback("");
    void ctx.bridge
      .useRoleInstance(roleId)
      .then(async (status) => {
        latestStatus = status;
        syncCast(status);
        await loadChat();
        const active = status.roleInstances?.find((item) => item.roleId === roleId);
        ctx.toast(
          `已切换到「${active?.identityName || active?.packageName || "数字人"}」`,
          "ok",
        );
      })
      .catch((error) => {
        if (latestStatus) syncCast(latestStatus);
        showFeedback(
          `切换失败：${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      })
      .finally(() => {
        switchingRole = false;
        if (latestStatus) syncCast(latestStatus);
      });
  }

  const showFeedback = (text: string, tone?: "ok" | "error"): void => {
    feedback.textContent = text;
    feedback.classList.toggle("ok", tone === "ok");
    feedback.classList.toggle("error", tone === "error");
    feedback.hidden = !text;
  };
  const syncClearControl = (): void => {
    clear.disabled = busy || current.messages.length === 0;
    clear.setAttribute("aria-expanded", String(clearPending));
  };
  const openClearConfirm = (): void => {
    if (busy || current.messages.length === 0) return;
    clearPending = true;
    clearConfirmCopy.textContent = `将清空当前 ${current.messages.length} 条消息，且无法恢复。`;
    clearConfirm.hidden = false;
    syncClearControl();
    clearConfirmCancel.focus();
  };
  const closeClearConfirm = (restoreFocus = true): void => {
    clearPending = false;
    clearConfirm.hidden = true;
    syncClearControl();
    if (restoreFocus) clear.focus();
  };
  const setBusy = (next: boolean): void => {
    busy = next;
    send.disabled = next || !current.modelReady;
    input.disabled = next || !current.modelReady;
    if (sendLabel) sendLabel.textContent = next ? "发送中…" : "发送";
    syncClearControl();
  };

  const renderMessage = (message: ChatView["messages"][number]): HTMLElement => {
    const bubble = h("div", {
      class: "chat-message",
      dataset: { role: message.role },
      text: message.text,
    });
    return bubble;
  };

  const render = (view: ChatView): void => {
    current = view;
    typewriter.cancel();
    setTyping(false);
    if (view.messages.length === 0 && clearPending) closeClearConfirm(false);
    log.replaceChildren();
    if (view.messages.length === 0) {
      log.append(
        h("div", { class: "chat-empty" },
          h("p", { class: "chat-empty-title", text: "还没开口" }),
          h("p", { class: "chat-empty-note", text: "说一句「在吗」，看看它怎么回答。" }),
        ),
      );
    } else {
      for (const message of view.messages) log.append(renderMessage(message));
    }
    hint.textContent = view.modelReady
      ? (view.personaName ? `正在和「${view.personaName}」对话` : "正在和当前角色对话")
      : "文本能力未通过检查，先在设置 → 模型里验证后再对话。";
    const context = view.context;
    contextBar.replaceChildren();
    if (context) {
      const item = (label: string, value: string): HTMLElement => {
        const el = h("span", { class: "chat-context-item" });
        el.append(
          h("span", { class: "chat-context-label", text: label }),
          h("span", { class: "chat-context-value", text: value }),
        );
        return el;
      };
      contextBar.append(
        item("角色", context.characterName),
        item("身份", context.identityName ?? "未设定"),
        item("角色包", context.packageName),
        item("性格", `${context.personaName} · ${context.personaType}`),
        item("信息", context.info.length ? context.info.join(" · ") : "暂无"),
      );
      contextBar.hidden = false;
    } else {
      contextBar.hidden = true;
    }
    setBusy(false);
    log.scrollTop = log.scrollHeight;
  };

  /**
   * 只把新回复逐字铺出来，其余消息沿用现有 DOM。
   *
   * 这样"发出去 → 等 → 逐字出现"是一条连续动作，历史不会被整体重建闪一下。
   * 逐字期间不锁输入：用户可以直接发下一句，新消息会打断上一条的节奏。
   */
  const renderReplyProgressive = async (view: ChatView, replyId: string): Promise<void> => {
    current = view;
    if (view.messages.length === 0) {
      render(view);
      return;
    }
    // 把用户那条及之前的消息补齐；最后一条（当前回复）稍后逐字铺。
    const last = view.messages[view.messages.length - 1]!;
    log.replaceChildren();
    for (const message of view.messages.slice(0, -1)) log.append(renderMessage(message));
    const bubble = h("div", {
      class: "chat-message typing",
      dataset: { role: last.role },
    });
    log.append(bubble);
    log.scrollTop = log.scrollHeight;
    syncClearControl();
    setTyping(true, "speaking");
    await typewriter.type(bubble, last.text);
    bubble.classList.remove("typing");
    setTyping(false);
    // 逐字结束前若会话已变化（切换角色/清空），不要再覆盖状态。
    if (current.messages[current.messages.length - 1]?.id !== replyId) return;
    log.scrollTop = log.scrollHeight;
  };

  async function loadChat(): Promise<void> {
    try {
      render(await ctx.bridge.getChat());
    } catch (error) {
      showFeedback(`读取对话失败：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  async function sendMessage(): Promise<void> {
    if (busy || !current.modelReady) return;
    const text = input.value.trim();
    if (!text) return;
    if (clearPending) closeClearConfirm(false);
    // 打断上一条逐字输出；新回复会接着铺。
    typewriter.finish();
    setBusy(true);
    // 请求在飞的这段时间显式给出"正在想"，而不是只把按钮改成发送中。
    setTyping(true, "thinking");
    showFeedback("");
    try {
      const result = await ctx.bridge.sendChat(text);
      if (result.ok && result.chat && result.reply) {
        input.value = "";
        // 请求已回，输入框立刻放开；逐字输出期间仍可继续说下一句。
        setBusy(false);
        await renderReplyProgressive(result.chat, result.reply.id);
      } else {
        setTyping(false);
        if (result.chat) render(result.chat);
        showFeedback(result.message || "这次没有回复", "error");
      }
    } catch (error) {
      setTyping(false);
      showFeedback(`发送失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      setTyping(false);
      setBusy(false);
    }
  }

  async function clearChat(): Promise<void> {
    if (busy) return;
    closeClearConfirm(false);
    try {
      render(await ctx.bridge.clearChat());
      showFeedback("已清空本次会话", "ok");
    } catch (error) {
      showFeedback(`清空失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      syncClearControl();
    }
  }

  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    void sendMessage();
  });

  // 输入框随内容长高，最多到 CSS 上限后内滚。
  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 132)}px`;
  });
  void loadChat();

  return {
    el,
    update(status: DebugStatus) {
      latestStatus = status;
      syncCast(status);
      const characterId = status.character?.id;
      const activeRoleId = status.roleInstances?.find((item) => item.active)?.roleId;
      const nextChatKey = `${characterId ?? ""}|${activeRoleId ?? ""}`;
      if (nextChatKey !== lastChatKey) {
        lastChatKey = nextChatKey;
        void loadChat();
      }
      if (status.identity?.updatedAt !== lastIdentityAt) {
        lastIdentityAt = status.identity?.updatedAt;
        void loadChat();
      }
      const ready = status.model?.capabilities.text.status === "verified";
      if (ready !== current.modelReady) {
        render({ ...current, modelReady: ready });
      }
    },
  };
}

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

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
