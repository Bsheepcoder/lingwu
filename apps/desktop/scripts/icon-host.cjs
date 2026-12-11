/**
 * 图标光栅化：把一张方底源图抠成带透明圆角的各档 PNG。
 *
 * 为什么不用亮度阈值抠黑：logo 内部有近黑（#200040），阈值会把角色抠穿。
 * 这里按「圆角矩形几何蒙版」抠——源图四角是纯黑，形状是圆角方块，
 * 蒙版与形状同半径即可干净地去掉四角，同时保留角色内部所有暗部。
 *
 * 运行：electron scripts/icon-host.cjs <源图> <输出目录>
 * 输出：icon.png / icon-<size>.png / tray.png / trayTemplate*.png + 指标 JSON（stdout 最后一行）
 */

const { app, nativeImage } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const ICON_MASTER = 1024;
const PAD_ICON = 0.06;
const PAD_TRAY = 0.02;
/** 蒙版内缩半个像素，吃掉源图自身抗锯齿残留的一圈暗边。 */
const MASK_INSET = 0.5;

function lum(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** 在 BGRA 缓冲里量内容包围盒（按亮度 > 阈值，源图四角是纯黑）。 */
function measureContent(bitmap, width, height) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  const step = 2;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const l = lum(bitmap[i + 2], bitmap[i + 1], bitmap[i]);
      if (l > 24) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) throw new Error("源图里没有找到内容（全黑？）");
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/**
 * 量圆角半径：圆角矩形在顶边那一行的实心宽度 = W - 2r，
 * 于是 r = (W - 该行宽度) / 2。用包围盒顶行向下取几行做稳健估计。
 */
function measureRadius(bitmap, width, bbox, threshold = 24) {
  const rowWidth = (y) => {
    let l = -1;
    let r = -1;
    for (let x = bbox.x; x < bbox.x + bbox.width; x++) {
      const i = (y * width + x) * 4;
      if (lum(bitmap[i + 2], bitmap[i + 1], bitmap[i]) > threshold) {
        if (l < 0) l = x;
        r = x;
      }
    }
    return l < 0 ? 0 : r - l + 1;
  };
  let best = null;
  for (let dy = 0; dy <= 6 && dy < bbox.height; dy++) {
    const w = rowWidth(bbox.y + dy);
    if (w <= 0) continue;
    const r = (bbox.width - w) / 2;
    if (Number.isFinite(r)) best = r;
    if (dy >= 2 && w > bbox.width * 0.5) break;
  }
  const ratio = best && best > 0 ? best / bbox.width : 0.233;
  return Math.min(0.3, Math.max(0.15, ratio));
}

/** 点是否落在圆角矩形内（圆角部分用圆判定）。 */
function insideRoundedRect(x, y, x0, y0, x1, y1, r) {
  const dx = Math.max(x0 + r - x, x - (x1 - r), 0);
  const dy = Math.max(y0 + r - y, y - (y1 - r), 0);
  return dx * dx + dy * dy <= r * r;
}

/** 像素级覆盖度：内部/外部走快路，只有边界像素做 4×4 超采样。 */
function coverage(px, py, x0, y0, x1, y1, r) {
  if (insideRoundedRect(px + 0.5, py + 0.5, x0, y0, x1, y1, r) &&
      insideRoundedRect(px - 0.5, py - 0.5, x0, y0, x1, y1, r) &&
      insideRoundedRect(px + 0.5, py - 0.5, x0, y0, x1, y1, r) &&
      insideRoundedRect(px - 0.5, py + 0.5, x0, y0, x1, y1, r)) return 1;
  if (!insideRoundedRect(px + 0.5, py + 0.5, x0, y0, x1, y1, r) &&
      !insideRoundedRect(px + 0.125, py + 0.125, x0, y0, x1, y1, r) &&
      !insideRoundedRect(px + 0.875, py + 0.125, x0, y0, x1, y1, r) &&
      !insideRoundedRect(px + 0.125, py + 0.875, x0, y0, x1, y1, r) &&
      !insideRoundedRect(px + 0.875, py + 0.875, x0, y0, x1, y1, r) &&
      !insideRoundedRect(px + 0.5, py + 0.5, x0, y0, x1, y1, r)) return 0;
  let hit = 0;
  for (let sy = 0; sy < 4; sy++) {
    for (let sx = 0; sx < 4; sx++) {
      if (insideRoundedRect(px + (sx + 0.5) / 4, py + (sy + 0.5) / 4, x0, y0, x1, y1, r)) hit++;
    }
  }
  return hit / 16;
}

