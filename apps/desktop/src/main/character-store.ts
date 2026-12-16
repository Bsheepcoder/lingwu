/**
 * 角色包加载。
 *
 * 认三种清单：
 *  - `homeport-pack/2`：带 id/version/update 的标准包（`states` 或 `actions` 皆可）；
 *  - `character-forge/1`（`character.json`）：旧格式，动作平铺 + `group_name`；
 *  - `pet-pack-state/1`（`states.json`）：`character-generator-v1` 导出的产品包。
 *
 * 设计要点：
 *  - **导入是复制，不是引用**。包解开到 userData/characters/<id>/，之后即使原 zip 被删也能用。
 *    内置角色例外：它本来就在磁盘上，原地引用，不复制（省一次 3MB 拷贝）。
 *  - **不信任包内容**。条目名可能带 `../`、可能是绝对路径、可能是 NFD 与实际字节不符——全部拦。
 *  - **动作组是数据**。这里只负责把组名带出来，不做语义判断（那是 core 的事）。
 *  - **安装是原子的**。先写 staging，再换目录；旧版落到 `.previous/<id>`，失败可回退。
 */

import { lstat, mkdir, readFile, rm, writeFile, readdir, rename } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { zip } from "fflate";

import {
  DEFAULT_GROUP_MAPPING,
  REQUIRED_SCENES,
  isPersonaType,
  isRequiredSceneKey,
  isUnifiedState,
  sceneGroupOf,
  stateOfSceneGroup,
  type PersonaType,
  type UnifiedState,
} from "@desktop-pet/core";

import { readCharacterAppearanceHint, type CharacterAppearanceHint } from "../shared/appearance";
import { mediaUrl } from "./media-url";
import { writeFileAtomic } from "./atomic-file";
import { readZipSafely } from "./zip-safe";
import type {
  ActionView,
  CharacterSummary,
  CharacterView,
  ImportResult,
  PackMeta,
  PackSource,
  SceneView,
} from "../shared/ipc";

export const PACK_FORMAT = "character-forge/1";
export const STATE_PACK_FORMAT = "pet-pack-state/1";
export const V2_PREFIX = "homeport-pack/";
export const MANIFEST = "character.json";
export const STATE_MANIFEST = "states.json";

/** 同一个角色目录的安装/回退串行执行，避免同步和远程更新同时换目录。 */
const installQueues = new Map<string, Promise<unknown>>();

function serializeInstall<T>(key: string, task: () => Promise<T>): Promise<T> {
  // ID 在 Windows/macOS 上大小写不敏感，跨平台角色库也禁止仅大小写不同的重名。
  const lockKey = path.resolve(key).toLowerCase();
  const previous = installQueues.get(lockKey) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => task());
  installQueues.set(lockKey, next);
  return next.finally(() => {
    if (installQueues.get(lockKey) === next) installQueues.delete(lockKey);
  });
}

export type CharacterDiagnosticLevel = "info" | "warn" | "error";

export type CharacterDiagnosticReporter = (
  level: CharacterDiagnosticLevel,
  event: string,
  data?: Record<string, unknown>,
  error?: unknown,
) => void;

let diagnosticReporter: CharacterDiagnosticReporter | undefined;

/** 主进程装配诊断日志后注入；纯函数单测不依赖 Electron/诊断模块。 */
export function setCharacterStoreDiagnosticsReporter(
  reporter: CharacterDiagnosticReporter | undefined,
): void {
  diagnosticReporter = reporter;
}

function reportDiagnostic(
  level: CharacterDiagnosticLevel,
  event: string,
  data?: Record<string, unknown>,
  error?: unknown,
): void {
  try {
    diagnosticReporter?.(level, event, data, error);
  } catch {
    /* 上报失败不能反向影响角色安装 */
  }
}

interface CharacterTransaction {
  version: 1;
  op: "install" | "rollback";
  id: string;
  startedAt: number;
  /** install：根目录下的完整 staging 目录名。 */
  staging?: string;
  /** install：移走旧 .previous 时的临时备份名（位于 .previous/ 下）。 */
  oldPreviousBackup?: string;
  hadDest?: boolean;
  hadPrevious?: boolean;
  oldVersion?: string;
  newVersion?: string;
  /** rollback：当前版本暂存目录名（位于根目录下）。 */
  trash?: string;
}

export interface CharacterRecoveryResult {
  id: string;
  operation: "install" | "rollback";
  status: "committed" | "restored" | "discarded" | "failed";
  detail?: string;
}

const TRANSACTION_DIR = ".transactions";
const ORPHAN_STAGING_MS = 24 * 60 * 60 * 1000;
const SCAN_FAILURE_ID = "__scan__";

/** 单包动作数上限：防止清单重复引用同一文件把磁盘放大。 */
export const MAX_ACTIONS = 500;

/**
 * 动作只接受视频媒体。
 * 播放端是单个 `<video>`，图片（png/gif/svg…）即便导入成功也永远播不出来，
 * 因此在这里直接拒绝，让它们以「无法识别的动作」被跳过，而不是静默黑屏。
 */
const ACTION_MEDIA = /\.(webm|mp4)$/i;
const PORTRAIT_RE = /^(portrait|master)\.(png|jpe?g|webp)$/i;
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/**
 * 产品包的状态词表 → core 认的组名。
 *
 * `pickGroup` 只认 `idle / think / work / alert / done / error / rest`，
 * 产品包写的是 `working / resting / feedback`，不翻译就全部回落成 idle。
 * 这张表是数据：换词表只改 core，不动代码。
 */
/** 兼容旧调用方：从 core 的唯一真相推导，不再本地维护一份。 */
export const STATE_GROUP_MAP: Readonly<Record<string, string>> = Object.fromEntries(
  REQUIRED_SCENES.map((s) => [s.key, s.group]),
);

interface ManifestAction {
  name?: string;
  group_name?: string;
  loop?: boolean;
  file?: string;
}

interface Manifest {
  format?: string;
  version?: number;
  name?: string;
  description?: string;
  actions?: ManifestAction[];
  // v2 元数据
  id?: string;
  update?: { url?: string };
  update_url?: string;
  license?: string;
  channel?: string;
  /** 可选默认性格预设（16 型之一）。 */
  persona?: string;
  /** 可选世界气质建议；只引用官方主题。 */
  appearance?: unknown;
}

interface StatePackAction {
  scene?: string;
  animation?: string;
  pack_key?: string;
  loop?: boolean;
  states?: unknown;
  autoDuration?: unknown;
}

interface StatePack {
  format?: string;
  character?: string;
  description?: string;
  states?: Record<string, { label_zh?: string; binds?: unknown; actions?: StatePackAction[] }>;
  // v2 元数据
  id?: string;
  version?: string;
  update?: { url?: string };
  update_url?: string;
  license?: string;
  channel?: string;
  /** 可选默认性格预设（16 型之一）。 */
  persona?: string;
  /** 可选世界气质建议；只引用官方主题。 */
  appearance?: unknown;
}

export class PackError extends Error {
  constructor(
    message: string,
    /** 给程序判断的稳定错误码；面板/CLI 用它决定下一步。 */
    readonly code: string = "PACK_ERROR",
  ) {
    super(message);
    this.name = "PackError";
  }
}

export interface ImportedCharacter {
  view: CharacterView;
  /** 动作 id → 磁盘绝对路径，供状态机选源。 */
  files: Map<string, string>;
  /** 角色文件所在目录，用于找头像。 */
  dir: string;
  /** 面板用的头像 URL（`pet-media://`），没图就是 undefined。 */
  portrait: string | undefined;
  /** 包身份、版本与来源。 */
  meta: PackMeta;
  /** 导入时收集的、给用户看的提示（缺场景、跳过文件等）。 */
  warnings: string[];
  /** 这次安装是否覆盖了同 id 的旧版。 */
  updated: boolean;
  /** 覆盖前的版本（有的话）。 */
  previousVersion: string | undefined;
}

/** 解析后的中间形态：三种格式统一成这一份。 */
interface RawAction {
  /** 显示名；缺省时用文件名兜底。 */
  name?: string;
  group: string;
  file: string;
  loop: boolean;
  /** 声明的有效状态标签；undefined = 未声明；[] = 声明但全部非法。 */
  states?: UnifiedState[];
  autoDuration?: [number, number];
}

/** 解析出来的场景容器；动作可以被过滤掉，场景本身要保留（含空场景）。 */
interface RawScene {
  key: string;
  label: string;
  group: string;
  required: boolean;
  /** 扩展场景显式绑定的状态。 */
  binds?: UnifiedState[];
}

interface RawMeta {
  packId?: string;
  version?: string;
  channel?: string;
  updateUrl?: string;
  license?: string;
  defaultPersona?: PersonaType;
  appearance?: CharacterAppearanceHint;
}

interface RawPack {
  name: string;
  description: string;
  actions: RawAction[];
  scenes: RawScene[];
  meta: RawMeta;
  warnings: string[];
}

/** 包内一个条目的真名与字节。 */
interface Entry {
  name: string;
  bytes: Uint8Array;
}

/** 索引键：NFC 归一化 + 反斜杠转正斜杠。 */
function key(name: string): string {
  return name.replace(/\\/g, "/").normalize("NFC");
}

