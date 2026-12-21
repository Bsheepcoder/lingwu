/**
 * 桌宠页。
 *
 * 只做三件事：
 *  1. 收到"播这个组"就换源，用两个 <video> 交叉淡化（120ms）；
 *  2. 把画面实际尺寸、命中框与对话框展开后的内容尺寸报给主进程；
 *  3. 处理拖动、右键与桌面对话框。
 *
 * 不持有状态、不做状态裁决——那是主进程的事。
 */

import { applyAppearanceVariables, resolveAppearance } from "../../shared/appearance";
import { isAgentIconDataUrl } from "../../shared/agent-icons";
import type {
  ActionView,
  CharacterView,
  ChatMessageView,
  ChatVisionBlockCode,
  PetBubble,
  PetChatView,
  PetCommand,
  PetBridge,
  PlacementCommand,
  Rect,
  ThemePref,
} from "../../shared/ipc";
import { DEFAULT_TYPING, typingSchedule } from "../../shared/typing";
import { attachPetFeed } from "./feed";

const bridge: PetBridge = window.pet;

const stage = document.getElementById("stage") as HTMLDivElement;
const petBody = document.getElementById("pet-body") as HTMLDivElement;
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
const bubbleIcon = document.getElementById("pet-bubble-icon") as HTMLImageElement;
const bubbleSource = document.getElementById("pet-bubble-source") as HTMLSpanElement;
const bubbleTitleText = document.getElementById("pet-bubble-title-text") as HTMLSpanElement;
const bubbleDetail = document.getElementById("pet-bubble-detail") as HTMLDivElement;
const composerEl = document.getElementById("pet-composer") as HTMLElement;
const composerName = document.getElementById("composer-name") as HTMLSpanElement;
const composerNote = document.getElementById("composer-note") as HTMLSpanElement;
const composerClose = document.getElementById("composer-close") as HTMLButtonElement;
const composerLog = document.getElementById("composer-log") as HTMLDivElement;
const composerStatus = document.getElementById("composer-status") as HTMLDivElement;
const composerVision = document.getElementById("composer-vision") as HTMLDivElement;
const composerVisionToggle = document.getElementById("composer-vision-toggle") as HTMLButtonElement;
const composerVisionState = document.getElementById("composer-vision-state") as HTMLSpanElement;
const composerMemory = document.getElementById("composer-memory") as HTMLDivElement;
const composerMemoryToggle = document.getElementById("composer-memory-toggle") as HTMLButtonElement;
const composerMemoryState = document.getElementById("composer-memory-state") as HTMLSpanElement;
const composerForm = document.getElementById("composer-form") as HTMLFormElement;
const composerInput = document.getElementById("composer-input") as HTMLTextAreaElement;
const composerSend = document.getElementById("composer-send") as HTMLButtonElement;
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
/** 对话框的目标内容宽度（不含外侧留白），窄角色也会把窗口撑到可打字。 */
const COMPOSER_WIDTH = 330;
const COMPOSER_GUTTER = 8;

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
/** 角色本体（含悬停留白）的高度，主进程据此定位对话框。 */
let bodyHeight = 0;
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
const petFeed = attachPetFeed({
  stage,
  body: petBody,
  feedback: document.querySelector<HTMLElement>("#pet-feed-feedback")!,
  pasteButton: document.querySelector<HTMLButtonElement>('[data-action="feed-paste"]')!,
  bridge,
  onEnter: closeRing,
  hitBody: (event) => {
    if (interacting || (event.target instanceof Element && event.target.closest(".ring-btn"))) return false;
    const video = current();
    if (!video.src || !video.classList.contains("visible")) return false;
    const hitbox = computeHitbox(video, computeDisplaySize(video));
    return event.clientX >= hitbox.x && event.clientX <= hitbox.x + hitbox.width &&
      event.clientY >= hitbox.y && event.clientY <= hitbox.y + hitbox.height;
  },
});

