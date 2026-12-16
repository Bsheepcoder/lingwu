/**
 * 角色脚手架：从模板新建标准角色包 / 角色 Git 仓库，或从已装角色生成 Git 仓库。
 *
 * 纯生成逻辑（不 import electron，可单测）；输出统一是 homeport-pack/2，
 * 生成后必须能被 character-store 的 inspectEntries 校验通过。
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { zip } from "fflate";

import type {
  CharacterScaffoldInput,
  CharacterScaffoldResult,
  CharacterView,
  SceneView,
  UnifiedState,
} from "../shared/ipc";
import { inspectEntries, type ImportedCharacter } from "./character-store";
import { readZipSafely } from "./zip-safe";

const execFileAsync = promisify(execFile);
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const BASE_STATE_SPECS: readonly { key: string; label: string; states: UnifiedState[]; duration: [number, number] }[] = [
  { key: "idle", label: "待机", states: ["offline", "idle"], duration: [30_000, 70_000] },
  { key: "working", label: "工作", states: ["thinking", "working"], duration: [90_000, 180_000] },
  { key: "resting", label: "休息", states: ["paused"], duration: [60_000, 120_000] },
  { key: "feedback", label: "反馈", states: ["waiting", "done", "error"], duration: [20_000, 40_000] },
];

type FileMap = Record<string, Uint8Array | string>;

function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === "string" ? new TextEncoder().encode(value) : value;
}

function safeFileName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/"));
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "action.webm";
}

function updateUrlFor(repo: string | undefined, id: string): string | undefined {
  const clean = (repo ?? "").trim().replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/\.git$/i, "");
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(clean);
  if (!m) return undefined;
  return `https://cdn.jsdelivr.net/gh/${m[1]}/${m[2]}@latest/${id}.update.latest.json`;
}

function readmeTemplate(id: string, name: string, version: string): string {
  return `# ${name}

灵坞角色包 \`${id}\`（版本 ${version}，格式 \`homeport-pack/2\`）。

## 安装

在灵坞 → 角色 → 导入角色，选择 \`${id}-${version}.petpkg\`（或直接导入仓库根目录，打包后导入）。

## 目录结构

- \`states.json\`：四个基础场景 \`idle / working / resting / feedback\` 与动作清单
- \`idle/\`、\`working/\`、\`resting/\`、\`feedback/\`：动作视频（\`.webm\` / \`.mp4\`）
- \`portrait.png\`：面板头像（可选）
- \`LICENSE-ZH.txt\` / \`LICENSE-EN.txt\`：许可与署名（发布前请填写真实内容）
- \`SKILL.md\`：完整创作规则；\`AGENTS.md\`：给编码 Agent 的仓库约定

## 构建与校验

\`\`\`bash
npm install
npm run validate
npm run build      # 产出 dist/${id}-${version}.petpkg 与 dist/${id}.update.json
\`\`\`

## 版本维护

1. 修改素材或 \`states.json\`，保持 \`id\` 不变。
2. 按 semver 升级 \`states.json.version\` 与 \`package.json.version\`。
3. 提交并打 tag \`pack-${id}-v<version>\`，推送到 GitHub 触发发布工作流。
4. 在灵坞角色页检查更新；安装为原子覆盖，保留上一版可回退。

更完整的规范见 \`SKILL.md\`。
`;
}

function agentsTemplate(id: string): string {
  return `# AGENTS.md

本仓库是灵坞角色包 \`${id}\`。开始工作前先读 \`SKILL.md\`（完整规则）与 \`states.json\`。

约定：

- 只改角色包素材与 \`states.json\`；不要改灵坞应用代码，不要发明新格式版本。
- \`id\` 必须保持 \`${id}\` 不变，否则无法原地更新。
- 每次改动后运行 \`npm run validate\`，发布前必须零警告。
- 版本号同步修改 \`states.json.version\` 与 \`package.json.version\`；不要凭空改版本。
- 保留 \`LICENSE-ZH.txt\` / \`LICENSE-EN.txt\` 的署名与许可，不改写、不删除。
- 媒体路径使用 NFC + 正斜杠；动作只接受 \`.webm\` / \`.mp4\`。
`;
}

function licenseTemplates(name: string): { zh: string; en: string } {
  return {
    zh: `【请替换为真实许可文本】\n\n角色「${name}」由作者创作。\n在发布前，请在此写明许可名称（例如 CC BY 4.0 / CC BY-NC 4.0）、署名与链接；\n并同步更新 LICENSE-EN.txt。未填写真实许可前请勿公开发布。\n`,
    en: `[Replace with the real license text]\n\nCharacter "${name}".\nBefore publishing, state the license name (e.g. CC BY 4.0 / CC BY-NC 4.0), attribution and link here,\nand update LICENSE-ZH.txt accordingly. Do not publish until this is filled in.\n`,
  };
}

function repoScripts(id: string, version: string): FileMap {
  return {
    "package.json": `${JSON.stringify(
      {
        name: "lingwu-character",
        version,
        private: true,
        type: "module",
        scripts: {
          validate: "node scripts/validate.mjs",
          build: "node scripts/build-pack.mjs",
          "update-manifest": "node scripts/make-update-manifest.mjs",
        },
        devDependencies: { fflate: "^0.8.2" },
      },
      null,
      2,
    )}\n`,
    "scripts/validate.mjs": `import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await readFile(path.join(root, "states.json"), "utf8"));
const problems = [];
if (manifest.format !== "homeport-pack/2") problems.push("format 必须是 homeport-pack/2");
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(manifest.id ?? "")) problems.push("id 非法");
if (!/^\\d+\\.\\d+\\.\\d+/.test(manifest.version ?? "")) problems.push("version 必须是 semver");
for (const key of ["idle", "working", "resting", "feedback"]) {
  const scene = manifest.states?.[key];
  if (!scene) { problems.push("缺少基础场景 " + key); continue; }
  for (const action of scene.actions ?? []) {
    if (!action.animation) { problems.push(key + " 有动作缺少 animation"); continue; }
    if (!/\\.(webm|mp4)$/i.test(action.animation)) problems.push("不支持的媒体：" + action.animation);
    if (!existsSync(path.join(root, action.animation))) problems.push("找不到文件：" + action.animation);
  }
}
if (problems.length) { console.error(problems.join("\\n")); process.exit(1); }
console.log("角色包清单校验通过：" + manifest.id + " v" + manifest.version);
`,
    "scripts/build-pack.mjs": `import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await readFile(path.join(root, "states.json"), "utf8"));
const files = {};
async function collect(dir, prefix) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) await collect(abs, prefix + entry.name + "/");
    else if (entry.isFile() && /\\.(json|webm|mp4|png|jpe?g|webp|txt|md)$/i.test(entry.name)) {
      files[prefix + entry.name] = new Uint8Array(await readFile(abs));
    }
  }
}
await collect(root, "");
const sorted = {};
for (const key of Object.keys(files).sort()) sorted[key] = files[key];
const zip = Buffer.from(zipSync(sorted, { level: 6 }));
const outDir = path.join(root, "dist");
await mkdir(outDir, { recursive: true });
const filename = manifest.id + "-" + manifest.version + ".petpkg";
await writeFile(path.join(outDir, filename), zip);
const sha256 = createHash("sha256").update(zip).digest("hex");
const update = {
  schema: "homeport-update/1",
  id: manifest.id,
  version: manifest.version,
  channel: manifest.channel ?? "stable",
  releasedAt: new Date().toISOString().slice(0, 10),
  notes: [],
  asset: { url: manifest.update?.url ? manifest.update.url.replace(/[^/]+$/, filename) : "", size: zip.byteLength, sha256 },
};
await writeFile(path.join(outDir, manifest.id + ".update.json"), JSON.stringify(update, null, 2));
await writeFile(path.join(outDir, manifest.id + ".update.latest.json"), JSON.stringify(update, null, 2));
console.log("已生成 dist/" + filename + " sha256=" + sha256);
`,
    "scripts/make-update-manifest.mjs": `// 与 scripts/build-pack.mjs 一同使用：重新生成 update.json / update.latest.json 的入口。
import "./build-pack.mjs";
`,
    ".github/workflows/validate.yml": `name: Validate character pack
on: [push, pull_request]
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: npm run validate
      - run: npm run build
`,
    ".github/workflows/release.yml": `name: Release character pack
on:
  push:
    tags: ["pack-*-v*"]
permissions:
  contents: write
jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - name: Version must match tag
        run: |
          node -e "const p=require('./states.json'),k=require('./package.json');if(p.version!==k.version){console.error('版本不一致');process.exit(1)}"
          VER="\${GITHUB_REF_NAME##*-v}"
          PKG=$(node -p "require('./states.json').version")
          if [ "$PKG" != "$VER" ]; then echo "版本与 tag 不一致"; exit 1; fi
      - run: npm run build
      - uses: softprops/action-gh-release@v2
        with:
          files: |
            dist/*.petpkg
            dist/*.update.json
            dist/*.update.latest.json
`,
    ".gitattributes": "* text=auto eol=lf\n*.webm binary\n*.mp4 binary\n*.png binary\n*.jpg binary\n*.jpeg binary\n*.webp binary\n",
    ".gitignore": "dist/\nnode_modules/\n.DS_Store\n",
  };
}

function buildTemplateFiles(
  input: CharacterScaffoldInput,
  skillContent: string,
  placeholder: Uint8Array,
  repo: boolean,
): FileMap {
  const id = input.id.trim();
  const version = (input.version ?? "1.0.0").trim();
  const name = (input.name ?? id).trim() || id;
  const description = (input.description ?? "灵坞桌面角色").trim();
  const author = (input.author ?? "").trim();
  const license = (input.license ?? "").trim();
  const url = updateUrlFor(input.repo, id);
  const states: Record<string, unknown> = {};
  const files: FileMap = {};
  for (const spec of BASE_STATE_SPECS) {
    const animation = `${spec.key}/placeholder.webm`;
    states[spec.key] = {
      label_zh: spec.label,
      actions: [
        {
          scene: "占位动作（请替换）",
          animation,
          loop: true,
          states: spec.states,
          autoDuration: spec.duration,
        },
      ],
    };
    files[animation] = placeholder;
  }
  const manifest = {
    format: "homeport-pack/2",
    id,
    version,
    channel: "stable",
    name,
    description,
    ...(author ? { author } : {}),
    ...(license ? { license } : {}),
    ...(url ? { update: { url } } : {}),
    // 新包默认给一个中性世界气质；作者可在 states.json 里改成更贴合角色的主题。
    appearance: { themeId: "native", accentId: "cobalt" },
    states,
  };
  files["states.json"] = `${JSON.stringify(manifest, null, 2)}\n`;
  files["README.md"] = readmeTemplate(id, name, version);
  files["SKILL.md"] = skillContent;
  const lic = licenseTemplates(name);
  files["LICENSE-ZH.txt"] = lic.zh;
  files["LICENSE-EN.txt"] = lic.en;
  if (repo) {
    files["AGENTS.md"] = agentsTemplate(id);
    Object.assign(files, repoScripts(id, version));
  }
  return files;
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function writeFilesToDir(dir: string, files: FileMap): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(dir, rel);
    if (path.relative(dir, dest).startsWith("..")) throw new Error("生成路径越界");
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, toBytes(content));
  }
}

function zipFiles(files: FileMap): Promise<Uint8Array> {
  const entries: Record<string, Uint8Array> = {};
  for (const [key, value] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    entries[key] = toBytes(value);
  }
  return new Promise((resolve, reject) => {
    zip(entries, { level: 6 }, (error, data) => {
      if (error) reject(error);
      else resolve(data);
    });
  });
}

async function validateGeneratedPack(bytes: Uint8Array): Promise<string[]> {
  const info = inspectEntries(await readZipSafely(bytes));
  const problems: string[] = [];
  if (info.actions === 0) problems.push("生成包没有任何动作");
  if (!info.meta.packId) problems.push("生成包缺少合法 id");
  if (!info.meta.version) problems.push("生成包缺少合法 version");
  for (const warning of info.warnings) {
    if (warning.includes("找不到") || warning.includes("缺少场景")) problems.push(warning);
  }
  return problems;
}

async function readPlaceholder(templateDir: string): Promise<Uint8Array> {
  const file = path.join(templateDir, "placeholder.webm");
  try {
    return new Uint8Array(await readFile(file));
  } catch {
    throw new Error(`缺少模板占位素材：${file}`);
  }
}

async function writeScaffold(opts: {
  outDir: string;
  id: string;
  files: FileMap;
  packFiles: FileMap;
  version: string;
  initGit: boolean;
}): Promise<{ dir: string; packPath: string; warnings: string[] }> {
  const warnings: string[] = [];
  const target = path.join(opts.outDir, opts.id);
  if (existsSync(target)) {
    const existing = await listDir(target);
    if (existing.length > 0) throw new Error(`目标目录已存在且非空：${target}`);
    await rm(target, { recursive: true, force: true });
  }
  await mkdir(opts.outDir, { recursive: true });
  const stage = path.join(opts.outDir, `.${opts.id}.tmp-${Date.now()}`);
  try {
    await mkdir(stage, { recursive: true });
    await writeFilesToDir(stage, opts.files);
    await rename(stage, target);
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  const zip = await zipFiles(opts.packFiles);
  const problems = await validateGeneratedPack(zip);
  if (problems.length > 0) {
    await rm(target, { recursive: true, force: true }).catch(() => {});
    throw new Error(`生成包校验失败：${problems.join("；")}`);
  }
  const packPath = path.join(opts.outDir, `${opts.id}-${opts.version}.petpkg`);
  await writeFile(packPath, zip);

  if (opts.initGit) {
    try {
      await execFileAsync("git", ["init", "-b", "main"], { cwd: target });
      await execFileAsync("git", ["add", "-A"], { cwd: target });
      try {
        await execFileAsync("git", ["commit", "-m", `chore: 初始化角色包 ${opts.id} v${opts.version}`], {
          cwd: target,
        });
      } catch {
        warnings.push("已初始化 git，但首次提交失败（请先配置 git user.name / user.email 后自行提交）");
      }
    } catch {
      warnings.push("未检测到可用的 git，已生成完整文件；请手动执行 git init -b main");
    }
  }
  return { dir: target, packPath, warnings };
}

function packOnly(files: FileMap): FileMap {
  const out: FileMap = {};
  const skipPrefixes = ["scripts/", ".github/"];
  const skipNames = new Set(["AGENTS.md", "package.json", ".gitattributes", ".gitignore"]);
  for (const [key, value] of Object.entries(files)) {
    if (skipNames.has(key) || skipPrefixes.some((p) => key.startsWith(p))) continue;
    out[key] = value;
  }
  return out;
}

export interface ScaffoldOptions {
  input: CharacterScaffoldInput;
  outDir: string;
  templateDir: string;
  skillContent: string;
  /** 测试用：是否初始化 git，默认 kind==="repo" 时开启。 */
  initGit?: boolean;
}

