/**
 * 面板渲染层。
 *
 * 六块内容（面板 / 角色库 / 场景动作 / 插件 / 设置 / 调试）+ 一块空态，共用左栏。
 * 左栏在 HTML 里、不在任何 view 里，所以这里压根不碰它——只更新母图。
 *
 * 三条规矩：
 *  1. **不持有状态**。所有数字都来自 `DebugStatus`，这里只负责排。
 *  2. **不编造文案**。回落链、组名、动作名全部照 status 画。
 *  3. **不显示配置数值**。比例只有一个滑条位置，界面上不出现百分比。
 */

import type {
  CharacterSummary,
  DebugBridge,
  DebugStatus,
  PanelView,
  SceneView,
  ThemePref,
  UnifiedState,
} from "../../shared/ipc";

const bridge: DebugBridge = window.debug;

const LABEL: Record<UnifiedState, { name: string; gloss: string }> = {
  offline: { name: "未连接", gloss: "还没有 Agent 接入" },
  idle: { name: "待机", gloss: "没新消息，就坐着" },
  thinking: { name: "思考", gloss: "在琢磨，别催" },
  working: { name: "干活", gloss: "真的在忙" },
  waiting: { name: "等你", gloss: "它需要你" },
  done: { name: "完成", gloss: "刚收尾" },
  paused: { name: "暂停", gloss: "被叫停了" },
  error: { name: "出错", gloss: "出事了" },
};

/** 梯子：长度 = 优先级。这是 core 里 STATE_PRIORITY 表的可视化，不是装饰。 */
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
const THEME_ORDER: ThemePref[] = ["auto", "light", "dark"];

let latest: DebugStatus | undefined;
/** 当前显示的视图。初值是 null：HTML 里所有 view 都是 hidden，第一次必须真的去显示一个。 */
let shownView: PanelView | "empty" | null = null;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺元素 #${id}`);
  return el as T;
};

const viewEls = new Map<string, HTMLElement>();
for (const el of document.querySelectorAll<HTMLElement>(".view")) {
  const key = el.dataset.view;
  if (key) viewEls.set(key, el);
}

// ── 主题 ───────────────────────────────────────────────

const lightQuery = window.matchMedia("(prefers-color-scheme: light)");

function effectiveTheme(pref: ThemePref): "light" | "dark" {
  if (pref === "light") return "light";
  if (pref === "dark") return "dark";
  return lightQuery.matches ? "light" : "dark";
}

/**
 * 主题只做一件事：给 <html> 挂或摘 `.light`。
 * 变量覆盖在 CSS 里，所以这里不需要遍历任何元素。
 */
function applyTheme(pref: ThemePref): void {
  document.documentElement.classList.toggle("light", effectiveTheme(pref) === "light");
}

lightQuery.addEventListener("change", () => {
  if (latest?.settings.theme === "auto") applyTheme("auto");
});

// ── 梯子（一次建好，之后只改 data-on） ─────────────────

const rungEls = new Map<UnifiedState, HTMLButtonElement>();

function buildLadder(): void {
  const host = $("d-ladder");
  for (const r of RUNGS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rung";
    btn.dataset.on = "0";

    const bar = document.createElement("span");
    bar.className = "rung-bar";
    // 宽度编码优先级：30 + n*11 → 离线 30px 最短，等你 107px 最长
    bar.style.width = `${30 + r.n * 11}px`;
    const label = document.createElement("span");
    // 梯子宽度编码优先级，离线只有 30px；这里用短名，避免“未连接”被裁。
    label.textContent = r.key === "offline" ? "离线" : LABEL[r.key].name;
    bar.append(label);

    const num = document.createElement("span");
    num.className = "rung-num";
    num.textContent = String(r.n);

    const key = document.createElement("span");
    key.className = "rung-key";
    key.textContent = r.key;

    btn.dataset.state = r.key;
    btn.append(bar, num, key);
    btn.addEventListener("click", () => bridge.setState(r.key));
    host.append(btn);
    rungEls.set(r.key, btn);
  }
}

// ── 渲染 ───────────────────────────────────────────────

