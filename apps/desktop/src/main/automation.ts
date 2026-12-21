/**
 * 自动化入口：冒烟截图、UI 审计、更新冒烟。
 *
 * 只在环境变量（PET_SMOKE_OUT / PET_UI_AUDIT / PET_UPDATE_SMOKE）显式开启时运行，
 * 正常启动不会走到这里。拆出 main.ts 是为了不让这些仅供 CI 的流程占据主入口。
 */

import { app } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";

import { capturePngWithTimeout } from "./boot-wait";
import type { DevPanel } from "./dev-panel";
import { UNIFIED_STATES, type UnifiedState } from "@desktop-pet/core";
import type { UpdateService } from "./update";
import type { StateHost } from "./state-host";
import type { PetWindow } from "./pet-window";
import type { ApplyResult, PanelView } from "../shared/ipc";

export interface SmokeDeps {
  appRoot: string;
  host: StateHost;
  pet: PetWindow;
  panel: DevPanel | undefined;
}

export async function runSmoke(deps: SmokeDeps): Promise<void> {
  const outDir = process.env.PET_SMOKE_OUT as string;
  const { mkdir, writeFile } = await import("node:fs/promises");

  await mkdir(outDir, { recursive: true });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const results: { state: string; group?: string; action?: string; bytes: number }[] = [];

  for (const state of UNIFIED_STATES) {
    deps.host.apply(state as UnifiedState, "smoke");
    await wait(900); // 让状态机驻留 + 首帧解码完成

    const status = deps.host.status();
    const png = await capturePngWithTimeout(deps.pet.win);
    if (png) await writeFile(`${outDir}/${state}.png`, png);
    results.push({
      state,
      group: status.group,
      action: status.actionFile ?? undefined,
      bytes: png?.byteLength ?? 0,
    });
  }

  await writeFile(`${outDir}/report.json`, JSON.stringify(results, null, 2), "utf8");
  console.log("[smoke] " + JSON.stringify(results));
  deps.panel?.pushStatus();

  await wait(300);
  app.exit(0);
}

