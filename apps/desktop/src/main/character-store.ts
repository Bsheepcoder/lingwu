/**
 * 角色包加载。
 *
 * 认两种格式：
 *  - `character-forge/1`（清单 `character.json`）：本项目的旧格式，动作平铺 + `group_name`；
 *  - `pet-pack-state/1`（清单 `states.json`）：`character-generator-v1` 导出的产品包，
 *    按状态目录分组，动作放在 `idle/act_xxx.webm` 这种子路径下。
 *
 * 设计要点：
 *  - **导入是复制，不是引用**。包解开到 userData/characters/<id>/，之后即使原 zip 被删也能用。
 *    内置角色例外：它本来就在磁盘上，原地引用，不复制（省一次 3MB 拷贝）。
 *  - **不信任包内容**。条目名可能带 `../`、可能是绝对路径、可能是 NFD 与实际字节不符——全部拦。
 *  - **动作组是数据**。这里只负责把组名带出来，不做语义判断（那是 core 的事）。
 *    唯一的例外是产品包的状态词表：必须翻译成 core 认的组名，否则除 idle 外全部回落。
 */

import { mkdir, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import {
  DEFAULT_GROUP_MAPPING,
  REQUIRED_SCENES,
  isRequiredSceneKey,
  sceneGroupOf,
  stateOfSceneGroup,
} from "@desktop-pet/core";

import { mediaUrl } from "./media-url";
import { readZipSafely } from "./zip-safe";
import type { ActionView, CharacterView, SceneView } from "../shared/ipc";

export const PACK_FORMAT = "character-forge/1";
export const STATE_PACK_FORMAT = "pet-pack-state/1";
export const MANIFEST = "character.json";
export const STATE_MANIFEST = "states.json";

/**
 * 产品包的状态词表 → core 认的组名。
 *
 * `pickGroup` 只认 `idle / think / work / alert / done / error / rest`，
 * 产品包写的是 `working / resting / feedback`，不翻译就全部回落成 idle。
 *  `fallback`：
 *   - `resting`（抱腿坐着打盹）→ `rest`，接到 `paused` 的回落链上；
 *   - `feedback`（放大镜 / 跳跳举手）→ `alert`，接到 `waiting` 上（优先级 7，最该被看见）。
 * 这张表是数据：换词表只改这里，不动代码。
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
}

interface StatePackAction {
  scene?: string;
  animation?: string;
  pack_key?: string;
  loop?: boolean;
}

interface StatePack {
  format?: string;
  character?: string;
  description?: string;
  states?: Record<string, { label_zh?: string; actions?: StatePackAction[] }>;
}

export class PackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackError";
  }
}

export interface ImportedCharacter {
  view: CharacterView;
  /** 动作名 → 磁盘绝对路径，供状态机选源。 */
  files: Map<string, string>;
  /** 角色文件所在目录，用于找头像。 */
  dir: string;
  /** 面板用的头像 URL（`pet-media://`），没图就是 undefined。 */
  portrait: string | undefined;
}

/** 解析后的中间形态：两种格式统一成这一份，后面的落盘/引用逻辑就不用分叉。 */
interface RawAction {
  /** 显示名；缺省时用文件名兜底。 */
  name?: string;
  group: string;
  file: string;
  loop: boolean;
}

/** 解析出来的场景容器；动作可以被过滤掉，场景本身要保留（含空场景）。 */
interface RawScene {
  key: string;
  label: string;
  group: string;
  required: boolean;
}

interface RawPack {
  name: string;
  description: string;
  actions: RawAction[];
  /** 包里声明过的完整场景列表（含空场景）。 */
  scenes: RawScene[];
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
    return JSON.parse(new TextDecoder().decode(entry.bytes)) as T;
  } catch {
    throw new PackError(`${label} 不是合法 JSON`);
  }
}