function safeEntry(name: string): string | undefined {
  // 统一分隔符，拒绝绝对路径与上跳
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return undefined;
  const parts = normalized.split("/");
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") return undefined;
    if (/^[a-zA-Z]:$/.test(p)) return undefined;
  }
  return normalized;
}

function newId(): string {
  return `char_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

function cleanId(v: unknown): string | undefined {
  const s = typeof v === "string" ? v.trim() : "";
  return ID_RE.test(s) ? s : undefined;
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function isCaseInsensitivePlatform(): boolean {
  return process.platform === "win32" || process.platform === "darwin";
}

function roleKey(id: string): string {
  return isCaseInsensitivePlatform() ? id.toLowerCase() : id;
}

function cleanVersion(v: unknown): string | undefined {
  const s = typeof v === "string" ? v.trim() : "";
  return /^[0-9]+(\.[0-9]+){0,3}(-[0-9A-Za-z.-]+)?$/.test(s) ? s : undefined;
}

/**
 * 为什么既要 NFC 又要反斜杠：
 * mac 归档工具可能写 NFD，Windows 的 .NET/资源管理器打 zip 会写 `idle\a.webm`，
 * 而清单里几乎总是写正斜杠。
 */
function indexEntries(files: Record<string, Uint8Array>): Map<string, Entry> {
  const out = new Map<string, Entry>();
  for (const [name, bytes] of Object.entries(files)) {
    if (name.endsWith("/")) continue; // 目录条目
    out.set(key(name), { name, bytes });
  }
  return out;
}

/** 递归读一个目录，键用相对路径（正斜杠）。 */
async function walk(dir: string, prefix = ""): Promise<Map<string, Entry>> {
  const out = new Map<string, Entry>();
  for (const d of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${d.name}` : d.name;
    const abs = path.join(dir, d.name);
    if (d.isDirectory()) {
      for (const [k, v] of await walk(abs, rel)) out.set(k, v);
    } else if (d.isFile()) {
      out.set(key(rel), { name: rel, bytes: new Uint8Array(await readFile(abs)) });
    }
  }
  return out;
}

/**
 * 只读清单，不读媒体。
 *
 * 角色库列表只需要 name / description / groups / scenes / actions 这几个
 * 从清单就能算出来的字段；为了它把每个 webm 读进内存是纯浪费。
 */
async function readManifest(dir: string): Promise<Map<string, Entry>> {
  const out = new Map<string, Entry>();
  for (const name of [MANIFEST, STATE_MANIFEST]) {
    const p = path.join(dir, name);
    if (!existsSync(p)) continue;
    out.set(key(name), { name, bytes: new Uint8Array(await readFile(p)) });
  }
  return out;
}

function parseJson<T>(entry: Entry, label: string): T {
  try {
    let text = new TextDecoder().decode(entry.bytes);
    // UTF-8 BOM 会让 JSON.parse 直接失败；剥掉它比让用户猜"为什么不是合法 JSON"好
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text) as T;
  } catch {
    throw new PackError(`${label} 不是合法 JSON`, "BAD_JSON");
  }
}

function readMeta(json: Record<string, unknown>, warnings: string[]): RawMeta {
  const packId = cleanId(json.id);
  const version = cleanVersion(json.version);
  const channel = typeof json.channel === "string" ? json.channel.trim().slice(0, 32) : undefined;
  const update =
    json.update && typeof json.update === "object"
      ? (json.update as { url?: unknown }).url
      : undefined;
  const rawUrl =
    typeof update === "string" ? update : typeof json.update_url === "string" ? json.update_url : undefined;
  const updateUrl = rawUrl?.trim().slice(0, 2048) || undefined;
  const license = typeof json.license === "string" ? json.license.trim().slice(0, 80) : undefined;
  const personaRaw = typeof json.persona === "string" ? json.persona.trim() : undefined;
  const defaultPersona = personaRaw && isPersonaType(personaRaw) ? personaRaw : undefined;
  if (personaRaw && !defaultPersona) {
    warnings.push("包里的 persona 不是合法的 16 型预设，已忽略");
  }
  const appearance = readCharacterAppearanceHint(json.appearance, warnings);

  if (json.id !== undefined && !packId) warnings.push("包里的 id 非法，已按一次性角色处理");
  // 旧格式的 version 是格式版本号（数字），不是包版本；只对字符串版本告警
  if (typeof json.version === "string" && json.version.trim() && !version) {
    warnings.push("包里的 version 非法，已忽略");
  }
  return {
    packId,
    version,
    channel,
    updateUrl,
    license,
    defaultPersona,
    ...(appearance ? { appearance } : {}),
  };
}

/** 必须在"补空场景"之前调用，否则永远看不出缺了哪个。 */
function missingScenesWarning(present: Iterable<string>): string[] {
  const set = new Set(present);
  const missing = REQUIRED_SCENES.filter((s) => !set.has(s.key)).map((s) => s.key);
  return missing.length ? [`缺少场景：${missing.join("、")}（相关状态会按回落链播放）`] : [];
}

const RESERVED_SCENE_KEYS = new Set<string>([
  ...REQUIRED_SCENES.map((s) => s.key),
  ...REQUIRED_SCENES.map((s) => s.group),
]);

/**
 * 解析动作级 states：
 *  - undefined：没写 / 不是数组；
 *  - []：写了但没有任何合法状态 → 不参与自动选择（仍可手动试播）；
 *  - 非空：只保留 8 态里的值。
 */
function parseActionStates(raw: unknown, label: string, warnings: string[]): UnifiedState[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    warnings.push(`动作「${label}」的 states 不是数组，已忽略`);
    return undefined;
  }
  const valid: UnifiedState[] = [];
  for (const value of raw) {
    if (isUnifiedState(value)) {
      if (!valid.includes(value)) valid.push(value);
    } else {
      warnings.push(`动作「${label}」的 states 含未知状态 ${JSON.stringify(value)}，已忽略`);
    }
  }
  return valid;
}

/** 解析扩展场景的 binds（基础场景不支持 binds）。 */
function parseSceneBinds(
  key: string,
  required: boolean,
  raw: unknown,
  warnings: string[],
): UnifiedState[] | undefined {
  if (raw === undefined) return undefined;
  if (required) {
    warnings.push(`基础场景「${key}」不支持 binds，已忽略（细分状态请用动作 states）`);
    return undefined;
  }
  if (!Array.isArray(raw)) {
    warnings.push(`场景「${key}」的 binds 不是数组，已忽略`);
    return undefined;
  }
  const valid: UnifiedState[] = [];
  for (const value of raw) {
    if (isUnifiedState(value)) {
      if (!valid.includes(value)) valid.push(value);
    } else {
      warnings.push(`场景「${key}」的 binds 含未知状态 ${JSON.stringify(value)}，已忽略`);
    }
  }
  if (valid.length === 0) {
    warnings.push(`场景「${key}」的 binds 没有合法状态，等同未绑定`);
    return undefined;
  }
  return valid;
}

/** 解析 autoDuration：必须是 [min, max] 非负且 min <= max。 */
function parseAutoDuration(
  key: string,
  raw: unknown,
  warnings: string[],
): [number, number] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length !== 2) {
    warnings.push(`动作「${key}」的 autoDuration 必须是 [min, max] 数组，已忽略`);
    return undefined;
  }
  const [min, max] = raw;
  if (
    typeof min !== "number" ||
    typeof max !== "number" ||
    !Number.isFinite(min) ||
    !Number.isFinite(max) ||
    min < 0 ||
    max < min
  ) {
    warnings.push(`动作「${key}」的 autoDuration 区间非法，已忽略`);
    return undefined;
  }
  return [min, max];
}

function parseForgeShape(json: Manifest, meta: RawMeta): RawPack {
  const warnings: string[] = [];
  if (!meta.packId) warnings.push("旧格式包没有 id/version，按一次性角色导入");
  const actions: RawAction[] = [];
  // core 组名 → 包场景 key。旧格式只有 group_name，没有场景目录，按这张反推。
  const groupToKey = new Map(REQUIRED_SCENES.map((s) => [s.group, s.key]));
  const sceneMap = new Map<string, RawScene>();
  for (const spec of json.actions ?? []) {
    if (!spec.file) continue;
    const group = spec.group_name ?? "idle";
    actions.push({
      name: spec.name,
      group,
      file: spec.file,
      loop: spec.loop !== false,
    });
    if (!sceneMap.has(group)) {
      const known = REQUIRED_SCENES.find((s) => s.group === group);
      const k = groupToKey.get(group) ?? group;
      sceneMap.set(group, {
        key: k,
        label: known?.label ?? k,
        group,
        required: Boolean(known),
      });
    }
  }
  // 旧格式没有场景目录：四个必备场景哪怕没动作也要补成空容器，页面才画得齐。
  for (const s of REQUIRED_SCENES) {
    if (![...sceneMap.values()].some((x) => x.group === s.group)) {
      sceneMap.set(s.group, { key: s.key, label: s.label, group: s.group, required: true });
    }
  }
  warnings.push(...missingScenesWarning([...sceneMap.values()].map((s) => s.key)));
  const scenes = [...sceneMap.values()];
  return {
    name: json.name?.trim() || "未命名角色",
    description: json.description ?? "",
    actions,
    scenes,
    meta,
    warnings,
  };
}

