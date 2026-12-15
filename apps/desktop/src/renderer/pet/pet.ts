/**
 * 桌宠页。
 *
 * 只做三件事：
 *  1. 收到"播这个组"就换源，用两个 <video> 交叉淡化（120ms）；
 *  2. 把画面实际尺寸 / 命中框报给主进程（决定窗口多大、哪里可点）；
 *  3. 处理拖动与右键。
 *
 * 不持有状态、不做状态裁决——那是主进程的事。
 */

import type {
  ActionView,
  CharacterView,
  PetBubble,
  PetCommand,
  PetBridge,
  PlacementCommand,
  Rect,
  ThemePref,
} from "../../shared/ipc";

const bridge: PetBridge = window.pet;

const stage = document.getElementById("stage") as HTMLDivElement;
const hint = document.getElementById("hint") as HTMLDivElement;
const videos: [HTMLVideoElement, HTMLVideoElement] = [
  document.getElementById("a") as HTMLVideoElement,
  document.getElementById("b") as HTMLVideoElement,
];
const ring = document.getElementById("pet-ring") as HTMLDivElement;
const ringButtons = [...ring.querySelectorAll<HTMLButtonElement>(".ring-btn")];
const tip = document.getElementById("ring-tip") as HTMLDivElement;
const bubbleEl = document.getElementById("pet-bubble") as HTMLDivElement;
const bubbleTitle = document.getElementById("pet-bubble-title") as HTMLDivElement;
const bubbleDetail = document.getElementById("pet-bubble-detail") as HTMLDivElement;
let bubbleTimer: number | undefined;

/** 明暗跟随面板设置；`auto` 时按系统偏好解析。 */
const lightQuery = window.matchMedia("(prefers-color-scheme: light)");
let themePref: ThemePref = "auto";

function applyTheme(): void {
  const effective = themePref === "auto" ? (lightQuery.matches ? "light" : "dark") : themePref;
  document.documentElement.classList.toggle("light", effective === "light");
}

lightQuery.addEventListener("change", () => {
  if (themePref === "auto") applyTheme();
});

/** 角色四周留给悬停菜单的透明边距；必须与 pet.css 的 --ring-pad 一致。 */
const RING_PAD = 52;
const RING_BTN = 34;
/** 弧线离角色边缘的间隙、相邻按钮角距。 */
const RING_RADIUS_GAP = 20;
const RING_STEP_DEG = 22;
/** 首个按钮从顶部（12 点）顺时针 30°；之后逐个向下，下方留出加按钮的空间。 */
const RING_START_FROM_TOP_DEG = 30;
/** 向下最多排到水平线以下这么多度，避免绕到底部。 */
const RING_MAX_DOWN_DEG = 90;

let active = 0;
let actions: ActionView[] = [];
let currentActionId: string | undefined;
/** 最长边上限。小/中/大 = 240/320/400，由主进程推下来。 */
let maxEdge = 320;
/** 用户刚点过/拖过：这段时间内不切镜头，避免"正要摸它它却换姿势"。 */
let userHoldUntil = 0;
/** 拖动期间到达的最新动作，等 hold 结束后补播，不能直接丢。 */
let pendingAction: ActionView | undefined;
let pendingTimer: number | undefined;
/** 同场景换动作的最小视觉间隔（避免工具密集时画面 400ms 闪一次）。 */
let switchHoldUntil = 0;
const SWITCH_HOLD_MS = 600;
let ringOpen = false;
let ringOpenTimer: number | undefined;
/** 按下/拖动期间不弹菜单，避免手势打架。 */
let interacting = false;
/**
 * 主进程推来的位置信息。
 *
 * 渲染层不再用 `window.screenX` 推算——DPI 与多屏会让两处算出不同结果，
 * 而窗口位置本来就由主进程掌握。
 */
let placement: PlacementCommand | undefined;
const USER_HOLD_MS = 1000;
/** 超过这个位移才算拖。小于它的抖动是“点了一下”。 */
const DRAG_THRESHOLD = 4;

const current = (): HTMLVideoElement => videos[active]!;
const spare = (): HTMLVideoElement => videos[1 - active]!;

