/**
 * 感知快照的共享契约。
 *
 * 主进程生产、面板与桌宠页消费；两侧只 import 类型与常量，不 import 任何
 * Electron API。坐标一律 DIP（`getBounds()` 口径），原点为虚拟桌面左上角。
 */

import type {
  AgentConfidence,
  AmbientCue,
  Corner,
  HorizontalEdge,
  VerticalEdge,
} from "@desktop-pet/core";
import type { Rect } from "./ipc";

export type { AmbientCue, Corner, HorizontalEdge, VerticalEdge };

/** schema 变化必须升版本；消费者据此决定是否降级。 */
export const PERCEPTION_SCHEMA = 1;

/** 超过这个时长没刷新，快照必须按"旧数据"处理。 */
export const PERCEPTION_STALE_MS = 2000;

export interface PetPresence {
  /** 窗口矩形（含透明留白）。 */
  bounds: Rect;
  /** 角色本体在窗口内的矩形；没有视频时为 undefined。 */
  body: Rect | undefined;
  /** 所在屏幕的 id（Electron display.id）。 */
  displayId: number;
  /** 本体中心在工作区里的归一化位置，0–1。 */
  normalized: { x: number; y: number };
  /** 距工作区四边；负值表示已越过工作区。 */
  margins: { left: number; right: number; top: number; bottom: number };
  edges: { horizontal: HorizontalEdge | undefined; vertical: VerticalEdge | undefined };
  corner: Corner | undefined;
  /** 窗口落在屏内的面积比例，0–1。 */
  visibleRatio: number;
  dragging: boolean;
  /** 工作区距屏幕四边的可用空白；悬停菜单据此决定朝哪边开。 */
  space: { left: number; right: number; top: number; bottom: number };
}

export interface DisplayFacts {
  id: number;
  bounds: Rect;
  workArea: Rect;
  scaleFactor: number;
  rotation: number;
  primary: boolean;
  label: string;
}

export interface SystemFacts {
  platform: "darwin" | "win32" | "linux";
  /** 系统空闲秒数；P1 还没有采集，固定 0。 */
  idleSeconds: number;
  onBattery: boolean | undefined;
  lastLockedAt?: number;
  lastResumedAt?: number;
  darkMode: boolean;
  locale: string;
  timezone: string;
}

/** 第一期恒为空数组；结构先定死，第二期接适配器时不必改协议。 */
export interface AgentFacts {
  id: string;
  pid?: number;
  session?: string;
  /** 只放 basename，不放完整路径。 */
  project?: string;
  state?: string;
  confidence: AgentConfidence;
  at: number;
}

export interface PerceptionSnapshot {
  schema: typeof PERCEPTION_SCHEMA;
  seq: number;
  at: number;
  stale: boolean;
  pet: PetPresence;
  displays: DisplayFacts[];
  system: SystemFacts;
  agents: AgentFacts[];
}

/** 主 → 桌宠页：只推桌宠页真正会用的那几项，不整包转发。 */
export interface PlacementCommand {
  edges: PetPresence["edges"];
  corner: PetPresence["corner"];
  visibleRatio: number;
  space: PetPresence["space"];
  displayWidth: number;
  displayHeight: number;
}

/** 虚拟桌面的整体包围盒：多屏缩略图按它等比缩放。 */
export function desktopBounds(displays: readonly DisplayFacts[]): Rect {
  if (displays.length === 0) return { x: 0, y: 0, width: 1, height: 1 };
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const d of displays) {
    left = Math.min(left, d.bounds.x);
    top = Math.min(top, d.bounds.y);
    right = Math.max(right, d.bounds.x + d.bounds.width);
    bottom = Math.max(bottom, d.bounds.y + d.bounds.height);
  }
  return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}
