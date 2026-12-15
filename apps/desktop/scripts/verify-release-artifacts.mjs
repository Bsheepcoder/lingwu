/**
 * 发布前核对 electron-builder 生成的 latest*.yml：
 * 清单版本、文件名、大小与 sha512 必须和本地安装包完全一致。
 *
 * 这类漂移不会在源码单测里暴露，却会让客户端下载到旧包或一直校验失败。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const releaseDir = path.join(root, "release");
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const expectedNotes = (await readFile(path.join(root, "build", "release-notes.md"), "utf8"))
  .replace(/\r\n?/g, "\n")
  .trim();

function parseManifest(source, file) {
  const version = source.match(/^version:\s*(.+)$/m)?.[1]?.trim();
  assert.ok(version, `${file} 缺少 version`);
  const files = [];
  let current;
  for (const line of source.split(/\r?\n/)) {
    const url = line.match(/^\s*-\s+url:\s*(.+)$/)?.[1]?.trim();
    if (url) {
      current = { url };
      files.push(current);
      continue;
    }
    if (!current || !/^\s{4,}/.test(line)) continue;
    const field = line.match(/^\s*(sha512|size):\s*(.+)$/);
    if (!field) continue;
    current[field[1]] = field[2].trim();
  }
  assert.ok(files.length > 0, `${file} 没有 files 条目`);
  for (const item of files) {
    assert.ok(item.sha512, `${file} 的 ${item.url} 缺少 sha512`);
    assert.match(item.size, /^\d+$/, `${file} 的 ${item.url} size 非法`);
  }
  return { version, files };
}

function parseReleaseNotes(source, file) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => /^releaseNotes:\s*\|[+-]?\s*$/.test(line));
  assert.ok(start >= 0, `${file} 缺少 releaseNotes 更新说明`);
  let indent;
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      block.push("");
      continue;
    }
    const spaces = line.match(/^\s*/)?.[0].length ?? 0;
    if (spaces === 0 || (indent !== undefined && spaces < indent)) break;
    if (indent === undefined) indent = spaces;
    block.push(line.slice(indent));
  }
  while (block.length > 0 && block.at(-1) === "") block.pop();
  return block.join("\n").trim();
}

async function sha512(file) {
  const hash = createHash("sha512");
  await new Promise((resolve, reject) => {
    createReadStream(file)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", resolve);
  });
  return hash.digest("base64");
}

const manifests = (await readdir(releaseDir)).filter((name) => /^latest(?:-mac)?\.yml$/.test(name));
assert.ok(manifests.length > 0, "release/ 下没有 latest*.yml，先执行打包");

for (const name of manifests) {
  const manifestPath = path.join(releaseDir, name);
  const manifestSource = await readFile(manifestPath, "utf8");
  const manifest = parseManifest(manifestSource, name);
  assert.equal(manifest.version, pkg.version, `${name} 版本与 package.json 不一致`);
  assert.equal(
    parseReleaseNotes(manifestSource, name),
    expectedNotes,
    `${name} 的 releaseNotes 与 build/release-notes.md 不一致`,
  );
  for (const item of manifest.files) {
    const artifact = path.join(releaseDir, item.url);
    const info = await stat(artifact).catch(() => undefined);
    assert.ok(info?.isFile(), `${name} 引用的产物不存在：${item.url}`);
    assert.equal(info.size, Number(item.size), `${item.url} 大小与清单不一致`);
    assert.equal(await sha512(artifact), item.sha512, `${item.url} sha512 与清单不一致`);
    const blockmap = `${artifact}.blockmap`;
    const blockmapInfo = await stat(blockmap).catch(() => undefined);
    assert.ok(blockmapInfo?.isFile(), `${name} 缺少增量校验文件：${item.url}.blockmap`);
  }
  console.log(`[verify-release] ${name}: ${manifest.version} · ${manifest.files.length} 个产物一致`);
}