async function boot(): Promise<void> {
  // 先装监听再拉首次数据：角色可能在页面加载后才导入，那时靠 push 到达
  bridge.onCommand((cmd) => handle(cmd));
  wireRing();
  wireInteractions();
  applyTheme();

  const character = await bridge.getCharacter();
  if (character) adoptCharacter(character);
}

/** 接管一个角色：清空在播内容，重新从 idle 开始。 */
function adoptCharacter(character: CharacterView): void {
  closeRing();
  showBubble(undefined);
  actions = character.actions;
  pendingAction = undefined;
  switchHoldUntil = 0;
  if (pendingTimer !== undefined) window.clearTimeout(pendingTimer);
  pendingTimer = undefined;
  stage.dataset.empty = "0";
  hint.style.display = "none";

  const first = actions.find((a) => a.group === "idle") ?? actions[0];
  if (!first) return;

  for (const v of videos) {
    v.pause();
    v.classList.remove("visible");
  }
  active = 0;

  const v = current();
  v.src = first.url;
  v.loop = first.loop;
  v.muted = true;
  v.classList.add("visible");
  currentActionId = first.id;
  void v
    .play()
    .then(() => reportGeometry(v))
    .catch(() => {
      /* 自动播放被拒时静默；metadata 到了会再量一次 */
    });
}

function handle(cmd: PetCommand): void {
  if (cmd.type === "set-character") {
    if (cmd.character) adoptCharacter(cmd.character);
    return;
  }
  if (cmd.type === "set-state") {
    const next = cmd.actionId
      ? actions.find((a) => a.id === cmd.actionId)
      : cmd.actionFile
        ? actions.find((a) => a.name === cmd.actionFile && a.group === cmd.group)
        : undefined;
    if (next) crossfadeTo(next);
    return;
  }
  if (cmd.type === "set-scale") {
    maxEdge = Math.max(64, Math.round(cmd.maxEdge));
    // 立刻按新尺寸重报，主进程会马上改窗口大小
    const v = current();
    if (v.src) {
      hideTip();
      if (ringOpen) layoutRing(v);
      reportGeometry(v);
    }
    return;
  }
  if (cmd.type === "set-theme") {
    themePref = cmd.theme;
    applyTheme();
    return;
  }
  if (cmd.type === "set-ring") {
    if (!cmd.open) closeRing();
    return;
  }
  if (cmd.type === "set-hover") {
    if (cmd.inside) scheduleRingOpen();
    else closeRing();
    return;
  }
  if (cmd.type === "set-placement") {
    placement = cmd.placement;
    applyPlacement();
    return;
  }
  if (cmd.type === "set-playback") {
    if (cmd.playing) void current().play().catch(() => {});
    else {
      closeRing();
      current().pause();
    }
    return;
  }
  if (cmd.type === "set-bubble") {
    showBubble(cmd.bubble);
    return;
  }
  if (cmd.type === "set-debug-frame") {
    document.body.style.outline = cmd.enabled ? "1px solid #0f0" : "";
  }
}

/** 桌宠会话气泡：主进程决定内容与停留时长，渲染层只负责显示/隐藏。 */
function showBubble(bubble: PetBubble | undefined): void {
  if (bubbleTimer !== undefined) {
    window.clearTimeout(bubbleTimer);
    bubbleTimer = undefined;
  }
  if (!bubble) {
    bubbleEl.dataset.show = "0";
    return;
  }
  bubbleTitle.textContent = bubble.title;
  bubbleDetail.textContent = bubble.detail ?? "";
  bubbleDetail.hidden = !bubble.detail;
  bubbleEl.dataset.tone = bubble.tone;
  bubbleEl.dataset.state = bubble.state;
  bubbleEl.dataset.show = "1";
  if (!bubble.persistent && bubble.autoHideMs && bubble.autoHideMs > 0) {
    bubbleTimer = window.setTimeout(() => {
      bubbleTimer = undefined;
      bubbleEl.dataset.show = "0";
    }, bubble.autoHideMs);
  }
}

/**
 * 交叉淡化：新源先静默预载到 spare，`playing` 后再同时改透明度。
 * 直接换 `src` 会先黑一帧——这就是"不能有黑帧"那条验收的落点。
 */