/**
 * 把源图裁到内容包围盒，居中放进 size×size 画布，套圆角蒙版。
 * @returns {{ png: Buffer, metrics: object }}
 */
function render(cropped, size, sizeBox, pad, radiusRatio) {
  const content = Math.max(1, Math.round(size * (1 - pad * 2)));
  const scaled = cropped.resize({ width: content, height: content, quality: "best" });
  const src = scaled.getBitmap();
  const offset = Math.floor((size - content) / 2);
  const inset = Math.max(MASK_INSET, content * 0.006);
  const x0 = offset + inset;
  const y0 = offset + inset;
  const x1 = offset + content - inset;
  const y1 = offset + content - inset;
  const r = Math.max(1, radiusRatio * content - inset);

  const out = Buffer.alloc(size * size * 4, 0);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dst = (y * size + x) * 4;
      if (x < offset || y < offset || x >= offset + content || y >= offset + content) continue;
      const cov = coverage(x, y, x0, y0, x1, y1, r);
      if (cov <= 0) continue;
      const s = ((y - offset) * content + (x - offset)) * 4;
      out[dst] = src[s];       // B
      out[dst + 1] = src[s + 1]; // G
      out[dst + 2] = src[s + 2]; // R
      out[dst + 3] = Math.round(src[s + 3] * cov);
    }
  }
  const img = nativeImage.createFromBitmap(out, { width: size, height: size });
  const a = (x, y) => out[(y * size + x) * 4 + 3];
  return {
    png: img.toPNG(),
    raw: out,
    metrics: {
      size,
      content,
      radius: Math.round(r * 10) / 10,
      corners: [a(0, 0), a(size - 1, 0), a(0, size - 1), a(size - 1, size - 1)],
      center: a(size >> 1, size >> 1),
    },
  };
}

/**
 * 单色托盘标记：按设计稿的 Glyph（圆 + 两眼 + 一笑）程序化绘制。
 * 托盘只有 16px，位图缩出来的脸会糊成噪点；矢量骨架才能保持「一眼认得出」。
 * 颜色置黑，仅用 alpha —— macOS template image 会按明暗自动反色。
 */
function renderGlyph(size) {
  // ≤20px 用微版骨架：眼放大、笑加厚，缩到托盘里才不会糊成一块。
  const micro = size <= 20;
  const cx = size / 2;
  const cy = size / 2;
  const R = size * (micro ? 0.48 : 0.46);
  const eyeW = (micro ? 0.12 : 0.105) * size;
  const eyeH = (micro ? 0.148 : 0.128) * size;
  const eyeTop = (micro ? 0.375 : 0.4) * size;
  const left1 = (micro ? 0.268 : 0.2875) * size;
  const left2 = (micro ? 0.612 : 0.6075) * size;
  const sCx = 0.5 * size;
  const sCy = (micro ? 0.585 : 0.575) * size;
  const sRx = (micro ? 0.088 : 0.078) * size;
  const sRy = (micro ? 0.062 : 0.055) * size;
  const sShift = (micro ? 0.058 : 0.05) * size;

  const holeEllipse = (x, y, ex, ey, rx, ry) =>
    ((x - ex) / rx) ** 2 + ((y - ey) / ry) ** 2 <= 1;
  const sample = (x, y) => {
    if ((x - cx) ** 2 + (y - cy) ** 2 > R * R) return 0;
    if (holeEllipse(x, y, left1 + eyeW / 2, eyeTop + eyeH / 2, eyeW / 2, eyeH / 2)) return 0;
    if (holeEllipse(x, y, left2 + eyeW / 2, eyeTop + eyeH / 2, eyeW / 2, eyeH / 2)) return 0;
    if (
      y >= sCy &&
      holeEllipse(x, y, sCx, sCy, sRx, sRy) &&
      !holeEllipse(x, y, sCx, sCy - sShift, sRx, sRy)
    ) {
      return 0;
    }
    return 1;
  };

  const out = Buffer.alloc(size * size * 4, 0);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hit = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) hit += sample(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4);
      }
      const a = Math.round((255 * hit) / 16);
      const i = (y * size + x) * 4;
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = a;
    }
  }
  return out;
}

