/**
 * Electron 42+ 不再提供 `postinstall`，二进制推迟到首次 `electron` 启动才下载。
 *
 * 这带来两个问题：
 *  1. 开发态 `npm run dev` / 冒烟需要 `node_modules/electron/dist` 才能启动；
 *  2. 国内网络下首次启动才去 GitHub 拉 120MB，失败信息出现在最不该出现的时候。
 *
 * 所以在根 `postinstall` 里显式补一次。脚本自己会判断 dist 是否已就位；
 * 已经装好时几毫秒退出。镜像仍走 `.npmrc` 的 `electron_mirror`
 * （npm 会以 `npm_config_electron_mirror` 传给 lifecycle）。
 */

import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const candidates = [
  new URL("../node_modules/electron/install.js", import.meta.url),
  new URL("../apps/desktop/node_modules/electron/install.js", import.meta.url),
].map((url) => fileURLToPath(url));

const installer = candidates.find((file) => existsSync(file));
if (!installer) {
  // 只装了部分 workspace（或 --omit=dev）时没有 electron，跳过即可。
  process.exit(0);
}

const result = spawnSync(process.execPath, [installer], { stdio: "inherit" });
process.exit(result.status ?? 0);