export async function runUiAudit(opts: {
  appRoot: string;
  outDir: string;
  panel: DevPanel | undefined;
}): Promise<void> {
  const { mkdir, readFile, writeFile } = await import("node:fs/promises");
  await mkdir(opts.outDir, { recursive: true });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const panel = opts.panel;
  if (!panel) {
    await writeFile(
      path.join(opts.outDir, "report.json"),
      JSON.stringify({ error: "面板未就绪" }, null, 2),
      "utf8",
    );
    app.exit(1);
    return;
  }

  // 审计探针不在安装包里（scripts/ 不进 asar）：打包态跑到这里说明是误用，
  // 直接说清楚并退出，不要留下一个"进程活着但什么都不做"的悬挂窗口。
  if (app.isPackaged || !existsSync(path.join(opts.appRoot, "scripts", "ui-probe.js"))) {
    await writeFile(
      path.join(opts.outDir, "report.json"),
      JSON.stringify({ error: "UI 审计只能在开发态运行（需要 scripts/ui-probe.js）" }, null, 2),
      "utf8",
    );
    console.error("[ui-audit] 打包态不支持 UI 审计，请用 npm run audit:ui");
    app.exit(2);
    return;
  }

  const probe = await readFile(path.join(opts.appRoot, "scripts", "ui-probe.js"), "utf8");
  const views: PanelView[] = [
    "panel",
    "chat",
    "library",
    "tree",
    "plugins",
    "scenes",
    "capabilities",
    "feed",
    "settings",
  ];
  const report: Record<string, unknown>[] = [];
  const waitForActiveView = async (expected: PanelView, timeoutMs = 2000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const active = await panel.evaluate(`document.body.dataset.view === ${JSON.stringify(expected)}`);
      if (active) return true;
      await wait(50);
    }
    return false;
  };
  const switchAuditView = async (view: PanelView): Promise<void> => {
    await panel.setView(view);
    if (await waitForActiveView(view)) return;
    await panel.setView(view);
    if (await waitForActiveView(view)) return;
    const actual = await panel.evaluate(`document.body.dataset.view || ""`);
    throw new Error(`切页失败：期望 ${view}，当前 ${String(actual)}`);
  };

  panel.isolatePointerForAudit();
  panel.open("panel");
  await wait(1000);

  // 开机导入留下的回执（双击坏包要靠它解释），在视图切换之前取样
  const toastAtStart = await panel.evaluate(`(() => {
    const el = document.getElementById("toast");
    if (!el) return null;
    return { hidden: el.hidden, kind: el.dataset.kind || "", text: el.textContent || "" };
  })()`);

  for (const view of views) {
    await switchAuditView(view);
    await wait(650);
    // 状态树默认是收起的：展开第一条分支，让详情区也进入测量。
    if (view === "tree") {
      await panel.evaluate(`document.querySelector(".tree-branch-row")?.click(), true`);
      await wait(200);
    }
    // 投喂页准备两条真实记录（文字 + 图片），让列表、缩略图与分类区进入测量。
    if (view === "feed") {
      try {
        await panel.evaluate(`(async () => {
          const bridge = window.debug;
          const { roleStamp } = await bridge.getStatus();
          if (!roleStamp) throw new Error("没有可用于审计的数字人");
          const add = async (input) => {
            const result = await bridge.addFeed(input, roleStamp.roleId, roleStamp);
            if (!result.ok) throw new Error(result.message);
          };
          await add({ kind: "text", text: "审查用投喂：周末去河边走走，把没看完的书读完。" });
          await add({
            kind: "image",
            name: "审查截图.png",
            mime: "image/png",
            dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
          });
        })()`);
        await wait(500);
      } catch (error) {
        console.warn("[ui-audit] 投喂样例数据准备失败", error);
      }
    }
    const data = await panel.evaluate(`(() => {
${probe}
})()`);
    const png = await panel.capturePng();
    if (png) await writeFile(path.join(opts.outDir, `${view}.png`), png);
    report.push({ view, data });
  }

  // 能力页其余分区各自量一遍：能力清单、MCP。
  await switchAuditView("capabilities");
  await wait(250);
  for (const [label, name] of [
    ["能力清单", "capability"],
    ["MCP", "mcp"],
  ] as const) {
    const settled = await panel.evaluate(`(async () => {
      const tabs = document.querySelector(".view-capabilities .capability-tabs");
      const target = [...(tabs?.querySelectorAll(".segmented-option") ?? [])]
        .find(el => el.textContent.trim() === ${JSON.stringify(label)});
      if (!target) return false;
      target.click();
      for (const el of tabs.querySelectorAll(".segmented-option, .segmented-thumb")) getComputedStyle(el).color;
      let timer;
      try {
        return await Promise.race([
          Promise.allSettled(tabs.getAnimations({ subtree: true }).map(animation => animation.finished)).then(() => true),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), 1200); }),
        ]);
      } finally { clearTimeout(timer); }
    })()`);
    if (!settled) throw new Error(`能力分区「${label}」的切换尚未完成`);
    const data = await panel.evaluate(`(() => {
${probe}
})()`);
    const png = await panel.capturePng();
    if (png) await writeFile(path.join(opts.outDir, `capabilities-${name}.png`), png);
    report.push({ view: `capabilities/${name}`, activeView: "capabilities", data });
  }

  // 角色页的四个侧边栏 Tab 各自量一遍：身份、性格、角色包、数字人有不同布局。
  await switchAuditView("library");
  await wait(250);
  for (const tab of ["packs", "personas", "identity", "digital-humans"]) {
    await panel.evaluate(`document.querySelector('[data-role-tab="${tab}"]')?.click(), true`);
    await wait(250);
    const data = await panel.evaluate(`(() => {
${probe}
})()`);
    const png = await panel.capturePng();
    if (png) await writeFile(path.join(opts.outDir, `library-${tab}.png`), png);
    report.push({ view: `library/${tab}`, activeView: "library", data });
  }

  // 设置分类各自量一遍：模型页有独立输入、状态卡与能力按钮；权限页集中所有开关与系统授权状态。
  await switchAuditView("settings");
  await wait(250);
  for (const tab of ["model", "permissions"]) {
    await panel.evaluate(
      `document.querySelector(${JSON.stringify(`[data-settings-tab="${tab}"]`)})?.click(), true`,
    );
    await wait(250);
    const settings = await panel.evaluate(`(() => {
${probe}
})()`);
    const png = await panel.capturePng();
    if (png) await writeFile(path.join(opts.outDir, `settings-${tab}.png`), png);
    report.push({
      view: `settings/${tab}`,
      activeView: "settings",
      data: settings,
    });
  }

  // 操作回执：出现要可见、要在窗口内、几秒后要自己消失
  const toastCheck = await panel.evaluate(`(async () => {
    const el = document.getElementById("toast");
    if (!el) return { error: "页面里没有 #toast" };
    if (typeof window.__toast !== "function") return { error: "没有 __toast 钩子" };
    window.__toast("这是一条测试回执：导入角色包会在这里回话", "ok");
    await new Promise((r) => setTimeout(r, 320));
    const b = el.getBoundingClientRect();
    const shown = {
      hidden: el.hidden,
      on: el.dataset.on,
      w: Math.round(b.width),
      h: Math.round(b.height),
      right: Math.round(b.right),
      bottom: Math.round(b.bottom),
      text: el.textContent || "",
      font: getComputedStyle(el).fontSize,
    };
    const shiftsLayout = document.documentElement.scrollHeight > innerHeight + 1;
    await new Promise((r) => setTimeout(r, 4200));
    return { shown, shiftsLayout, after: { hidden: el.hidden, on: el.dataset.on } };
  })()`);

  const payload = { views: report, toastAtStart, toast: toastCheck };
  await writeFile(path.join(opts.outDir, "report.json"), JSON.stringify(payload, null, 2), "utf8");
  console.log(`[ui-audit] ${report.length} 个视图 → ${opts.outDir}`);
  await wait(150);
  app.exit(0);
}

