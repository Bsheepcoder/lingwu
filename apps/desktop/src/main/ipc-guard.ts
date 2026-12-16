/**
 * IPC 守卫：来源校验 + 参数钳制（纯逻辑，主进程与单测共用）。
 *
 * 规则：
 *  - `pet:*` 通道只允许桌宠页发来；其余通道只允许面板发来；
 *  - 数值参数必须是有限数字并夹进安全范围，避免异常尺寸把窗口拉爆；
 *  - 校验失败不回退到默认值做“看似成功”，而是让调用方明确忽略/拒绝。
 */

export interface SenderIdentity {
  panelWebContentsId?: number;
  petWebContentsId?: number;
}

export type IpcChannelOwner = "panel" | "pet";

/** 桌宠页专属通道前缀；其余一律归面板。 */
export function ipcChannelOwner(channel: string): IpcChannelOwner {
  return channel.startsWith("pet:") ? "pet" : "panel";
}

export function isTrustedIpcSender(
  channel: string,
  senderWebContentsId: number | undefined,
  identity: SenderIdentity,
): boolean {
  if (typeof senderWebContentsId !== "number") return false;
  const owner = ipcChannelOwner(channel);
  if (owner === "pet") {
    return identity.petWebContentsId !== undefined && senderWebContentsId === identity.petWebContentsId;
  }
  return identity.panelWebContentsId !== undefined && senderWebContentsId === identity.panelWebContentsId;
}

export interface ContentSizeInput {
  width: number;
  height: number;
}

const MIN_SIZE = 64;
const MAX_SIZE = 4096;
const MAX_COORD = 8192;

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 解析窗口内容尺寸；非法值返回 undefined，合法值夹进 64–4096。 */
export function parseContentSize(raw: unknown): ContentSizeInput | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as { width?: unknown; height?: unknown };
  if (!finiteNumber(input.width) || !finiteNumber(input.height)) return undefined;
  if (input.width <= 0 || input.height <= 0) return undefined;
  return {
    width: Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(input.width))),
    height: Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(input.height))),
  };
}

/** 解析可选的锚点参数；未知值按 undefined 处理（由调用方回落默认）。 */
export function parseContentAnchor(raw: unknown): "center" | "topLeft" | "bottom" | undefined {
  return raw === "center" || raw === "topLeft" || raw === "bottom" ? raw : undefined;
}

export interface HitboxInput {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 解析命中框：允许 undefined（清除命中框），非法值同样视为 undefined。 */
export function parseHitbox(raw: unknown): HitboxInput | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as { x?: unknown; y?: unknown; width?: unknown; height?: unknown };
  if (
    !finiteNumber(input.x) ||
    !finiteNumber(input.y) ||
    !finiteNumber(input.width) ||
    !finiteNumber(input.height)
  ) {
    return undefined;
  }
  if (input.width <= 0 || input.height <= 0) return undefined;
  const clamp = (value: number): number => Math.min(MAX_COORD, Math.max(0, Math.round(value)));
  return {
    x: clamp(input.x),
    y: clamp(input.y),
    width: clamp(input.width),
    height: clamp(input.height),
  };
}

/**
 * 包装 `ipcMain.handle` / `ipcMain.on` 的注册函数，让所有通道统一经过来源校验。
 *
 * 不依赖 Electron 类型：传入的 `target` 结构兼容 `{ handle, on }` 即可单测。
 */
export interface IpcRegistrar {
  handle(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void;
  on(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void;
}

interface SenderEvent {
  sender?: { id?: number } | null;
}

function senderIdOf(event: unknown): number | undefined {
  const id = (event as SenderEvent | undefined)?.sender?.id;
  return typeof id === "number" ? id : undefined;
}

export function installIpcGuard<T extends IpcRegistrar>(
  ipc: T,
  identity: () => SenderIdentity,
  onRejected?: (channel: string, senderId: number | undefined) => void,
): void {
  const originalHandle = ipc.handle.bind(ipc);
  const originalOn = ipc.on.bind(ipc);
  ipc.handle = ((channel: string, listener: (event: unknown, ...args: any[]) => unknown) => {
    originalHandle(channel, (event: unknown, ...args: any[]) => {
      const senderId = senderIdOf(event);
      if (!isTrustedIpcSender(channel, senderId, identity())) {
        onRejected?.(channel, senderId);
        throw new Error("IPC 来源不受信任，已拒绝");
      }
      return listener(event, ...args);
    });
  }) as T["handle"];
  ipc.on = ((channel: string, listener: (event: unknown, ...args: any[]) => unknown) => {
    originalOn(channel, (event: unknown, ...args: any[]) => {
      const senderId = senderIdOf(event);
      if (!isTrustedIpcSender(channel, senderId, identity())) {
        onRejected?.(channel, senderId);
        return;
      }
      listener(event, ...args);
    });
  }) as T["on"];
}