function crossfadeTo(action: ActionView): void {
  if (action.id === currentActionId) return;
  if (Date.now() < userHoldUntil || Date.now() < switchHoldUntil) {
    // 拖动/点击或同场景切换窗口内：把最新动作记下来，窗口结束后补播。
    pendingAction = action;
    schedulePending();
    return;
  }

  const from = current();
  const to = spare();

  to.src = action.url;
  to.loop = action.loop;
  to.muted = true;
  to.currentTime = 0;

  const swap = (): void => {
    to.classList.add("visible");
    from.classList.remove("visible");
    active = 1 - active;
    currentActionId = action.id;
    switchHoldUntil = Date.now() + SWITCH_HOLD_MS;
    reportGeometry(to);

    // 淡出结束后暂停旧视频，省一次解码
    window.setTimeout(() => {
      if (from === current()) return;
      from.pause();
    }, 200);
  };

  void to
    .play()
    .then(swap)
    .catch(() => {
      // 预载失败就直接换，至少不会卡住
      swap();
    });
}

/** 等用户手势的 hold 结束后，补播拖动期间最后到达的那个动作。 */
function schedulePending(): void {
  if (pendingTimer !== undefined) window.clearTimeout(pendingTimer);
  const wait = Math.max(0, userHoldUntil - Date.now(), switchHoldUntil - Date.now()) + 20;
  pendingTimer = window.setTimeout(() => {
    pendingTimer = undefined;
    if (Date.now() < userHoldUntil || Date.now() < switchHoldUntil) {
      schedulePending();
      return;
    }
    const next = pendingAction;
    pendingAction = undefined;
    if (next) crossfadeTo(next);
  }, wait);
}

function reportGeometry(v: HTMLVideoElement): void {
  const size = computeDisplaySize(v);
  bridge.reportContentSize({
    width: size.width + RING_PAD * 2,
    height: size.height + RING_PAD * 2,
  });
  bridge.reportVideoHitbox(hitboxWithRing(v, size));
}

/** 菜单展开时把按钮也算进命中框，否则鼠标移出角色就点不到按钮。 */
function hitboxWithRing(
  v: HTMLVideoElement,
  size: { width: number; height: number },
): Rect {
  const base = computeHitbox(v, size);
  if (!ringOpen) return base;

  let left = base.x;
  let top = base.y;
  let right = base.x + base.width;
  let bottom = base.y + base.height;
  for (const button of ringButtons) {
    const rect = button.getBoundingClientRect();
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
  };
}

/** 按最长边缩放到窗口内，保持比例（不裁切）。 */
function computeDisplaySize(v: HTMLVideoElement): { width: number; height: number } {
  const vw = v.videoWidth || 300;
  const vh = v.videoHeight || 300;
  const scale = Math.min(1, maxEdge / Math.max(vw, vh));
  return {
    width: Math.round(vw * scale),
    height: Math.round(vh * scale),
  };
}

/**
 * 命中框：视频实际占的那块矩形（相对窗口）。
 * 比"整个窗口"小，因此在宠物四周按下去仍是穿透——这是手感的关键。
 */
function computeHitbox(v: HTMLVideoElement, size: { width: number; height: number }): Rect {
  const win = { width: window.innerWidth, height: window.innerHeight };
  const rect = v.getBoundingClientRect();
  // object-fit: contain 时视频内容可能小于元素框，按比例再收一次
  const vw = v.videoWidth || 1;
  const vh = v.videoHeight || 1;
  const elRatio = rect.width / rect.height;
  const vRatio = vw / vh;

  let w = rect.width;
  let h = rect.height;
  if (vRatio > elRatio) h = w / vRatio;
  else w = h * vRatio;

  const x = rect.left + (rect.width - w) / 2;
  const y = rect.top + (rect.height - h) / 2;

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(Math.min(w, size.width, win.width)),
    height: Math.round(Math.min(h, size.height, win.height)),
  };
}

// ── 悬停菜单 ──────────────────────────────────────────────

