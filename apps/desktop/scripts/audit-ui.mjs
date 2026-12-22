/**
 * 面板 UI 审计：两层。
 *
 *  1. **样式债扫描**（纯静态，不起窗口）：圆角与字号是否只走档位、规则里有没有
 *     直接写颜色、滚动条是不是只有一处、有没有 `transition: all`。
 *  2. **运行时测量**：起一个隔离实例，逐视图截屏并量溢出、字号、点击目标、对比度，
 *     以及页面层级（通用卡片是否回流、容器是否嵌套）。
 *
 *   npm run audit:ui            # 报告，不因样式债失败
 *   npm run audit:ui -- --strict # 样式债不为零就退出 1（改完用它验收）
 *   npm run audit:ui -- --banner # 先把更新包塞进投递箱，量横幅
 *
 * 为什么要静态扫：这些规则靠人记会漏，文档里的清单没人跑。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { removeTestDir } from "./test-cleanup.mjs";

const require = createRequire(import.meta.url);
const electron = require("electron");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const requestedTheme = process.argv.find((arg) => arg.startsWith("--theme="))?.split("=")[1];
const requestedMode = process.argv.find((arg) => arg.startsWith("--mode="))?.split("=")[1];
const requestedAccent = process.argv.find((arg) => arg.startsWith("--accent="))?.split("=")[1];
const requestedDensity = process.argv.find((arg) => arg.startsWith("--density="))?.split("=")[1];
const themeConfig = {
  native: ["cobalt", "system"],
  glass: ["ether", "system"],
  studio: ["ink", "light"],
  organic: ["leaf", "system"],
  atelier: ["amber", "dark"],
  lab: ["acid", "dark"],
};
const selectedTheme = requestedTheme && themeConfig[requestedTheme] ? requestedTheme : undefined;
const work = path.join(root, selectedTheme ? `.ui-audit-${selectedTheme}` : ".ui-audit");
const userData = path.join(work, "userdata");
const out = work;
/** `--banner`：先把一个包塞进投递箱，让更新横幅真的显示出来再量。 */
const withBanner = process.argv.includes("--banner");
/** `--strict`：样式债不为零就失败。 */
const strict = process.argv.includes("--strict");

// ── 一、样式债扫描 ─────────────────────────────────────

/**
 * 规则只有五条，但每一条都能靠肉眼漏掉：
 *  1. 颜色（hex / rgb / rgba）只能出现在 token 块（`:root` / `:root.light`）里；
 *  2. 圆角只能用 var(--radius-*) 或 999px / 50%；
 *  3. 字号只能用 var(--text-*)；
 *  4. `::-webkit-scrollbar` 全站只有一处；
 *  5. 不写 `transition: all`。
 */
const CSS_FILES = [
	"tokens.css",
	"base.css",
	"chrome.css",
	"stage.css",
	"components.css",
	"views.css",
	"themes.css",
].map((name) =>
  path.join(root, "src", "renderer", "debug", name),
);

