/**
 * 用户设置：`userData/settings.json`。
 *
 * 四条纪律：
 *  1. **读失败不能挡住启动**。文件坏了、权限不对，一律回落默认值并继续跑。
 *  2. **写是"最后一次赢"**。拖滑条会高频进来，用 debounce 合并。
 *  3. **不写不认识的值**。主题只收 auto/light/dark，比例只收 0–100。
 *  4. **对外不出现百分比**。`scale` 只存滑条位置，换算成像素才在 `scaleToEdge`。
 *
 * 面板上不显示数字，但这里必须有一个数——这是"用户看不见的数值"和
 * "不给用户填的数值"的区别。
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

import type { PanelSettings, ThemePref } from "../shared/ipc";

/** 100% 的基准：技术底线的测量口径（7.2 待机 CPU <2% 就是这个尺寸下量的）。 */
export const BASE_EDGE = 320;
export const SCALE_MIN = 0;
export const SCALE_MAX = 100;
export const SCALE_DEFAULT = 50;

const THEMES: readonly ThemePref[] = ["auto", "light", "dark"];

export function isThemePref(v: unknown): v is ThemePref {
  return typeof v === "string" && (THEMES as readonly string[]).includes(v);
}

/**
 * 滑条位置 → 最长边像素。
 *
 * 0 → 160（一半），50 → 320（本来的大小），100 → 480（一倍半）。
 * 两端都留着有用：拖到底不至于把它缩到看不见，拖到头也不至于占半个屏幕。
 */
export function scaleToEdge(pos: number): number {
  const p = Number.isFinite(pos) ? Math.min(SCALE_MAX, Math.max(SCALE_MIN, pos)) : SCALE_DEFAULT;
  return Math.round(BASE_EDGE * (0.5 + p / 100));
}

const DEFAULTS: PanelSettings = {
  theme: "auto",
  scale: SCALE_DEFAULT,
  autostart: false,
  showPet: true,
};

export class SettingsStore {
  private data: PanelSettings = { ...DEFAULTS };
  private pendingWrite: NodeJS.Timeout | undefined;

  constructor(private readonly file: string) {}

  async load(): Promise<PanelSettings> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<PanelSettings>;
      this.data = {
        theme: isThemePref(raw.theme) ? raw.theme : DEFAULTS.theme,
        scale: isScale(raw.scale) ? raw.scale : DEFAULTS.scale,
        autostart: typeof raw.autostart === "boolean" ? raw.autostart : DEFAULTS.autostart,
        showPet: typeof raw.showPet === "boolean" ? raw.showPet : DEFAULTS.showPet,
        position: isPoint(raw.position) ? raw.position : undefined,
        characterId: typeof raw.characterId === "string" ? raw.characterId : undefined,
      };
    } catch {
      // 首次启动 / 文件损坏 / 无权限：都当默认值
      this.data = { ...DEFAULTS };
    }
    return this.all();
  }

  all(): PanelSettings {
    return { ...this.data };
  }

  edge(): number {
    return scaleToEdge(this.data.scale);
  }

  setTheme(theme: ThemePref): PanelSettings {
    this.data.theme = theme;
    this.schedule();
    return this.all();
  }

  setScale(pos: number): PanelSettings {
    this.data.scale = isScale(pos) ? pos : SCALE_DEFAULT;
    this.schedule();
    return this.all();
  }

  setAutostart(on: boolean): PanelSettings {
    this.data.autostart = on;
    this.schedule();
    return this.all();
  }

  setShowPet(on: boolean): PanelSettings {
    this.data.showPet = on;
    this.schedule();
    return this.all();
  }

  setPosition(position: { x: number; y: number }): void {
    this.data.position = position;
    this.schedule();
  }

  setCharacterId(id: string): void {
    this.data.characterId = id;
    this.schedule();
  }

  /** 退出前调一次，保证没被 debounce 吞掉。 */
  async flush(): Promise<void> {
    if (this.pendingWrite) clearTimeout(this.pendingWrite);
    this.pendingWrite = undefined;
    await this.write();
  }

  private schedule(): void {
    if (this.pendingWrite) clearTimeout(this.pendingWrite);
    this.pendingWrite = setTimeout(() => {
      this.pendingWrite = undefined;
      void this.write();
    }, 400);
  }

  private async write(): Promise<void> {
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      await writeFile(this.file, JSON.stringify(this.data, null, 2), "utf8");
    } catch (e) {
      // 写不进去不该弹框，也不该影响桌面上的那只
      console.error(`[settings] 写入失败：${String(e)}`);
    }
  }
}

function isScale(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= SCALE_MIN && v <= SCALE_MAX;
}

function isPoint(v: unknown): v is { x: number; y: number } {
  if (!v || typeof v !== "object") return false;
  const p = v as { x?: unknown; y?: unknown };
  return Number.isFinite(p.x) && Number.isFinite(p.y);
}
