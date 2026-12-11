/**
 * 生成应用图标与托盘图标：先在 Electron 里把源图抠成各档 PNG，
 * 再由本脚本拼 ICO / ICNS 容器，并对产物做结构自检。
 *
 * 用法：node scripts/build-icon.mjs
 * 源图：build/logo-src.png（1240+ 见方的方底图，允许四角为黑）
 * 产物：build/icon.png、icon-*.png、icon.ico、icon.icns、tray*.png
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import electronPath from "electron";

const appDir = path.join(import.meta.dirname, "..");
const buildDir = path.join(appDir, "build");
const srcPath = path.join(buildDir, "logo-src.png");
const host = path.join(appDir, "scripts", "icon-host.cjs");

if (!existsSync(srcPath)) {
  console.error(`找不到源图：${srcPath}`);
  process.exit(2);
}

function runHost() {
  return new Promise((resolve, reject) => {
    const child = spawn(electronPath, [host, srcPath, buildDir], {
      cwd: appDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("exit", (code) => {
      if (code !== 0) return reject(new Error(`图标光栅化失败(${code})\n${err || out}`));
      const m = out.match(/__ICON_REPORT__(\{.*\})/s);
      if (!m) return reject(new Error("没有拿到图标指标\n" + out));
      resolve(JSON.parse(m[1]));
    });
  });
}

/** 读 PNG 的 IHDR 拿宽高（不做完整解码，足够自检）。 */
function pngSize(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.toString("ascii", 12, 16) !== "IHDR") {
    throw new Error("不是合法 PNG");
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * 单条 ICO 负载：≤64px 用 BMP（DIB）条目——GDI+/旧壳都认；
 * 128/256 用 PNG 条目——体积小，Vista+ 支持。
 */
function dibEntry(size, bgra) {
  const maskRow = Math.ceil(size / 32) * 4;
  const maskSize = maskRow * size;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(size * size * 4 + maskSize, 20);

  const xor = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const src = y * size * 4;
    bgra.copy(xor, (size - 1 - y) * size * 4, src, src + size * 4);
  }
  const mask = Buffer.alloc(maskSize, 0);
  return Buffer.concat([header, xor, mask]);
}

function buildIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  let offset = 6 + count * 16;
  const dir = Buffer.alloc(count * 16);
  const blobs = [];
  entries.forEach((e, i) => {
    const p = i * 16;
    dir.writeUInt8(e.size >= 256 ? 0 : e.size, p);
    dir.writeUInt8(e.size >= 256 ? 0 : e.size, p + 1);
    dir.writeUInt8(0, p + 2);
    dir.writeUInt8(0, p + 3);
    dir.writeUInt16LE(1, p + 4);
    dir.writeUInt16LE(32, p + 6);
    dir.writeUInt32LE(e.data.length, p + 8);
    dir.writeUInt32LE(offset, p + 12);
    offset += e.data.length;
    blobs.push(e.data);
  });
  return Buffer.concat([header, dir, ...blobs]);
}

/** icns 类型映射：同一张 PNG 可复用到 1x/2x 两个槽位。 */
const ICNS_SLOTS = [
  { type: "icp4", size: 16 },
  { type: "icp5", size: 32 },
  { type: "icp6", size: 64 },
  { type: "ic07", size: 128 },
  { type: "ic08", size: 256 },
  { type: "ic09", size: 512 },
  { type: "ic10", size: 1024 },
  { type: "ic11", size: 32 },
  { type: "ic12", size: 64 },
  { type: "ic13", size: 256 },
  { type: "ic14", size: 512 },
];