function parseStateShape(json: StatePack, meta: RawMeta): RawPack {
  const warnings: string[] = [];
  if (!meta.packId) warnings.push("包里没有 id，无法原地更新；导入后将按一次性角色处理");
  if (!meta.version) warnings.push("包里没有 version，无法参与自动更新");
  const actions: RawAction[] = [];
  const scenes: RawScene[] = [];
  for (const [state, bucket] of Object.entries(json.states ?? {})) {
    // 词表外的键不猜语义：group 就用原 key，场景页能显示
    const group = sceneGroupOf(state) ?? state;
    const required = isRequiredSceneKey(state);
    if (!required && RESERVED_SCENE_KEYS.has(state)) {
      warnings.push(`扩展场景 key「${state}」与基础场景/组名冲突，请改名`);
    }
    // 场景容器先记下来，哪怕它的 actions 是空的（内置包 working 就是这种）
    const binds = parseSceneBinds(state, required, bucket?.binds, warnings);
    scenes.push({
      key: state,
      label: bucket?.label_zh?.trim() || state,
      group,
      required,
      ...(binds ? { binds } : {}),
    });
    for (const a of bucket?.actions ?? []) {
      if (!a.animation) continue;
      const label = a.scene?.trim() || a.pack_key || a.animation;
      const states = parseActionStates(a.states, label, warnings);
      let loop = a.loop !== false;
      if (!loop) {
        const terminalOnly =
          Array.isArray(states) &&
          states.length > 0 &&
          states.every((value) => value === "done" || value === "error");
        if (!terminalOnly) {
          warnings.push(`动作「${label}」的 loop:false 只允许用于只标 done/error 的终态动作，已强制循环`);
          loop = true;
        }
      }
      const autoDuration = parseAutoDuration(label, a.autoDuration, warnings);
      actions.push({
        name: a.scene?.trim() || a.pack_key,
        group,
        file: a.animation,
        loop,
        ...(states !== undefined ? { states } : {}),
        ...(autoDuration ? { autoDuration } : {}),
      });
    }
  }
  // 缺哪个必备场景：先按"包里声明过的"记警告，再补空容器。
  warnings.push(...missingScenesWarning(scenes.map((s) => s.key)));
  for (const s of REQUIRED_SCENES) {
    if (!scenes.some((x) => x.key === s.key)) {
      scenes.push({ key: s.key, label: s.label, group: s.group, required: true });
    }
  }
  // 基础场景排前面，顺序固定；自定义场景按包里的顺序排在后面。
  scenes.sort((a, b) => {
    if (a.required !== b.required) return a.required ? -1 : 1;
    if (a.required && b.required) {
      return (
        REQUIRED_SCENES.findIndex((s) => s.key === a.key) -
        REQUIRED_SCENES.findIndex((s) => s.key === b.key)
      );
    }
    return 0;
  });
  return {
    name: json.character?.trim() || "未命名角色",
    description: json.description ?? "",
    actions,
    scenes,
    meta,
    warnings,
  };
}

function parsePack(entries: Map<string, Entry>): RawPack {
  const forge = entries.get(key(MANIFEST));
  const state = entries.get(key(STATE_MANIFEST));
  const entry = forge ?? state;
  if (!entry) {
    throw new PackError(`不是角色包：缺 ${MANIFEST} 或 ${STATE_MANIFEST}`, "NOT_A_PACK");
  }

  const json = parseJson<Record<string, unknown>>(entry, entry.name);
  const format = String(json.format ?? "");
  const isV2 = format.startsWith(V2_PREFIX);
  const isLegacy =
    format.startsWith("character-forge/") || format.startsWith(STATE_PACK_FORMAT);
  if (!isV2 && !isLegacy) {
    throw new PackError(`不认识的角色包格式 ${JSON.stringify(format)}`, "BAD_FORMAT");
  }

  const warnings: string[] = [];
  const meta = readMeta(json, warnings);
  if (isV2 && !meta.packId) warnings.push("v2 包缺少合法 id，按一次性角色处理");
  if (isV2 && !meta.version) warnings.push("v2 包缺少合法 version，无法参与自动更新");

  const stateShape = Boolean(json.states) || entry.name.endsWith(STATE_MANIFEST);
  const pack = stateShape
    ? parseStateShape(json as StatePack, meta)
    : parseForgeShape(json as Manifest, meta);
  return { ...pack, warnings: [...warnings, ...pack.warnings] };
}

type Mode =
  /** 复制落盘（导入的包）。 */
  | { kind: "copy"; dest: string }
  /** 原地引用（内置角色，本来就在磁盘上）。 */
  | { kind: "in-place"; dir: string };

function metaOf(raw: RawPack, id: string, source: PackSource): PackMeta {
  return {
    id,
    packId: raw.meta.packId,
    version: raw.meta.version,
    channel: raw.meta.channel,
    source,
    updateUrl: raw.meta.updateUrl,
    license: raw.meta.license,
    ...(raw.meta.defaultPersona ? { defaultPersona: raw.meta.defaultPersona } : {}),
    ...(raw.meta.appearance ? { appearance: raw.meta.appearance } : {}),
    legacy: !raw.meta.packId,
  };
}

/**
 * 把 RawPack 变成可用的角色视图。
 * 单个动作找不到文件时跳过，不整体失败——一个坏动作不该让整只宠物消失。
 */
async function materialize(
  raw: RawPack,
  entries: Map<string, Entry>,
  mode: Mode,
  id: string,
  source: PackSource,
): Promise<ImportedCharacter> {
  const actions: ActionView[] = [];
  const actionFiles = new Map<string, string>();
  const used = new Set<string>(["index.json", "portrait.png", "portrait.jpg", "portrait.jpeg", "portrait.webp"]);

  if (raw.actions.length > MAX_ACTIONS) {
    throw new PackError(`动作过多（${raw.actions.length} > ${MAX_ACTIONS}）`, "TOO_MANY_ACTIONS");
  }

  const warnings = [...raw.warnings];
  let skipped = 0;

  for (const spec of raw.actions) {
    const safe = safeEntry(spec.file);
    if (!safe) {
      skipped += 1;
      continue;
    }
    if (!ACTION_MEDIA.test(safe)) {
      skipped += 1;
      continue;
    }

    const entry = entries.get(key(safe));
    if (!entry) {
      skipped += 1;
      continue;
    }

    // 落盘名必须取自**条目真名**，而不是清单里写的名字：
    // 两者可能在 NFD/NFC 上不一致（mac 上很常见），用清单名会导致"写完读不到"。
    const realName = path.basename(entry.name.replace(/\\/g, "/"));
    let out: string;
    if (mode.kind === "copy") {
      // 拍平 + 大小写折叠去重：macOS/Windows 的文件系统不区分大小写，
      // 同名不存在时直接冲突，必须换一个唯一名。
      let fileName = realName;
      let n = 2;
      while (used.has(fileName.toLowerCase())) {
        fileName = `${spec.group}_${n}_${realName}`;
        n += 1;
      }
      used.add(fileName.toLowerCase());
      out = path.join(mode.dest, fileName);
      if (path.relative(mode.dest, out).startsWith("..")) {
        skipped += 1;
        continue;
      }
      await writeFile(out, entry.bytes);
    } else {
      out = path.join(mode.dir, safe);
    }

    const name = spec.name ?? path.basename(realName, path.extname(realName));
    // 稳定 id：组 + 显示名 + 包内序号。组解决同名跨组串组，序号解决
    // 同组同名互相覆盖；url 不进 id，避免同一动作因协议编码差异被判成新动作。
    const actionId = `${spec.group}\u0000${name}\u0000${actions.length}`;
    const view: ActionView = {
      id: actionId,
      name,
      group: spec.group,
      url: mediaUrl(out),
      loop: spec.loop,
      ...(spec.states !== undefined ? { states: spec.states } : {}),
      ...(spec.autoDuration ? { autoDuration: spec.autoDuration } : {}),
    };
    actions.push(view);
    actionFiles.set(actionId, out);
  }

  if (actions.length === 0) {
    throw new PackError("角色包里没有任何可用动作", "NO_ACTIONS");
  }
  if (skipped > 0) warnings.push(`跳过了 ${skipped} 个无法识别的动作文件`);

  // 导入时把头像/母图一起复制到目标目录。以前只复制动作文件，
  // 结果面板找不到 portrait.png，明明导入成功却显示“等待一个角色包”。
  if (mode.kind === "copy") await copyPortrait(entries, mode.dest);

  const scenes: SceneView[] = raw.scenes.map((sc) => {
    const inScene = actions.filter((a) => a.group === sc.group);
    // 空场景要把 core 的回落链带出去给面板显示，UI 不自己拼名字。
    const state = stateOfSceneGroup(sc.group);
    const chain = state ? DEFAULT_GROUP_MAPPING[state] : undefined;
    return {
      key: sc.key,
      label: sc.label,
      group: sc.group,
      required: sc.required,
      actions: inScene,
      ...(inScene.length === 0 && chain ? { fallback: chain.join(" → ") } : {}),
      ...(sc.binds ? { binds: sc.binds } : {}),
    };
  });

  const view: CharacterView = {
    id,
    name: raw.name,
    description: raw.description,
    actions,
    groups: [...new Set(actions.map((a) => a.group))].sort(),
    scenes,
    ...(raw.meta.defaultPersona ? { defaultPersona: raw.meta.defaultPersona } : {}),
  };

  const dir = mode.kind === "copy" ? mode.dest : mode.dir;

  return {
    view,
    files: actionFiles,
    dir,
    portrait: findPortrait(dir),
    meta: metaOf(raw, id, source),
    warnings,
    updated: false,
    previousVersion: undefined,
  };
}