function render(status: DebugStatus): void {
  latest = status;
  applyTheme(status.settings.theme);

  const view: PanelView | "empty" = status.view === "panel" && !status.character ? "empty" : status.view;
  show(view);
  renderStage(status);

  if (view === "panel") renderPanel(status);
  if (view === "library") renderLibrary(status);
  if (view === "scenes") renderScenes(status);
  if (view === "settings") renderSettings(status);
  if (view === "debug") renderDebug(status);

  // 两个滑条始终对齐同一个值（同一个设置，两处入口）
  for (const el of [$<HTMLInputElement>("p-scale"), $<HTMLInputElement>("s-scale")]) {
    if (document.activeElement !== el) el.value = String(status.settings.scale);
    paintSlider(el, status.settings.scale);
  }

  renderUpdate(status);
}

let previousUpdatePhase: DebugStatus["update"]["phase"] | undefined;
let suppressUpdateToast = false;

/**
 * 更新提示：只告知状态，不在这里放第二个按钮。
 * 唯一的动作按钮在「设置 → 软件更新」，横幅只负责让"有更新"这件事被看见。
 *
 * 三条规矩（与面板其他文字一致）：
 *  1. 不出现百分比、不编造进度；
 *  2. "需要重启"就写"需要重启"，不写成"更新成功"；
 *  3. 阶段由主进程给，这里不自己推断。
 */
function renderUpdate(status: DebugStatus): void {
  const u = status.update;
  const bar = $("update-bar");
  const text = $("update-text");
  const notes = $("update-notes");

  // 按钮状态跟状态走，不跟页面走：主面板上的提示点也要立刻亮起来
  const action = $<HTMLButtonElement>("s-update-action");
  const labels: Record<typeof u.phase, string> = {
    idle: "打开目录",
    available: "立即更新",
    applying: "更新中",
    applied: "已生效",
    "needs-restart": "重启",
    "needs-install": "打开目录",
    error: "重试",
  };
  $("s-update-action-label").textContent = labels[u.phase];
  action.dataset.phase = u.phase;
  action.disabled = u.phase === "applying" || u.phase === "applied";
  $("s-update-dot").hidden = u.phase !== "available";

  bar.dataset.phase = u.phase;
  // applied 只在刚更新完时给一次性回执；长期挂在页头会变成一块永久横幅。
  bar.hidden = u.phase === "idle" || u.phase === "applied";
  notes.hidden = true;
  if (u.phase === "idle") {
    previousUpdatePhase = u.phase;
    return;
  }

  switch (u.phase) {
    case "available":
      text.textContent = `发现 ${u.version}（当前 ${u.current}）· 到「设置 → 软件更新」安装`;
      renderNotes(notes, u.notes);
      notes.hidden = u.notes.length === 0;
      break;
    case "applying":
      text.textContent = "正在更新…";
      break;
    case "applied":
      text.textContent = `已更新到 ${u.current}，无需重启`;
      break;
    case "needs-restart":
      text.textContent = `${u.version} 需要重启一次`;
      break;
    case "needs-install":
      text.textContent = "这个包改动了主程序，请换安装包";
      break;
    case "error":
      text.textContent = u.error ? `更新失败：${u.error}` : "更新失败";
      break;
  }

  // 只在"刚发现更新"时提示一次，避免每次状态推送都弹一遍
  if (u.phase === "available" && previousUpdatePhase !== "available" && !suppressUpdateToast) {
    toast(`发现 ${u.version}，可在「设置 → 软件更新」安装`);
  }
  previousUpdatePhase = u.phase;
}

function renderNotes(host: HTMLElement, list: string[]): void {
  host.textContent = "";
  for (const line of list) {
    const p = document.createElement("p");
    p.textContent = line;
    host.append(p);
  }
}

function show(view: PanelView | "empty"): void {
  // 只在真的换页时改显隐，避免每次 status 推送都动一次 DOM
  if (view === shownView) return;
  shownView = view;
  document.body.dataset.view = view;
  for (const [key, el] of viewEls) el.hidden = key !== view;
}

/** 左栏：只更新母图。空态时换成虚线占位。 */
function renderStage(status: DebugStatus): void {
  const img = $<HTMLImageElement>("portrait");
  const empty = $("stage-empty");
  const src = status.character?.portrait;

  if (src) {
    if (img.getAttribute("src") !== src) img.src = src;
    img.hidden = false;
    empty.hidden = true;
  } else {
    img.hidden = true;
    empty.hidden = false;
  }
}