function scanStyleDebt(css) {
  const body = css.replace(/:root(?:\.light)?\s*\{[^}]*\}/g, (m) =>
    "\n".repeat(m.split("\n").length - 1),
  );

  const lineOf = (index) => body.slice(0, index).split("\n").length;
  const collect = (re, keep = () => true) =>
    [...body.matchAll(re)]
      .filter((m) => keep(m))
      .map((m) => ({ line: lineOf(m.index), text: m[0].trim() }));

  /** 值取出来再判，不用 lookahead——`border-radius: var(...)` 会被回溯误伤。 */
  const values = (prop) =>
    collect(new RegExp(`${prop}:\\s*([^;]+);`, "g")).map((m) => ({
      ...m,
      value: m.text.slice(m.text.indexOf(":") + 1, -1).trim(),
    }));

  const allowedRadius = /^(var\(--(?:radius-|button-radius|input-radius|nav-item-radius|dialog-radius)|999px$|50%$)/;
  const allowedSize = /^var\(--text-/;

  return {
    // 颜色只准出现在 token 块里；此处扫的是“规则内的字面量”
    hex: collect(/#[0-9a-fA-F]{3,8}\b/g),
    rgb: collect(/\brgba?\(/g),
    radiusLiteral: values("border-radius").filter((m) => !allowedRadius.test(m.value)),
    fontSizeLiteral: values("font-size").filter((m) => !allowedSize.test(m.value)),
    scrollbar: collect(/::-webkit-scrollbar/g),
    transitionAll: collect(/transition:\s*all/g),
  };
}

const cssSource = (await Promise.all(CSS_FILES.map((file) => readFile(file, "utf8")))).join("\n");
const debt = scanStyleDebt(cssSource);
const debtTotal =
  debt.hex.length +
  debt.rgb.length +
  debt.radiusLiteral.length +
  debt.fontSizeLiteral.length +
  Math.max(0, debt.scrollbar.length - 1) +
  debt.transitionAll.length;

console.log(`\n[ui-audit] 样式债（${CSS_FILES.length} 个样式文件，${cssSource.split("\n").length} 行）`);
const showDebt = (label, list, allow = 0) => {
  const over = Math.max(0, list.length - allow);
  const mark = over === 0 ? "·" : "×";
  console.log(`   ${mark} ${label}: ${list.length}${allow ? `（允许 ${allow}）` : ""}`);
  if (over > 0) {
    for (const item of list.slice(0, 6)) console.log(`       L${item.line}: ${item.text}`);
    if (list.length > 6) console.log(`       …还有 ${list.length - 6} 处`);
  }
};
showDebt("规则内的 hex 颜色", debt.hex);
showDebt("规则内的 rgb()/rgba()", debt.rgb);
showDebt("圆角写死像素", debt.radiusLiteral);
showDebt("字号写死像素", debt.fontSizeLiteral);
showDebt("手写滚动条", debt.scrollbar, 1);
showDebt("transition: all", debt.transitionAll);
console.log(`   → 合计 ${debtTotal} 处${debtTotal === 0 ? "，干净" : ""}`);
if (strict && debtTotal > 0) {
  console.error("[ui-audit] --strict：样式债未清零");
  process.exit(1);
}


await removeTestDir(work);
await mkdir(userData, { recursive: true });
if (selectedTheme) {
  const [defaultAccent, defaultMode] = themeConfig[selectedTheme];
  const mode = requestedMode === "light" || requestedMode === "dark" ? requestedMode : defaultMode;
  const accentId = requestedAccent || defaultAccent;
  await writeFile(
    path.join(userData, "settings.json"),
    JSON.stringify({
      appearance: {
        version: 2,
        themeId: selectedTheme,
        mode,
        accentId,
        density: requestedDensity === "compact" ? "compact" : "comfortable",
        motion: "standard",
      },
    }),
    "utf8",
  );
}

if (withBanner) {
  const src = path.join(root, "updates-out");
  if (!existsSync(path.join(src, "update.json"))) {
    console.error("[ui-audit] 没有 updates-out/，先跑 npm run update:pack");
    process.exit(2);
  }
  const inbox = path.join(userData, "updates");
  await mkdir(inbox, { recursive: true });
  for (const f of await readdir(src)) {
    if (f.endsWith(".zip") || f === "update.json") {
      await copyFile(path.join(src, f), path.join(inbox, f));
    }
  }
}

const child = spawn(electron, ["."], {
  cwd: root,
  env: { ...process.env, PET_USER_DATA: userData, PET_UI_AUDIT: out },
  stdio: ["ignore", "pipe", "pipe"],
});

let log = "";
for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (log += d.toString()));

const code = await new Promise((resolve) => {
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    resolve(-1);
  }, 90_000);
  child.on("exit", (c) => {
    clearTimeout(timer);
    resolve(c ?? 1);
  });
});

const file = path.join(out, "report.json");
if (code !== 0 || !existsSync(file)) {
  console.error(`[ui-audit] 失败（exit ${code}）\n${log}`);
  process.exit(1);
}

const payload = JSON.parse(await readFile(file, "utf8"));
const report = payload.views ?? [];
const toast = payload.toast;

// ── 把测量结果打成人能读的摘要 ──────────────────────────

const SEV = { blocker: "阻断", major: "重要", minor: "细节" };
const findings = [];