export function validateScaffoldInput(input: CharacterScaffoldInput): string | undefined {
  if (!input || typeof input !== "object") return "输入无效";
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!ID_RE.test(id)) return "id 非法：需匹配 ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
  const version = (input.version ?? "1.0.0").trim();
  if (!VERSION_RE.test(version)) return "version 非法：需为 semver（如 1.0.0）";
  if (input.kind !== "pack" && input.kind !== "repo") return "生成类型只能是 pack 或 repo";
  return undefined;
}

export async function createCharacterScaffold(opts: ScaffoldOptions): Promise<CharacterScaffoldResult> {
  const { input } = opts;
  const problem = validateScaffoldInput(input);
  if (problem) return { ok: false, message: problem, warnings: [] };
  try {
    const placeholder = await readPlaceholder(opts.templateDir);
    const repo = input.kind === "repo";
    const files = buildTemplateFiles(input, opts.skillContent, placeholder, repo);
    const result = await writeScaffold({
      outDir: opts.outDir,
      id: input.id.trim(),
      files,
      packFiles: repo ? packOnly(files) : files,
      version: (input.version ?? "1.0.0").trim(),
      initGit: opts.initGit ?? repo,
    });
    return {
      ok: true,
      message: repo ? "已生成角色 Git 仓库与标准包" : "已生成标准角色包",
      dir: result.dir,
      packPath: result.packPath,
      warnings: result.warnings,
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error), warnings: [] };
  }
}