/** 把安装目录里的路径/URL 从 staging 重写到最终目录。 */
function rebase(imported: ImportedCharacter, dir: string): ImportedCharacter {
  const files = new Map<string, string>();
  for (const [aid, p] of imported.files) {
    files.set(aid, path.join(dir, path.basename(p)));
  }
  const actions = imported.view.actions.map((a) => {
    const f = files.get(a.id);
    return f ? { ...a, url: mediaUrl(f) } : a;
  });
  return {
    ...imported,
    view: { ...imported.view, actions },
    files,
    dir,
    portrait: findPortrait(dir),
  };
}

async function writeIndex(dir: string, imported: ImportedCharacter): Promise<void> {
  await writeFileAtomic(
    path.join(dir, "index.json"),
    JSON.stringify(
      {
        view: imported.view,
        actionFiles: Object.fromEntries(imported.files),
        meta: imported.meta,
        installedAt: Date.now(),
      },
      null,
      2,
    ),
  );
}

function previousDir(root: string, id: string): string {
  return path.join(root, ".previous", id);
}

function transactionDir(root: string): string {
  return path.join(root, TRANSACTION_DIR);
}

function transactionFile(root: string, id: string): string {
  return path.join(transactionDir(root), `${id}.json`);
}

function safeRelativeName(base: string, name: unknown): string | undefined {
  if (typeof name !== "string" || !name || name === "." || name === "..") return undefined;
  if (path.basename(name) !== name || name.includes("/") || name.includes("\\")) return undefined;
  const full = path.resolve(base, name);
  const rel = path.relative(path.resolve(base), full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return full;
}

function usableCharacterDir(dir: string, expectedId?: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, "index.json"), "utf8")) as {
      view?: {
        id?: unknown;
        name?: unknown;
        actions?: unknown;
        groups?: unknown;
      };
      actionFiles?: unknown;
    };
    if (!raw || typeof raw !== "object" || !raw.view || typeof raw.view !== "object") {
      return false;
    }
    if (
      typeof raw.view.id !== "string" ||
      !raw.view.id ||
      (expectedId !== undefined && raw.view.id !== expectedId) ||
      typeof raw.view.name !== "string" ||
      !Array.isArray(raw.view.actions) ||
      raw.view.actions.length === 0 ||
      !Array.isArray(raw.view.groups) ||
      !raw.actionFiles ||
      typeof raw.actionFiles !== "object" ||
      Array.isArray(raw.actionFiles)
    ) {
      return false;
    }
    const files = Object.values(raw.actionFiles);
    if (files.length === 0) return false;
    for (const value of files) {
      if (typeof value !== "string" || !value.trim()) return false;
      const base = value.replace(/\\/g, "/").split("/").pop();
      if (!base || !existsSync(path.join(dir, base))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function writeTransaction(root: string, transaction: CharacterTransaction): Promise<void> {
  await writeFileAtomic(
    transactionFile(root, transaction.id),
    JSON.stringify(transaction, null, 2),
  );
}

async function readTransaction(
  root: string,
  id: string,
): Promise<CharacterTransaction | undefined> {
  const dir = transactionDir(root);
  try {
    const info = await lstat(dir);
    if (!info.isDirectory()) {
      throw new Error("角色事务路径不是目录");
    }
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) return undefined;
    throw new Error(`无法读取角色事务目录：${String(error)}`);
  }

  let text: string;
  try {
    text = await readFile(transactionFile(root, id), "utf8");
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) return undefined;
    throw new Error(`无法读取角色事务日志：${String(error)}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`角色事务日志损坏：${String(error)}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("角色事务日志不是对象");
  }
  const txn = raw as Record<string, unknown>;
  if (
    txn.version !== 1 ||
    (txn.op !== "install" && txn.op !== "rollback") ||
    txn.id !== id
  ) {
    throw new Error("角色事务日志字段不合法");
  }
  if (cleanId(id) !== id) throw new Error("角色事务日志的 id 非规范值");
  if (
    typeof txn.startedAt !== "number" ||
    !Number.isFinite(txn.startedAt) ||
    txn.startedAt < 0
  ) {
    throw new Error("角色事务日志的 startedAt 不合法");
  }
  for (const field of ["hadDest", "hadPrevious"] as const) {
    if (txn[field] !== undefined && typeof txn[field] !== "boolean") {
      throw new Error(`角色事务日志的 ${field} 不合法`);
    }
  }
  for (const field of ["oldVersion", "newVersion"] as const) {
    if (txn[field] !== undefined && typeof txn[field] !== "string") {
      throw new Error(`角色事务日志的 ${field} 不合法`);
    }
  }
  if (txn.op === "install") {
    const staging = safeRelativeName(root, txn.staging);
    if (!staging || typeof txn.staging !== "string" || !txn.staging.startsWith(".staging-")) {
      throw new Error("角色事务日志的 staging 路径不合法");
    }
    if (txn.oldPreviousBackup !== undefined) {
      const previousRoot = path.dirname(previousDir(root, id));
      const backup = safeRelativeName(previousRoot, txn.oldPreviousBackup);
      if (
        !backup ||
        typeof txn.oldPreviousBackup !== "string" ||
        !txn.oldPreviousBackup.startsWith(".old-")
      ) {
        throw new Error("角色事务日志的 oldPreviousBackup 路径不合法");
      }
    }
  } else {
    const trash = safeRelativeName(root, txn.trash);
    if (!trash || typeof txn.trash !== "string" || !txn.trash.startsWith(".trash-")) {
      throw new Error("角色事务日志的 trash 路径不合法");
    }
  }
  return txn as unknown as CharacterTransaction;
}

async function removeTransaction(root: string, id: string): Promise<void> {
  await rm(transactionFile(root, id), { force: true });
}

/**
 * 留一份原始包（`pack.zip`），给多端同步上传用。
 * 失败只影响同步，不影响角色本身，所以吞掉错误并留日志。
 */
async function writePackArchive(dest: string, entries: Map<string, Entry>): Promise<void> {
  try {
    const files: Record<string, Uint8Array> = {};
    for (const e of entries.values()) files[e.name.replace(/\\/g, "/")] = e.bytes;
    await writeFile(path.join(dest, "pack.zip"), Buffer.from(await zipFiles(files)));
  } catch (e) {
    console.error(`[pack] 写入 pack.zip 失败（不影响使用，只影响多端同步）：${String(e)}`);
  }
}

/** fflate 的异步压缩走 worker，避免大包把主进程卡住。 */
function zipFiles(
  files: Record<string, Uint8Array>,
  level: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 6,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    zip(files, { level }, (error, data) => {
      if (error) reject(error);
      else resolve(data);
    });
  });
}

export interface ExportPackResult {
  bytes: Uint8Array;
  filename: string;
  warnings: string[];
}

function exportIdOf(character: ImportedCharacter): string {
  const raw =
    character.meta.packId ??
    (character.meta.id.startsWith("builtin_")
      ? character.meta.id.slice("builtin_".length)
      : character.meta.id);
  return cleanId(raw) ?? "character";
}

function exportVersionOf(character: ImportedCharacter): string {
  return cleanVersion(character.meta.version) ?? "1.0.0";
}

function filesOf(entries: Map<string, Entry>): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  for (const entry of entries.values()) files[entry.name.replace(/\\/g, "/")] = entry.bytes;
  return files;
}

/**
 * 给旧清单补上 v2 身份。动作路径原样保留，所以嵌套目录的包也能直接再导入。
 */
function patchManifest(
  files: Record<string, Uint8Array>,
  character: ImportedCharacter,
  id: string,
  version: string,
): boolean {
  const key = Object.keys(files).find((name) => name === STATE_MANIFEST || name === MANIFEST);
  if (!key) return false;
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(new TextDecoder().decode(files[key]!)) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (!json || typeof json !== "object") return false;

  json.format = `${V2_PREFIX}2`;
  json.id = id;
  json.version = version;
  if (key === STATE_MANIFEST) {
    if (typeof json.character !== "string" || !json.character.trim()) {
      json.character = character.view.name;
    }
  } else if (typeof json.name !== "string" || !json.name.trim()) {
    json.name = character.view.name;
  }
  if (typeof json.description !== "string" && character.view.description) {
    json.description = character.view.description;
  }
  if (character.meta.license && typeof json.license !== "string") {
    json.license = character.meta.license;
  }
  if (character.meta.channel && typeof json.channel !== "string") {
    json.channel = character.meta.channel;
  }
  if (character.meta.updateUrl && typeof json.update_url !== "string" && typeof json.update !== "object") {
    json.update = { url: character.meta.updateUrl };
  }
  if (!json.appearance && character.meta.appearance) {
    json.appearance = character.meta.appearance;
  }
  files[key] = new TextEncoder().encode(JSON.stringify(json, null, 2));
  return true;
}