function pointIn(x: number, y: number, rect: DOMRect): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/**
 * 菜单开在空间更大的一侧：默认右边，贴右缘空间不足时翻到左边。
 *
 * 空间数据来自主进程的 `set-placement`；没收到之前保守地开在右侧。
 */
function ringSide(): 1 | -1 {
  const spaceRight = placement?.space.right ?? Number.POSITIVE_INFINITY;
  const spaceLeft = placement?.space.left ?? Number.POSITIVE_INFINITY;
  return spaceRight >= 80 || spaceRight >= spaceLeft ? 1 : -1;
}

/**
 * 把位置数据落到 DOM 上。
 *
 * P1 只写属性，不据此切动作——动作仍由状态机裁决；这些标记留给 P2 的
 * 边缘微动作使用。菜单已打开时要重新布局，否则它会停在翻边之前的位置。
 */
function applyPlacement(): void {
  if (!placement) return;
  const body = document.body;
  body.dataset.edgeHorizontal = placement.edges.horizontal ?? "";
  body.dataset.edgeVertical = placement.edges.vertical ?? "";
  body.dataset.corner = placement.corner ?? "";
  body.dataset.clipped = placement.visibleRatio < 0.6 ? "1" : "0";
  if (ringOpen) {
    const v = current();
    if (v.src) layoutRing(v);
  }
}

/**
 * 按钮数量 → 相对水平线的角度（度）。
 *
 * 首个按钮锚定在顶部 30°（12 点起量 = 水平上 60°），之后顺时针逐个向下；
 * 这样按钮组从头部上方开始、向下方延伸，新增按钮只需加 DOM。
 */
function ringAngles(count: number): number[] {
  const start = 90 - RING_START_FROM_TOP_DEG;
  return Array.from({ length: count }, (_, i) =>
    Math.max(start - i * RING_STEP_DEG, -RING_MAX_DOWN_DEG),
  );
}

/** 按钮沿角色外圈排成一段紧凑弧，位置随角色尺寸与数量变化。 */
function layoutRing(v: HTMLVideoElement): void {
  // 用角色实际内容矩形（而非元素框）做圆心，object-fit: contain 留黑边时不跑偏。
  const base = computeHitbox(v, computeDisplaySize(v));
  const cx = base.x + base.width / 2;
  const cy = base.y + base.height / 2;
  const radius = Math.min(base.width, base.height) / 2 + RING_RADIUS_GAP;
  const side = ringSide();
  const angles = ringAngles(ringButtons.length);

  ringButtons.forEach((button, index) => {
    const angle = ((angles[index] ?? 0) * Math.PI) / 180;
    // 右侧自上而下；翻到左侧时镜像，顺序仍是自顶向下。
    const x = cx + side * Math.cos(angle) * radius;
    const y = cy - Math.sin(angle) * radius;
    button.style.left = `${Math.round(
      clamp(x - RING_BTN / 2, 2, window.innerWidth - RING_BTN - 2),
    )}px`;
    button.style.top = `${Math.round(
      clamp(y - RING_BTN / 2, 2, window.innerHeight - RING_BTN - 2),
    )}px`;
  });
}

/** 悬停提示：贴按钮内侧显示（右排按钮提示在左，左排反之），并夹在窗内。 */
function showTip(button: HTMLButtonElement): void {
  const text = button.dataset.label || button.getAttribute("aria-label") || "";
  if (!text) return;

  tip.textContent = text;
  // 先让文本参与布局量出宽高，再定位，最后才淡入，避免先闪到错误位置。
  const b = button.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  const gap = 8;
  const rawLeft = ringSide() === 1 ? b.left - t.width - gap : b.right + gap;
  const rawTop = b.top + b.height / 2 - t.height / 2;
  tip.style.left = `${Math.round(clamp(rawLeft, 2, window.innerWidth - t.width - 2))}px`;
  tip.style.top = `${Math.round(clamp(rawTop, 2, window.innerHeight - t.height - 2))}px`;
  tip.dataset.show = "1";
}

function hideTip(): void {
  if (tip.dataset.show === "0") return;
  tip.dataset.show = "0";
}