function parseForge(entry: Entry): RawPack {
  const m = parseJson<Manifest>(entry, MANIFEST);
  if (!String(m.format ?? "").startsWith("character-forge/")) {
    throw new PackError(`不认识的角色包格式 ${JSON.stringify(m.format)}`);
  }
  const actions: RawAction[] = [];
  // core 组名 → 包场景 key。旧格式只有 group_name，没有场景目录，按这张反推。
  const groupToKey = new Map(REQUIRED_SCENES.map((s) => [s.group, s.key]));
  const sceneMap = new Map<string, RawScene>();
  for (const spec of m.actions ?? []) {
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
      const key = groupToKey.get(group) ?? group;
      sceneMap.set(group, {
        key,
        label: known?.label ?? key,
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
  return {
    name: m.name?.trim() || "未命名角色",
    description: m.description ?? "",
    actions,
    scenes: [...sceneMap.values()],
  };
}

function parseStatePack(entry: Entry): RawPack {
  const m = parseJson<StatePack>(entry, STATE_MANIFEST);
  if (!String(m.format ?? "").startsWith(STATE_PACK_FORMAT)) {
    throw new PackError(`不认识的角色包格式 ${JSON.stringify(m.format)}`);
  }
  const actions: RawAction[] = [];
  const scenes: RawScene[] = [];
  for (const [state, bucket] of Object.entries(m.states ?? {})) {
    // 词表外的键不猜语义：group 就用原 key，场景页能显示，但状态机不会选中它
    const group = sceneGroupOf(state) ?? state;
    const required = isRequiredSceneKey(state);
    // 场景容器先记下来，哪怕它的 actions 是空的（内置包 working 就是这种）
    scenes.push({
      key: state,
      label: bucket?.label_zh?.trim() || state,
      group,
      required,
    });
    for (const a of bucket?.actions ?? []) {
      if (!a.animation) continue;
      actions.push({
        name: a.scene?.trim() || a.pack_key,
        group,
        file: a.animation,
        loop: a.loop !== false,
      });
    }
  }
  // 四个必备场景缺哪个就补哪个——导入校验只警告不拒绝（推荐 A），空容器让页面画得齐。
  for (const s of REQUIRED_SCENES) {
    if (!scenes.some((x) => x.key === s.key)) {
      scenes.push({ key: s.key, label: s.label, group: s.group, required: true });
    }
  }
  // 基础场景排前面，顺序固定；自定义场景按包里的顺序排在后面。
  scenes.sort((a, b) => {
    if (a.required !== b.required) return a.required ? -1 : 1;
    if (a.required && b.required) {
      return REQUIRED_SCENES.findIndex((s) => s.key === a.key) - REQUIRED_SCENES.findIndex((s) => s.key === b.key);
    }
    return 0;
  });
  return {
    name: m.character?.trim() || "未命名角色",
    description: m.description ?? "",
    actions,
    scenes,
  };
}

function parsePack(entries: Map<string, Entry>): RawPack {
  const forge = entries.get(key(MANIFEST));
  if (forge) return parseForge(forge);
  const statePack = entries.get(key(STATE_MANIFEST));
  if (statePack) return parseStatePack(statePack);
  throw new PackError(`不是角色包：缺 ${MANIFEST} 或 ${STATE_MANIFEST}`);
}

type Mode =
  /** 复制落盘（导入的包）。 */
  | { kind: "copy"; dest: string }
  /** 原地引用（内置角色，本来就在磁盘上）。 */
  | { kind: "in-place"; dir: string };

/**
 * 把 RawPack 变成可用的角色视图。
 * 单个动作找不到文件时跳过，不整体失败——一个坏动作不该让整只宠物消失。
 */
async function materialize(
  raw: RawPack,
  entries: Map<string, Entry>,
  mode: Mode,
  id: string,
): Promise<ImportedCharacter> {
  const actions: ActionView[] = [];
  const actionFiles = new Map<string, string>();
  const used = new Set<string>();

  for (const spec of raw.actions) {
    const safe = safeEntry(spec.file);
    if (!safe) continue;

    const entry = entries.get(key(safe));
    if (!entry) continue;

    // 落盘名必须取自**条目真名**，而不是清单里写的名字：
    // 两者可能在 NFD/NFC 上不一致（mac 上很常见），用清单名会导致"写完读不到"。
    const realName = path.basename(entry.name.replace(/\\/g, "/"));
    let out: string;
    if (mode.kind === "copy") {
      // 复制模式会把子目录拍平，重名时用组名加前缀，避免互相覆盖
      const fileName = used.has(realName) ? `${spec.group}_${realName}` : realName;
      used.add(fileName);
      out = path.join(mode.dest, fileName);
      // 再挡一次：basename 后仍要确认落在 dest 内
      if (path.relative(mode.dest, out).startsWith("..")) continue;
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
    };
    actions.push(view);
    actionFiles.set(actionId, out);
  }

  if (actions.length === 0) {
    throw new PackError("角色包里没有任何可用动作");
  }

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
    };
  });

  const view: CharacterView = {
    id,
    name: raw.name,
    description: raw.description,
    actions,
    groups: [...new Set(actions.map((a) => a.group))].sort(),
    scenes,
  };

  const dir = mode.kind === "copy" ? mode.dest : mode.dir;

  if (mode.kind === "copy") {
    await writeFile(
      path.join(mode.dest, "index.json"),
      JSON.stringify({ view, actionFiles: Object.fromEntries(actionFiles) }, null, 2),
      "utf8",
    );
  }

  return { view, files: actionFiles, dir, portrait: findPortrait(dir) };
}