function buildIcns(bySize) {
  const chunks = [];
  for (const slot of ICNS_SLOTS) {
    const png = bySize.get(slot.size);
    if (!png) throw new Error(`ICNS 缺少 ${slot.size}px`);
    const head = Buffer.alloc(8);
    head.write(slot.type, 0, 4, "ascii");
    head.writeUInt32BE(png.length + 8, 4);
    chunks.push(head, png);
  }
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write("icns", 0, 4, "ascii");
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

function verifyIco(buf, expectSizes) {
  if (buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) throw new Error("ICO 头不对");
  const count = buf.readUInt16LE(4);
  if (count !== expectSizes.length) throw new Error(`ICO 条目数 ${count} ≠ ${expectSizes.length}`);
  for (let i = 0; i < count; i++) {
    const p = 6 + i * 16;
    const w = buf.readUInt8(p) || 256;
    const h = buf.readUInt8(p + 1) || 256;
    const len = buf.readUInt32LE(p + 8);
    const off = buf.readUInt32LE(p + 12);
    if (w !== expectSizes[i] || h !== expectSizes[i]) throw new Error(`ICO 第${i}条尺寸 ${w}x${h}`);
    const payload = buf.subarray(off, off + len);
    const isPng = payload.readUInt32BE(0) === 0x89504e47;
    if (isPng) {
      const dim = pngSize(payload);
      if (dim.width !== w || dim.height !== h) throw new Error(`ICO 第${i}条 PNG 尺寸不符`);
    } else {
      const dw = payload.readInt32LE(4);
      const dh = payload.readInt32LE(8) / 2;
      if (dw !== w || dh !== h) throw new Error(`ICO 第${i}条 DIB 尺寸不符`);
    }
  }
}

function verifyIcns(buf) {
  if (buf.toString("ascii", 0, 4) !== "icns") throw new Error("ICNS 头不对");
  if (buf.readUInt32BE(4) !== buf.length) throw new Error("ICNS 总长不符");
  let p = 8;
  const seen = [];
  while (p < buf.length) {
    const type = buf.toString("ascii", p, p + 4);
    const len = buf.readUInt32BE(p + 4);
    if (len < 8 || p + len > buf.length) throw new Error(`ICNS 条目 ${type} 长度异常`);
    pngSize(buf.subarray(p + 8, p + len));
    seen.push(type);
    p += len;
  }
  if (seen.length !== ICNS_SLOTS.length) throw new Error(`ICNS 条目数 ${seen.length}`);
  return seen;
}

const report = await runHost();
console.log(`源图 ${report.source.width}x${report.source.height}`);
console.log(`内容包围盒 ${report.bbox.width}x${report.bbox.height}，圆角比 ${(report.radiusRatio * 100).toFixed(1)}%`);

const bySize = new Map();
for (const f of report.files) {
  if (!/^icon-\d+\.png$/.test(f.name)) continue;
  const png = readFileSync(path.join(buildDir, f.name));
  const dim = pngSize(png);
  if (dim.width !== f.metrics.size || dim.height !== f.metrics.size) throw new Error(`${f.name} 尺寸不符`);
  bySize.set(f.metrics.size, png);
}

// 主图 1024 只进 ICNS（ICO 上限 256）。
bySize.set(1024, readFileSync(path.join(buildDir, "icon.png")));

const rawDir = path.join(buildDir, ".raw");
const rawOf = (size) => readFileSync(path.join(rawDir, `icon-${size}.bgra`));

const icoSizes = [...bySize.keys()].filter((s) => s <= 256).sort((a, b) => a - b);
const ico = buildIco(
  icoSizes.map((s) => ({ size: s, data: s <= 64 ? dibEntry(s, rawOf(s)) : bySize.get(s) })),
);
writeFileSync(path.join(buildDir, "icon.ico"), ico);
verifyIco(ico, icoSizes);

const icns = buildIcns(bySize);
writeFileSync(path.join(buildDir, "icon.icns"), icns);
const icnsTypes = verifyIcns(icns);

rmSync(rawDir, { recursive: true, force: true }); // 原始像素只用于拼 BMP，不留在仓库

// 透明与内容自检：四角必须全透明，中心必须不透明。
for (const f of report.files) {
  if (!f.metrics) continue;
  const { size, corners, center } = f.metrics;
  if (corners.some((a) => a !== 0)) {
    throw new Error(`${f.name} 四角不透明: ${corners.join(",")}`);
  }
  if (size >= 32 && center < 250) throw new Error(`${f.name} 中心不透明度过低: ${center}`);
}

const rows = report.files
  .filter((f) => f.metrics)
  .map((f) => `  ${String(f.metrics.size + "px").padEnd(6)} 四角 ${f.metrics.corners.join("/")}  中心 ${f.metrics.center}  ${f.bytes}B`);
const trayRows = report.files
  .filter((f) => !f.metrics)
  .map((f) => `  ${f.name.padEnd(22)} ${f.bytes}B`);

console.log("\n图标：\n" + rows.join("\n"));
console.log("\n托盘：\n" + trayRows.join("\n"));
console.log(`\nICO ${icoSizes.join("/")}（${icoSizes.length} 条）`);
console.log(`ICNS ${icnsTypes.join(" ")}（${icnsTypes.length} 条）`);
console.log("\n图标生成通过。");
