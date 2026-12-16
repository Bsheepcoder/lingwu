import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";

import { createCharacterScaffold, createRepoFromCharacter, validateScaffoldInput } from "../dist/main/character-scaffold.js";
import { inspectEntries } from "../dist/main/character-store.js";
import { readZipSafely } from "../dist/main/zip-safe.js";

const SKILL = "---\nname: lingwu-character\n---\n# rules\n";
const PLACEHOLDER = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);

async function withWorkspace(fn) {
  const root = await mkdtemp(path.join(tmpdir(), "lingwu-scaffold-"));
  const templateDir = path.join(root, "template");
  await mkdir(templateDir, { recursive: true });
  await writeFile(path.join(templateDir, "placeholder.webm"), PLACEHOLDER);
  try {
    await fn({ root, templateDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("validateScaffoldInput：id/version/kind 校验", () => {
  assert.equal(validateScaffoldInput({ id: "my-char", kind: "pack" }), undefined);
  assert.match(validateScaffoldInput({ id: "../bad", kind: "pack" }), /id 非法/);
  assert.match(validateScaffoldInput({ id: "ok", version: "1.0", kind: "pack" }), /version 非法/);
  assert.match(validateScaffoldInput({ id: "ok", kind: "zip" }), /生成类型/);
});

test("新建标准包：四基础场景覆盖 8 态，zip 可被校验，含 README/LICENSE/SKILL", async () => {
  await withWorkspace(async ({ root, templateDir }) => {
    const res = await createCharacterScaffold({
      input: { id: "demo-char", name: "示例角色", version: "1.0.0", kind: "pack", author: "测试", license: "CC-BY-4.0" },
      outDir: path.join(root, "out"),
      templateDir,
      skillContent: SKILL,
      initGit: false,
    });
    assert.equal(res.ok, true, res.message);
    assert.ok(res.dir && res.packPath);
    assert.ok(existsSync(res.packPath));
    const bytes = new Uint8Array(await readFile(res.packPath));
    const info = inspectEntries(await readZipSafely(bytes));
    assert.equal(info.meta.packId, "demo-char");
    assert.equal(info.meta.version, "1.0.0");
    assert.deepEqual(info.appearance, { themeId: "native", accentId: "cobalt" });
    assert.equal(info.actions, 4);
    assert.equal(info.warnings.includes("缺少场景："), false);
    for (const file of ["states.json", "README.md", "LICENSE-ZH.txt", "LICENSE-EN.txt", "SKILL.md", "idle/placeholder.webm"]) {
      assert.ok(existsSync(path.join(res.dir, file)), `缺 ${file}`);
    }
    const manifest = JSON.parse(await readFile(path.join(res.dir, "states.json"), "utf8"));
    assert.deepEqual(Object.keys(manifest.states), ["idle", "working", "resting", "feedback"]);
    assert.deepEqual(manifest.states.working.actions[0].states, ["thinking", "working"]);
  });
});

test("新建角色 Git 仓库：包含脚本、workflow、AGENTS 与同源 SKILL", async () => {
  await withWorkspace(async ({ root, templateDir }) => {
    const res = await createCharacterScaffold({
      input: { id: "repo-char", name: "仓库角色", version: "1.2.0", kind: "repo", repo: "owner/my-repo" },
      outDir: path.join(root, "out"),
      templateDir,
      skillContent: SKILL,
      initGit: false,
    });
    assert.equal(res.ok, true, res.message);
    for (const file of [
      "AGENTS.md",
      "package.json",
      "scripts/build-pack.mjs",
      "scripts/make-update-manifest.mjs",
      ".github/workflows/validate.yml",
      ".github/workflows/release.yml",
      ".gitattributes",
      ".gitignore",
    ]) {
      assert.ok(existsSync(path.join(res.dir, file)), `缺 ${file}`);
    }
    assert.equal(await readFile(path.join(res.dir, "SKILL.md"), "utf8"), SKILL);
    const manifest = JSON.parse(await readFile(path.join(res.dir, "states.json"), "utf8"));
    assert.match(manifest.update.url, /cdn\.jsdelivr\.net\/gh\/owner\/my-repo@latest\/repo-char\.update\.latest\.json/);
  });
});

test("目标目录非空时拒绝覆盖", async () => {
  await withWorkspace(async ({ root, templateDir }) => {
    const outDir = path.join(root, "out");
    await mkdir(path.join(outDir, "dup-char"), { recursive: true });
    await writeFile(path.join(outDir, "dup-char", "keep.txt"), "x");
    const res = await createCharacterScaffold({
      input: { id: "dup-char", kind: "pack" },
      outDir,
      templateDir,
      skillContent: SKILL,
      initGit: false,
    });
    assert.equal(res.ok, false);
    assert.match(res.message, /已存在且非空/);
    assert.deepEqual(await readdir(path.join(outDir, "dup-char")), ["keep.txt"]);
  });
});

test("从已装角色生成 Git 仓库：重建 states/媒体/许可，打包通过校验", async () => {
  await withWorkspace(async ({ root, templateDir }) => {
    const charDir = path.join(root, "installed");
    await mkdir(charDir, { recursive: true });
    const media = path.join(charDir, "act.webm");
    const media2 = path.join(charDir, "act2.webm");
    await writeFile(media, PLACEHOLDER);
    await writeFile(media2, new Uint8Array([...PLACEHOLDER, 9]));
    await writeFile(path.join(charDir, "LICENSE-ZH.txt"), "原许可");
    const character = {
      view: {
        id: "builtin_fish",
        name: "大肥鱼",
        description: "desc",
        groups: ["idle", "alert"],
        actions: [],
        scenes: [
          {
            key: "idle",
            label: "待机",
            group: "idle",
            required: true,
            actions: [{ id: "a1", name: "东张西望", group: "idle", url: "pet-media://x", loop: true, states: ["idle"] }],
          },
          { key: "working", label: "工作", group: "work", required: true, actions: [] },
          { key: "resting", label: "休息", group: "rest", required: true, actions: [] },
          {
            key: "feedback",
            label: "反馈",
            group: "alert",
            required: true,
            binds: undefined,
            actions: [{ id: "a2", name: "跳跳", group: "alert", url: "pet-media://y", loop: true }],
          },
        ],
      },
      files: new Map([["a1", media], ["a2", media2]]),
      dir: charDir,
      portrait: undefined,
      meta: { id: "builtin_fish", packId: "fish", version: "2.0.0", source: "builtin", legacy: false },
      warnings: [],
      updated: false,
      previousVersion: undefined,
    };
    const res = await createRepoFromCharacter({
      character,
      outDir: path.join(root, "repo-out"),
      skillContent: SKILL,
      initGit: false,
    });
    assert.equal(res.ok, true, res.message);
    assert.ok(existsSync(path.join(res.dir, "states.json")));
    assert.ok(existsSync(path.join(res.dir, "idle", "act.webm")));
    assert.ok(existsSync(path.join(res.dir, "feedback", "act2.webm")));
    assert.equal(await readFile(path.join(res.dir, "LICENSE-ZH.txt"), "utf8"), "原许可");
    // 缺 LICENSE-EN 时用模板兜底
    assert.ok(existsSync(path.join(res.dir, "LICENSE-EN.txt")));
    assert.ok(!existsSync(path.join(res.dir, "index.json")));
    assert.ok(!existsSync(path.join(res.dir, "pack.zip")));
    const bytes = new Uint8Array(await readFile(res.packPath));
    const info = inspectEntries(await readZipSafely(bytes));
    assert.equal(info.meta.packId, "fish");
    assert.equal(info.actions, 2);
  });
});