/**
 * 从"已经在内存里的角色目录"安装（热更新用）。
 *
 * 与 `importPack` 共用同一套解析与落盘逻辑，唯一的区别是 **id 由调用方给定**：
 * 同一个角色更新两次是覆盖，不会在角色库里越攒越多。
 */
export async function installEntries(
  files: Record<string, Uint8Array>,
  charactersRoot: string,
  id: string,
): Promise<ImportedCharacter> {
  if (!id || /[\\/]/.test(id) || id.includes("..")) {
    throw new PackError(`角色 id 非法：${id}`);
  }
  const dest = path.join(charactersRoot, id);
  if (path.relative(charactersRoot, dest).startsWith("..")) {
    throw new PackError(`角色 id 越界：${id}`);
  }

  const entries = indexEntries(files);
  const raw = parsePack(entries);

  // 覆盖前先删干净：否则上一版留下的旧动作文件会被 loadInstalled 读到
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  try {
    return await materialize(raw, entries, { kind: "copy", dest }, id);
  } catch (e) {
    await rm(dest, { recursive: true, force: true });
    throw e;
  }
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

const PORTRAIT_RE = /^(portrait|master)\.(png|jpe?g|webp)$/i;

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

/**
 * 从 zip 字节导入。返回已落盘的角色视图。
 */
export async function importPack(
  zipBytes: Uint8Array,
  charactersRoot: string,
): Promise<ImportedCharacter> {
  let files: Record<string, Uint8Array>;
  try {
    files = readZipSafely(zipBytes);
  } catch (e) {
    throw new PackError(e instanceof Error ? e.message : "不是有效的 zip 文件");
  }

  const entries = indexEntries(files);
  const raw = parsePack(entries);

  const id = newId();
  const dest = path.join(charactersRoot, id);
  await mkdir(dest, { recursive: true });

  try {
    return await materialize(raw, entries, { kind: "copy", dest }, id);
  } catch (e) {
    // 失败不能留下半截目录，否则 loadInstalled 会去读它
    await rm(dest, { recursive: true, force: true });
    throw e;
  }
}

/** 原地加载一个已经解开的角色目录（内置角色用）。 */
export async function loadPackDir(dir: string, id?: string): Promise<ImportedCharacter> {
  const entries = await walk(dir);
  return materialize(parsePack(entries), entries, { kind: "in-place", dir }, id ?? `builtin_${path.basename(dir)}`);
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
    return {
      view: { ...raw.view, actions, scenes },
      files,
      dir: path.join(charactersRoot, dir),
      portrait: findPortrait(path.join(charactersRoot, dir)),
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
  if (id.includes("/") || id.includes("\\") || id.includes("..")) return undefined;
  return readIndex(charactersRoot, id);
}

/** 已安装的角色清单（不加载动作文件，只读 index.json 的摘要）。 */
export async function listInstalled(charactersRoot: string): Promise<
  { id: string; name: string; description: string; groups: string[]; sceneCount: number; actions: number }[]
> {
  if (!existsSync(charactersRoot)) return [];
  const entries = await readdir(charactersRoot, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();

  const out: { id: string; name: string; description: string; groups: string[]; sceneCount: number; actions: number }[] = [];
  for (const dir of dirs) {
    const indexPath = path.join(charactersRoot, dir, "index.json");
    if (!existsSync(indexPath)) continue;
    try {
      const raw = JSON.parse(await readFile(indexPath, "utf8")) as { view: CharacterView };
      out.push({
        id: raw.view.id,
        name: raw.view.name,
        description: raw.view.description,
        groups: raw.view.groups,
        sceneCount: raw.view.scenes?.length ?? raw.view.groups.length,
        actions: raw.view.actions.length,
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
  { id: string; name: string; description: string; groups: string[]; sceneCount: number; actions: number; load: () => Promise<ImportedCharacter> }[]
> {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();

  const out: {
    id: string;
    name: string;
    description: string;
    groups: string[];
    sceneCount: number;
    actions: number;
    load: () => Promise<ImportedCharacter>;
  }[] = [];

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

    out.push({
      id: `builtin_${dir}`,
      name: raw.name,
      description: raw.description,
      // 这里只能算"清单声明了多少"，不能保证每个文件都在——真值等 load 之后
      groups: [...new Set(raw.actions.map((a) => a.group))].sort(),
      sceneCount: raw.scenes.length,
      actions: raw.actions.length,
      load: () => loadPackDir(abs, `builtin_${dir}`),
    });
  }
  return out;
}
