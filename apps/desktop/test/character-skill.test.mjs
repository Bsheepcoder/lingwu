import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { loadSkillResource, skillWithCharacterContext } from "../dist/main/character-skill.js";

const SKILL_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "resources", "skills", "lingwu-character", "SKILL.md");

test("Skill 资源存在，frontmatter 完整，哈希与内容一致", async () => {
  const res = await loadSkillResource(SKILL_FILE);
  assert.equal(res.info.name, "lingwu-character");
  assert.equal(res.info.version, "1.0.0");
  assert.equal(res.info.packFormat, "homeport-pack/2");
  assert.ok(res.info.content.length > 2000);
  assert.equal(res.info.sha256, res.sha256);
  assert.match(res.content, /homeport-pack\/2/);
  assert.match(res.content, /pack:validate/);
  assert.match(res.content, /binds/);
  assert.match(res.content, /autoDuration/);
});

test("带角色参数版本保留完整规则并追加当前角色块", async () => {
  const res = await loadSkillResource(SKILL_FILE);
  const withCtx = skillWithCharacterContext(res.info.content, {
    id: "fish",
    name: "大肥鱼",
    description: "",
    groups: ["idle", "work"],
    actions: [],
    scenes: [
      { key: "idle", label: "待机", group: "idle", actions: [], required: true },
      { key: "working", label: "工作", group: "work", actions: [], required: true, binds: undefined },
    ],
  });
  assert.ok(withCtx.startsWith(res.info.content.trimEnd()));
  assert.match(withCtx, /## 当前角色/);
  assert.match(withCtx, /id: `fish`/);
  assert.match(withCtx, /working（工作/);
});

test("仓库生成的 SKILL.md 与资源文件同源", async () => {
  const res = await loadSkillResource(SKILL_FILE);
  const raw = await readFile(SKILL_FILE, "utf8");
  assert.equal(res.info.content, raw);
});
