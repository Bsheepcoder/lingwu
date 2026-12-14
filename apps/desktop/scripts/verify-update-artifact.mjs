/**
 * 更新产物的自检：把磁盘上的 zip 解回来，当外人验一遍。
 *
 * 抽成独立模块只为了一件事：**能被单测注入坏产物**。
 * 打包脚本自己每次都重建 zip 与清单，篡改产物根本活不到自检那一步，
 * 所以那段逻辑放在脚本里等于不可测——而"不可测的校验"和"没有校验"差不多。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { unzipSync } from "fflate";

/** 当前版本打包态会拒收这些目录，所以产物里不该有。 */
const FORBIDDEN_PREFIXES = ["main/", "preload/"];

/**
 * @param {object} opts
 * @param {string} opts.outDir        产物目录（含 update.json 与 zip）
 * @param {string} opts.version       期望版本
 * @param {string} opts.zipName       期望包名
 * @param {Record<string, Uint8Array>} opts.expected 打包时的条目（键 → 字节）
 * @returns {Promise<string[]>} 问题列表；空数组表示通过
 */
export async function verifyUpdateArtifact({ outDir, version, zipName, expected }) {
  const problems = [];

  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(outDir, "update.json"), "utf8"));
  } catch (e) {
    return [`读不回 update.json：${e instanceof Error ? e.message : String(e)}`];
  }

  if (manifest.version !== version) {
    problems.push(`清单版本 ${manifest.version} 与 ${version} 不一致`);
  }
  if (manifest.files !== zipName) {
    problems.push(`清单指向 ${manifest.files}，实际是 ${zipName}`);
  }

  const zipPath = path.join(outDir, String(manifest.files));
  if (!existsSync(zipPath)) {
    problems.push(`清单指向的 ${manifest.files} 不存在`);
    return problems;
  }

  let unpacked;
  try {
    const bytes = new Uint8Array(await readFile(zipPath));
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== manifest.sha256) {
      problems.push(`sha256 不符：清单 ${manifest.sha256}，实际 ${actual}`);
    }
    unpacked = unzipSync(bytes);
  } catch (e) {
    problems.push(`解不开 ${manifest.files}：${e instanceof Error ? e.message : String(e)}`);
    return problems;
  }

  // 逐条比对：解得出、非空、字节数与打包时一致
  for (const [name, bytes] of Object.entries(expected)) {
    const got = unpacked[name];
    if (!got) {
      problems.push(`包里解不出 ${name}`);
    } else if (got.byteLength === 0) {
      problems.push(`${name} 是空文件`);
    } else if (got.byteLength !== bytes.byteLength) {
      problems.push(`${name} 字节数不符：打包 ${bytes.byteLength}，解出 ${got.byteLength}`);
    }
  }

  const forbidden = Object.keys(unpacked).filter((k) =>
    FORBIDDEN_PREFIXES.some((prefix) => k.startsWith(prefix)),
  );
  if (forbidden.length) {
    problems.push(`包里有主进程文件（打包态会拒收）：${forbidden.slice(0, 3).join(", ")}`);
  }

  if (Object.keys(unpacked).length !== Object.keys(expected).length) {
    problems.push(
      `条目数不符：打包 ${Object.keys(expected).length}，解出 ${Object.keys(unpacked).length}`,
    );
  }

  return problems;
}