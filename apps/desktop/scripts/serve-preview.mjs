/**
 * 在浏览器里打开面板做调整。
 *
 * 面板本身是纯 HTML/CSS/JS（esbuild 打的 IIFE），不依赖 Electron——`preview.ts`
 * 会在 `window.debug` 缺失时给出一份同形状的假桥。所以调试样式不需要跑整只应用：
 *
 *   npm run preview          # http://127.0.0.1:5180
 *   npm run preview -- 5200  # 换端口
 *
 * 为什么用 http 而不是直接双击 index.html：
 *  - `file://` 下 woff2 字体会被当作跨源，Chromium 直接拒掉，字体一不对，量出来的
 *    行高与截断就全是错的；
 *  - 改完 CSS 刷新一下就能看到，不用重启 Electron。
 *
 * 这个服务**只服务 renderer/debug 与 resources/characters 两个目录**，
 * 后者挂在 `/media` 下，让预览页也能播真实动作视频；不暴露仓库其它部分。
 */

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..", "src", "renderer", "debug");
const mediaRoot = path.join(here, "..", "resources", "characters");
const port = Number(process.argv[2]) || 5180;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".webm": "video/webm",
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/" || rel === "") rel = "/index.html";

    // 只允许读这两个目录：解析后必须仍在对应根内，否则 403
    const media = rel.startsWith("/media/");
    const base = media ? mediaRoot : root;
    const target = path.join(base, media ? rel.slice("/media/".length) : rel);
    const relative = path.relative(base, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      res.writeHead(403).end("forbidden");
      return;
    }

    const info = await stat(target);
    if (!info.isFile()) {
      res.writeHead(404).end("not found");
      return;
    }

    const body = await readFile(target);
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(target).toLowerCase()] ?? "application/octet-stream",
      "Content-Length": String(body.byteLength),
      // 调样式时最怕缓存：改完刷新还是旧的，会误以为没生效
      "Cache-Control": "no-store",
    });
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[preview] 面板：http://127.0.0.1:${port}`);
  console.log(`[preview] 目录：${root}`);
  console.log(`[preview] 媒体：${mediaRoot}`);
  console.log("[preview] 改完样式刷新浏览器即可；更新类操作只会回一句「预览模式」");
});
