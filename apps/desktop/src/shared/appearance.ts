export const OFFICIAL_THEME_IDS = [
  "native",
  "glass",
  "studio",
  "organic",
  "atelier",
  "lab",
] as const;

export type OfficialThemeId = (typeof OFFICIAL_THEME_IDS)[number];
export type AppearanceMode = "system" | "light" | "dark";
export type AppearanceDensity = "comfortable" | "compact";
export type AppearanceMotion = "standard" | "reduce";
export type ThemeRecipe =
  | "native"
  | "spatial"
  | "editorial"
  | "organic"
  | "cinematic"
  | "instrument";

export interface AppearancePreferences {
  version: 2;
  themeId: OfficialThemeId;
  mode: AppearanceMode;
  accentId: string;
  density: AppearanceDensity;
  motion: AppearanceMotion;
}

/**
 * 角色包自带的「世界气质」建议。
 *
 * 只允许引用官方主题与它审核过的强调色，不开放任意色板——主题控制材质、
 * 空间与对比度，角色只决定「住在哪个世界」。密度和动效属于用户偏好，不在
 * 这里覆盖。
 */
export interface CharacterAppearanceHint {
  themeId: OfficialThemeId;
  accentId: string;
  mode?: "light" | "dark";
}

interface AccentColors {
  primary: string;
  strong: string;
  on: string;
}

export interface ThemeAccent {
  id: string;
  label: string;
  light: AccentColors;
  dark: AccentColors;
}

interface ThemePalette {
  bg: string;
  surface: string;
  panel: string;
  panel2: string;
  panel3: string;
  fg: string;
  muted: string;
  quiet: string;
  tick: string;
  line: string;
  lineStrong: string;
  danger: string;
  warning: string;
  stageBg: string;
}

export interface OfficialTheme {
  id: OfficialThemeId;
  name: string;
  englishName: string;
  concept: string;
  description: string;
  keywords: readonly string[];
  primaryMode: "light" | "dark";
  supportedModes: readonly ("light" | "dark")[];
  defaultAccent: string;
  accents: readonly ThemeAccent[];
  palettes: Readonly<Record<"light" | "dark", ThemePalette>>;
  recipe: {
    variant: ThemeRecipe;
    material: string;
    controlRadius: string;
    cardRadius: string;
    navRadius: string;
    dialogRadius: string;
    fast: string;
    move: string;
    easing: string;
    enterDistance: string;
    pressScale: string;
    hoverLift: string;
    displayFont: string;
    headingWeight: string;
    headingTracking: string;
    labelTracking: string;
    labelTransform: string;
    cardShadow: string;
    cardShadowHover: string;
    blur: string;
    lineWidth: string;
  };
}

export interface ResolvedAppearance {
  theme: OfficialTheme;
  accent: ThemeAccent;
  mode: "light" | "dark";
  density: AppearanceDensity;
  motion: AppearanceMotion;
  variables: Record<string, string>;
}

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  version: 2,
  themeId: "native",
  mode: "system",
  accentId: "cobalt",
  density: "comfortable",
  motion: "standard",
};

const accents = (
  light: [string, string, string],
  dark: [string, string, string],
  id: string,
  label: string,
): ThemeAccent => ({
  id,
  label,
  light: { primary: light[0], strong: light[1], on: light[2] },
  dark: { primary: dark[0], strong: dark[1], on: dark[2] },
});

const LEGACY_THEME_ALIASES: Record<string, OfficialThemeId> = {
  cloud: "native",
  obsidian: "atelier",
  moonlight: "glass",
  abyss: "lab",
  forest: "organic",
};

