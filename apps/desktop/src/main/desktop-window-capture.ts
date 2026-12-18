/**
 * Electron `desktopCapturer` 的适配层。
 *
 * 只做两件事：把窗口列表交给 `WindowCatalog`，把指定 target 的窗口缩略图
 * 变成一次内存中的观察结果。没有整屏回退、没有窗口枚举后再换目标、没有重试。
 *
 * `desktopCapturer` 由调用方注入，本文件不 import electron，因此列表归一化、
 * 目标选择与空画面错误都能用假实现单测。
 */

import type { WindowSource, WindowSourceLister } from "./window-sources";
import { SCREEN_TARGET_PRIMARY, WindowCatalog, isScreenTarget } from "./window-sources";
import type {
  WindowObservation,
  WindowObservationProvider,
} from "./window-observer";

export interface CapturedThumbnail {
  toPNG(): Uint8Array;
  isEmpty?(): boolean;
}

export interface CapturedSource {
  id: string;
  display_id?: string;
  name: string;
  thumbnail: CapturedThumbnail;
}

export interface DesktopCapturerLike {
  getSources(options: {
    types: ("window" | "screen")[];
    thumbnailSize: { width: number; height: number };
    fetchWindowIcons?: boolean;
  }): Promise<readonly CapturedSource[]>;
}

export type DesktopCaptureErrorCode = "permission" | "empty" | "target_missing" | "platform";

export class DesktopCaptureError extends Error {
  constructor(
    readonly code: DesktopCaptureErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DesktopCaptureError";
  }
}

const LIST_THUMBNAIL = { width: 0, height: 0 };
const OBSERVE_THUMBNAIL = { width: 1280, height: 800 };
const OBSERVATION_TTL_MS = 60_000;

export interface DesktopWindowOptions {
  now?: () => number;
  primaryDisplayId?: () => string;
  /** 列表缓存；有效性判断会强制刷新，不吃这个缓存。 */
  cacheTtlMs?: number;
}

/** 只请求 `window`，永远不请求 `screen`。 */
function listSources(capturer: DesktopCapturerLike): WindowSourceLister {
  return {
    async list() {
      let sources: readonly CapturedSource[];
      try {
        sources = await capturer.getSources({
          types: ["window"],
          thumbnailSize: LIST_THUMBNAIL,
          fetchWindowIcons: false,
        });
      } catch (error) {
        throw classifyCaptureError(error);
      }
      return sources.map((source) => ({ id: source.id, name: source.name }));
    },
  };
}

export function createDesktopWindowCatalog(
  capturer: DesktopCapturerLike,
  options: DesktopWindowOptions = {},
): WindowCatalog {
  return new WindowCatalog({
    lister: listSources(capturer),
    ...(options.now ? { now: options.now } : {}),
    ...(options.cacheTtlMs !== undefined ? { ttlMs: options.cacheTtlMs } : {}),
  });
}

/**
 * 观察实现。
 *
 * 普通窗口只请求 `window`；只有授权 target 明确是整屏时才会请求 `screen`。
 * 这是"用户授权了整屏"与"自己偷偷截全屏"的分界线，别让别的分支绕过它。
 */
export function createDesktopWindowProvider(
  capturer: DesktopCapturerLike,
  options: DesktopWindowOptions = {},
): WindowObservationProvider {
  const now = options.now ?? (() => Date.now());
  return {
    async observe(target: string): Promise<WindowObservation> {
      const screen = isScreenTarget(target);
      let sources: readonly CapturedSource[];
      try {
        const primaryId = target === SCREEN_TARGET_PRIMARY ? options.primaryDisplayId?.() : undefined;
        if (target === SCREEN_TARGET_PRIMARY && (!primaryId?.trim() || primaryId === "-1")) {
          throw new DesktopCaptureError("target_missing", "无法获取主屏标识，请确认显示器连接");
        }
        sources = await capturer.getSources({
          types: screen ? ["screen"] : ["window"],
          thumbnailSize: OBSERVE_THUMBNAIL,
          fetchWindowIcons: false,
        });
        if (primaryId && options.primaryDisplayId?.() !== primaryId) {
          throw new DesktopCaptureError("target_missing", "捕获期间主屏已变化，已丢弃画面");
        }
        if (screen) return observeScreen(target, sources, now, primaryId);
      } catch (error) {
        throw classifyCaptureError(error);
      }
      const source = sources.find((item) => item.id === target);
      if (!source) {
        throw new DesktopCaptureError("target_missing", "目标窗口已关闭或不在可观察列表");
      }
      if (source.thumbnail.isEmpty?.()) {
        throw new DesktopCaptureError("empty", "窗口画面为空，请确认已授予屏幕录制权限");
      }
      const png = source.thumbnail.toPNG();
      if (!png || png.length === 0) {
        throw new DesktopCaptureError("empty", "窗口画面为空，请确认已授予屏幕录制权限");
      }
      const at = now();
      return {
        target,
        summary: "已捕获窗口画面",
        observedAt: at,
        expiresAt: at + OBSERVATION_TTL_MS,
        image: png,
      };
    },
  };
}

function observeScreen(
  target: string,
  sources: readonly CapturedSource[],
  now: () => number,
  primaryId: string | undefined,
): WindowObservation {
  let source = sources[0];
  if (!source) {
    throw new DesktopCaptureError("empty", "没有可捕获的屏幕，请确认已授予屏幕录制权限");
  }
  if (target === SCREEN_TARGET_PRIMARY) {
    const matches = sources.filter((item) => item.display_id === primaryId);
    if (matches.length !== 1) {
      throw new DesktopCaptureError("target_missing", "无法唯一匹配主屏，请确认显示器连接");
    }
    source = matches[0]!;
  }
  if (source.thumbnail.isEmpty?.()) {
    throw new DesktopCaptureError("empty", "屏幕画面为空，请确认已授予屏幕录制权限");
  }
  const png = source.thumbnail.toPNG();
  if (!png || png.length === 0) {
    throw new DesktopCaptureError("empty", "屏幕画面为空，请确认已授予屏幕录制权限");
  }
  const at = now();
  return {
    target,
    summary: "已捕获整屏画面",
    observedAt: at,
    expiresAt: at + OBSERVATION_TTL_MS,
    image: png,
  };
}

function classifyCaptureError(error: unknown): DesktopCaptureError {
  if (error instanceof DesktopCaptureError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/permission|denied|not authorized|not allowed|unauthori[sz]ed|权限|拒绝|屏幕录制/i.test(message)) {
    return new DesktopCaptureError("permission", `系统屏幕录制权限未生效：${message}`);
  }
  return new DesktopCaptureError("platform", `窗口捕获接口失败：${message}`);
}