function renderTray(cropped, size, radiusRatio) {
  const content = Math.max(1, Math.round(size * (1 - PAD_TRAY * 2)));
  const scaled = cropped.resize({ width: content, height: content, quality: "best" });
  const src = scaled.getBitmap();
  const offset = Math.floor((size - content) / 2);
  const inset = Math.max(MASK_INSET, content * 0.006);
  const x0 = offset + inset;
  const y0 = offset + inset;
  const x1 = offset + content - inset;
  const y1 = offset + content - inset;
  const r = Math.max(1, radiusRatio * content - inset);
  const out = Buffer.alloc(size * size * 4, 0);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dst = (y * size + x) * 4;
      if (x < offset || y < offset || x >= offset + content || y >= offset + content) continue;
      const cov = coverage(x, y, x0, y0, x1, y1, r);
      if (cov <= 0) continue;
      const s = ((y - offset) * content + (x - offset)) * 4;
      out[dst] = src[s];
      out[dst + 1] = src[s + 1];
      out[dst + 2] = src[s + 2];
      out[dst + 3] = Math.round(src[s + 3] * cov);
    }
  }
  return out;
}

function run() {
  const [, , srcPath, outDir] = process.argv;
  if (!srcPath || !outDir) throw new Error("用法: electron scripts/icon-host.cjs <源图> <输出目录>");
  fs.mkdirSync(outDir, { recursive: true });

  const source = nativeImage.createFromPath(srcPath);
  if (source.isEmpty()) throw new Error("读不了源图: " + srcPath);
  const { width, height } = source.getSize();
  const bitmap = source.getBitmap();
  const bbox = measureContent(bitmap, width, height);
  const radiusRatio = measureRadius(bitmap, width, bbox);
  const cropped = source.crop(bbox);

  const report = { source: { width, height }, bbox, radiusRatio: Math.round(radiusRatio * 1000) / 1000, files: [] };

  const rawDir = path.join(outDir, ".raw");
  fs.mkdirSync(rawDir, { recursive: true });
  const write = (name, png, metrics, raw) => {
    fs.writeFileSync(path.join(outDir, name), png);
    if (raw && metrics) fs.writeFileSync(path.join(rawDir, "icon-" + metrics.size + ".bgra"), raw);
    report.files.push({ name, bytes: png.length, ...(metrics ? { metrics } : {}) });
  };

  const master = render(cropped, ICON_MASTER, ICON_MASTER, PAD_ICON, radiusRatio);
  write("icon.png", master.png, master.metrics, master.raw);

  for (const size of ICON_SIZES) {
    const r = render(cropped, size, size, PAD_ICON, radiusRatio);
    write("icon-" + size + ".png", r.png, r.metrics, r.raw);
  }

  // 托盘：Windows 用彩色（深色任务栏里深色剪影会看不见），macOS 用单色模板。
  const tray32 = renderTray(cropped, 32, radiusRatio);
  write("tray.png", nativeImage.createFromBitmap(tray32, { width: 32, height: 32 }).toPNG());

  const glyph16 = renderGlyph(16);
  write("trayTemplate.png", nativeImage.createFromBitmap(glyph16, { width: 16, height: 16 }).toPNG());
  const glyph32 = renderGlyph(32);
  write("trayTemplate@2x.png", nativeImage.createFromBitmap(glyph32, { width: 32, height: 32 }).toPNG());

  process.stdout.write("\n__ICON_REPORT__" + JSON.stringify(report) + "\n");
}

app.whenReady().then(() => {
  try {
    run();
    app.exit(0);
  } catch (e) {
    console.error(e && e.stack ? e.stack : String(e));
    app.exit(1);
  }
});
