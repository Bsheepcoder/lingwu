/**
 * 角色创作 Skill（单一资源文件）。
 * 应用内复制与生成仓库写入的 SKILL.md 必须同源，测试校验 sha256 一致。
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { CharacterSkillInfo, CharacterView } from "../shared/ipc";

export interface SkillResource {
  content: string;
  sha256: string;
  info: CharacterSkillInfo;
}

function parseFrontmatter(content: string): Record<string, string> {
  if (!content.startsWith("---")) return {};
  const end = content.indexOf("\n---", 3);
  if (end < 0) return {};
  const out: Record<string, string> = {};
  for (const line of content.slice(3, end).split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!.trim();
  }
  return out;
}

export async function loadSkillResource(file: string): Promise<SkillResource> {
  const content = await readFile(file, "utf8");
  const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
  const meta = parseFrontmatter(content);
  const info: CharacterSkillInfo = {
    name: meta.name || "lingwu-character",
    version: meta.skillVersion || "1.0.0",
    packFormat: meta.packFormat || "homeport-pack/2",
    content,
    sha256,
  };
  return { content, sha256, info };
}

/** 完整规则 + 当前角色参数块（用于角色卡片的一键复制）。 */
export function skillWithCharacterContext(content: string, character: CharacterView | undefined): string {
  if (!character) return content;
  const scenes = character.scenes
    .map((s) => {
      const binds = s.binds?.length ? ` binds=${s.binds.join(",")}` : "";
      const tags = s.actions
        .map((a) => `${a.name}${a.states?.length ? `[${a.states.join(",")}]` : ""}`)
        .join(" / ");
      return `- ${s.key}（${s.label}，${s.actions.length} 段${binds}）：${tags || "（空）"}`;
    })
    .join("\n");
  return `${content.trimEnd()}

---

## 当前角色

- id: \`${character.id}\`
- name: ${character.name}
- 状态覆盖：${character.groups.join(" / ") || "无"}
- 场景与动作：
${scenes || "- （无）"}
`;
}