function renderPanel(status: DebugStatus): void {
  const c = status.character;
  const hasUpdate = status.update.phase === "available";
  $("p-settings-note").textContent = hasUpdate ? "有更新" : "外观与调试";
  $("p-update-dot").hidden = !hasUpdate;
  const label = LABEL[status.state];
  $("p-state").textContent = label.name;
  $("p-gloss").textContent = label.gloss;
  $("p-dot").classList.toggle("live", status.state !== "offline");

  $("p-name").textContent = c?.name ?? "—";
  // 身份行写“它是什么”，不写组名——组名是调试视图的词汇，不是用户该读的东西
  $("p-meta").textContent = c ? (status.characters.find((x) => x.id === c.id)?.builtin ? "内置角色 · 内测版" : "已导入 · 内测版") : "还没有角色";
  // 只写已经做到的事。一阶段没有 Agent，别把“未连接”写成“坏了”。
  $("p-desc").textContent = c
    ? status.state === "offline"
      ? "还没接入 Agent，先按待机动画演示；拖到哪儿就记在哪儿。"
      : "住在桌面右下角，拖到哪儿就记在哪儿。"
    : "导入一个角色包，它就会出现在桌面上。";
  $("p-now").textContent = c ? status.actionFile ?? "—" : "—";

  $("p-autostart").setAttribute("aria-checked", String(status.settings.autostart));
  $("p-autostart-sub").textContent = status.autostartEffective
    ? "开机后自己出现"
    : "安装版可用";

  $("p-count").textContent = `${status.characters.length} 个角色`;
  $("p-scenes").textContent = status.character
    ? `${status.character.scenes.length} 个场景`
    : "先导入角色";
}

/** core 组名 → 用户能读的中文。原始组名只在调试视图出现。 */
const GROUP_LABEL: Record<string, string> = {
  idle: "待机",
  think: "思考",
  work: "工作",
  rest: "休息",
  alert: "反馈",
  done: "完成",
  error: "出错",
};

function groupLabel(group: string): string {
  return GROUP_LABEL[group] ?? group;
}

const GROUP_ORDER = ["idle", "think", "work", "rest", "alert", "done", "error"];

function groupOrder(group: string): number {
  const i = GROUP_ORDER.indexOf(group);
  return i === -1 ? GROUP_ORDER.length : i;
}

/** 场景动作页：渲染当前角色的场景容器与它们各自挂的动作。只读。 */
function renderScenes(status: DebugStatus): void {
  const c = status.character;
  const list = $("sc-list");
  list.textContent = "";

  if (!c) {
    const empty = document.createElement("p");
    empty.className = "scene-empty";
    empty.textContent = "还没有角色。先导入一个角色包，这里才会列出它的场景。";
    list.append(empty);
    $("sc-count").textContent = "—";
    return;
  }

  $("sc-count").textContent = `${c.scenes.length} 个场景 · ${c.actions.length} 段动作`;

  for (const scene of c.scenes) list.append(sceneCard(scene, status.actionId));
}

function sceneCard(scene: SceneView, playingId: string | undefined): HTMLElement {
  const card = document.createElement("section");
  card.className = "scene-card" + (scene.required ? "" : " scene-custom");

  const head = document.createElement("div");
  head.className = "scene-head";
  const title = document.createElement("span");
  title.className = "scene-title";
  title.textContent = scene.label;
  head.append(title);
  if (scene.required) {
    const tag = document.createElement("span");
    tag.className = "scene-tag";
    tag.textContent = "必备";
    head.append(tag);
  } else {
    const tag = document.createElement("span");
    tag.className = "scene-tag custom";
    tag.textContent = "自定义";
    head.append(tag);
  }
  card.append(head);

  const label = document.createElement("div");
  label.className = "scene-sub";
  label.textContent = scene.actions.length
    ? `${scene.actions.length} 段动作`
    : "此场景暂无动作";
  card.append(label);

  if (scene.actions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "scene-empty-actions";
    empty.textContent = "此组暂无动作";
    card.append(empty);
    if (scene.fallback) {
      const fb = document.createElement("div");
      fb.className = "scene-fallback";
      fb.textContent = "没有动作时自动回落到待机";
      card.append(fb);
    }
  } else {
    const rows = document.createElement("div");
    rows.className = "scene-actions";
    for (const a of scene.actions) {
      const row = document.createElement("div");
      row.className = "scene-action";
      const name = document.createElement("span");
      name.className = "scene-action-name";
      name.textContent = a.name;
      row.append(name);
      if (playingId === a.id) {
        const live = document.createElement("span");
        live.className = "scene-live";
        live.textContent = "正在播";
        row.append(live);
      }
      const meta = document.createElement("span");
      meta.className = "scene-action-meta";
      meta.textContent = a.loop ? "循环" : "";
      row.append(meta);
      rows.append(row);
    }
    card.append(rows);
  }
  return card;
}