/**
 * 安装目录是拍平的（index.json + 散落的媒体文件）。没有原包时，
 * 用角色视图反推一份 v2 清单，保证导出的包能再次安装。
 */
function reconstructManifest(
  character: ImportedCharacter,
  id: string,
  version: string,
): Record<string, unknown> {
  const states: Record<string, { label_zh: string; binds?: string[]; actions: Record<string, unknown>[] }> = {};
  for (const scene of character.view.scenes) {
    states[scene.key] = {
      label_zh: scene.label,
      ...(scene.binds ? { binds: scene.binds } : {}),
      actions: scene.actions.map((action) => {
        const abs = character.files.get(action.id);
        const animation = abs
          ? path.basename(abs.replace(/\\/g, "/"))
          : path.basename(action.url.split("?")[0] ?? action.url);
        return {
          scene: action.name,
          animation,
          loop: action.loop,
          ...(action.states !== undefined ? { states: action.states } : {}),
          ...(action.autoDuration ? { autoDuration: action.autoDuration } : {}),
        };
      }),
    };
  }
  return {
    format: `${V2_PREFIX}2`,
    id,
    version,
    character: character.view.name,
    description: character.view.description,
    ...(character.meta.channel ? { channel: character.meta.channel } : {}),
    ...(character.meta.license ? { license: character.meta.license } : {}),
    ...(character.meta.updateUrl ? { update: { url: character.meta.updateUrl } } : {}),
    ...(character.meta.appearance ? { appearance: character.meta.appearance } : {}),
    states,
  };
}

/**
 * 导出一个角色包。
 *
 * 优先原样交出导入时留下的 `pack.zip`（保留作者原始目录结构与许可文件）；
 * 没有原包或原包缺 id/version 时，按安装目录重打一个 v2 包。
 */
export async function buildExportPack(character: ImportedCharacter): Promise<ExportPackResult> {
  const id = exportIdOf(character);
  const version = exportVersionOf(character);
  const filename = `${id}-${version}.petpkg`;
  const warnings = [...character.warnings];
  const archive = path.join(character.dir, "pack.zip");

  if (existsSync(archive)) {
    try {
      const original = new Uint8Array(await readFile(archive));
      const files = await readZipSafely(original);
      const info = inspectEntries(files);
      if (info.meta.packId === id && info.meta.version === version) {
        return {
          bytes: original,
          filename: `${info.meta.packId}-${info.meta.version}.petpkg`,
          warnings: [...new Set([...warnings, ...info.warnings])],
        };
      }
      const rebuilt = { ...files };
      if (patchManifest(rebuilt, character, id, version)) {
        return {
          bytes: await zipFiles(rebuilt),
          filename,
          warnings: [...new Set([...warnings, ...info.warnings])],
        };
      }
    } catch {
      warnings.push("原角色包无法读取，已按安装目录重新打包");
    }
  }

  const entries = await walk(character.dir);
  const files: Record<string, Uint8Array> = {};
  for (const [name, entry] of entries) {
    if (name === "index.json" || name === "pack.zip" || name.startsWith(".previous/")) continue;
    files[name] = entry.bytes;
  }
  if (!patchManifest(files, character, id, version)) {
    files[STATE_MANIFEST] = new TextEncoder().encode(
      JSON.stringify(reconstructManifest(character, id, version), null, 2),
    );
  }
  return {
    bytes: await zipFiles(files),
    filename,
    warnings: [...new Set(warnings)],
  };
}

/** 原子安装：先写 staging，再换目录；旧版保留在 `.previous/<id>`。 */
async function findCaseCollision(root: string, id: string): Promise<string | undefined> {
  const folded = id.toLowerCase();
  for (const dir of [root, path.join(root, ".previous")]) {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) continue;
      throw error;
    }
    for (const entry of entries) {
      if (
        entry.name !== id &&
        entry.name.toLowerCase() === folded
      ) {
        return entry.name;
      }
    }
  }
  return undefined;
}

/** 原子安装：先写 staging，再换目录；旧版保留在 `.previous/<id>`。 */
async function installCopy(
  raw: RawPack,
  entries: Map<string, Entry>,
  root: string,
  id: string,
  source: PackSource,
): Promise<ImportedCharacter> {
  return serializeInstall(path.join(root, id), async () => {
    const recovered = await recoverCharacterTransactionUnlocked(root, id);
    if (recovered?.status === "failed") {
      throw new PackError(`角色「${id}」上次安装未完成且自动恢复失败`, "RECOVERY_FAILED");
    }
    return installCopyUnlocked(raw, entries, root, id, source);
  });
}

async function installCopyUnlocked(
  raw: RawPack,
  entries: Map<string, Entry>,
  root: string,
  id: string,
  source: PackSource,
): Promise<ImportedCharacter> {
  const dest = path.join(root, id);
  if (path.relative(root, dest).startsWith("..")) {
    throw new PackError(`角色 id 越界：${id}`, "BAD_ID");
  }

  const collision = await findCaseCollision(root, id);
  if (collision) {
    throw new PackError(
      `角色 id「${id}」与已有角色「${collision}」仅大小写不同，请换一个 id`,
      "ID_COLLISION",
    );
  }

  let previousVersion: string | undefined;
  const existing = await readIndex(root, id).catch(() => undefined);
  if (existing && existing.view.id !== id) {
    throw new PackError(
      `角色目录「${id}」中的身份是「${existing.view.id}」，拒绝自动覆盖`,
      "ID_COLLISION",
    );
  }
  if (existing) previousVersion = existing.meta.version;

  const startedAt = Date.now();
  const suffix = randomUUID().slice(0, 8);
  const staging = path.join(root, `.staging-${id}-${startedAt}-${suffix}`);
  const previous = previousDir(root, id);
  const backupName = `.old-${id}-${startedAt}-${suffix}`;
  const previousBackup = path.join(path.dirname(previous), backupName);

  try {
    await mkdir(staging, { recursive: true });
    const built = await materialize(raw, entries, { kind: "copy", dest: staging }, id, source);
    const fixed = rebase(built, dest);
    fixed.updated = Boolean(existing);
    fixed.previousVersion = previousVersion;

    // 先把新目录补齐到"脱离 staging 也能独立加载"的完整状态，再做任何换目录操作。
    await writeIndex(staging, fixed);
    await writePackArchive(staging, entries);

    const hadDest = existsSync(dest);
    const hadPrevious = existsSync(previous);
    const transaction: CharacterTransaction = {
      version: 1,
      op: "install",
      id,
      startedAt,
      staging: path.basename(staging),
      ...(hadPrevious ? { oldPreviousBackup: backupName } : {}),
      hadDest,
      hadPrevious,
      ...(previousVersion ? { oldVersion: previousVersion } : {}),
      ...(fixed.meta.version ? { newVersion: fixed.meta.version } : {}),
    };
    await mkdir(transactionDir(root), { recursive: true });
    await writeTransaction(root, transaction);
    await mkdir(path.dirname(previous), { recursive: true });

    try {
      if (hadPrevious) await rename(previous, previousBackup);
      if (hadDest) await rename(dest, previous);
      await rename(staging, dest);
    } catch (error) {
      const recovered = await recoverCharacterTransactionUnlocked(root, id);
      if (recovered?.status !== "committed") throw error;
      fixed.portrait = findPortrait(dest);
      return fixed;
    }

    fixed.portrait = findPortrait(dest);
    // 提交后的清理失败不推翻已经完整落盘的新版本；保留 journal 让下次启动继续清理。
    let cleaned = true;
    if (existsSync(previousBackup)) {
      try {
        await rm(previousBackup, { recursive: true, force: true });
      } catch (error) {
        cleaned = false;
        reportDiagnostic(
          "warn",
          "character-transaction-cleanup-failed",
          { id, path: previousBackup },
          error,
        );
      }
    }
    if (cleaned) {
      try {
        await removeTransaction(root, id);
      } catch (error) {
        reportDiagnostic(
          "warn",
          "character-transaction-cleanup-failed",
          { id, path: transactionFile(root, id) },
          error,
        );
      }
    }
    return fixed;
  } catch (e) {
    // 只有事务日志不存在时才丢弃 staging；恢复失败时它是最后一份可恢复数据。
    if (!existsSync(transactionFile(root, id))) {
      await rm(staging, { recursive: true, force: true });
    }
    throw e;
  }
}

/**
 * 从"已经在内存里的角色目录"安装（热更新/远程更新用）。
 *
 * 与 `importPack` 共用同一套解析与落盘逻辑；`id` 由调用方给定：
 * 同一个角色更新两次是覆盖，不会在角色库里越攒越多。
 */
export async function installEntries(
  files: Record<string, Uint8Array>,
  charactersRoot: string,
  id: string,
  source: Exclude<PackSource, "builtin"> = "imported",
): Promise<ImportedCharacter> {
  const clean = cleanId(id);
  if (!clean) throw new PackError(`角色 id 非法：${id}`, "BAD_ID");
  const entries = indexEntries(files);
  const raw = parsePack(entries);
  return installCopy(raw, entries, charactersRoot, clean, source);
}

/**
 * 头像的约定：包里有 `portrait.png` 就用它（成品包推荐），否则退到母图。
 * 两者都没就空着——面板会什么都不显示，而不是挂一个破图。
 */
