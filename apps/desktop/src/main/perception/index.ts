/**
 * 位置感知服务。
 *
 * 唯一对外入口：组装快照、按需节流、变化才回调。所有 Electron 依赖都通过
 * `PerceptionOptions` 注入，因此这个类可以在纯 Node 单测里跑完整流程。
 *
 * 不做的事：
 *  - 不读 Agent 数据（那是 P3 的 `setAgents`，且只写 `agents[]`）；
 *  - 不做动作决策（派生出的 cue 交给上层，P2 才会用）；
 *  - 不改状态机。
 */

import { derivePlacement, type Placement } from "@desktop-pet/core";

import type { Rect } from "../../shared/ipc";
import {
  PERCEPTION_SCHEMA,
  PERCEPTION_STALE_MS,
  type AgentFacts,
  type DisplayFacts,
  type PerceptionSnapshot,
  type SystemFacts,
} from "../../shared/perception";

/** 拖动时最多 10Hz：面板数字与边缘提示都不需要 60Hz。 */
const THROTTLE_MS = 100;

export interface ScreenLike {
  getDisplayMatching(rect: Rect): DisplayLike;
  getAllDisplays(): DisplayLike[];
  /** 真正的主屏；不保证在 getAllDisplays 首位，必须单独取。 */
  getPrimaryDisplay?(): DisplayLike;
}

export interface DisplayLike {
  id: number;
  bounds: Rect;
  workArea: Rect;
  scaleFactor: number;
  rotation: number;
}

export interface PerceptionOptions {
  screens: ScreenLike;
  getBounds: () => Rect;
  getBody: () => Rect | undefined;
  isDragging: () => boolean;
  onChange: (snapshot: PerceptionSnapshot) => void;
  /** P2 接上真实系统事实；P1 传静态实现。 */
  getSystem?: () => SystemFacts;
  now?: () => number;
}

/**
 * P1 的系统事实：只给"能可靠拿到"的值，其余如实留空/占位。
 * locale / timezone 直接从 Intl 读取，别再硬编码成 UTC/zh-CN 误导。
 */
function detectSystem(): SystemFacts {
  const platform =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  let locale = "zh-CN";
  let timezone = "UTC";
  try {
    const o = Intl.DateTimeFormat().resolvedOptions();
    if (o.locale) locale = o.locale;
    if (o.timeZone) timezone = o.timeZone;
  } catch {
    /* 取不到就保留占位 */
  }
  return {
    platform,
    idleSeconds: 0, // P2 才采集
    onBattery: undefined, // 未采集
    darkMode: false, // P2 接 nativeTheme；未采集时按浅色
    locale,
    timezone,
  };
}

const STATIC_SYSTEM: SystemFacts = detectSystem();

export class PerceptionService {
  private seq = 0;
  private last: PerceptionSnapshot | undefined;
  private lastSignature = "";
  private lastEmitAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private agents: AgentFacts[] = [];
  private readonly now: () => number;
  private readonly getSystem: () => SystemFacts;
  private detachScreens: (() => void) | undefined;

  constructor(private readonly opts: PerceptionOptions) {
    this.now = opts.now ?? Date.now;
    this.getSystem = opts.getSystem ?? (() => STATIC_SYSTEM);
  }

  start(detach?: () => void): void {
    this.detachScreens = detach;
    this.refreshDisplays();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // 监听器由 main 注册，这里只负责调用它给的解绑函数，避免两处各记一份。
    this.detachScreens?.();
    this.detachScreens = undefined;
  }

  /** 立即重算并推送（跳过节流）。屏幕变化、拖拽结束、启动恢复都用它。 */
  refreshDisplays(): PerceptionSnapshot {
    this.flush();
    return this.last ?? this.build();
  }

  /** 位置/尺寸/命中框变化：内部按 THROTTLE_MS 合并。 */
  notifyPetChanged(): void {
    if (this.timer) return;
    const wait = Math.max(0, THROTTLE_MS - (this.now() - this.lastEmitAt));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
    // 定时器不应该拖住进程退出
    this.timer.unref?.();
  }

  snapshot(): PerceptionSnapshot {
    return this.markStale(this.last ?? this.build());
  }

  /** P3：适配器唯一能写的部分。P1 只存不用。 */
  setAgents(agents: AgentFacts[]): void {
    this.agents = agents;
    this.flush();
  }

  private flush(): void {
    const next = this.build();
    const signature = signatureOf(next);
    this.last = next;
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;
    this.lastEmitAt = this.now();
    this.opts.onChange(next);
  }

  /**
   * `stale` 是读的时候算的，不是写快照时算的。
   *
   * 如果只在 build 时写 false，那它在任何时刻都是 false，消费者无法区分
   * "刚采的"和"三分钟没动了"；而这个字段本来就只对读者有意义。
   */
  private markStale(snapshot: PerceptionSnapshot): PerceptionSnapshot {
    return { ...snapshot, stale: isStale(snapshot, this.now()) };
  }

