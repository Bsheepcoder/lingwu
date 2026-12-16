/**
 * 可观察窗口目录。
 *
 * 授权需要“目标窗口”的稳定标识；这里只负责把平台/网关提供的窗口列表
 * 归一成 `{id, name}`，并回答“这个 target 还在不在”。
 *
 * 不截图、不读窗口内容；列表失败与“窗口确实不存在”必须区分开，
 * 否则一次权限/网关抖动就会把用户的授权误作废。
 */

export interface WindowSource {
  /** 不透明标识，交给授权存储原样保存。 */
  id: string;
  /** 给用户选择时看的标题；不进入模型上下文。 */
  name: string;
}

/**
 * 整屏目标标识。
 *
 * 只在“用户明确授予整屏”时才作为授权 target 出现；窗口目录不把它混进
 * 普通窗口列表里，避免用户一选就误授整屏。
 */
export const SCREEN_TARGET_PRIMARY = "screen:primary";
export const SCREEN_TARGET_ALL = "screen:all";

export function isScreenTarget(target: string): boolean {
  return target === SCREEN_TARGET_PRIMARY || target === SCREEN_TARGET_ALL;
}

export interface WindowSourceLister {
  list(): Promise<readonly WindowSource[]>;
}

export interface WindowCatalogOptions {
  lister: WindowSourceLister;
  now?: () => number;
  /** 列表缓存时间；窗口开关不需要毫秒级实时。 */
  ttlMs?: number;
}

export class WindowCatalog {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private cached: { at: number; sources: WindowSource[] } | undefined;
  private inflight: Promise<WindowSource[]> | undefined;

  constructor(private readonly options: WindowCatalogOptions) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = Math.max(0, options.ttlMs ?? 2_000);
  }

  /**
   * 返回当前可观察窗口。失败向上抛，由调用方决定是“无法确认”还是“窗口没了”。
   * 同一时刻只跑一个列表请求，避免授权页与观察同时敲平台接口。
   */
  async list(): Promise<WindowSource[]> {
    const now = this.now();
    if (this.cached && now - this.cached.at <= this.ttlMs) return this.cached.sources;
    if (this.inflight) return this.inflight;
    this.inflight = this.load(now).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /**
   * target 是否仍然存在。
   * 这里刻意不走缓存：消耗授权前必须拿到最新窗口列表，不能因为两秒缓存
   * 把一个已经关掉的窗口当成有效。
   * 列表失败会抛错，不能折叠成 false——上层据此区分“失效”与“暂时无法确认”。
   */
  async isValid(target: string): Promise<boolean> {
    // 整屏目标永远有效：它不依赖某个窗口是否还开着。
    if (isScreenTarget(target)) return true;
    const sources = await this.refresh();
    return sources.some((source) => source.id === target);
  }

  /** 强制重新取列表并更新缓存。 */
  async refresh(): Promise<WindowSource[]> {
    return this.load(this.now());
  }

  /** 目标失效后清缓存，下一次列表一定重新取。 */
  invalidateCache(): void {
    this.cached = undefined;
  }

  private async load(now: number): Promise<WindowSource[]> {
    const raw = await this.options.lister.list();
    const seen = new Set<string>();
    const sources: WindowSource[] = [];
    for (const item of raw) {
      const id = typeof item?.id === "string" ? item.id.trim() : "";
      const name = typeof item?.name === "string" ? item.name.replace(/\s+/g, " ").trim() : "";
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      sources.push({ id, name: name.slice(0, 120) });
    }
    sources.sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
    this.cached = { at: now, sources };
    return sources;
  }
}