export function portraitUrl(dir: string): string | undefined {
  return findPortrait(dir);
}

function findPortrait(dir: string): string | undefined {
  const names = ["portrait.png", "portrait.jpg", "portrait.jpeg", "portrait.webp"];
  for (const n of names) {
    const p = path.join(dir, n);
    if (existsSync(p)) return mediaUrl(p);
  }
  // 母图文件名大小写不定，扫一次
  try {
    for (const n of readdirSync(dir)) {
      if (/^master\.(png|jpe?g|webp)$/i.test(n)) return mediaUrl(path.join(dir, n));
    }
  } catch {
    /* 目录读不到就不给头像 */
  }
  return undefined;
}

/**
 * 把包里的 portrait.* / master.* 复制到角色目录根部。
 *
 * 只取 basename，不保留 zip 内子目录——导入会把动作拍平，头像也遵循
 * 同一条约定，findPortrait() 才能稳定找到它。
 */
async function copyPortrait(entries: Map<string, Entry>, dest: string): Promise<void> {
  let portrait: Entry | undefined;
  let master: Entry | undefined;
  for (const entry of entries.values()) {
    const base = path.basename(entry.name.replace(/\\/g, "/")).toLowerCase();
    if (!PORTRAIT_RE.test(base)) continue;
    if (base.startsWith("portrait.")) {
      portrait ??= entry;
    } else {
      master ??= entry;
    }
  }
  const picked = portrait ?? master;
  if (!picked) return;

  const base = path.basename(picked.name.replace(/\\/g, "/")).toLowerCase();
  const out = path.join(dest, base);
  if (path.relative(dest, out).startsWith("..")) return;
  await writeFile(out, picked.bytes);
}

export interface ImportOptions {
  /** 远程更新时校验清单声明的 id，防止装错包。 */
  expectedPackId?: string;
  /** 强制安装身份（内置角色热更 `hot_*` 用）。 */
  targetId?: string;
  source?: Exclude<PackSource, "builtin">;
}

/**
 * 从 zip 字节导入。返回已落盘的角色视图。
 *
 * - 有 `id` 的包会装到 `characters/<id>/`；同 id 已存在则原子更新并保留旧版。
 * - 没有 `id` 的旧包装到随机 `char_xxx/`，行为与以前一致。
 */
export async function importPack(
  zipBytes: Uint8Array,
  charactersRoot: string,
  opts: ImportOptions = {},
): Promise<ImportedCharacter> {
  let files: Record<string, Uint8Array>;
  try {
    files = await readZipSafely(zipBytes);
  } catch (e) {
    throw new PackError(e instanceof Error ? e.message : "不是有效的 zip 文件", "BAD_ZIP");
  }

  const entries = indexEntries(files);
  const raw = parsePack(entries);

  if (opts.expectedPackId && raw.meta.packId !== opts.expectedPackId) {
    throw new PackError(
      `更新包与目标角色不匹配（期望 ${opts.expectedPackId}，实际 ${raw.meta.packId ?? "无 id"}）`,
      "PACK_ID_MISMATCH",
    );
  }

  const requestedId = opts.targetId ?? raw.meta.packId ?? newId();
  const id = cleanId(requestedId);
  if (!id) throw new PackError(`角色 id 非法：${requestedId}`, "BAD_ID");
  const source = opts.source ?? "imported";
  return installCopy(raw, entries, charactersRoot, id, source);
}

/** 从已解开的目录原地加载（内置角色用）。 */
export async function loadPackDir(
  dir: string,
  id?: string,
  source: PackSource = "builtin",
): Promise<ImportedCharacter> {
  const entries = await walk(dir);
  const raw = parsePack(entries);
  const installedId = id ?? `builtin_${path.basename(dir)}`;
  return materialize(raw, entries, { kind: "in-place", dir }, installedId, source);
}

/** 回退到 `.previous/<id>`；没有上一版返回 undefined。 */
export async function rollbackInstalled(
  charactersRoot: string,
  id: string,
): Promise<ImportedCharacter | undefined> {
  const clean = cleanId(id);
  if (!clean) return undefined;
  return serializeInstall(path.join(charactersRoot, clean), async () => {
    const recovered = await recoverCharacterTransactionUnlocked(charactersRoot, clean);
    if (recovered?.status === "failed") {
      throw new PackError(`角色「${clean}」上次操作未完成且自动恢复失败`, "RECOVERY_FAILED");
    }
    return rollbackUnlocked(charactersRoot, clean);
  });
}

/**
 * 删除一次尚未被业务状态确认的安装（例如热更新装了新角色但还没写 state 就崩溃）。
 *
 * 只负责当前目录，不动 `.previous`：若用户本来就有上一版，应调用
 * `rollbackInstalled` 恢复，而不是把当前版本和新回退目标一起抹掉。
 */
export async function removeInstalled(charactersRoot: string, id: string): Promise<boolean> {
  const clean = cleanId(id);
  if (!clean) return false;
  return serializeInstall(path.join(charactersRoot, clean), async () => {
    const recovered = await recoverCharacterTransactionUnlocked(charactersRoot, clean);
    if (recovered?.status === "failed") {
      throw new PackError(`角色「${clean}」上次操作未完成且自动恢复失败`, "RECOVERY_FAILED");
    }
    const dest = path.join(charactersRoot, clean);
    if (!existsSync(dest)) return false;
    await quarantineCharacterDir(charactersRoot, clean, dest, "removed");
    return true;
  });
}

async function rollbackUnlocked(
  charactersRoot: string,
  id: string,
): Promise<ImportedCharacter | undefined> {
  const dest = path.join(charactersRoot, id);
  const previous = previousDir(charactersRoot, id);
  if (!usableCharacterDir(previous, id)) return undefined;

  const startedAt = Date.now();
  const trash = path.join(
    charactersRoot,
    `.trash-${id}-${startedAt}-${randomUUID().slice(0, 8)}`,
  );
  const transaction: CharacterTransaction = {
    version: 1,
    op: "rollback",
    id,
    startedAt,
    trash: path.basename(trash),
  };
  await mkdir(transactionDir(charactersRoot), { recursive: true });
  await writeTransaction(charactersRoot, transaction);
  try {
    if (existsSync(dest)) await rename(dest, trash);
    await rename(previous, dest);
  } catch (error) {
    const recovered = await recoverCharacterTransactionUnlocked(charactersRoot, id);
    if (recovered?.status === "committed") {
      return readIndex(charactersRoot, id);
    }
    throw error;
  }

  let cleaned = true;
  try {
    await rm(trash, { recursive: true, force: true });
  } catch (error) {
    cleaned = false;
    reportDiagnostic("warn", "character-transaction-cleanup-failed", { id, path: trash }, error);
  }
  if (cleaned) {
    try {
      await removeTransaction(charactersRoot, id);
    } catch (error) {
      reportDiagnostic(
        "warn",
        "character-transaction-cleanup-failed",
        { id, path: transactionFile(charactersRoot, id) },
        error,
      );
    }
  }
  return readIndex(charactersRoot, id);
}