export const OFFICIAL_THEMES: readonly OfficialTheme[] = [
  {
    id: "native",
    name: "原生",
    englishName: "Native",
    concept: "安静的系统级工具",
    description: "克制的工具栏、扎实的纸面卡片和短促反馈，像一套真正属于桌面的工具。",
    keywords: ["原生", "克制", "扎实"],
    primaryMode: "light",
    supportedModes: ["light", "dark"],
    defaultAccent: "cobalt",
    accents: [
      accents(["#285fb5", "#1f4d99", "#f7fbff"], ["#82b5ef", "#9ec8f5", "#0b1827"], "cobalt", "钴蓝"),
      accents(["#3f6e5c", "#315a4b", "#f7fff9"], ["#8cc1a7", "#a5d1bb", "#0e1c16"], "sage", "鼠尾草"),
    ],
    palettes: {
      light: {
        bg: "#eceeef", surface: "#f4f5f5", panel: "#fdfdfd", panel2: "#eef0f1",
        panel3: "#e2e5e7", fg: "#202428", muted: "#5d646b", quiet: "#60676d",
        tick: "#adb3b8", line: "rgba(29, 37, 44, 0.11)", lineStrong: "rgba(29, 37, 44, 0.2)",
        danger: "#b24238", warning: "#93651e", stageBg: "#e5e8e9",
      },
      dark: {
        bg: "#17191c", surface: "#1e2023", panel: "#25282c", panel2: "#2d3034",
        panel3: "#373b40", fg: "#f1f2ed", muted: "#b8bab7", quiet: "#9b9e9b",
        tick: "#62676a", line: "rgba(238, 241, 238, 0.085)", lineStrong: "rgba(238, 241, 238, 0.17)",
        danger: "#e27d74", warning: "#d3a05a", stageBg: "#1c1f22",
      },
    },
    recipe: {
      variant: "native", material: "brushed-system", controlRadius: "9px", cardRadius: "15px",
      navRadius: "10px", dialogRadius: "18px", fast: "130ms", move: "220ms",
      easing: "cubic-bezier(0.22, 1, 0.36, 1)", enterDistance: "7px", pressScale: "0.985",
      hoverLift: "-1px", displayFont: '"Stack Sans Headline", "PingFang SC", sans-serif',
      headingWeight: "660", headingTracking: "-0.02em", labelTracking: "0",
      labelTransform: "none", cardShadow: "0 1px 2px rgba(22, 27, 31, 0.05)",
      cardShadowHover: "0 8px 24px rgba(22, 27, 31, 0.11)", blur: "0px", lineWidth: "1px",
    },
  },
  {
    id: "glass",
    name: "流光",
    englishName: "Lumen",
    concept: "漂浮的空间层",
    description: "导航像悬浮的控制岛，内容分成有景深的玻璃层，切换时像空间自然展开。",
    keywords: ["景深", "通透", "流动"],
    primaryMode: "dark",
    supportedModes: ["light", "dark"],
    defaultAccent: "ether",
    accents: [
      accents(["#176f88", "#125a70", "#f4fdff"], ["#7bdcf1", "#a0e7f6", "#07171e"], "ether", "苍穹"),
      accents(["#6654a2", "#554589", "#faf8ff"], ["#b5a6ee", "#c9bdf4", "#120e25"], "lumen", "星紫"),
    ],
    palettes: {
      light: {
        bg: "#e7f1f5", surface: "#eff7fa", panel: "#f8fcfd", panel2: "#e2eff4",
        panel3: "#d5e7ee", fg: "#12252e", muted: "#486673", quiet: "#4e6874",
        tick: "#9ab6c2", line: "rgba(21, 67, 85, 0.11)", lineStrong: "rgba(21, 67, 85, 0.2)",
        danger: "#ae3e48", warning: "#8c631e", stageBg: "#dbeaf1",
      },
      dark: {
        bg: "#09141c", surface: "#0e1e29", panel: "#122632", panel2: "#18323f",
        panel3: "#204151", fg: "#eef8fb", muted: "#a9c0ca", quiet: "#8ca9b5",
        tick: "#4e7180", line: "rgba(188, 232, 246, 0.1)", lineStrong: "rgba(188, 232, 246, 0.2)",
        danger: "#e07b7e", warning: "#d2a35f", stageBg: "#0a1a25",
      },
    },
    recipe: {
      variant: "spatial", material: "luminous-glass", controlRadius: "14px", cardRadius: "22px",
      navRadius: "22px", dialogRadius: "28px", fast: "230ms", move: "380ms",
      easing: "cubic-bezier(0.16, 1, 0.3, 1)", enterDistance: "14px", pressScale: "0.97",
      hoverLift: "-2px", displayFont: '"Stack Sans Headline", "PingFang SC", sans-serif',
      headingWeight: "560", headingTracking: "-0.03em", labelTracking: "0.06em",
      labelTransform: "uppercase", cardShadow: "0 14px 42px rgba(0, 22, 34, 0.2)",
      cardShadowHover: "0 22px 56px rgba(0, 22, 34, 0.3)", blur: "18px", lineWidth: "1px",
    },
  },
  {
    id: "studio",
    name: "留白",
    englishName: "Studio",
    concept: "让内容成为界面",
    description: "去掉装饰性边框和阴影，用字号、细线和精确对齐组织信息，切换几乎没有等待。",
    keywords: ["平面", "秩序", "高效"],
    primaryMode: "light",
    supportedModes: ["light", "dark"],
    defaultAccent: "ink",
    accents: [
      accents(["#2457d6", "#1c46ae", "#f8faff"], ["#8daaff", "#a6bcff", "#0a1531"], "ink", "电蓝"),
      accents(["#ad472e", "#8d3824", "#fffaf7"], ["#ee9b84", "#f4b4a1", "#2a1009"], "ember", "朱砂"),
    ],
    palettes: {
      light: {
        bg: "#f5f6f7", surface: "#f9fafb", panel: "#ffffff", panel2: "#f0f1f3",
        panel3: "#e6e8eb", fg: "#14181d", muted: "#59616a", quiet: "#606871",
        tick: "#aeb4bb", line: "rgba(20, 24, 29, 0.1)", lineStrong: "rgba(20, 24, 29, 0.22)",
        danger: "#b13c35", warning: "#90621b", stageBg: "#eef0f2",
      },
      dark: {
        bg: "#0c0e11", surface: "#111419", panel: "#161a20", panel2: "#1d2229",
        panel3: "#282e36", fg: "#f0f2f4", muted: "#aab1ba", quiet: "#8e96a0",
        tick: "#59616b", line: "rgba(226, 233, 242, 0.085)", lineStrong: "rgba(226, 233, 242, 0.2)",
        danger: "#df7874", warning: "#cfa05d", stageBg: "#101318",
      },
    },
    recipe: {
      variant: "editorial", material: "paper-flat", controlRadius: "4px", cardRadius: "5px",
      navRadius: "3px", dialogRadius: "7px", fast: "80ms", move: "150ms",
      easing: "cubic-bezier(0.2, 0, 0, 1)", enterDistance: "3px", pressScale: "0.992",
      hoverLift: "0px", displayFont: '"Stack Sans Headline", "PingFang SC", sans-serif',
      headingWeight: "720", headingTracking: "-0.035em", labelTracking: "0.1em",
      labelTransform: "uppercase", cardShadow: "none", cardShadowHover: "none",
      blur: "0px", lineWidth: "1px",
    },
  },
  {
    id: "organic",
    name: "栖居",
    englishName: "Habitat",
    concept: "温暖、有呼吸的生活空间",
    description: "大曲率曲面、松弛留白和柔和阴影，让设置与陪伴都像日常物件一样自然。",
    keywords: ["温润", "曲面", "亲近"],
    primaryMode: "light",
    supportedModes: ["light", "dark"],
    defaultAccent: "leaf",
    accents: [
      accents(["#4c7354", "#3d6045", "#f8fff8"], ["#9ec9a1", "#b5d7b7", "#102014"], "leaf", "新叶"),
      accents(["#94613f", "#7a4e31", "#fffaf5"], ["#d6ad8b", "#e3bea0", "#28170c"], "apricot", "杏木"),
    ],
    palettes: {
      light: {
        bg: "#f3f0e7", surface: "#f8f5ed", panel: "#fffdf8", panel2: "#eeeae0",
        panel3: "#e3ded2", fg: "#28271f", muted: "#626158", quiet: "#636359",
        tick: "#b1ad9f", line: "rgba(53, 49, 34, 0.1)", lineStrong: "rgba(53, 49, 34, 0.19)",
        danger: "#b34438", warning: "#91651f", stageBg: "#ebe6da",
      },
      dark: {
        bg: "#151914", surface: "#1c221b", panel: "#222a21", panel2: "#2b3529",
        panel3: "#354232", fg: "#f0f1e8", muted: "#b3baaa", quiet: "#969e91",
        tick: "#5e6b5d", line: "rgba(232, 242, 220, 0.085)", lineStrong: "rgba(232, 242, 220, 0.17)",
        danger: "#df7d70", warning: "#d0a35e", stageBg: "#1a2119",
      },
    },
    recipe: {
      variant: "organic", material: "soft-clay", controlRadius: "999px", cardRadius: "25px",
      navRadius: "24px", dialogRadius: "32px", fast: "210ms", move: "360ms",
      easing: "cubic-bezier(0.34, 1.4, 0.64, 1)", enterDistance: "12px", pressScale: "0.965",
      hoverLift: "-2px", displayFont: '"Stack Sans Headline", "PingFang SC", sans-serif',
      headingWeight: "620", headingTracking: "-0.025em", labelTracking: "0.02em",
      labelTransform: "none", cardShadow: "0 12px 32px rgba(61, 53, 34, 0.1)",
      cardShadowHover: "0 18px 42px rgba(61, 53, 34, 0.16)", blur: "0px", lineWidth: "1px",
    },
  },
  {
    id: "atelier",
    name: "夜坊",
    englishName: "Atelier",
    concept: "夜间编辑台",
    description: "窄轨导航、电影式标题和层叠暗面，把注意力收进一块安静而有焦点的工作台。",
    keywords: ["沉浸", "编辑感", "聚光"],
    primaryMode: "dark",
    supportedModes: ["dark"],
    defaultAccent: "amber",
    accents: [
      accents(["#9a6a2e", "#7f5523", "#fffaf2"], ["#e0ad69", "#edbd7d", "#251608"], "amber", "琥珀"),
      accents(["#9b4e67", "#814059", "#fff7fa"], ["#dc8ea5", "#e7a4b8", "#291119"], "rose", "玫瑰"),
    ],
    palettes: {
      light: {
        bg: "#ece9e4", surface: "#f3f0eb", panel: "#fbf9f5", panel2: "#e8e3dc",
        panel3: "#ddd7ce", fg: "#231f1b", muted: "#655e57", quiet: "#625c55",
        tick: "#b1aaa0", line: "rgba(42, 34, 27, 0.11)", lineStrong: "rgba(42, 34, 27, 0.2)",
        danger: "#ad413a", warning: "#90631e", stageBg: "#e6e1d9",
      },
      dark: {
        bg: "#09090c", surface: "#0f0e13", panel: "#151319", panel2: "#1d1a22",
        panel3: "#29242e", fg: "#eee9e2", muted: "#aea6a2", quiet: "#91898a",
        tick: "#585158", line: "rgba(244, 224, 202, 0.075)", lineStrong: "rgba(244, 224, 202, 0.16)",
        danger: "#dd7770", warning: "#d3a45d", stageBg: "#0e0d12",
      },
    },
    recipe: {
      variant: "cinematic", material: "lacquered-night", controlRadius: "6px", cardRadius: "11px",
      navRadius: "7px", dialogRadius: "12px", fast: "250ms", move: "430ms",
      easing: "cubic-bezier(0.16, 1, 0.3, 1)", enterDistance: "16px", pressScale: "0.98",
      hoverLift: "-1px", displayFont: 'Georgia, "Songti SC", "SimSun", serif',
      headingWeight: "500", headingTracking: "-0.015em", labelTracking: "0.14em",
      labelTransform: "uppercase", cardShadow: "inset 0 1px 0 rgba(255, 239, 220, 0.05), 0 18px 44px rgba(0, 0, 0, 0.24)",
      cardShadowHover: "inset 0 1px 0 rgba(255, 239, 220, 0.09), 0 24px 54px rgba(0, 0, 0, 0.34)",
      blur: "0px", lineWidth: "1px",
    },
  },
  {
    id: "lab",
    name: "矩阵",
    englishName: "Matrix",
    concept: "可观测的精密仪器",
    description: "方格坐标、等宽标记、硬边控件和快速反馈，把每个状态都呈现成可读的仪器读数。",
    keywords: ["精密", "网格", "仪表"],
    primaryMode: "dark",
    supportedModes: ["dark"],
    defaultAccent: "acid",
    accents: [
      accents(["#487914", "#375f0e", "#f9fff2"], ["#a8e26c", "#c0ef91", "#122006"], "acid", "酸橙"),
      accents(["#167482", "#105f6b", "#f4fdff"], ["#63d1df", "#84deea", "#06191d"], "signal", "信号青"),
    ],
    palettes: {
      light: {
        bg: "#edf2ef", surface: "#f4f8f5", panel: "#fbfdfb", panel2: "#e4ede8",
        panel3: "#d6e3dc", fg: "#13211c", muted: "#496159", quiet: "#4a625a",
        tick: "#9ab4aa", line: "rgba(20, 55, 43, 0.12)", lineStrong: "rgba(20, 55, 43, 0.24)",
        danger: "#ad3e43", warning: "#8d641e", stageBg: "#e0eae4",
      },
      dark: {
        bg: "#06110f", surface: "#091713", panel: "#0d1d18", panel2: "#122821",
        panel3: "#1b382e", fg: "#edf7ee", muted: "#a7bcae", quiet: "#8aa396",
        tick: "#49695c", line: "rgba(171, 232, 198, 0.09)", lineStrong: "rgba(171, 232, 198, 0.22)",
        danger: "#e27a76", warning: "#d2a25e", stageBg: "#081713",
      },
    },
    recipe: {
      variant: "instrument", material: "technical-grid", controlRadius: "2px", cardRadius: "3px",
      navRadius: "0px", dialogRadius: "3px", fast: "70ms", move: "160ms",
      easing: "cubic-bezier(0.2, 0.75, 0.25, 1)", enterDistance: "4px", pressScale: "0.992",
      hoverLift: "0px", displayFont: 'ui-monospace, "SF Mono", "Cascadia Mono", monospace',
      headingWeight: "650", headingTracking: "0.035em", labelTracking: "0.14em",
      labelTransform: "uppercase", cardShadow: "none", cardShadowHover: "none",
      blur: "0px", lineWidth: "1px",
    },
  },
];

