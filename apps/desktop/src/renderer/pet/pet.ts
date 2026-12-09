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

import type { ActionView, CharacterView, PetCommand, PetBridge, Rect } from "../../shared/ipc";

const bridge: PetBridge = window.pet;

const stage = document.getElementById("stage") as HTMLDivElement;
const hint = document.getElementById("hint") as HTMLDivElement;
const videos: [HTMLVideoElement, HTMLVideoElement] = [
  document.getElementById("a") as HTMLVideoElement,
  document.getElementById("b") as HTMLVideoElement,
];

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
const USER_HOLD_MS = 1000;
/** 超过这个位移才算拖。小于它的抖动是“点了一下”。 */
const DRAG_THRESHOLD = 4;

const current = (): HTMLVideoElement => videos[active]!;
const spare = (): HTMLVideoElement => videos[1 - active]!;

async function boot(): Promise<void> {
  // 先装监听再拉首次数据：角色可能在页面加载后才导入，那时靠 push 到达
  bridge.onCommand((cmd) => handle(cmd));
  wireInteractions();

  const character = await bridge.getCharacter();
  if (character) adoptCharacter(character);
}

/** 接管一个角色：清空在播内容，重新从 idle 开始。 */
function adoptCharacter(character: CharacterView): void {
  actions = character.actions;
  pendingAction = undefined;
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
    if (v.src) reportGeometry(v);
    return;
  }
  if (cmd.type === "set-playback") {
    if (cmd.playing) void current().play().catch(() => {});
    else current().pause();
    return;
  }
  if (cmd.type === "set-debug-frame") {
    document.body.style.outline = cmd.enabled ? "1px solid #0f0" : "";
  }
}

/**
 * 交叉淡化：新源先静默预载到 spare，`playing` 后再同时改透明度。
 * 直接换 `src` 会先黑一帧——这就是"不能有黑帧"那条验收的落点。
 */
function crossfadeTo(action: ActionView): void {
  if (action.id === currentActionId) return;
  if (Date.now() < userHoldUntil) {
    // 拖动/点击期间不切镜头，但要把最新动作记下来；松手后补播。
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
  const wait = Math.max(0, userHoldUntil - Date.now()) + 20;
  pendingTimer = window.setTimeout(() => {
    pendingTimer = undefined;
    if (Date.now() < userHoldUntil) {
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
  bridge.reportContentSize(size);
  bridge.reportVideoHitbox(computeHitbox(v, size));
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

function wireInteractions(): void {
  /** 按下但还没确定是“点”还是“拖”：先记起点，移动超过 4px 才算拖。 */
  let pending: { x: number; y: number } | undefined;
  let dragging = false;

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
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
    if (v.src) reportGeometry(v);
  });
}

void boot().then(() => {
  // 主进程用它判断"更新后的页面真的跑起来了"；脚本抛错时这个标记不会出现，靠它触发回滚。
  (window as unknown as { __PET_BOOTED__: boolean }).__PET_BOOTED__ = true;
});