function sceneToManifest(scene: SceneView, character: ImportedCharacter): {
  scene: SceneView;
  actions: Record<string, unknown>[];
  actionFiles: Map<string, string>;
} {
  const actionFiles = new Map<string, string>();
  const used = new Set<string>();
  const actions: Record<string, unknown>[] = [];
  for (const action of scene.actions) {
    const abs = character.files.get(action.id);
    if (!abs) continue; // 读不到媒体的动作跳过，避免生成找不到文件的包
    const ext = path.extname(abs) || ".webm";
    const base = safeFileName(path.basename(abs, path.extname(abs)));
    let name = `${base}${ext}`;
    let n = 2;
    while (used.has(name.toLowerCase())) name = `${base}_${n++}${ext}`;
    used.add(name.toLowerCase());
    const animation = `${scene.key}/${name}`;
    actionFiles.set(action.id, animation);
    actions.push({
      scene: action.name,
      animation,
      loop: action.loop,
      ...(action.states !== undefined ? { states: action.states } : {}),
      ...(action.autoDuration ? { autoDuration: action.autoDuration } : {}),
    });
  }
  return { scene, actions, actionFiles };
}

export interface RepoFromCharacterOptions {
  character: ImportedCharacter;
  outDir: string;
  skillContent: string;
  repo?: string;
  initGit?: boolean;
}