const THEME_BY_ID = new Map(OFFICIAL_THEMES.map((theme) => [theme.id, theme]));

export function getOfficialTheme(id: string): OfficialTheme | undefined {
  return THEME_BY_ID.get((LEGACY_THEME_ALIASES[id] ?? id) as OfficialThemeId);
}

export function isOfficialThemeId(value: unknown): value is OfficialThemeId {
  return typeof value === "string" && THEME_BY_ID.has(value as OfficialThemeId);
}

/**
 * 解析角色包里的 appearance 建议。
 *
 * 非法主题整段忽略；强调色不属于该主题时回退到主题默认色；明暗不被主题
 * 支持时保留用户当前模式。所有降级都写进 warnings，导入回执与
 * `pack:validate --strict` 才能看见。
 */
export function readCharacterAppearanceHint(
  value: unknown,
  warnings: string[],
): CharacterAppearanceHint | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    warnings.push("包里的 appearance 不是对象，已忽略");
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const theme = getOfficialTheme(String(raw.themeId ?? ""));
  if (!theme) {
    warnings.push("包里的 appearance.themeId 不是官方主题，已忽略");
    return undefined;
  }
  let accentId = theme.defaultAccent;
  if (raw.accentId !== undefined) {
    const accent = theme.accents.find((item) => item.id === String(raw.accentId));
    if (accent) accentId = accent.id;
    else {
      warnings.push(
        `包里的 appearance.accentId 不属于「${theme.name}」，已改用 ${theme.defaultAccent}`,
      );
    }
  }
  let mode: "light" | "dark" | undefined;
  if (raw.mode !== undefined) {
    if (raw.mode === "light" || raw.mode === "dark") {
      if (theme.supportedModes.includes(raw.mode)) mode = raw.mode;
      else warnings.push(`包里的 appearance.mode 不被「${theme.name}」支持，已保留当前明暗`);
    } else {
      warnings.push("包里的 appearance.mode 不合法，已保留当前明暗");
    }
  }
  return { themeId: theme.id, accentId, ...(mode ? { mode } : {}) };
}