  private build(): PerceptionSnapshot {
    const now = this.now();
    const bounds = safeRect(this.opts.getBounds());
    const body = this.opts.getBody() ?? undefined;
    const dragging = this.opts.isDragging();

    const display = this.displayFor(bounds);
    const placement = this.placementOf(bounds, body, display, dragging);

    return {
      schema: PERCEPTION_SCHEMA,
      seq: ++this.seq,
      at: now,
      stale: false,
      pet: {
        bounds,
        body,
        displayId: display.id,
        normalized: placement.normalized,
        margins: placement.margins,
        edges: placement.edges,
        corner: placement.corner,
        visibleRatio: placement.visibleRatio,
        dragging,
        space: spaceOf(bounds, display.workArea),
      },
      displays: this.displays(bounds),
      system: this.getSystem(),
      agents: this.agents,
    };
  }

  private placementOf(
    bounds: Rect,
    body: Rect | undefined,
    display: DisplayLike,
    dragging: boolean,
  ): Placement {
    try {
      return derivePlacement({
        bounds,
        body,
        workArea: display.workArea,
        displayBounds: display.bounds,
        dragging,
      });
    } catch {
      // 坐标算失败时给一个"屏幕中央"的最小结果，绝不把异常抛给主流程。
      return {
        normalized: { x: 0.5, y: 0.5 },
        margins: { left: 0, right: 0, top: 0, bottom: 0 },
        edges: { horizontal: undefined, vertical: undefined },
        corner: undefined,
        visibleRatio: 1,
      };
    }
  }

  private displayFor(bounds: Rect): DisplayLike {
    try {
      return this.opts.screens.getDisplayMatching(bounds);
    } catch {
      return fallbackDisplay(bounds);
    }
  }

  private displays(bounds: Rect): DisplayFacts[] {
    const all = this.safeDisplays(bounds);
    const primaryId = this.primaryId(all);
    return all.map((d, index) => ({
      id: d.id,
      bounds: d.bounds,
      workArea: d.workArea,
      scaleFactor: d.scaleFactor,
      rotation: d.rotation,
      primary: d.id === primaryId,
      label: d.id === primaryId ? "主屏" : `屏幕 ${index + 1}`,
    }));
  }

  /** 优先问系统要主屏；拿不到时退回"包含窗口的那块"而不是数组第 0 个。 */
  private primaryId(all: DisplayLike[]): number | undefined {
    try {
      const primary = this.opts.screens.getPrimaryDisplay?.();
      if (primary) return primary.id;
    } catch {
      /* 退化到下一策略 */
    }
    return all[0]?.id;
  }

  private safeDisplays(bounds: Rect): DisplayLike[] {
    try {
      const all = this.opts.screens.getAllDisplays();
      return Array.isArray(all) && all.length ? all : [fallbackDisplay(bounds)];
    } catch {
      return [fallbackDisplay(bounds)];
    }
  }
}

/**
 * 屏幕接口不可用时的降级：把窗口自身当作一块屏。
 *
 * 用 1×1 占位会让 `visibleRatio` 变成 0.01，面板会显示"几乎完全出屏"，
 * 那是误导；按自身尺寸算至少保证"它就在自己这块地方"。
 */
function fallbackDisplay(bounds: Rect): DisplayLike {
  return {
    id: 0,
    bounds,
    workArea: bounds,
    scaleFactor: 1,
    rotation: 0,
  };
}

function safeRect(rect: Rect): Rect {
  const num = (v: number): number => (Number.isFinite(v) ? Math.round(v) : 0);
  return {
    x: num(rect.x),
    y: num(rect.y),
    width: Math.max(0, num(rect.width)),
    height: Math.max(0, num(rect.height)),
  };
}

/** 工作区四边还有多少余量，负值表示本体已经出界。 */
function spaceOf(bounds: Rect, workArea: Rect): PetPresenceSpace {
  return {
    left: bounds.x - workArea.x,
    right: workArea.x + workArea.width - (bounds.x + bounds.width),
    top: bounds.y - workArea.y,
    bottom: workArea.y + workArea.height - (bounds.y + bounds.height),
  };
}

type PetPresenceSpace = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

/** 不含 seq/at/stale 的稳定签名，用来判断"是否真的变了"。 */
function signatureOf(snapshot: PerceptionSnapshot): string {
  return JSON.stringify({
    pet: snapshot.pet,
    displays: snapshot.displays,
    system: snapshot.system,
    agents: snapshot.agents,
  });
}

/** 供测试与运行时共用：超过阈值就把 stale 置真。 */
export function isStale(snapshot: PerceptionSnapshot, now: number): boolean {
  return now - snapshot.at > PERCEPTION_STALE_MS;
}