async function boot(): Promise<void> {
  // 先装监听再拉首次数据：角色可能在页面加载后才导入，那时靠 push 到达
  bridge.onCommand((cmd) => handle(cmd));
  wireRing();
  wireInteractions();
  wireComposer();
  applyTheme();

  const [character] = await Promise.all([bridge.getCharacter(), petFeed.loadRole()]);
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
  if (cmd.type === "set-feed-role") {
    petFeed.setRole(cmd.stamp);
    if (!cmd.stamp || composerStamp?.roleId !== cmd.stamp.roleId ||
        composerStamp.activationEpoch !== cmd.stamp.activationEpoch ||
        composerStamp.profileRevision !== cmd.stamp.profileRevision ||
        composerStamp.runtimeNonce !== cmd.stamp.runtimeNonce) {
      closeComposer();
    }
    return;
  }
  if (cmd.type === "feed-feedback") {
    petFeed.showResult(cmd.feedback, cmd.stamp);
    return;
  }
  if (cmd.type === "set-character") {
    if (cmd.character) adoptCharacter(cmd.character);
    return;
  }
  if (cmd.type === "set-appearance") {
    const resolved = resolveAppearance(cmd.appearance, !lightQuery.matches);
    applyAppearanceVariables(document.documentElement, resolved);
    document.documentElement.classList.toggle("light", resolved.mode === "light");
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
  if (cmd.type === "set-composer") {
    if (cmd.open) void openComposer();
    else closeComposer();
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
      petFeed.reset();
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
    bubbleIcon.removeAttribute("src");
    return;
  }
  const source = bubble.source?.trim() || "";
  bubbleTitleText.textContent = bubble.title;
  bubbleSource.textContent = source;
  bubbleSource.hidden = !source;
  if (isAgentIconDataUrl(bubble.icon)) {
    bubbleIcon.src = bubble.icon;
    bubbleIcon.alt = source ? `${source} 标识` : "Agent 标识";
    bubbleIcon.hidden = false;
  } else {
    bubbleIcon.removeAttribute("src");
    bubbleIcon.alt = "";
    bubbleIcon.hidden = true;
  }
  bubbleEl.dataset.agent = String(Boolean(source || bubble.icon));
  bubbleTitle.title = source ? `${source} · ${bubble.title}` : bubble.title;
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

    // 淡出结束后彻底释放旧源：只 pause 会保留解码器与缓冲，长跑反复切场景会越积越多。
    window.setTimeout(() => {
      if (from === current()) return;
      from.pause();
      from.removeAttribute("src");
      from.load();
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

/** 把角色本体与命中框报给主进程。 */
function reportGeometry(v: HTMLVideoElement): void {
  const size = computeDisplaySize(v);
  bodyHeight = size.height + RING_PAD * 2;
  petBody.style.height = `${bodyHeight}px`;
  // 视频元素严格等于内容尺寸：窗口为对话框加宽时角色不会被放大。
  petBody.style.setProperty("--body-w", `${size.width}px`);
  petBody.style.setProperty("--body-h", `${size.height}px`);
  bridge.reportVideoHitbox(hitboxWithRing(v, size));
  applyWindowSize(size);
}

/**
 * 计算并上报窗口内容尺寸。
 *
 * 没有对话框时就是角色本体；对话框展开时把窗口撑到可打字的宽度、并在
 * 高度上加上对话框，仍用 `bottom` 锚点让角色在屏幕上原地不动。
 *
 * `anchorOverride` 只给"收起对话框的那一帧"用：窗口从对话框高度缩回角色
 * 高度时也必须锚底，否则角色会整体往下跳一截。之后仍回到居中锚定。
 */
function applyWindowSize(
  size: { width: number; height: number },
  anchorOverride?: "center" | "bottom",
): void {
  const composerHeight = composerOpen ? composerEl.offsetHeight : 0;
  const bodyWidth = size.width + RING_PAD * 2;
  // 只补到能放下对话框的宽度：多出来的透明区会挡住桌面上其它窗口的点击。
  const width = composerOpen ? Math.max(bodyWidth, COMPOSER_WIDTH + COMPOSER_GUTTER * 2) : bodyWidth;
  const height = bodyHeight + composerHeight;
  const anchor = anchorOverride ?? (composerOpen ? "bottom" : "center");
  composerEl.style.bottom = `${bodyHeight}px`;
  bridge.reportContentSize({ width, height }, anchor);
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
  const root = document.body;
  root.dataset.edgeHorizontal = placement.edges.horizontal ?? "";
  root.dataset.edgeVertical = placement.edges.vertical ?? "";
  root.dataset.corner = placement.corner ?? "";
  root.dataset.clipped = placement.visibleRatio < 0.6 ? "1" : "0";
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
  // pet-body 贴在窗口底部，按钮坐标相对窗口；用 pet-body 的顶边换算。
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
  if (ringOpen || interacting || composerOpen || petFeed.receiving() || Date.now() < userHoldUntil) return;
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
  // 120ms 的悬停意图：比原来更快出菜单，又不至于鼠标路过就闪一圈按钮。
  ringOpenTimer = window.setTimeout(() => {
    ringOpenTimer = undefined;
    openRing();
  }, 120);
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
      if (action === "chat") void openComposer();
      else if (action === "feed-paste") petFeed.paste();
      else if (action === "panel") bridge.openPanel("panel");
      else if (action === "library") bridge.openPanel("library");
      else if (action === "scenes") bridge.openPanel("scenes");
      else if (action === "hide") bridge.hidePet();
    });
  });
}

