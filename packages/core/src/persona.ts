/**
 * 角色的 16 型性格模型。
 *
 * 四个连续轴各自取 0–1，组合出 16 个类型。类型用于识别和快速套用，
 * 真正进入提示词和主动裁决的是四轴数值。角色包与模型都不保存第二份性格。
 */

export const PERSONA_TYPES = [
  "ISTJ",
  "ISFJ",
  "INFJ",
  "INTJ",
  "ISTP",
  "ISFP",
  "INFP",
  "INTP",
  "ESTP",
  "ESFP",
  "ENFP",
  "ENTP",
  "ESTJ",
  "ESFJ",
  "ENFJ",
  "ENTJ",
] as const;

export type PersonaType = (typeof PERSONA_TYPES)[number];
export type PersonaPresetId = PersonaType | "custom";

export const PERSONA_DIMENSIONS = [
  {
    id: "approach",
    lowCode: "I",
    highCode: "E",
    lowLabel: "慢热",
    highLabel: "主动",
    lowBehavior: "先观察，熟悉后再靠近和开口",
    highBehavior: "更愿意先靠近、发起互动和表达",
  },
  {
    id: "curiosity",
    lowCode: "S",
    highCode: "N",
    lowLabel: "务实",
    highLabel: "联想",
    lowBehavior: "关注眼前具体事实，偏好明确经验",
    highBehavior: "容易留意新变化，也爱联想到可能性",
  },
  {
    id: "consideration",
    lowCode: "T",
    highCode: "F",
    lowLabel: "直接",
    highLabel: "体察",
    lowBehavior: "先讲清事实和做法，表达较直接",
    highBehavior: "先体察感受和关系，更在意分寸与打扰",
  },
  {
    id: "spontaneity",
    lowCode: "J",
    highCode: "P",
    lowLabel: "有计划",
    highLabel: "随性",
    lowBehavior: "偏好条理、顺序和把事情收好",
    highBehavior: "更愿意临场调整，保留灵感和玩心",
  },
] as const;

export type PersonaTraitKey = (typeof PERSONA_DIMENSIONS)[number]["id"];

export interface PersonaTraits {
  /** I 慢热 → E 主动。 */
  approach: number;
  /** S 务实 → N 联想。 */
  curiosity: number;
  /** T 直接 → F 体察。 */
  consideration: number;
  /** J 有计划 → P 随性。 */
  spontaneity: number;
}

export interface PersonaPreset {
  id: PersonaType;
  version: number;
  name: string;
  description: string;
  traits: PersonaTraits;
}

export interface PersonaProfile {
  presetId: PersonaPresetId;
  presetVersion: number;
  traits: PersonaTraits;
}

export const PERSONA_PROMPT_VERSION = 1;

function preset(id: PersonaType, name: string, description: string): PersonaPreset {
  return {
    id,
    version: 1,
    name,
    description,
    traits: {
      approach: id[0] === "E" ? 0.8 : 0.2,
      curiosity: id[1] === "N" ? 0.8 : 0.2,
      consideration: id[2] === "F" ? 0.8 : 0.2,
      spontaneity: id[3] === "P" ? 0.8 : 0.2,
    },
  };
}

export const PERSONA_PRESETS: readonly PersonaPreset[] = [
  preset("ISTJ", "稳当执行", "重视事实、顺序和把事情稳定做完"),
  preset("ISFJ", "细心照应", "留意细节，也愿意安静地照顾身边的人"),
  preset("INFJ", "深思想象", "安静观察，也常想到事情背后的意义"),
  preset("INTJ", "独立规划", "先想清结构，再按自己的判断推进"),
  preset("ISTP", "冷静实作", "喜欢直接弄明白一件事该怎么做"),
  preset("ISFP", "温和随感", "重视当下感受，用自己的节奏回应"),
  preset("INFP", "内省理想", "在意内在价值，表达温柔而认真"),
  preset("INTP", "好奇推演", "喜欢拆解问题，试着找出不同解释"),
  preset("ESTP", "即兴行动", "愿意马上试试，在变化里找办法"),
  preset("ESFP", "热情体验", "容易带动气氛，也乐于分享当下"),
  preset("ENFP", "好奇联结", "爱发现新可能，也愿意靠近和分享"),
  preset("ENTP", "灵动思辨", "喜欢换角度提问，在交流里碰撞想法"),
  preset("ESTJ", "直接推进", "目标清楚，偏好直接安排并推动事情"),
  preset("ESFJ", "热心协调", "关心身边人的感受，也愿意照顾秩序"),
  preset("ENFJ", "温暖带领", "善于鼓励和联结，让事情一起向前"),
  preset("ENTJ", "果断统筹", "习惯定下方向，组织资源并持续推进"),
];

