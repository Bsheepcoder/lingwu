/**
 * 位置感知的纯函数层。
 *
 * 只回答"它在哪、贴不贴边、这块屏还剩多少可见"，不碰 Electron、不做 I/O。
 * 采集在主进程，派生在这里，于是负坐标、DPI 缩放、副屏这类边界都能用
 * 普通单测覆盖，不必起窗口。
 *
 * 坐标口径：全部是 DIP（Electron `getBounds()` 的口径），原点为虚拟桌面左上角，
 * 允许负值。调用方不要把 CSS 像素或物理像素混进来。
 */

export interface PerceptionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 角色本体距工作区边多少 DIP 以内算"贴边"。阈值写死，不做设置项。 */
export const EDGE_SNAP_DIP = 12;

/** 离开多久（毫秒）算"用户刚回来"。P2 的锁屏/空闲信号用它。 */
export const LEAVING_IDLE_MS = 5 * 60_000;

export type HorizontalEdge = "left" | "right";
export type VerticalEdge = "top" | "bottom";
export type Corner = "tl" | "tr" | "bl" | "br";

export interface Placement {
  /** 角色中心在所在屏工作区里的位置，0–1。窗口完全在屏外时会夹到边界。 */
  normalized: { x: number; y: number };
  /** 距工作区四边的 DIP；负值表示已经越过工作区（透明留白允许出屏）。 */
  margins: { left: number; right: number; top: number; bottom: number };
  /** 每根轴最多一条边：取距离更近的那侧。 */
  edges: { horizontal: HorizontalEdge | undefined; vertical: VerticalEdge | undefined };
  corner: Corner | undefined;
  /** 窗口落在屏内的面积比例，0–1。 */
  visibleRatio: number;
}

export interface PlacementInput {
  /** 窗口矩形（绝对坐标）。 */
  bounds: PerceptionRect;
  /** 角色本体相对窗口的矩形（`reportVideoHitbox` 的口径）；没有视频时为 undefined。 */
  body: PerceptionRect | undefined;
  /** 所在屏的工作区（绝对坐标，已排除任务栏/Dock）。 */
  workArea: PerceptionRect;
  /** 所在屏的完整 bounds（绝对坐标，含任务栏区域）。 */
  displayBounds: PerceptionRect;
  dragging: boolean;
}

/**
 * 把本体矩形换算成屏幕绝对坐标。
 *
 * 贴边必须用本体而不是窗口：窗口四边各有 52px 透明留白，用窗口算的话
 * "贴边"在屏幕中央也会成立，环境提示就永远在触发。
 */
function bodyInScreen(
  bounds: PerceptionRect,
  body: PerceptionRect | undefined,
): PerceptionRect {
  if (!body) return bounds;
  return {
    x: bounds.x + body.x,
    y: bounds.y + body.y,
    width: body.width,
    height: body.height,
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function overlap(
  a: { start: number; end: number },
  b: { start: number; end: number },
): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

/** 窗口被屏幕裁掉多少：交集面积 / 窗口面积。窗口面积为 0 时返回 1。 */
export function visibleRatio(bounds: PerceptionRect, displayBounds: PerceptionRect): number {
  const area = bounds.width * bounds.height;
  if (area <= 0) return 1;
  const w = overlap(
    { start: bounds.x, end: bounds.x + bounds.width },
    { start: displayBounds.x, end: displayBounds.x + displayBounds.width },
  );
  const h = overlap(
    { start: bounds.y, end: bounds.y + bounds.height },
    { start: displayBounds.y, end: displayBounds.y + displayBounds.height },
  );
  return clamp01((w * h) / area);
}

export function derivePlacement(input: PlacementInput): Placement {
  const body = bodyInScreen(input.bounds, input.body);
  const area = input.workArea;

  const margins = {
    left: body.x - area.x,
    top: body.y - area.y,
    right: area.x + area.width - (body.x + body.width),
    bottom: area.y + area.height - (body.y + body.height),
  };

  const horizontal: HorizontalEdge | undefined =
    margins.left <= EDGE_SNAP_DIP || margins.right <= EDGE_SNAP_DIP
      ? margins.left <= margins.right
        ? "left"
        : "right"
      : undefined;
  const vertical: VerticalEdge | undefined =
    margins.top <= EDGE_SNAP_DIP || margins.bottom <= EDGE_SNAP_DIP
      ? margins.top <= margins.bottom
        ? "top"
        : "bottom"
      : undefined;

  const corner: Corner | undefined =
    horizontal === "left" && vertical === "top"
      ? "tl"
      : horizontal === "left" && vertical === "bottom"
        ? "bl"
        : horizontal === "right" && vertical === "top"
          ? "tr"
          : horizontal === "right" && vertical === "bottom"
            ? "br"
            : undefined;

  const normalized = {
    x: clamp01((body.x + body.width / 2 - area.x) / (area.width || 1)),
    y: clamp01((body.y + body.height / 2 - area.y) / (area.height || 1)),
  };

  return {
    normalized,
    margins,
    edges: { horizontal, vertical },
    corner,
    visibleRatio: visibleRatio(input.bounds, input.displayBounds),
  };
}

export type AmbientCue =
  | { kind: "edge"; side: HorizontalEdge | VerticalEdge; depth: number }
  | { kind: "corner"; corner: Corner }
  | { kind: "display-changed"; fromId: number; toId: number }
  | { kind: "returned"; awayMs: number }
  | { kind: "idle"; seconds: number };

export interface PlacementPoint {
  placement: Placement;
  displayId: number;
}

function depthOf(placement: Placement, side: HorizontalEdge | VerticalEdge): number {
  const { margins } = placement;
  if (side === "left") return margins.left;
  if (side === "right") return margins.right;
  if (side === "top") return margins.top;
  return margins.bottom;
}

/**
 * 只在"状态真的变了"时产出提示。
 *
 * `prev` 为 undefined 表示首次采样：此时不产任何 cue——启动不该让角色
 * 因为它恰好落在角落就先演一段。
 */
export function deriveCues(
  prev: PlacementPoint | undefined,
  next: PlacementPoint,
): AmbientCue[] {
  if (!prev) return [];
  const out: AmbientCue[] = [];

  if (prev.displayId !== next.displayId) {
    out.push({ kind: "display-changed", fromId: prev.displayId, toId: next.displayId });
  }

  const before = prev.placement;
  const after = next.placement;

  // 角落优先：从"单边"变成"角落"时只发 corner，避免一次移动连发两条。
  if (after.corner && after.corner !== before.corner) {
    out.push({ kind: "corner", corner: after.corner });
    return out;
  }

  const horizontalChanged = after.edges.horizontal !== before.edges.horizontal;
  const verticalChanged = after.edges.vertical !== before.edges.vertical;
  if (horizontalChanged && after.edges.horizontal) {
    out.push({
      kind: "edge",
      side: after.edges.horizontal,
      depth: depthOf(after, after.edges.horizontal),
    });
  }
  if (verticalChanged && after.edges.vertical) {
    out.push({
      kind: "edge",
      side: after.edges.vertical,
      depth: depthOf(after, after.edges.vertical),
    });
  }
  return out;
}