// ── 桌面对话框 ────────────────────────────────────────────

/** 渲染层是"确已展开"的真相；主进程据回执切焦点与穿透。 */
let composerOpen = false;
let composerBusy = false;
/** 对话框展开后的延迟聚焦定时器；收起时要取消，否则会把焦点拉回隐藏输入框。 */
let composerFocusTimer: number | undefined;
/** 逐字输出的取消句柄：收起或新消息要立刻停掉上一条。 */
let typingCancel: (() => void) | undefined;
/** 已落定的会话消息；逐字更新只改最后一条的文本。 */
let chatMessages: ChatMessageView[] = [];
let chatContextKey = "";
let composerVisionReady = false;
let composerVisionAuthorized = false;
let composerVisionAvailable = false;
let composerVisionTarget = "";
let composerVisionBlockedCode: ChatVisionBlockCode | undefined;
let composerVisionBlockedMessage = "";
let composerIncludeScreen = false;
let composerMemoryAvailable = false;
let composerAllowMemory = false;
let composerMemoryTarget: string | undefined;
let composerStamp: PetChatView["roleStamp"];
let composerAuthorization: string | undefined;
let composerRevision = 0;

function syncComposerVision(): void {
  const available = composerVisionAvailable;
  if (!available) composerIncludeScreen = false;
  composerVisionToggle.disabled = !available || composerBusy || composerInput.disabled;
  composerVisionToggle.setAttribute("aria-pressed", String(composerIncludeScreen));
  composerVision.dataset.on = String(composerIncludeScreen);
  composerVision.dataset.ready = String(available);
  composerVisionState.textContent =
    composerVisionBlockedCode === "permission_disabled"
      ? "权限设置：屏幕观察已关闭"
      : composerVisionBlockedCode === "screen_permission"
        ? "系统权限：屏幕录制未开启"
        : !composerVisionReady
          ? "模型设置：先完成看图测试"
          : !composerVisionAuthorized
            ? "权限设置：屏幕观察尚未就绪"
            : composerVisionBlockedMessage
              ? composerVisionBlockedMessage
              : composerVisionTarget
                ? `发送时查看 · ${composerVisionTarget}`
                : "发送时查看当前页面";
}

function syncComposerMemory(): void {
  if (!composerMemoryAvailable) composerAllowMemory = false;
  composerMemoryToggle.disabled = !composerMemoryAvailable || composerBusy || composerInput.disabled;
  composerMemoryToggle.setAttribute("aria-pressed", String(composerAllowMemory));
  composerMemory.dataset.on = String(composerAllowMemory);
  composerMemory.dataset.ready = String(composerMemoryAvailable);
  composerMemoryState.textContent = composerMemoryAvailable ? "发送后关闭" : "暂无可引用的收藏";
}