for (const { view, data, activeView } of report) {
  if (!data) {
    findings.push({ sev: "blocker", view, msg: "探针没有返回任何数据（页面可能没起来）" });
    continue;
  }

  if (data.activeView !== (activeView ?? view)) {
    findings.push({
      sev: "major",
      view,
      msg: `切页失败：当前显示的是 ${data.activeView}`,
    });
  }
  if (
    data.primaryNav &&
    data.primaryNav.expected !== null &&
    (data.primaryNav.count !== 1 || data.primaryNav.active !== data.primaryNav.expected)
  ) {
    findings.push({
      sev: "major",
      view,
      msg: `主导航高亮应指向 ${data.primaryNav.expected}，实际 ${data.primaryNav.count} 个（${data.primaryNav.active}）`,
    });
  }
  if (data.docScroll?.overflowX) {
    findings.push({ sev: "blocker", view, msg: `出现横向滚动条（${data.docScroll.scrollW} > ${data.viewport.w}）` });
  }
  if (data.viewBox?.overflows) {
    findings.push({
      sev: "major",
      view,
      msg: `视图内容超出可视区：scrollHeight ${data.viewBox.scrollHeight} > clientHeight ${data.viewBox.clientHeight}，溢出部分用户看不到`,
    });
  }
  if (
    data.stageVideo?.expected &&
    (data.stageVideo.hidden ||
      data.stageVideo.paused ||
      data.stageVideo.readyState < 2 ||
      data.stageVideo.error !== null)
  ) {
    findings.push({
      sev: "major",
      view,
      msg: `舞台动画没有播放：hidden ${data.stageVideo.hidden} / paused ${data.stageVideo.paused} / readyState ${data.stageVideo.readyState} / error ${data.stageVideo.error} / ${data.stageVideo.src}`,
    });
  }
  if (data.titlebar?.update && !data.titlebar.update.hidden) {
    if (data.titlebar.update.appRegion !== "no-drag") {
      findings.push({
        sev: "blocker",
        view,
        msg: `标题栏更新按钮未脱离拖拽区（app-region=${data.titlebar.update.appRegion || "空"}），点击会被窗口拖拽拦截`,
      });
    }
    if (data.titlebar.update.right > data.titlebar.controls.left) {
      findings.push({
        sev: "major",
        view,
        msg: `标题栏更新按钮与窗口控制区重叠：right ${data.titlebar.update.right} > controls.left ${data.titlebar.controls.left}`,
      });
    }
  }
  for (const t of data.tinyText ?? []) {
    findings.push({ sev: "minor", view, msg: `字号 ${t.fontSize}px < 11px：${t.el}` });
  }
  for (const t of data.smallTargets ?? []) {
    // 桌面指针的下限取 24px；24–31 在桌面上够用，只记细节。
    // （32px 是触屏口径，拿它要求桌面面板会让报告失去可信度。）
    const min = Math.min(t.w, t.h);
    findings.push({
      sev: min < 24 ? "major" : "minor",
      view,
      msg: `点击目标 ${t.w}×${t.h}px${min < 24 ? "（< 24，偏小）" : "（桌面够用）"}：${t.el}`,
    });
  }
  for (const t of data.lowContrast ?? []) {
    findings.push({
      sev: t.ratio < 3 ? "major" : "minor",
      view,
      msg: `对比度 ${t.ratio}:1（${t.fontSize}px/${t.weight}）：${t.el}`,
    });
  }
  for (const t of data.clipped ?? []) {
    findings.push({ sev: "minor", view, msg: `文本被截断（需要 ${t.need}px，只有 ${t.has}px）：${t.el}` });
  }
  for (const t of data.outOfView ?? []) {
    findings.push({ sev: "major", view, msg: `元素超出窗口：${t.el} → right ${t.right} / bottom ${t.bottom}` });
  }
  for (const surface of data.nestedSurfaces ?? []) {
    findings.push({
      sev: "major",
      view,
      msg: `出现嵌套容器：${surface.el} 位于 ${surface.parent} 内`,
    });
  }
  for (const el of data.genericCards ?? []) {
    findings.push({
      sev: "major",
      view,
      msg: `通用 card 重新出现：${el}；页面分区应使用 section-block，只有对象选择才使用专属卡片类`,
    });
  }
}

// 操作回执：它浮在内容之上，出错时用户唯一的解释来源
if (toast?.error) {
  findings.push({ sev: "blocker", view: "toast", msg: toast.error });
} else if (toast) {
  const { shown, after, shiftsLayout } = toast;
  if (shown.hidden || shown.on !== "1") {
    findings.push({ sev: "blocker", view: "toast", msg: "触发后没有显示" });
  }
  if (shown.w < 120 || shown.h < 20) {
    findings.push({ sev: "major", view: "toast", msg: `回执尺寸异常 ${shown.w}×${shown.h}` });
  }
  if (shown.right > 1000 + 1 || shown.bottom > 640 + 1 || shown.w > 1000) {
    findings.push({ sev: "major", view: "toast", msg: `回执超出窗口：right ${shown.right} / bottom ${shown.bottom}` });
  }
  if (shiftsLayout) {
    findings.push({ sev: "major", view: "toast", msg: "回执出现时把页面撑出了滚动条（它应该浮在上面，不参与布局）" });
  }
  if (!after.hidden) {
    findings.push({ sev: "major", view: "toast", msg: "4.2 秒后仍然可见，自动消失失效" });
  }
}

const head = `\n[ui-audit] ${report.length} 个视图：${report.map((r) => r.view).join(" / ")}`;
console.log(head);
console.log(`  视口 ${report[0]?.data?.viewport?.w}×${report[0]?.data?.viewport?.h}`);

if (findings.length === 0) {
  console.log("  没有发现可测量的问题");
} else {
  for (const sev of ["blocker", "major", "minor"]) {
    const list = findings.filter((f) => f.sev === sev);
    if (list.length === 0) continue;
    console.log(`\n  ── ${SEV[sev]}（${list.length}）`);
    for (const f of list) console.log(`   [${f.view}] ${f.msg}`);
  }
}

console.log(`\n  截图与原始数据：${out}`);