function openRing(): void {
  if (ringOpen || interacting || Date.now() < userHoldUntil) return;
  const v = current();
  if (!v.src || !v.classList.contains("visible")) return;

  hideTip();
  layoutRing(v);
  ringOpen = true;
  document.body.classList.add("ring-open");
  ring.dataset.open = "1";
  ring.setAttribute("aria-hidden", "false");
  reportGeometry(v);
}

function closeRing(): void {
  if (ringOpenTimer !== undefined) {
    window.clearTimeout(ringOpenTimer);
    ringOpenTimer = undefined;
  }
  hideTip();
  if (!ringOpen) return;

  ringOpen = false;
  document.body.classList.remove("ring-open");
  ring.dataset.open = "0";
  ring.setAttribute("aria-hidden", "true");
  const v = current();
  if (v.src) reportGeometry(v);
}

function scheduleRingOpen(): void {
  if (ringOpen || ringOpenTimer !== undefined || interacting) return;
  // 180ms 的悬停意图：鼠标只是路过角色时不会闪出一圈按钮。
  ringOpenTimer = window.setTimeout(() => {
    ringOpenTimer = undefined;
    openRing();
  }, 180);
}

function wireRing(): void {
  ringButtons.forEach((button, index) => {
    // 依次点亮的顺序：DOM 顺序 = 自顶向下。
    button.style.setProperty("--i", String(index));
    button.addEventListener("pointerenter", () => showTip(button));
    button.addEventListener("pointerleave", hideTip);
    button.addEventListener("focus", () => showTip(button));
    button.addEventListener("blur", hideTip);
    button.addEventListener("pointerdown", (event) => event.stopPropagation());
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const action = button.dataset.action;
      closeRing();
      if (action === "panel") bridge.openPanel("panel");
      else if (action === "library") bridge.openPanel("library");
      else if (action === "scenes") bridge.openPanel("scenes");
      else if (action === "hide") bridge.hidePet();
    });
  });
}

function wireInteractions(): void {
  /** 按下但还没确定是“点”还是“拖”：先记起点，移动超过 4px 才算拖。 */
  let pending: { x: number; y: number } | undefined;
  let dragging = false;

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const v = current();
    if (!v.src || !pointIn(e.clientX, e.clientY, v.getBoundingClientRect())) return;
    interacting = true;
    closeRing();
    pending = { x: e.clientX, y: e.clientY };
    dragging = false;
    stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener("pointermove", (e) => {
    if (!pending) return;

    if (!dragging) {
      // 4px 阈值：小于它的抖动是“点了一下”，不应该把宠物挪走
      if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) < DRAG_THRESHOLD) return;
      dragging = true;
      userHoldUntil = Date.now() + USER_HOLD_MS;
      bridge.beginWindowMove({ x: pending.x, y: pending.y });
    }

    e.preventDefault();
    bridge.moveWindow();
  });

  const end = (e: PointerEvent): void => {
    if (!pending) return;
    if (dragging) {
      userHoldUntil = Date.now() + USER_HOLD_MS;
      bridge.endWindowMove();
      if (pendingAction) schedulePending();
    }
    dragging = false;
    pending = undefined;
    interacting = false;
    if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
  };

  stage.addEventListener("pointerup", end);
  stage.addEventListener("pointercancel", end);

  stage.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    bridge.openMenu();
  });

  // 视频元数据到达后才能量到正确尺寸（第一帧已渲染但 videoWidth 可能还是 0）
  for (const v of videos) {
    v.addEventListener("loadedmetadata", () => {
      if (v.classList.contains("visible")) reportGeometry(v);
    });
    v.addEventListener("error", () => {
      // 单个动作坏掉不应该让整只宠物消失，静默保底
      console.warn("video error", v.src);
    });
  }

  window.addEventListener("resize", () => {
    const v = current();
    if (v.src) {
      hideTip();
      if (ringOpen) layoutRing(v);
      reportGeometry(v);
    }
  });
}

void boot().then(() => {
  // 主进程用它判断"更新后的页面真的跑起来了"；脚本抛错时这个标记不会出现，靠它触发回滚。
  (window as unknown as { __PET_BOOTED__: boolean }).__PET_BOOTED__ = true;
});