async function openComposer(): Promise<void> {
  if (composerOpen) return;
  const revision = ++composerRevision;
  composerOpen = true;
  chatMessages = [];
  renderComposerMessages();
  composerInput.disabled = true;
  composerSend.disabled = true;
  composerMemoryAvailable = false;
  composerAllowMemory = false;
  syncComposerVision();
  syncComposerMemory();
  composerNote.textContent = "正在读取…";
  closeRing();
  showBubble(undefined);
  composerEl.dataset.open = "1";
  composerEl.setAttribute("aria-hidden", "false");
  document.body.classList.add("composer-open");
  applyWindowSize(computeDisplaySize(current()));
  bridge.setComposerOpen(true);
  try {
    const view = await bridge.getChat();
    if (revision !== composerRevision) return;
    applyChat(view);
  } catch {
    if (revision !== composerRevision) return;
    composerNote.textContent = "没能读到会话，稍后再试";
  }
  // 等展开动画起头再聚焦，避免焦点环闪在未定位的输入框上。
  if (composerFocusTimer !== undefined) window.clearTimeout(composerFocusTimer);
  composerFocusTimer = window.setTimeout(() => {
    composerFocusTimer = undefined;
    if (composerOpen) composerInput.focus();
  }, 120);
}

function closeComposer(): void {
  if (!composerOpen) return;
  composerRevision += 1;
  composerOpen = false;
  if (composerFocusTimer !== undefined) {
    window.clearTimeout(composerFocusTimer);
    composerFocusTimer = undefined;
  }
  cancelTyping();
  composerMemoryAvailable = false;
  composerAllowMemory = false;
  setComposerBusy(false);
  chatMessages = [];
  renderComposerMessages();
  composerEl.dataset.open = "0";
  composerEl.setAttribute("aria-hidden", "true");
  document.body.classList.remove("composer-open");
  bridge.setComposerOpen(false);
  // 收起这一帧也锚底：窗口从对话框高度缩回角色高度时角色不该往下跳。
  applyWindowSize(computeDisplaySize(current()), "bottom");
}

function wireComposer(): void {
  composerClose.addEventListener("click", () => closeComposer());
  composerVisionToggle.addEventListener("click", () => {
    if (composerVisionToggle.disabled) return;
    composerIncludeScreen = !composerIncludeScreen;
    syncComposerVision();
  });
  composerMemoryToggle.addEventListener("click", () => {
    if (composerMemoryToggle.disabled) return;
    composerAllowMemory = !composerAllowMemory;
    syncComposerMemory();
  });

  composerForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void sendComposerMessage();
  });

  composerInput.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeComposer();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendComposerMessage();
    }
  });

  // 输入框随内容长高：最多到 CSS 的 max-height，之后内滚。
  composerInput.addEventListener("input", () => {
    composerInput.style.height = "auto";
    composerInput.style.height = `${Math.min(composerInput.scrollHeight, 96)}px`;
  });

  // 点到对话框以外的空白（透明留白）就收起，符合"随手关掉"的直觉。
  stage.addEventListener("pointerdown", (event) => {
    if (!composerOpen) return;
    if (composerEl.contains(event.target as Node)) return;
    const v = current();
    if (v.src && pointIn(event.clientX, event.clientY, v.getBoundingClientRect())) return;
    closeComposer();
  });

  // 消息变多/输入框长高都会改变对话框高度，窗口要跟着长，否则内容被裁。
  const observer = new ResizeObserver(() => {
    if (composerOpen) applyWindowSize(computeDisplaySize(current()));
  });
  observer.observe(composerEl);
}

function setComposerBusy(next: boolean): void {
  composerBusy = next;
  composerSend.disabled = next || composerInput.disabled;
  composerStatus.dataset.state = next ? "typing" : "idle";
  composerStatus.setAttribute("aria-hidden", next ? "false" : "true");
  syncComposerVision();
  syncComposerMemory();
}

