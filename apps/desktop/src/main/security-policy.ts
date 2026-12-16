/**
 * Electron 会话权限策略。
 *
 * 这个应用不需要任何 Web 权限（摄像头/麦克风/地理位置/通知/剪贴板读取等）：
 * 声音由主进程路径触发，系统通知走主进程 `Notification`。按 Electron 官方安全
 * 清单默认全部拒绝，只保留明确白名单——将来若要新增能力，必须在这里显式开。
 */

export interface PermissionHandlers {
  setPermissionRequestHandler(
    handler: ((
      webContents: unknown,
      permission: string,
      callback: (granted: boolean) => void,
      details?: { requestingUrl?: string },
    ) => void) | null,
  ): void;
  setPermissionCheckHandler(
    handler: ((
      webContents: unknown,
      permission: string,
      requestingOrigin?: string,
      details?: unknown,
    ) => boolean) | null,
  ): void;
}

const ALLOWED_PERMISSIONS = new Set<string>([]);

export function isPermissionAllowed(permission: string): boolean {
  return ALLOWED_PERMISSIONS.has(permission);
}

/**
 * 把权限策略装到 session 上。
 *
 * 传入结构化的 session（`setPermissionRequestHandler`/`setPermissionCheckHandler`），
 * 便于单测直接用替身验证；返回策略本身以便日志或测试引用。
 */
export function installPermissionPolicy(session: PermissionHandlers): {
  allowed: readonly string[];
  denied: readonly string[];
} {
  const denied: string[] = [];
  session.setPermissionRequestHandler((_wc, permission, callback) => {
    const granted = isPermissionAllowed(permission);
    if (!granted) denied.push(permission);
    callback(granted);
  });
  session.setPermissionCheckHandler((_wc, permission) => isPermissionAllowed(permission));
  return { allowed: [...ALLOWED_PERMISSIONS], denied };
}