function renderLibrary(status: DebugStatus): void {
  $("l-count").textContent = `${status.characters.length} 个 · 内置 ${status.characters.filter((c) => c.builtin).length}`;

  const list = $("l-list");
  list.textContent = "";

  for (const c of status.characters) list.append(entryRow(c));

  // 导入永远是最后一行，形状和别的行一样——它也是"库里的一个位置"
  const importRow = document.createElement("button");
  importRow.type = "button";
  importRow.className = "entry dashed";
  importRow.append(plusThumb(), textBlock("导入角色包", "选一个 zip 或 petpkg，立刻换成本人"));
  const tail = document.createElement("span");
  tail.className = "entry-tail";
  tail.textContent = "zip / petpkg";
  importRow.append(tail);
  importRow.addEventListener("click", () => void importWithToast());
  list.append(importRow);
}

function entryRow(c: CharacterSummary): HTMLElement {
  const row = document.createElement("button");
  row.type = "button";
  row.className = "entry";

  if (c.portrait) {
    const img = document.createElement("img");
    img.className = "entry-thumb entry-thumb-contain";
    img.src = c.portrait;
    img.alt = "";
    row.append(img);
  } else {
    row.append(plusThumb());
  }

  const groups = [...c.groups].sort((a, b) => groupOrder(a) - groupOrder(b));
  row.append(
    textBlock(
      c.name,
      `${c.builtin ? "内置" : "已导入"} · ${
        groups.length ? groups.map(groupLabel).join(" / ") : "无动作"
      }`,
    ),
  );

  if (c.active) {
    const tail = document.createElement("span");
    tail.className = "entry-tail live";
    const pip = document.createElement("span");
    pip.className = "pip";
    tail.append(pip, document.createTextNode("使用中"));
    row.append(tail);
  } else {
    const tail = document.createElement("span");
    tail.className = "entry-tail";
    tail.textContent = "换成它";
    row.append(tail);
    row.addEventListener("click", async () => {
      const next = await bridge.useCharacter(c.id);
      if (next.character?.id === c.id) toast(`已换成「${next.character.name}」`);
      else toast(`「${c.name}」加载失败，还在用上一只`, "error");
    });
  }

  return row;
}

function plusThumb(): HTMLElement {
  const box = document.createElement("span");
  box.className = "entry-thumb-empty";
  box.innerHTML = `<svg class="i i-24"><use href="#i-plus"></use></svg>`;
  return box;
}

function textBlock(name: string, note: string): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "entry-text";
  const n = document.createElement("span");
  n.className = "entry-name";
  n.textContent = name;
  const d = document.createElement("span");
  d.className = "entry-note";
  d.textContent = note;
  d.title = note;
  wrap.append(n, d);
  return wrap;
}

function renderSettings(status: DebugStatus): void {
  const dir = $("s-update-dir");
  dir.textContent = "把更新包放进这个文件夹";
  dir.title = status.update.inboxDir;

  const seg = $("s-theme");
  const index = Math.max(0, THEME_ORDER.indexOf(status.settings.theme));
  const thumb = seg.querySelector<HTMLElement>(".seg-thumb");
  if (thumb) thumb.style.transform = `translateX(${index * 100}%)`;
  for (const btn of seg.querySelectorAll<HTMLButtonElement>("button")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.theme === status.settings.theme));
  }

  $("s-autostart").setAttribute("aria-checked", String(status.settings.autostart));
  $("s-autostart-sub").textContent = status.autostartEffective
    ? "开机后自己出现"
    : "安装版可用";

  const version = status.effectiveVersion ?? status.appVersion;
  $("version").textContent = version ? `v${version} · 内测` : "内测版";
}