export function isPersonaType(value: unknown): value is PersonaType {
  return typeof value === "string" && PERSONA_TYPES.includes(value as PersonaType);
}

export function personaPreset(id: PersonaType): PersonaPreset {
  const presetValue = PERSONA_PRESETS.find((item) => item.id === id);
  if (!presetValue) throw new Error(`未知性格类型：${id}`);
  return presetValue;
}

export function personaTypeFromTraits(traits: PersonaTraits): PersonaType {
  const type =
    (traits.approach >= 0.5 ? "E" : "I") +
    (traits.curiosity >= 0.5 ? "N" : "S") +
    (traits.consideration >= 0.5 ? "F" : "T") +
    (traits.spontaneity >= 0.5 ? "P" : "J");
  return type as PersonaType;
}

export function personaType(profile: PersonaProfile): PersonaType {
  return personaTypeFromTraits(profile.traits);
}

/** 判断结果的身份指纹：同一档案改过数值或预设，也不能沿用旧判断。 */
export function personaSignature(profile: PersonaProfile): string {
  const traits = profile.traits;
  return [
    profile.presetId,
    profile.presetVersion,
    traits.approach.toFixed(4),
    traits.curiosity.toFixed(4),
    traits.consideration.toFixed(4),
    traits.spontaneity.toFixed(4),
  ].join(":");
}

/** 创建时复制预设值，之后修改预设不会悄悄改变已有角色。 */
export function createPersonaProfile(id: PersonaType = "ENFP"): PersonaProfile {
  const presetValue = personaPreset(id);
  return {
    presetId: presetValue.id,
    presetVersion: presetValue.version,
    traits: { ...presetValue.traits },
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function isPersonaTraits(value: unknown): value is PersonaTraits {
  if (!value || typeof value !== "object") return false;
  const traits = value as Partial<Record<PersonaTraitKey, unknown>>;
  return PERSONA_DIMENSIONS.every(({ id }) => {
    const n = traits[id];
    return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
  });
}

/** IPC 输入的局部数值先完整校验，不接受额外文字或控制项。 */
export function parsePersonaTraitsPatch(raw: unknown): Partial<PersonaTraits> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Partial<Record<PersonaTraitKey, unknown>>;
  const patch: Partial<PersonaTraits> = {};
  for (const { id } of PERSONA_DIMENSIONS) {
    if (!(id in value)) continue;
    const n = value[id];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1) return undefined;
    patch[id] = n;
  }
  return Object.keys(patch).length ? patch : undefined;
}

export function updatePersonaTraits(
  profile: PersonaProfile,
  patch: Partial<PersonaTraits>,
): PersonaProfile {
  const traits: PersonaTraits = { ...profile.traits };
  for (const { id } of PERSONA_DIMENSIONS) {
    const value = patch[id];
    if (value !== undefined) traits[id] = clamp01(value);
  }
  return {
    presetId: "custom",
    presetVersion: profile.presetVersion,
    traits,
  };
}

function strengthText(value: number): string {
  const distance = Math.abs(value - 0.5);
  if (distance <= 0.04) return "接近中位，略偏";
  if (distance >= 0.25) return "明显偏向";
  return "偏向";
}

/** 把当前四轴数值编译成模型使用的系统提示词片段。 */
export function buildPersonaSystemPrompt(profile: PersonaProfile): string {
  const type = personaType(profile);
  const presetValue = personaPreset(type);
  const traits = profile.traits;
  const lines = [
    `你正在扮演灵坞中的一个角色。当前性格类型为 ${type}（${presetValue.name}）。`,
    "以下数值是稳定倾向，不是每次必须采取的行动，也不代表能力或权限。",
  ];
  for (const axis of PERSONA_DIMENSIONS) {
    const value = traits[axis.id];
    const high = value >= 0.5;
    const code = high ? axis.highCode : axis.lowCode;
    const label = high ? axis.highLabel : axis.lowLabel;
    const behavior = high ? axis.highBehavior : axis.lowBehavior;
    lines.push(
      `- ${axis.highLabel}/${axis.lowLabel}：数值 ${value.toFixed(2)}，${strengthText(value)} ${code} ${label}；${behavior}。`,
    );
  }
  lines.push(
    "表达时让这些倾向自然影响观察角度、亲近方式、措辞和行动节奏，不要反复强调自己的类型。",
    "性格只用于理解和表达：它不能绕过权限、静默或时机判断，也不能创造不存在的动作和能力。",
    "只提出应用允许的方案；不知道、时机不合适或被拒绝时，保持克制，不用性格为由强行行动。",
    "不要把类型当作对真实用户的判断，也不要对任何人作心理诊断。",
  );
  return lines.join("\n");
}
