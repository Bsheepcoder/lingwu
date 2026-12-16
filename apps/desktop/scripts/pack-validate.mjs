/**
 * 角色包校验器（公开标准的一部分）。
 *
 *   npm run pack:validate -- path/to/pack.zip [--strict] [--json]
 *
 * 校验的是"包能不能被灵坞正确安装"：
 *  - 清单格式（homeport-pack/2 / character-forge/1 / pet-pack-state/1）
 *  - id / version 是否合法
 *  - 动作文件是否存在、媒体扩展名是否允许
 *  - 四个基础场景是否齐全（缺了只警告，不拒绝）
 *
 * 只读，不落盘。退出码：0 通过；1 有错误 / --strict 下存在警告；2 用法错误。
 */

import { readFile } from "node:fs/promises";
import { readZipSafely } from "../dist/main/zip-safe.js";
import { inspectEntries } from "../dist/main/character-store.js";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const strict = args.includes("--strict");
const asJson = args.includes("--json");

if (!file) {
  console.error("用法：npm run pack:validate -- <角色包.zip|petpkg> [--strict] [--json]");
  process.exit(2);
}

try {
  const bytes = new Uint8Array(await readFile(file));
  const info = inspectEntries(await readZipSafely(bytes));
  const ok =
    Boolean(info.meta.packId) &&
    Boolean(info.meta.version) &&
    info.actions > 0 &&
    !info.warnings.some((w) => w.includes("找不到文件"));

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok,
          file,
          id: info.meta.packId ?? null,
          version: info.meta.version ?? null,
          name: info.name,
          description: info.description,
          appearance: info.appearance ?? null,
          actions: info.actions,
          scenes: info.scenes,
          warnings: info.warnings,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`角色：${info.name}`);
    console.log(`id：${info.meta.packId ?? "（缺失，无法原地更新）"}`);
    console.log(`版本：${info.meta.version ?? "（缺失，无法参与自动更新）"}`);
    console.log(`动作：${info.actions} 段；场景：${info.scenes.length} 个`);
    console.log(
      `定调：${
        info.appearance
          ? `${info.appearance.themeId}${info.appearance.accentId ? ` · ${info.appearance.accentId}` : ""}`
          : "（未声明）"
      }`,
    );
    for (const s of info.scenes) {
      console.log(`  - ${s.key}（${s.label}）${s.required ? " · 必备" : ""}：${s.actions} 段`);
    }
    if (info.warnings.length) {
      console.log("\n警告：");
      for (const w of info.warnings) console.log(`  ! ${w}`);
    } else {
      console.log("\n没有警告。");
    }
  }

  if (!ok || (strict && info.warnings.length > 0)) process.exit(1);
} catch (e) {
  const message = e instanceof Error ? e.message : String(e);
  if (asJson) console.log(JSON.stringify({ ok: false, file, error: message }, null, 2));
  else console.error(`校验失败：${message}`);
  process.exit(1);
}