function renderDebug(status: DebugStatus): void {
  const label = LABEL[status.state];
  $("d-groups").textContent = status.character
    ? status.character.groups.length
      ? status.character.groups.join(" / ")
      : "包里没有可用组"
    : "无角色";

  for (const [key, btn] of rungEls) btn.dataset.on = key === status.state ? "1" : "0";

  const chain = $("d-chain");
  chain.textContent = "";
  const tried = status.tried.length ? status.tried : [status.group ?? "—"];
  tried.forEach((g, i) => {
    if (i > 0) {
      const arrow = document.createElement("span");
      arrow.className = "chain-arrow";
      arrow.textContent = "→";
      chain.append(arrow);
    }
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = g;
    if (g === status.group && status.group !== undefined) chip.classList.add("won");
    chain.append(chip);
  });

  const note = $("d-note");
  note.textContent = "";
  const wanted = tried[0] ?? "—";
  if (!status.character) {
    note.textContent = "还没有角色。导入一个包，这条链才有意义。";
  } else if (!status.group) {
    note.textContent = "包里的组一个都对不上，首帧会被冻住。";
  } else if (status.group !== wanted) {
    note.append(`「${label.name}」要 `, mono(wanted), "，包里没有；掉到 ", mono(status.group), "。");
  } else {
    note.append(`「${label.name}」直接有 `, mono(status.group), " 这个组。");
  }

  const kv = $("d-kv");
  kv.textContent = "";
  const rows: [string, string][] = [
    ["状态", `${label.name}（${status.state}）`],
    ["排队", status.pending ? `${LABEL[status.pending].name}（${status.pending}）` : "无"],
    ["动作组", status.group ?? "无可用组"],
    ["动作", status.actionFile ?? "—"],
    ["已有组", status.character ? status.character.groups.join(" / ") : "—"],
  ];
  for (const [k, v] of rows) {
    const row = document.createElement("div");
    row.className = "kv-row";
    const kk = document.createElement("span");
    kk.className = "kv-key";
    kk.textContent = k;
    const vv = document.createElement("span");
    vv.className = "kv-val";
    vv.textContent = v;
    vv.title = v;
    row.append(kk, vv);
    kv.append(row);
  }

  const log = $("d-log");
  log.textContent = "";
  $("d-log-count").textContent = `${status.log.length} / ${LOG_LIMIT}`;
  if (status.log.length === 0) {
    const empty = document.createElement("p");
    empty.className = "log-empty";
    empty.textContent = "还没有事件。点左边那根梯子试试。";
    log.append(empty);
  } else {
    status.log.forEach((entry, i) => {
      const row = document.createElement("div");
      row.className = "log-row";
      if (i === 0) row.dataset.fresh = "1";

      const at = document.createElement("span");
      at.className = "log-at";
      at.textContent = clock(entry.at);

      const move = document.createElement("span");
      move.className = "log-move";
      move.append(`${entry.from} → `);
      const to = document.createElement("span");
      to.className = "log-to";
      to.textContent = entry.to;
      move.append(to);

      const why = document.createElement("span");
      why.className = "log-why";
      why.textContent = entry.reason;

      row.append(at, move, why);
      log.append(row);
    });
  }
}

// ── 操作回执 ───────────────────────────────────────────

let toastTimer: number | undefined;

/**
 * 一句回执。
 *
 * 为什么必须有：导入失败以前只在主进程 `console.error`，用户看到的是
 * "点了按钮，什么都没发生"——这和"成功但没变化"无法区分。
 * 失败停 8 秒、成功停 4 秒；文案由主进程给，这里不加工。
 */
function toast(text: string, kind: "ok" | "error" = "ok"): void {
  const el = $("toast");
  el.textContent = text;
  el.dataset.kind = kind;
  el.hidden = false;
  // 先归零再置位，才能在连续两次提示时重新触发进场过渡
  el.dataset.on = "0";
  requestAnimationFrame(() => {
    el.dataset.on = "1";
  });

  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(
    () => {
      el.dataset.on = "0";
      el.hidden = true;
    },
    kind === "error" ? 8000 : 4000,
  );
}

// 诊断钩子：让 UI 审计能直接触发一次回执，验证尺寸与自动消失。
// 只影响渲染层，不暴露任何主进程能力。
(window as unknown as { __toast?: typeof toast }).__toast = toast;