async function recoverCharacterTransactionUnlocked(
  root: string,
  id: string,
): Promise<CharacterRecoveryResult | undefined> {
  let transaction: CharacterTransaction | undefined;
  try {
    transaction = await readTransaction(root, id);
  } catch (error) {
    reportDiagnostic("error", "character-recovery-failed", { id, stage: "read-journal" }, error);
    return {
      id,
      operation: "install",
      status: "failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!transaction) return undefined;

  let result: CharacterRecoveryResult;
  try {
    result =
      transaction.op === "install"
        ? await recoverInstallTransaction(root, transaction)
        : await recoverRollbackTransaction(root, transaction);
  } catch (error) {
    reportDiagnostic(
      "error",
      "character-recovery-failed",
      { id, operation: transaction.op },
      error,
    );
    return {
      id,
      operation: transaction.op,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const level = result.status === "restored" || result.status === "discarded" ? "warn" : "info";
  reportDiagnostic(level, `character-recovery-${result.status}`, {
    id,
    operation: result.operation,
    ...(result.detail ? { detail: result.detail } : {}),
  });
  return result;
}

async function recoverInstallTransaction(
  root: string,
  transaction: CharacterTransaction,
): Promise<CharacterRecoveryResult> {
  const { id } = transaction;
  const dest = path.join(root, id);
  const previous = previousDir(root, id);
  const staging = safeRelativeName(root, transaction.staging);
  const previousRoot = path.dirname(previous);
  const backup = transaction.oldPreviousBackup
    ? safeRelativeName(previousRoot, transaction.oldPreviousBackup)
    : undefined;
  if (!staging) throw new Error("角色安装日志缺少合法 staging 路径");

  const stagingExists = existsSync(staging);
  const destUsable = usableCharacterDir(dest, id);
  const previousUsable = usableCharacterDir(previous, id);
  const backupUsable = backup ? usableCharacterDir(backup, id) : false;

  if (!stagingExists) {
    if (destUsable) {
      if (transaction.hadDest && !previousUsable) {
        if (existsSync(previous)) {
          await quarantineCharacterDir(root, id, previous, "previous-incomplete");
        }
        if (backupUsable && backup) {
          await rename(backup, previous);
        } else if (backup && existsSync(backup)) {
          await quarantineCharacterDir(root, id, backup, "previous-backup");
        }
      } else if (backup && existsSync(backup)) {
        await quarantineCharacterDir(root, id, backup, "previous-backup");
      }
      if (!transaction.hadDest && existsSync(previous) && !previousUsable) {
        await quarantineCharacterDir(root, id, previous, "previous-incomplete");
      }
      await removeTransaction(root, id);
      return {
        id,
        operation: "install",
        status: "committed",
        detail: "新目录已完整换入，补齐提交收尾",
      };
    }

    if (previousUsable) {
      await quarantineCharacterDir(root, id, dest, "partial");
      await rename(previous, dest);
      if (backup && existsSync(backup)) {
        if (!existsSync(previous) && backupUsable) await rename(backup, previous);
        else await quarantineCharacterDir(root, id, backup, "previous-backup");
      }
      await removeTransaction(root, id);
      return {
        id,
        operation: "install",
        status: "restored",
        detail: "新目录不可用，已恢复上一版",
      };
    }

    if (backupUsable && backup) {
      await quarantineCharacterDir(root, id, dest, "partial");
      await rename(backup, dest);
      await removeTransaction(root, id);
      return {
        id,
        operation: "install",
        status: "restored",
        detail: "已使用旧回退备份恢复可加载角色",
      };
    }

    throw new Error("新目录不可用，且没有可恢复的旧版本");
  }

  // staging 仍在：说明新版本尚未换入，恢复旧目录并丢弃这次安装。
  if (!destUsable) {
    if (previousUsable) {
      await quarantineCharacterDir(root, id, dest, "partial");
      await rename(previous, dest);
      if (backup && existsSync(backup)) {
        if (!existsSync(previous) && backupUsable) await rename(backup, previous);
        else await quarantineCharacterDir(root, id, backup, "previous-backup");
      }
      await rm(staging, { recursive: true, force: true });
      await removeTransaction(root, id);
      return {
        id,
        operation: "install",
        status: "restored",
        detail: "目录换入前中断，已还原旧版",
      };
    }

    if (backupUsable && backup) {
      await quarantineCharacterDir(root, id, dest, "partial");
      await rename(backup, dest);
      await rm(staging, { recursive: true, force: true });
      await removeTransaction(root, id);
      return {
        id,
        operation: "install",
        status: "restored",
        detail: "旧目录缺失，已恢复更早的可加载备份",
      };
    }

    if (usableCharacterDir(staging, id)) {
      await quarantineCharacterDir(root, id, dest, "partial");
      await rename(staging, dest);
      if (backup && existsSync(backup)) {
        await quarantineCharacterDir(root, id, backup, "previous-backup");
      }
      await removeTransaction(root, id);
      return {
        id,
        operation: "install",
        status: "committed",
        detail: "旧目录不可恢复，已提交完整 staging",
      };
    }

    throw new Error("staging 与旧目录都不可用");
  }

  if (existsSync(previous) && !previousUsable) {
    await quarantineCharacterDir(root, id, previous, "previous-incomplete");
  }
  if (backup && existsSync(backup)) {
    if (!existsSync(previous) && backupUsable) await rename(backup, previous);
    else await quarantineCharacterDir(root, id, backup, "previous-backup");
  }
  await rm(staging, { recursive: true, force: true });
  await removeTransaction(root, id);
  return {
    id,
    operation: "install",
    status: "discarded",
    detail: "新目录尚未换入，已丢弃 staging 并保留旧版",
  };
}

async function recoverRollbackTransaction(
  root: string,
  transaction: CharacterTransaction,
): Promise<CharacterRecoveryResult> {
  const { id } = transaction;
  const dest = path.join(root, id);
  const previous = previousDir(root, id);
  const trash = safeRelativeName(root, transaction.trash);
  if (!trash) throw new Error("角色回退日志缺少合法 trash 路径");

  const trashExists = existsSync(trash);
  const trashUsable = trashExists && usableCharacterDir(trash, id);
  const destUsable = usableCharacterDir(dest, id);
  const previousUsable = usableCharacterDir(previous, id);

  if (trashExists) {
    if (destUsable && !previousUsable) {
      await cleanupRollbackTrash(root, id, trash, trashUsable);
      await removeTransaction(root, id);
      return {
        id,
        operation: "rollback",
        status: "committed",
        detail: "回退已完成，仅清理残留的当前版本",
      };
    }
    if (!destUsable && previousUsable) {
      await quarantineCharacterDir(root, id, dest, "rollback-partial");
      await rename(previous, dest);
      await cleanupRollbackTrash(root, id, trash, trashUsable);
      await removeTransaction(root, id);
      return {
        id,
        operation: "rollback",
        status: "committed",
        detail: "回退中途中断，已补齐恢复上一版",
      };
    }
    if (!destUsable && !previousUsable && trashUsable) {
      await rename(trash, dest);
      await removeTransaction(root, id);
      return {
        id,
        operation: "rollback",
        status: "restored",
        detail: "上一版不可用，已还原回退前的角色",
      };
    }
    if (!destUsable) {
      throw new Error("回退事务中的当前版本与上一版均不可用，已保留现场");
    }
    // dest 与 previous 同时可用通常意味着未发生破坏性移动；保留当前 dest。
    await cleanupRollbackTrash(root, id, trash, trashUsable);
    await removeTransaction(root, id);
    return {
      id,
      operation: "rollback",
      status: "discarded",
      detail: "检测到完整当前版本，未继续回退",
    };
  }

  if (!destUsable && previousUsable) {
    await rename(previous, dest);
    await removeTransaction(root, id);
    return {
      id,
      operation: "rollback",
      status: "committed",
      detail: "回退换入后中断，已补齐恢复上一版",
    };
  }
  if (destUsable) {
    await removeTransaction(root, id);
    return {
      id,
      operation: "rollback",
      status: previousUsable ? "discarded" : "committed",
      detail: previousUsable ? "目录尚未移动，已取消中断的回退" : "回退已完成，清理事务日志",
    };
  }
  throw new Error("回退事务中没有可加载的角色目录");
}

async function cleanupRollbackTrash(
  root: string,
  id: string,
  trash: string,
  trashUsable: boolean,
): Promise<void> {
  if (!trashUsable) {
    await quarantineCharacterDir(root, id, trash, "rollback-trash-incomplete");
    return;
  }
  await rm(trash, { recursive: true, force: true });
}

async function quarantineCharacterDir(
  root: string,
  id: string,
  dir: string,
  label: string,
): Promise<void> {
  if (!existsSync(dir)) return;
  const target = path.join(
    root,
    ".broken",
    `${id}-${label}-${Date.now()}-${randomUUID().slice(0, 6)}`,
  );
  await mkdir(path.dirname(target), { recursive: true });
  await rename(dir, target);
}

/**
 * 扫描并恢复上次被强杀留下的角色目录事务。
 *
 * 与安装/回退公共 API 使用同一把按角色串行锁，不会和正在进行的操作抢目录。
 */
export async function recoverCharacterTransactions(
  charactersRoot: string,
): Promise<CharacterRecoveryResult[]> {
  if (!existsSync(charactersRoot)) return [];
  const dir = transactionDir(charactersRoot);
  let files: string[];
  try {
    files = (await readdir(dir))
      .filter((name) => name.toLowerCase().endsWith(".json"))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      files = [];
    } else {
      reportDiagnostic("error", "character-recovery-failed", { stage: "scan-transactions" }, error);
      return [
        {
          id: SCAN_FAILURE_ID,
          operation: "install",
          status: "failed",
          detail: `无法读取角色事务目录：${error instanceof Error ? error.message : String(error)}`,
        },
      ];
    }
  }
  const results: CharacterRecoveryResult[] = [];
  let hasFailure = false;
  for (const file of files) {
    const id = file.slice(0, -5);
    if (cleanId(id) !== id || file !== `${id}.json`) {
      const detail = `无法识别角色事务文件名：${file}`;
      reportDiagnostic("error", "character-recovery-failed", {
        id,
        stage: "scan-transactions",
        detail,
      });
      results.push({ id, operation: "install", status: "failed", detail });
      hasFailure = true;
      continue;
    }
    const result = await serializeInstall(path.join(charactersRoot, id), () =>
      recoverCharacterTransactionUnlocked(charactersRoot, id),
    );
    if (result) {
      results.push(result);
      if (result.status === "failed") hasFailure = true;
    }
  }
  // 恢复失败时 staging 可能是唯一的半成品证据，先保留，等人工排查或下次重试。
  if (!hasFailure) await pruneOrphanStaging(charactersRoot);
  return results;
}

async function pruneOrphanStaging(charactersRoot: string): Promise<void> {
  try {
    const now = Date.now();
    const entries = await readdir(charactersRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(".staging-")) continue;
      const full = path.join(charactersRoot, entry.name);
      try {
        if (now - statSync(full).mtimeMs < ORPHAN_STAGING_MS) continue;
        await rm(full, { recursive: true, force: true });
      } catch {
        /* 单个残留清理失败不影响其他角色 */
      }
    }
  } catch {
    /* 根目录读不到时无事可做 */
  }
}

export function hasPrevious(charactersRoot: string, id: string): boolean {
  const clean = cleanId(id);
  return clean !== undefined && usableCharacterDir(previousDir(charactersRoot, clean), clean);
}

/**
 * 启动时找回上次导入的角色（只恢复第一个，MVP 一只宠物）。
 *
 * 目录按名字排序，`char_` 前缀后面是随机串——顺序不稳定是已知限制，
 * 面板现在能自己选一个（见 `loadInstalledAt`），所以这条只当兼容路径用。
 */
export async function loadInstalled(
  charactersRoot: string,
): Promise<ImportedCharacter | undefined> {
  const first = (await listInstalled(charactersRoot))[0];
  if (!first) return undefined;
  return loadInstalledAt(charactersRoot, first.id);
}

/** 读一个已导入角色的 index.json（不扫目录）。 */
async function readIndex(
  charactersRoot: string,
  dir: string,
): Promise<ImportedCharacter | undefined> {
  const indexPath = path.join(charactersRoot, dir, "index.json");
  if (!existsSync(indexPath)) return undefined;
  try {
    const raw = JSON.parse(await readFile(indexPath, "utf8")) as {
      view: CharacterView;
      actionFiles: Record<string, string>;
      meta?: PackMeta;
    };
    // 重新生成 url：userData 路径可能在两台机器上不同。
    // 旧 index.json 的 actionFiles 键是 `group\0name`，新格式是动作 id；
    // 两种都认，但落盘路径统一取 basename 后重新拼到当前目录。
    const files = new Map<string, string>();
    const actions = raw.view.actions.map((a, index) => {
      const id = a.id || `${a.group}\u0000${a.name}\u0000${index}`;
      const oldFile = raw.actionFiles[id] ?? raw.actionFiles[`${a.group}\u0000${a.name}`];
      const base = oldFile ? oldFile.replace(/\\/g, "/").split("/").pop() ?? "" : "";
      const abs = base ? path.join(charactersRoot, dir, base) : "";
      if (abs) files.set(id, abs);
      return { ...a, id, url: abs ? mediaUrl(abs) : "" };
    });
    // 旧版本落盘的 index.json 没有 scenes：从现有数据推一份，保证契约不断。
    // 场景动作页会显示得简略些（没有中文名、空场景补不齐），但不报错。
    const scenes: SceneView[] = raw.view.scenes ?? REQUIRED_SCENES.map((sc) => ({
      key: sc.key,
      label: sc.label,
      group: sc.group,
      required: true,
      actions: actions.filter((a) => a.group === sc.group),
    }));
    const meta: PackMeta = raw.meta ?? {
      id: raw.view.id,
      source: "imported",
      legacy: true,
    };
    return {
      view: { ...raw.view, actions, scenes },
      files,
      dir: path.join(charactersRoot, dir),
      portrait: findPortrait(path.join(charactersRoot, dir)),
      meta: { ...meta, id: raw.view.id },
      warnings: [],
      updated: false,
      previousVersion: undefined,
    };
  } catch {
    return undefined;
  }
}

/** 按 id 加载一个已导入的角色。 */
export async function loadInstalledAt(
  charactersRoot: string,
  id: string,
): Promise<ImportedCharacter | undefined> {
  if (!existsSync(charactersRoot)) return undefined;
  // id 来自面板，当路径用前先挡一次上跳
  const clean = cleanId(id);
  if (!clean) return undefined;
  return serializeInstall(path.join(charactersRoot, clean), async () => {
    const recovered = await recoverCharacterTransactionUnlocked(charactersRoot, clean);
    if (recovered?.status === "failed") return undefined;
    const loaded = await readIndex(charactersRoot, clean);
    if (loaded && loaded.view.id !== clean) {
      reportDiagnostic("error", "character-index-id-mismatch", {
        id: clean,
        found: loaded.view.id,
      });
      return undefined;
    }
    return loaded;
  });
}

/** 已安装的角色清单（不加载动作文件，只读 index.json 的摘要）。 */
export async function listInstalled(
  charactersRoot: string,
): Promise<CharacterSummary[]> {
  if (!existsSync(charactersRoot)) return [];
  const recovery = await recoverCharacterTransactions(charactersRoot);
  if (recovery.some((item) => item.id === SCAN_FAILURE_ID && item.status === "failed")) {
    return [];
  }
  const failedIds = new Set(
    recovery.filter((item) => item.status === "failed").map((item) => roleKey(item.id)),
  );
  let entries: Dirent[];
  try {
    entries = await readdir(charactersRoot, { withFileTypes: true });
  } catch (error) {
    reportDiagnostic("error", "character-recovery-failed", { stage: "scan-library" }, error);
    return [];
  }
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();

  const out: CharacterSummary[] = [];
  for (const dir of dirs) {
    if (failedIds.has(roleKey(dir))) continue;
    const indexPath = path.join(charactersRoot, dir, "index.json");
    if (!existsSync(indexPath)) continue;
    try {
      const raw = JSON.parse(await readFile(indexPath, "utf8")) as {
        view: CharacterView;
        meta?: PackMeta;
      };
      if (raw.view.id !== dir) {
        reportDiagnostic("error", "character-index-id-mismatch", {
          id: dir,
          found: raw.view.id,
        });
        continue;
      }
      const meta: PackMeta = raw.meta ?? { id: raw.view.id, source: "imported", legacy: true };
      out.push({
        id: raw.view.id,
        name: raw.view.name,
        groups: raw.view.groups,
        sceneCount: raw.view.scenes?.length ?? raw.view.groups.length,
        actions: raw.view.actions.length,
        builtin: false,
        active: false,
        portrait: findPortrait(path.join(charactersRoot, dir)),
        meta: { ...meta, id: raw.view.id },
        canRollback: hasPrevious(charactersRoot, raw.view.id),
      });
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * 加载随包发布的内置角色（`resources/characters/<名字>/`）。
 *
 * 只是**默认选项**，不是唯一选项：调用方先问 `loadInstalled`，有用户导入的包就用那个。
 * 坏包不应该让应用起不来，所以这里吞掉错误返回 undefined。
 */
export async function loadBuiltinCharacter(
  root: string,
): Promise<ImportedCharacter | undefined> {
  const first = (await listBuiltin(root))[0];
  if (!first) return undefined;
  return first.load();
}

/** 内置角色的清单（每个目录一条；坏包跳过并留一行日志）。 */
export async function listBuiltin(
  root: string,
): Promise<
  (CharacterSummary & { load: () => Promise<ImportedCharacter> })[]
> {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();

  const out: (CharacterSummary & { load: () => Promise<ImportedCharacter> })[] = [];

  for (const dir of dirs) {
    const abs = path.join(root, dir);
    const hasManifest =
      existsSync(path.join(abs, MANIFEST)) || existsSync(path.join(abs, STATE_MANIFEST));
    if (!hasManifest) continue;

    let raw: RawPack;
    try {
      raw = parsePack(await readManifest(abs));
    } catch (e) {
      console.error(`[pack] 内置角色 ${dir} 读取失败：${String(e)}`);
      continue;
    }

    const id = `builtin_${dir}`;
    const meta = metaOf(raw, id, "builtin");
    out.push({
      id,
      name: raw.name,
      groups: [...new Set(raw.actions.map((a) => a.group))].sort(),
      sceneCount: raw.scenes.length,
      actions: raw.actions.length,
      builtin: true,
      active: false,
      portrait: findPortrait(abs),
      meta,
      canRollback: false,
      // 这里只能算"清单声明了多少"，不能保证每个文件都在——真值等 load 之后
      load: () => loadPackDir(abs, id, "builtin"),
    });
  }
  return out;
}

/**
 * 只校验、不落盘：给 CLI 校验器和面板"包诊断"用。
 * 返回解析后的清单摘要与提示；不读媒体文件内容。
 */
export function inspectEntries(files: Record<string, Uint8Array>): {
  meta: RawMeta;
  name: string;
  description: string;
  appearance?: CharacterAppearanceHint;
  actions: number;
  scenes: { key: string; label: string; required: boolean; actions: number }[];
  warnings: string[];
} {
  const entries = indexEntries(files);
  const raw = parsePack(entries);
  const present = new Set([...entries.keys()]);
  const warnings = [...raw.warnings];
  let missing = 0;
  for (const a of raw.actions) {
    if (!safeEntry(a.file) || !present.has(key(a.file))) missing += 1;
  }
  if (missing > 0) warnings.push(`有 ${missing} 个动作在包内找不到文件`);
  return {
    meta: raw.meta,
    name: raw.name,
    description: raw.description,
    ...(raw.meta.appearance ? { appearance: raw.meta.appearance } : {}),
    actions: raw.actions.length,
    scenes: raw.scenes.map((s) => ({
      key: s.key,
      label: s.label,
      required: s.required,
      actions: raw.actions.filter((a) => a.group === s.group).length,
    })),
    warnings,
  };
}

/** 把内部错误统一成导入回执（主进程/patch 共用）。 */
export function toImportResult(e: unknown): ImportResult {
  if (e instanceof PackError) {
    return { ok: false, code: e.code, message: e.message, warnings: [] };
  }
  const message = e instanceof Error ? e.message : String(e);
  return { ok: false, code: "IMPORT_FAILED", message, warnings: [] };
}