export async function runUpdateSmoke(opts: {
  outDir: string;
  updates: UpdateService;
  panel: DevPanel | undefined;
  apply: () => Promise<ApplyResult>;
}): Promise<void> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(opts.outDir, { recursive: true });

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // 审计要弹开面板，截图才能看见界面
  opts.panel?.open("settings");
  await opts.panel?.waitBooted("window.__PANEL_BOOTED__ === true");
  const checked = await opts.updates.check();
  await opts.panel?.setView("settings");
  await opts.panel?.waitBooted(`document.body.dataset.view === 'settings' && document.getElementById('s-update-action')?.dataset.phase === ${JSON.stringify(checked.phase)}`);
  await opts.panel?.evaluate(`document.querySelector('[data-settings-tab="update"]')?.click(), true`);
  // 应用前先看一眼提示点：有更新必须看得见，否则"有更新就提示"无从验证
  const beforeApply = await opts.panel?.evaluate(
    `(() => {
      const a = document.getElementById("s-update-action");
      return {
        action: a ? (a.textContent || "").trim() : "",
        dot: document.getElementById("s-update-dot")?.hidden === false,
      };
    })()`,
  );
  const result = await opts.apply();
  await wait(600);

  const png = await opts.panel?.capturePng();
  if (png) await writeFile(`${opts.outDir}/panel.png`, png);

  // 设置页的"软件更新"行：要确认没有把卡片顶出首页或者错位
  await opts.panel?.setView("settings");
  await opts.panel?.waitBooted(`document.body.dataset.view === 'settings' && !!document.getElementById('s-update-action')`);
  // 设置页有三段 Tab（外观/模型/更新/关于），先切过去再看那一行
  await opts.panel?.evaluate(
    `document.querySelector('[data-settings-tab="update"]')?.click(), true`,
  );
  await wait(250);
  const settingsPng = await opts.panel?.capturePng();
  if (settingsPng) await writeFile(`${opts.outDir}/settings.png`, settingsPng);

  // OCR 不测小字，所以直接量 DOM：那一行的文字有没有被裁切、按钮在不在视野内
  const probe = await opts.panel?.evaluate(
    `(() => {
      const d = document.getElementById("s-update-dir");
      const b = d.getBoundingClientRect();
      const a = document.getElementById("s-update-action");
      const scroller = d.closest(".view-scroll");
      const sr = scroller ? scroller.getBoundingClientRect() : null;
      const doc = document.documentElement;
      const scrollTop = scroller ? scroller.scrollTop : 0;
      return {
        width: Math.round(b.width),
        bottom: Math.round(b.bottom),
        text: d.textContent || "",
        title: d.title || "",
        action: a ? (a.textContent || "").trim() : "",
        dot: !document.getElementById("s-update-dot")?.hidden,
        // 设置页现在是内滚的（.view-scroll），用"内容坐标"判断而不是视口坐标：
        // 内容底部位置 = 视口位置 - 滚动区顶 + 已滚动量 = 内容累计高度里的绝对底部
        contentBottom: Math.round(b.bottom - (sr ? sr.top : 0) + scrollTop),
        contentHeight: scroller ? scroller.scrollHeight : Math.round(doc.scrollHeight),
        scrollable: scroller ? scroller.scrollHeight > scroller.clientHeight + 1 : false,
        overflowX: doc.scrollWidth > window.innerWidth + 1,
        overflowY: doc.scrollHeight > window.innerHeight + 1,
      };
    })()`,
  );

  const report = {
    checked: {
      phase: checked.phase,
      version: checked.version,
      current: checked.current,
      changes: checked.changes,
      error: checked.error,
    },
    apply: result,
    beforeApply,
    final: opts.updates.get(),
    settingsRow: probe,
  };
  await writeFile(`${opts.outDir}/report.json`, JSON.stringify(report, null, 2), "utf8");
  console.log("[smoke:update] " + JSON.stringify(report));

  await wait(200);
  app.exit(0);
}