/**
 * 把角色定调合到当前外观上；已经是同一套时返回 undefined，避免无意义落盘。
 * 保留用户选择的密度与动效。
 */
export function applyCharacterAppearanceHint(
  current: AppearancePreferences,
  hint: CharacterAppearanceHint | undefined,
): AppearancePreferences | undefined {
  if (!hint) return undefined;
  const theme = getOfficialTheme(hint.themeId);
  if (!theme) return undefined;
  const accentId =
    theme.accents.find((item) => item.id === hint.accentId)?.id ?? theme.defaultAccent;
  const mode =
    hint.mode && theme.supportedModes.includes(hint.mode) ? hint.mode : current.mode;
  const next = normalizeAppearance({ ...current, themeId: theme.id, accentId, mode });
  const same =
    next.themeId === current.themeId &&
    next.mode === current.mode &&
    next.accentId === current.accentId;
  return same ? undefined : next;
}

export function normalizeAppearance(
  input: Partial<AppearancePreferences> | undefined,
): AppearancePreferences {
  const theme = getOfficialTheme(input?.themeId ?? "") ?? OFFICIAL_THEMES[0]!;
  const accent =
    theme.accents.find((item) => item.id === input?.accentId)?.id ?? theme.defaultAccent;
  let mode: AppearanceMode =
    input?.mode === "system" || input?.mode === "light" || input?.mode === "dark"
      ? input.mode
      : theme.primaryMode;
  if (mode === "system" && theme.supportedModes.length === 1) mode = theme.primaryMode;
  if (mode === "light" || mode === "dark") {
    if (!theme.supportedModes.includes(mode)) mode = theme.primaryMode;
  }
  return {
    version: 2,
    themeId: theme.id,
    mode,
    accentId: accent,
    density: input?.density === "compact" ? "compact" : "comfortable",
    motion: input?.motion === "reduce" ? "reduce" : "standard",
  };
}

