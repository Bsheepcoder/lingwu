/**
 * 等渲染层回一个哨兵（`window.__PANEL_BOOTED__ === true` 这类）。
 *
 * 为什么不能只用 deadline 包一层 while：`executeJavaScript` 本身可能**永不 resolve**。
 * 页面主线程抛错、context 处于半销毁状态、或页面在导航中卡住时都会这样——
 * 而 `await` 一挂住，while 就再也不会检查 deadline，调用方永久等待。
 * 实测后果：坏包回滚那次，主进程停在等面板，冒烟 60 秒超时被杀，回滚没发生。
 *
 * 所以每一轮探测都必须自己带超时：超时当作"这一轮没答上来"，继续下一轮，
 * 到 deadline 就明确返回 false。**返回 false 比永远不返回有用得多**。
 */

export interface BootTarget {
  isDestroyed(): boolean;
  webContents: { executeJavaScript(code: string): Promise<unknown> };
}

export async function waitForFlag(
  target: BootTarget | undefined,
  expr: string,
  timeoutMs: number,
  /** 单轮探测的上限。远小于总时长：一轮卡住只损失这么久。 */
  probeTimeoutMs = 800,
): Promise<boolean> {
  if (!target || target.isDestroyed()) return true;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ok = await Promise.race([
        target.webContents.executeJavaScript(expr),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), probeTimeoutMs)),
      ]);
      if (ok) return true;
    } catch {
      /* 页面还在导航 / 脚本抛错：下一轮再试 */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

/**
 * 截图，带超时。
 *
 * `capturePage()` 在窗口被遮挡、渲染层卡死、或合成器停摆时会挂着不返回；
 * 冒烟里一旦挂住，报告就永远写不出来，现场也没了。
 */
export async function capturePngWithTimeout(
  target: { isDestroyed(): boolean; webContents: { capturePage(): Promise<{ toPNG(): Buffer }> } } | undefined,
  timeoutMs = 8000,
): Promise<Buffer | undefined> {
  if (!target || target.isDestroyed()) return undefined;
  try {
    const shot = await Promise.race([
      target.webContents.capturePage(),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
    ]);
    return shot ? shot.toPNG() : undefined;
  } catch {
    return undefined;
  }
}