async function importWithToast(): Promise<void> {
  const r = await bridge.importPack();
  // 取消不算失败：不弹提示，避免"关掉对话框也被吼一句"
  if (r.ok) toast(r.message);
  else if (!/已取消/.test(r.message)) toast(r.message, "error");
}

function mono(text: string): HTMLElement {
  const el = document.createElement("span");
  el.className = "mono";
  el.textContent = text;
  return el;
}

function clock(at: number): string {
  const d = new Date(at);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 滑条的填充比例交给 CSS 变量，thumb 自己不动 */
function paintSlider(el: HTMLInputElement, pos: number): void {
  el.style.setProperty("--p", `${pos}%`);
}

// ── 交互 ───────────────────────────────────────────────

function wire(): void {
  buildLadder();

  for (const btn of document.querySelectorAll<HTMLElement>("[data-go]")) {
    btn.addEventListener("click", () => {
      const view = btn.dataset.go as PanelView | undefined;
      if (view) void bridge.navigate(view);
    });
  }

  // 两个滑条：同一个设置、两处入口。取值直接推给主进程，不再二次确认。
  for (const el of [$<HTMLInputElement>("p-scale"), $<HTMLInputElement>("s-scale")]) {
    el.addEventListener("input", () => {
      const pos = Number(el.value);
      // 空值/非法值不能当 0 推下去——那会把它缩到一半
      if (!Number.isFinite(pos)) return;
      paintSlider(el, pos);
      for (const other of [$<HTMLInputElement>("p-scale"), $<HTMLInputElement>("s-scale")]) {
        if (other !== el) {
          other.value = String(pos);
          paintSlider(other, pos);
        }
      }
      void bridge.setScale(pos);
    });
  }

  for (const btn of $("s-theme").querySelectorAll<HTMLButtonElement>("button")) {
    btn.addEventListener("click", () => {
      const theme = btn.dataset.theme as ThemePref | undefined;
      if (theme) void bridge.setTheme(theme);
    });
  }

  for (const [id, key] of [
    ["p-autostart", "p"],
    ["s-autostart", "s"],
  ] as const) {
    const el = $(id);
    el.addEventListener("click", () => {
      if (latest && !latest.autostartEffective) {
        toast("安装版才能设置开机自启", "error");
        return;
      }
      const on = el.getAttribute("aria-checked") === "true";
      void bridge.setAutostart(!on);
      if (key === "p") $("s-autostart").setAttribute("aria-checked", String(!on));
      else $("p-autostart").setAttribute("aria-checked", String(!on));
    });
  }

  $("e-import").addEventListener("click", () => void importWithToast());
  $("s-quit").addEventListener("click", () => bridge.quit());

  // 软件更新：唯一的下载/更新入口。先重扫投递箱，再按阶段决定下一步。
  $("s-update-action").addEventListener("click", () => void runUpdateAction());
}

/**
 * 一颗按钮走完"检查 → 下载/应用"。
 * idle / needs-install 打开投递目录（把安装包放这里）；其余阶段交给更新服务。
 */
async function runUpdateAction(): Promise<void> {
  const btn = $<HTMLButtonElement>("s-update-action");
  if (btn.disabled) return;
  btn.disabled = true;
  suppressUpdateToast = true;
  try {
    const s = await bridge.checkUpdate();
    const phase = s.update.phase;
    if (phase === "available" || phase === "needs-restart" || phase === "error") {
      const r = await bridge.applyUpdate();
      if (r.restarted) return; // 进程正在退出，别再碰 DOM
      toast(r.message, r.ok ? "ok" : "error");
      render(await bridge.getStatus());
    } else {
      bridge.openUpdateFolder();
      render(s);
    }
  } finally {
    suppressUpdateToast = false;
  }
  btn.disabled = false;
}

async function boot(): Promise<void> {
  wire();
  bridge.onStatus((s) => render(s));
  // 主进程自己发起的操作（双击坏包、切换失败）也从这里回话
  bridge.onToast((t) => toast(t.text, t.kind));
  render(await bridge.getStatus());
  // 主进程用它判断"新渲染层真的跑起来了"：更新失败时靠它触发回滚
  (window as unknown as { __PANEL_BOOTED__: boolean }).__PANEL_BOOTED__ = true;
}

void boot();