export function migrateLegacyAppearance(
  theme: "auto" | "light" | "dark",
  skin: string,
  systemDark: boolean,
): AppearancePreferences {
  const dark = theme === "dark" || (theme === "auto" && systemDark);
  const mode: AppearanceMode = theme === "auto" ? "system" : theme;
  const map: Record<string, [OfficialThemeId, string]> = {
    jade: ["organic", "leaf"],
    dusk: dark ? ["atelier", "amber"] : ["organic", "apricot"],
    blossom: dark ? ["glass", "lumen"] : ["organic", "apricot"],
    tide: ["glass", "ether"],
    violet: ["glass", "lumen"],
    silver: dark ? ["native", "cobalt"] : ["studio", "ink"],
  };
  const selected = map[skin] ?? ["native", "cobalt"];
  return normalizeAppearance({ themeId: selected[0], accentId: selected[1], mode });
}

function rgba(hex: string, alpha: number): string {
  const value = hex.replace("#", "");
  const red = Number.parseInt(value.slice(0, 2), 16);
  const green = Number.parseInt(value.slice(2, 4), 16);
  const blue = Number.parseInt(value.slice(4, 6), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

export function resolveAppearance(
  preferences: AppearancePreferences,
  systemDark: boolean,
): ResolvedAppearance {
  const normalized = normalizeAppearance(preferences);
  const theme = getOfficialTheme(normalized.themeId)!;
  const accent = theme.accents.find((item) => item.id === normalized.accentId)!;
  const mode =
    normalized.mode === "system" ? (systemDark ? "dark" : "light") : normalized.mode;
  const palette = theme.palettes[mode];
  const colors = accent[mode];
  const recipe = theme.recipe;
  const variables: Record<string, string> = {
    "--bg": palette.bg, "--surface": palette.surface, "--panel": palette.panel,
    "--panel-2": palette.panel2, "--panel-3": palette.panel3, "--fg": palette.fg,
    "--muted": palette.muted, "--quiet": palette.quiet, "--tick": palette.tick,
    "--line": palette.line, "--line-strong": palette.lineStrong,
    "--primary": colors.primary, "--primary-strong": colors.strong,
    "--primary-weak": rgba(colors.primary, mode === "dark" ? 0.16 : 0.11),
    "--on-primary": colors.on,
    "--danger": palette.danger, "--danger-weak": rgba(palette.danger, mode === "dark" ? 0.15 : 0.1),
    "--on-danger": mode === "dark" ? "#1a0d0c" : "#fff8f6",
    "--warning": palette.warning,
    "--warning-weak": rgba(palette.warning, mode === "dark" ? 0.15 : 0.11),
    "--on-warning": mode === "dark" ? "#1a1308" : "#fffaf1",
    "--stage-bg": palette.stageBg,
    "--stage-glow": rgba(colors.primary, mode === "dark" ? 0.1 : 0.08),
    "--stage-floor": mode === "dark" ? "rgba(0, 0, 0, 0.34)" : "rgba(54, 48, 39, 0.12)",
    "--stage-edge": mode === "dark" ? "rgba(255, 255, 255, 0.02)" : "rgba(255, 255, 255, 0.6)",
    "--stage-vignette": mode === "dark" ? "rgba(0, 0, 0, 0.25)" : "rgba(45, 39, 30, 0.08)",
    "--stage-contact": mode === "dark" ? "rgba(0, 0, 0, 0.4)" : "rgba(44, 39, 31, 0.18)",
    "--stage-drop": mode === "dark" ? "rgba(0, 0, 0, 0.34)" : "rgba(44, 39, 31, 0.17)",
    "--shadow": mode === "dark" ? "0 12px 34px rgba(0, 0, 0, 0.34)" : recipe.cardShadow,
    "--scrim": mode === "dark" ? "rgba(3, 7, 10, 0.7)" : "rgba(35, 39, 40, 0.38)",
    "--control-bg": mode === "dark" ? palette.surface : palette.panel,
    "--control-bg-hover": palette.panel2, "--control-border": palette.lineStrong,
    "--menu-bg": palette.panel, "--menu-border": palette.lineStrong,
    "--dialog-bg": palette.panel,
    "--dialog-shadow": mode === "dark"
      ? "0 24px 64px rgba(0, 0, 0, 0.5)"
      : "0 22px 56px rgba(40, 46, 50, 0.2)",
    "--card-bg": palette.panel, "--card-border": palette.line,
    "--nav-bg": palette.surface,
    "--input-bg": mode === "dark" ? palette.surface : palette.panel,
    "--tooltip-bg": mode === "dark" ? palette.panel3 : palette.fg,
    "--tooltip-fg": mode === "dark" ? palette.fg : palette.panel,
    "--scrollbar-thumb": palette.tick,
    "--button-radius": recipe.controlRadius,
    "--input-radius": recipe.controlRadius,
    "--nav-item-radius": recipe.navRadius,
    "--dialog-radius": recipe.dialogRadius,
    "--card-shadow": recipe.cardShadow,
    "--card-shadow-hover": recipe.cardShadowHover,
    "--material-blur": recipe.blur,
    "--hairline-width": recipe.lineWidth,
    "--hover-lift": recipe.hoverLift,
    "--press-scale": recipe.pressScale,
    "--page-enter-distance": recipe.enterDistance,
    "--heading-weight": recipe.headingWeight,
    "--heading-tracking": recipe.headingTracking,
    "--label-tracking": recipe.labelTracking,
    "--label-transform": recipe.labelTransform,
    "--display-family": recipe.displayFont,
    "--theme-fast": recipe.fast,
    "--theme-move": recipe.move,
    "--theme-easing": recipe.easing,
  };
  return { theme, accent, mode, density: normalized.density, motion: normalized.motion, variables };
}

export function applyAppearanceVariables(
  element: HTMLElement,
  resolved: ResolvedAppearance,
): void {
  for (const [name, value] of Object.entries(resolved.variables)) {
    element.style.setProperty(name, value);
  }
  const recipe = resolved.theme.recipe;
  const radius = /^\d+(?:\.\d+)?px$/.test(recipe.cardRadius)
    ? Number.parseFloat(recipe.cardRadius)
    : 12;
  element.style.colorScheme = resolved.mode;
  element.dataset.theme = resolved.theme.id;
  element.dataset.themeRecipe = recipe.variant;
  element.dataset.mode = resolved.mode;
  element.dataset.density = resolved.density;
  element.dataset.motion = resolved.motion;
  element.style.setProperty("--radius-xs", `${Math.max(2, radius - 8)}px`);
  element.style.setProperty("--radius-sm", `${Math.max(3, radius - 4)}px`);
  element.style.setProperty("--radius-md", `${radius}px`);
  element.style.setProperty("--radius-lg", `${radius + 6}px`);
  const compact = resolved.density === "compact";
  element.style.setProperty("--space-3", compact ? "9px" : "12px");
  element.style.setProperty("--space-4", compact ? "11px" : "16px");
  element.style.setProperty("--space-6", compact ? "16px" : "24px");
  element.style.setProperty("--row-h", compact ? "50px" : "60px");
  const reduced = resolved.motion === "reduce";
  element.style.setProperty("--dur-fast", reduced ? "1ms" : recipe.fast);
  element.style.setProperty("--dur-move", reduced ? "1ms" : recipe.move);
  element.style.setProperty("--ease-move", reduced ? "linear" : recipe.easing);
  if (reduced) {
    element.style.setProperty("--hover-lift", "0px");
    element.style.setProperty("--page-enter-distance", "0px");
    element.style.setProperty("--press-scale", "1");
  }
}