/** 用已落定的消息整体重画。 */
function renderComposerMessages(): void {
  composerLog.replaceChildren();
  if (chatMessages.length === 0) {
    const empty = document.createElement("div");
    empty.className = "composer-empty";
    const title = document.createElement("p");
    title.className = "composer-empty-title";
    title.textContent = "它醒着呢";
    const note = document.createElement("p");
    note.className = "composer-empty-note";
    note.textContent = "说一句「在吗」，看看它怎么回你。";
    empty.append(title, note);
    composerLog.append(empty);
    return;
  }
  for (const message of chatMessages) {
    const row = document.createElement("div");
    row.className = "composer-msg";
    row.dataset.role = message.role;
    const text = document.createElement("p");
    text.className = "composer-msg-bubble";
    text.textContent = message.text;
    row.append(text);
    if (message.role === "assistant" && message.memorySources?.length) {
      const titles = message.memorySources
        .map((source) => source.title.trim())
        .filter(Boolean)
        .slice(0, 3);
      if (titles.length > 0) {
        const provenance = document.createElement("p");
        provenance.className = "composer-msg-sources";
        provenance.textContent = `引用收藏：${titles.join("、")}`;
        row.append(provenance);
      }
    }
    composerLog.append(row);
  }
  scrollComposerToEnd();
}

function scrollComposerToEnd(): void {
  composerLog.scrollTop = composerLog.scrollHeight;
}

/**
 * 刷新对话框会话。
 *
 * 条数一致时只同步文本，避免逐字阶段把整屏 DOM 换掉导致闪烁；条数变化
 * 才整体重画。
 */
function applyChat(view: PetChatView): void {
  composerMemoryTarget = view.memoryTarget;
  const key = JSON.stringify(view.roleStamp) ?? `${view.context?.characterName ?? ""}|${view.personaName ?? ""}`;
  composerStamp = view.roleStamp;
  composerAuthorization = view.vision?.authorizationId;
  if (key !== chatContextKey) {
    composerInput.value = "";
    composerIncludeScreen = false;
    composerAllowMemory = false;
    chatContextKey = key;
    chatMessages = [];
  }
  composerName.textContent = view.personaName || view.context?.characterName || "对话";
  composerNote.textContent = view.modelReady
    ? "在线 · 逐字回复"
    : "先在面板「设置 → 模型」通过文本检查";
  composerInput.disabled = !view.modelReady;
  composerSend.disabled = !view.modelReady || composerBusy;
  composerVisionReady = Boolean(view.vision?.visionReady);
  composerVisionAuthorized = Boolean(view.vision?.authorizationReady);
  composerVisionAvailable = Boolean(
    view.vision?.ready ?? (composerVisionReady && composerVisionAuthorized),
  );
  composerVisionTarget = view.vision?.targetNames[0] ?? "";
  composerVisionBlockedCode = view.vision?.blockedCode;
  composerVisionBlockedMessage = view.vision?.blockedMessage ?? "";
  composerMemoryAvailable = (view.memoryAvailableCount ?? 0) > 0;
  syncComposerVision();
  syncComposerMemory();

  chatMessages = view.messages;
  if (view.messages.length === 0) {
    renderComposerMessages();
    return;
  }
  // 条数一致时只同步文本，逐字阶段不会被整屏重建打断。
  const rows = composerLog.querySelectorAll<HTMLDivElement>(".composer-msg");
  if (rows.length === chatMessages.length && !composerLog.querySelector(".composer-msg-sources") &&
      !chatMessages.some((message) => message.memorySources?.length)) {
    chatMessages.forEach((message, index) => {
      const text = rows[index]?.querySelector<HTMLParagraphElement>(".composer-msg-bubble");
      if (text && text.textContent !== message.text) text.textContent = message.text;
    });
    scrollComposerToEnd();
    return;
  }
  renderComposerMessages();
}

function cancelTyping(): void {
  typingCancel?.();
  typingCancel = undefined;
}

/** 节奏表缓存：同一条回复只算一次，逐字每帧只做计数比较。 */
const scheduleCache = new Map<string, number[]>();

function scheduleOf(text: string): number[] {
  const cached = scheduleCache.get(text);
  if (cached) return cached;
  const schedule = typingSchedule(text, DEFAULT_TYPING);
  if (scheduleCache.size > 32) scheduleCache.clear();
  scheduleCache.set(text, schedule);
  return schedule;
}

/**
 * 逐字输出最后一条回复。
 *
 * 用 `requestAnimationFrame` 按真实时间推进：窗口失焦降频时也不会卡在半句。
 * 输出期间显示"打字中"，结束或被打断都会立刻落定全文。
 */
