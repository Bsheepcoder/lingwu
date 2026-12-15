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
  CharacterView,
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
 * 点主体进入这个角色的状态树；右侧明确分成「使用 / 导出 / 更新」三个动作，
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
  const useBtn = button({
    label: "使用",
    variant: "field",
    onClick: () => {
      if (!current || current.active) return;
      useBtn.disabled = true;
      void ctx.bridge
        .useCharacter(current.id)
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "切换失败", "error"))
        .finally(() => {
          useBtn.disabled = false;
        });
    },
  });
  useBtn.classList.add("character-use");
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
  actions.append(updateBadge, useBtn, exportBtn, manageBtn);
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
    useBtn.hidden = summary.active;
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
  body.append(hero);

  const now = h("section", { class: "now-strip" });
  const nowLive = dot("live");
  now.append(nowLive, h("span", { class: "now-label", text: "正在播" }));
  now.append(h("span", { id: "p-now", class: "now-value", text: "—" }));
  now.append(h("span", { id: "p-now-group", class: "now-group", text: "" }));
  body.append(now);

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

      where.update(status);
      const linkedAgent = status.agents?.linkedAdapterId;
      if (!linkedAgent) {
        nextTitle.textContent = "连接一个 Agent";
        nextNote.textContent = "接入后，角色会跟着会话状态自动切换动作。";
        nextBtnLabel.textContent = "接入 Agent";
        nextTarget = "plugins";
      } else if (status.state === "offline") {
        nextTitle.textContent = "Agent 连接待确认";
        nextNote.textContent = "当前没有活动会话；检查连接，或直接查看场景动作。";
        nextBtnLabel.textContent = "检查连接";
        nextTarget = "plugins";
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
  const el = makeView("library");
  let lastStatus: DebugStatus | undefined;

  const checkBtn = button({
    id: "l-check-updates",
    label: "全部检查",
    variant: "field",
    icon: "repeat",
    onClick: () => {
      const capable = lastStatus?.characters.filter((c) => Boolean(c.meta.packId)) ?? [];
      if (capable.length === 0) {
        ctx.toast("没有可远程检查的角色；内置或旧格式角色只能手动导入新版本", "error");
        return;
      }
      checkBtn.disabled = true;
      void ctx.bridge
        .checkCharacterUpdates()
        .then((s) => {
          const updatable = s.entries.filter(
            (e) => e.phase === "available" || e.phase === "ready",
          );
          const errors = s.entries.filter((e) => e.phase === "error");
          if (errors.length) {
            const first = errors[0]?.error ?? "未知原因";
            ctx.toast(
              `检查失败：${first}${errors.length > 1 ? `（共 ${errors.length} 个）` : ""}`,
              "error",
            );
          } else if (updatable.length) {
            ctx.toast(`发现 ${updatable.length} 个角色更新`, "ok");
          } else {
            ctx.toast("角色已是最新", "ok");
          }
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "检查失败", "error"))
        .finally(() => {
          checkBtn.disabled = false;
        });
    },
  });
  const header = pageHeader({
    title: "角色库",
    note: "—",
    actions: checkBtn,
  });

  const charCheck = toggle({
    id: "l-char-check",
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
  charBehavior.el.classList.add("segmented-fit");
  const autoRow = settingRow({
    title: "自动检查",
    sub: "启动时与定时检查各角色自己配置的通道",
    control: charCheck.el,
  });
  const autoStatus = autoRow.querySelector(".setting-sub")!;
  const prefsCard = card(
    "settings-group library-prefs-card",
    autoRow,
    divider(),
    settingRow({
      title: "发现更新后",
      sub: "只作用于已经配置更新通道的角色",
      control: charBehavior.el,
    }),
  );

  // ── 角色创作台：复制完整 Skill 规则 / 从模板新建标准包或 Git 仓库 ──
  const copySkillBtn = button({
    label: "复制完整 Skill 规则",
    variant: "field",
    onClick: () => {
      copySkillBtn.disabled = true;
      void ctx.bridge
        .copyCharacterSkill()
        .then((r) => ctx.toast(r.message, r.ok ? "ok" : "error"))
        .catch(() => ctx.toast("复制规则失败", "error"))
        .finally(() => {
          copySkillBtn.disabled = false;
        });
    },
  });
  const creatorForm = h("div", { class: "creator-form", hidden: true });
  const idField = textField({ label: "角色 id", placeholder: "my-character" });
  const nameField = textField({ label: "角色名", placeholder: "我的角色" });
  const versionField = textField({ label: "版本", value: "1.0.0", placeholder: "1.0.0" });
  const authorField = textField({ label: "作者", placeholder: "可选" });
  const licenseField = textField({ label: "许可", placeholder: "如 CC-BY-4.0" });
  const repoField = textField({ label: "GitHub 仓库", placeholder: "owner/repo（可选）" });
  let scaffoldKind: "pack" | "repo" = "pack";
  const kindSeg = segmented<"pack" | "repo">({
    value: "pack",
    ariaLabel: "生成类型",
    options: [
      { value: "pack", label: "标准角色包" },
      { value: "repo", label: "角色 Git 仓库" },
    ],
    onChange: (value) => {
      scaffoldKind = value;
    },
  });
  kindSeg.el.classList.add("segmented-fit");
  const createBtn = button({
    label: "生成",
    variant: "primary",
    icon: "plus",
    onClick: () => {
      if (createBtn.disabled) return;
      createBtn.disabled = true;
      void ctx.bridge
        .createCharacterScaffold({
          id: idField.el.value.trim(),
          name: nameField.el.value.trim() || undefined,
          version: versionField.el.value.trim() || "1.0.0",
          author: authorField.el.value.trim() || undefined,
          license: licenseField.el.value.trim() || undefined,
          repo: repoField.el.value.trim() || undefined,
          kind: scaffoldKind,
        })
        .then((r) => {
          if (r.ok && r.dir) {
            creatorResult.textContent = `已生成：${r.dir}${r.packPath ? ` · ${r.packPath}` : ""}${r.warnings[0] ? ` · ${r.warnings[0]}` : ""}`;
            creatorResult.hidden = false;
            ctx.toast(r.message, "ok");
          } else if (!/已取消/.test(r.message)) {
            ctx.toast(r.message, "error");
          }
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "生成失败", "error"))
        .finally(() => {
          createBtn.disabled = false;
        });
    },
  });
  const cancelCreateBtn = button({
    label: "取消",
    variant: "ghost",
    onClick: () => {
      creatorForm.hidden = true;
    },
  });
  const createRow = h("div", { class: "field-row creator-actions" });
  createRow.append(kindSeg.el, createBtn, cancelCreateBtn);
  const creatorGrid = h(
    "div",
    { class: "creator-grid" },
    fieldBlock("角色 id", "必填；只能字母数字与 . _ -", idField.el),
    fieldBlock("角色名", "显示名", nameField.el),
    fieldBlock("初始版本", "semver；后续按版本维护", versionField.el),
    fieldBlock("作者", "署名", authorField.el),
    fieldBlock("许可", "素材发布前必须填写", licenseField.el),
    fieldBlock("GitHub 仓库", "填写后预置 update.url", repoField.el),
  );
  const creatorResult = h("p", { class: "creator-result", hidden: true });
  creatorForm.append(creatorGrid, createRow, creatorResult);
  const openCreateBtn = button({
    label: "新建角色",
    variant: "primary",
    icon: "plus",
    onClick: () => {
      creatorForm.hidden = !creatorForm.hidden;
      if (!creatorForm.hidden) idField.el.focus();
    },
  });
  const creatorTools = h("div", { class: "field-row creator-tools" });
  creatorTools.append(copySkillBtn, openCreateBtn);
  const creatorCard = card(
    "settings-group library-creator-card",
    settingRow({
      title: "角色创作台",
      sub: "复制规则给编码 Agent，或生成标准角色包 / Git 仓库",
      control: creatorTools,
    }),
    creatorForm,
  );

  const list = h("div", { id: "l-list", class: "library-list" });
  const body = h("div", { class: "view-scroll library-body" });
  body.append(creatorCard, prefsCard, list);
  const foot = h("p", {
    class: "view-foot",
    text: "每个角色可以有各自的更新通道；手动导入只更新目标角色，不会顺带切换当前角色。",
  });
  el.append(header.el, body, foot);

  const importRow = rowButton({
    class: "entry entry-import",
    label: "导入角色包",
    onClick: () => void ctx.importPack(),
  });
  const plus = h("span", { class: "entry-thumb entry-thumb-empty" });
  plus.append(icon("plus", 24));
  importRow.append(plus);
  const importCopy = h("span", { class: "entry-copy" });
  importCopy.append(
    h("span", { class: "entry-name", text: "导入角色包" }),
    h("span", { class: "entry-note", text: "选一个 zip 或 petpkg，立刻换成本人" }),
  );
  importRow.append(importCopy, h("span", { class: "entry-tail", text: "zip / petpkg" }));

  const rows = new Map<string, CharacterCard>();
  let orderKey = "";

  return {
    el,
    update(status: DebugStatus) {
      lastStatus = status;
      const updates = status.characterUpdates.entries;
      header.setNote(
        updates.length
          ? `${status.characters.length} 个 · ${updates.length} 个可更新`
          : `${status.characters.length} 个 · 内置 ${status.characters.filter((c) => c.builtin).length}`,
      );
      charCheck.set(status.settings.updateCheck);
      charBehavior.set(status.settings.updateBehavior);
      autoStatus.textContent = status.characterUpdates.enabled
        ? status.characterUpdates.lastCheckAt
          ? `上次检查 ${formatTime(status.characterUpdates.lastCheckAt)}`
          : "启动时与定时检查各角色自己配置的通道"
        : "自动检查已关闭，仍可手动检查";

      const updateById = new Map(updates.map((entry) => [entry.id, entry]));
      const summaries = listFor(status);
      const nextOrder = summaries.map((summary) => summary.id).join("|");
      if (nextOrder !== orderKey) {
        orderKey = nextOrder;
        list.textContent = "";
        rows.clear();
        for (const summary of summaries) {
          const row = createCharacterCard(ctx);
          rows.set(summary.id, row);
          list.append(row.el);
        }
        list.append(importRow);
      }
      for (const summary of summaries) {
        rows.get(summary.id)?.update(summary, updateById.get(summary.id));
      }
    },
  };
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
    backLabel: "角色库",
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
    note: "从角色库点一个角色，这里会画出它的状态树。",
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

export function createSettingsView(ctx: ViewContext): ViewInstance {
  const el = makeView("settings");
  const header = pageHeader({
    title: "设置",
    note: "外观、桌面行为、同步、更新与关于",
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
    sub: "跟随系统自动切换",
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
    themeRow,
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
    label: "同步角色库",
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
  const syncOffBtn = button({
    id: "s-sync-off",
    label: "断开连接",
    variant: "ghost",
    onClick: () => {
      void ctx.bridge.syncDisconnect().then(() => {
        repoDirty = false;
        branchDirty = false;
        syncToken.set("");
        ctx.toast("已断开同步");
      }).catch((e) => ctx.toast(e instanceof Error ? e.message : "断开失败", "error"));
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
      sub: "主题、比例、显示、自启与当前角色",
      control: syncSettingsToggle.el,
    }),
    divider(),
    settingRow({
      title: "角色库同步",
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
    h("span", { class: "setting-sub", text: "灵坞 · 桌面宠物" }),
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
  const aboutCard = card(
    "settings-group",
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
  panels.sync.append(syncCard);
  panels.update.append(appAutoCard, updateCard);
  panels.about.append(aboutCard, footer);

  const tabButtons = new Map<SettingsTab, HTMLButtonElement>();
  const tabDots = new Map<SettingsTab, HTMLSpanElement>();
  let activeTab: SettingsTab = "appearance";

  const activate = (tab: SettingsTab, focus = false): void => {
    activeTab = tab;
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
  settingsBody.append(panels.appearance, panels.sync, panels.update, panels.about);
  el.append(header.el, layout);

  return {
    el,
    update(status: DebugStatus) {
      last = status;
      renderSaveError(status.settingsSaveError);
      theme.set(status.settings.theme);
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