export async function createRepoFromCharacter(opts: RepoFromCharacterOptions): Promise<CharacterScaffoldResult> {
  const { character } = opts;
  const view: CharacterView = character.view;
  try {
    const id = (character.meta.packId ?? view.id.replace(/^builtin_/, "").replace(/^hot_/, "")).trim();
    if (!ID_RE.test(id)) return { ok: false, message: "这个角色缺少合法 id，无法生成仓库", warnings: [] };
    const version = (character.meta.version ?? "1.0.0").trim();
    if (!VERSION_RE.test(version)) return { ok: false, message: "角色版本号非法", warnings: [] };
    const files: FileMap = {};
    const states: Record<string, unknown> = {};
    const usedGlobal = new Set<string>();
    for (const scene of view.scenes) {
      const built = sceneToManifest(scene, character);
      // 把媒体字节读进内存并写入对应相对路径
      for (const action of scene.actions) {
        const abs = character.files.get(action.id);
        if (!abs) continue;
        const rel = built.actionFiles.get(action.id);
        if (!rel) continue;
        if (usedGlobal.has(rel)) continue;
        usedGlobal.add(rel);
        files[rel] = new Uint8Array(await readFile(abs));
      }
      states[scene.key] = {
        label_zh: scene.label,
        ...(scene.binds ? { binds: scene.binds } : {}),
        actions: built.actions,
      };
    }
    const url = updateUrlFor(opts.repo, id) ?? character.meta.updateUrl;
    const manifest = {
      format: "homeport-pack/2",
      id,
      version,
      channel: character.meta.channel ?? "stable",
      name: view.name,
      description: view.description,
      ...(character.meta.license ? { license: character.meta.license } : {}),
      ...(url ? { update: { url } } : {}),
      states,
    };
    files["states.json"] = `${JSON.stringify(manifest, null, 2)}\n`;
    files["README.md"] = readmeTemplate(id, view.name, version);
    files["SKILL.md"] = opts.skillContent;
    files["AGENTS.md"] = agentsTemplate(id);
    Object.assign(files, repoScripts(id, version));
    // 保留原角色目录里的许可与头像
    for (const name of ["LICENSE-ZH.txt", "LICENSE-EN.txt", "portrait.png", "three-view.png"]) {
      try {
        files[name] = new Uint8Array(await readFile(path.join(character.dir, name)));
      } catch {
        /* 缺失：许可走模板兜底 */
      }
    }
    if (!files["LICENSE-ZH.txt"] || !files["LICENSE-EN.txt"]) {
      const lic = licenseTemplates(view.name);
      files["LICENSE-ZH.txt"] ??= lic.zh;
      files["LICENSE-EN.txt"] ??= lic.en;
    }
    const result = await writeScaffold({
      outDir: opts.outDir,
      id,
      files,
      packFiles: packOnly(files),
      version,
      initGit: opts.initGit ?? true,
    });
    return {
      ok: true,
      message: "已从角色生成 Git 仓库与标准包",
      dir: result.dir,
      packPath: result.packPath,
      warnings: result.warnings,
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error), warnings: [] };
  }
}

/** 只读取模板目录里的元信息，供测试断言资源存在；不影响生成。 */
export async function templateFileExists(templateDir: string, name: string): Promise<boolean> {
  try {
    return (await stat(path.join(templateDir, name))).isFile();
  } catch {
    return false;
  }
}