function typeOutLastMessage(): void {
  const last = chatMessages[chatMessages.length - 1];
  if (!last || last.role !== "assistant" || !last.text) return;
  const full = last.text;
  const schedule = scheduleOf(full);
  const chars = Array.from(full);

  renderComposerMessages();
  const row = composerLog.querySelector<HTMLDivElement>(".composer-msg:last-child");
  const text = row?.querySelector<HTMLParagraphElement>(".composer-msg-bubble");
  if (!text) return;

  cancelTyping();
  text.textContent = "";
  const started = performance.now();
  setComposerBusy(true);
  let raf = 0;
  let cursor = 0;

  const finish = (): void => {
    text.textContent = full;
    typingCancel = undefined;
    setComposerBusy(false);
    scrollComposerToEnd();
  };

  const step = (): void => {
    const elapsed = performance.now() - started;
    // 时间单调递增，游标单向前进；长回复也不会每帧从头扫一遍。
    while (cursor < schedule.length && (schedule[cursor] ?? Infinity) <= elapsed) cursor += 1;
    text.textContent = chars.slice(0, cursor).join("");
    scrollComposerToEnd();
    if (cursor >= chars.length) {
      finish();
      return;
    }
    raf = requestAnimationFrame(step);
  };

  typingCancel = () => {
    cancelAnimationFrame(raf);
    finish();
  };
  raf = requestAnimationFrame(step);
}

async function sendComposerMessage(): Promise<void> {
  if (!composerOpen || composerInput.disabled || composerBusy) return;
  const revision = composerRevision;
  const value = composerInput.value.trim();
  if (!value) return;
  const withScreen = composerIncludeScreen;
  const allowMemory = composerAllowMemory && composerMemoryAvailable;
  composerIncludeScreen = false;
  composerAllowMemory = false;
  composerInput.value = "";
  composerInput.style.height = "auto";
  cancelTyping();

  // 乐观上屏：用户那句立刻出现，输入框即时清空，符合聊天软件手感。
  chatMessages = [...chatMessages, { id: `local-${Date.now()}`, role: "user", text: value, at: Date.now() }];
  renderComposerMessages();
  setComposerBusy(true);

  try {
    const result = await bridge.sendChat({
      text: value,
      includeScreen: withScreen,
      ...(allowMemory ? { allowMemory: true, memoryTarget: composerMemoryTarget } : {}),
      ...(composerStamp ? { expectedRoleStamp: composerStamp } : {}),
      ...(withScreen && composerAuthorization ? { authorizationId: composerAuthorization } : {}),
    });
    if (revision !== composerRevision) return;
    if (result.chat) applyChat(result.chat);
    if (result.ok) {
      if (result.includedScreen) {
        composerNote.textContent = `本轮已查看「${result.screenTargetName ?? "当前页面"}」`;
      }
      typeOutLastMessage();
    } else {
      composerNote.textContent = result.message ?? "这次没有回复";
    }
  } catch (error) {
    if (revision !== composerRevision) return;
    composerNote.textContent = `发送失败：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    if (revision === composerRevision && !typingCancel) setComposerBusy(false);
  }
}

function wireInteractions(): void {
  /** 按下但还没确定是“点”还是“拖”：先记起点，移动超过 4px 才算拖。 */
  let pending: { x: number; y: number } | undefined;
  let dragging = false;

  petBody.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (composerOpen || petFeed.receiving()) return;
    const v = current();
    if (!v.src || !pointIn(e.clientX, e.clientY, v.getBoundingClientRect())) return;
    interacting = true;
    closeRing();
    pending = { x: e.clientX, y: e.clientY };
    dragging = false;
    petBody.setPointerCapture(e.pointerId);
  });

  petBody.addEventListener("pointermove", (e) => {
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
    const wasDragging = dragging;
    if (dragging) {
      userHoldUntil = Date.now() + USER_HOLD_MS;
      bridge.endWindowMove();
      if (pendingAction) schedulePending();
    }
    dragging = false;
    pending = undefined;
    interacting = false;
    if (petBody.hasPointerCapture(e.pointerId)) petBody.releasePointerCapture(e.pointerId);
    // 单击角色＝打开对话框；拖动不算点击。
    if (!wasDragging && !composerOpen) void openComposer();
  };

  petBody.addEventListener("pointerup", end);
  petBody.addEventListener("pointercancel", end);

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
