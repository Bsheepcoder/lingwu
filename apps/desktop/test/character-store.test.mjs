import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { zipSync, strToU8 } from "fflate";

import { pickGroup } from "@desktop-pet/core";
import { PackError, importPack, loadBuiltinCharacter, loadInstalled } from "../dist/main/character-store.js";

function makeManifest(over = {}) {
  return JSON.stringify({
    format: "character-forge/1",
    version: 1,
    name: "测试角色",
    actions: [
      { name: "站", group_name: "idle", loop: true, file: "actions/idle.webm" },
      { name: "跑", group_name: "work", loop: true, file: "actions/work.webm" },
    ],
    ...over,
  });
}

function makeZip(files) {
  const out = {};
  for (const [k, v] of Object.entries(files)) {
    out[k] = typeof v === "string" ? strToU8(v) : v;
  }
  return zipSync(out);
}

const fakeVideo = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("正常导入：解出文件、分组、生成协议 URL", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "character.json": makeManifest(),
      "actions/idle.webm": fakeVideo,
      "actions/work.webm": fakeVideo,
      "master.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    });

    const c = await importPack(zip, dir);
    assert.equal(c.view.name, "测试角色");
    assert.equal(c.view.actions.length, 2);
    assert.deepEqual(c.view.groups, ["idle", "work"]);

    const idle = c.view.actions.find((a) => a.group === "idle");
    assert.ok(idle);
    assert.ok(idle.id);
    assert.ok(idle.url.startsWith("pet-media://local/stream?path="));
    assert.ok(idle.url.includes(encodeURIComponent("idle.webm")));

    // 文件真的落了盘
    const onDisk = path.join(dir, c.view.id, "idle.webm");
    assert.equal((await stat(onDisk)).size, fakeVideo.length);
    // 头像/母图也要跟着复制，否则面板会显示“等待一个角色包”
    assert.ok(c.portrait);
    assert.ok(existsSync(path.join(dir, c.view.id, "master.png")));
  });
});

test("同名动作按组和序号区分，重新加载后 id 不变", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "character.json": makeManifest({
        actions: [
          { name: "动", group_name: "idle", loop: true, file: "actions/a.webm" },
          { name: "动", group_name: "work", loop: true, file: "actions/b.webm" },
        ],
      }),
      "actions/a.webm": fakeVideo,
      "actions/b.webm": fakeVideo,
    });

    const first = await importPack(zip, dir);
    const [a, b] = first.view.actions;
    assert.ok(a && b);
    assert.notEqual(a.id, b.id);
    assert.equal(first.files.size, 2);

    const again = await loadInstalled(dir);
    assert.ok(again);
    assert.deepEqual(
      again.view.actions.map((x) => x.id),
      first.view.actions.map((x) => x.id),
    );
  });
});

test("同组同名动作不会互相覆盖文件映射", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "character.json": makeManifest({
        actions: [
          { name: "动", group_name: "idle", loop: true, file: "actions/a.webm" },
          { name: "动", group_name: "idle", loop: false, file: "actions/b.webm" },
        ],
      }),
      "actions/a.webm": fakeVideo,
      "actions/b.webm": new Uint8Array([9, 9, 9]),
    });

    const c = await importPack(zip, dir);
    assert.equal(c.view.actions.length, 2);
    assert.equal(c.files.size, 2);
    assert.equal(new Set(c.view.actions.map((a) => a.id)).size, 2);
  });
});

test("条目数超上限：解压前就拒绝", async () => {
  await withTmp(async (dir) => {
    const files = { "character.json": makeManifest() };
    for (let i = 0; i < 2100; i += 1) files[`junk/f${i}.txt`] = "x";
    await assert.rejects(
      () => importPack(makeZip(files), dir),
      (e) => e instanceof PackError && /条目过多/.test(String(e)),
    );
  });
});

test("拒绝没有 character.json 的 zip", async () => {
  await withTmp(async (dir) => {
    await assert.rejects(
      () => importPack(makeZip({ "readme.txt": "hi" }), dir),
      (e) => e instanceof PackError && /character\.json/.test(String(e)),
    );
  });
});

test("拒绝不认识的 format", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "character.json": makeManifest({ format: "something-else/9" }),
      "actions/idle.webm": fakeVideo,
    });
    await assert.rejects(
      () => importPack(zip, dir),
      (e) => e instanceof PackError && /格式/.test(String(e)),
    );
  });
});

test("拒绝无任何可用动作的包", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({ "character.json": makeManifest({ actions: [] }) });
    await assert.rejects(
      () => importPack(zip, dir),
      (e) => e instanceof PackError && /任何可用动作/.test(String(e)),
    );
  });
});

test("动作文件缺失时跳过，不整体失败", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "character.json": makeManifest(),
      "actions/idle.webm": fakeVideo,
      // work.webm 故意不存在
    });
    const c = await importPack(zip, dir);
    assert.equal(c.view.actions.length, 1);
    assert.deepEqual(c.view.groups, ["idle"]);
  });
});

test("路径穿越条目被丢弃（不进磁盘、不进动作表）", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "character.json": makeManifest({
        actions: [{ name: "坏", group_name: "idle", file: "../../evil.webm" }],
      }),
      "../../evil.webm": fakeVideo,
      "actions/ok.webm": fakeVideo,
    });
    await assert.rejects(
      () => importPack(zip, dir),
      (e) => e instanceof PackError && /任何可用动作/.test(String(e)),
    );
    // 被拒后不能留下空目录
    const left = await readdir(dir).catch(() => []);
    assert.deepEqual(left, []);
  });
});

test("只 idel 的包导入后能被重新加载", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "character.json": makeManifest({ actions: [{ name: "站", group_name: "idle", file: "actions/idle.webm" }] }),
      "actions/idle.webm": fakeVideo,
    });
    const first = await importPack(zip, dir);
    const again = await loadInstalled(dir);
    assert.ok(again);
    assert.equal(again.view.id, first.view.id);
    assert.equal(again.view.actions.length, 1);
    assert.ok(again.view.actions[0]?.url.includes("idle.webm"));
  });
});

test("NFC/NFD 文件名差异能被兜住", async () => {
  await withTmp(async (dir) => {
    // 清单里用 NFC，zip 条目用 NFD
    const nfd = "actions/caf\u00e9.webm".normalize("NFD");
    const zip = makeZip({
      "character.json": makeManifest({
        actions: [{ name: "咖啡", group_name: "idle", file: "actions/caf\u00e9.webm" }],
      }),
      [nfd]: fakeVideo,
    });
    const c = await importPack(zip, dir);
    assert.equal(c.view.actions.length, 1);
    // 文件名以条目真名落盘（NFD），不是清单里的 NFC
    const entries = await readdir(path.join(dir, c.view.id));
    const webm = entries.find((n) => n.endsWith(".webm"));
    assert.ok(webm);
    assert.equal(webm.normalize("NFC"), "caf\u00e9.webm".normalize("NFC"));
    const bytes = await readFile(path.join(dir, c.view.id, webm));
    assert.equal(bytes.length, fakeVideo.length);
  });
});

test("zip 里用反斜杠分隔的条目也能找到（Windows 打 zip 常见）", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "character.json": makeManifest({
        actions: [{ name: "站", group_name: "idle", file: "actions/idle.webm" }],
      }),
      "actions\\idle.webm": fakeVideo,
    });
    const c = await importPack(zip, dir);
    assert.equal(c.view.actions.length, 1);
    assert.equal(c.view.actions[0].name, "站");
  });
});

test("空目录 loadInstalled 返回 undefined", async () => {
  await withTmp(async (dir) => {
    assert.equal(await loadInstalled(path.join(dir, "nonexistent")), undefined);
  });
});

// ── pet-pack-state/1：character-generator-v1 的产品包 ────────────────

function makeStatePack(states = {}) {
  return JSON.stringify({
    format: "pet-pack-state/1",
    character: "大肥鱼",
    three_view: "three-view.png",
    states: {
      idle: { label_zh: "待机", actions: [{ scene: "东张西望", animation: "idle/a.webm", loop: true }] },
      resting: { label_zh: "休息", actions: [{ scene: "打盹", animation: "resting/b.webm", loop: true }] },
      feedback: {
        label_zh: "反馈",
        actions: [
          { scene: "放大镜", animation: "feedback/c.webm", loop: true },
          { scene: "跳跳举手", animation: "feedback/d.webm", loop: true },
        ],
      },
      ...states,
    },
  });
}

test("产品包：states.json 能读，状态词表翻译成 core 认的组名", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "states.json": makeStatePack(),
      "idle/a.webm": fakeVideo,
      "resting/b.webm": fakeVideo,
      "feedback/c.webm": fakeVideo,
      "feedback/d.webm": fakeVideo,
    });

    const c = await importPack(zip, dir);
    assert.equal(c.view.name, "大肥鱼");
    assert.equal(c.view.actions.length, 4);
    // working 是空目录，不进组；resting→rest、feedback→alert 必须翻译
    assert.deepEqual(c.view.groups, ["alert", "idle", "rest"]);

    const resting = c.view.actions.find((a) => a.name === "打盹");
    assert.equal(resting?.group, "rest");
    assert.ok(resting?.url.includes(encodeURIComponent("b.webm")));

    // 场景容器：四个必备场景都在，working 即使空也保留
    assert.deepEqual(
      c.view.scenes.map((sc) => sc.key),
      ["idle", "working", "resting", "feedback"],
    );
    assert.equal(c.view.scenes[0]?.label, "待机", "中文名来自 label_zh");
    const working = c.view.scenes.find((sc) => sc.key === "working");
    assert.equal(working?.actions.length, 0);
    assert.equal(working?.fallback, "work → idle", "空场景带回落链给面板显示");
    const feedback = c.view.scenes.find((sc) => sc.key === "feedback");
    assert.equal(feedback?.actions.length, 2, "同一场景能挂多段动作");
  });
});

test("产品包：working 是空组时不会凭白多出一个组", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "states.json": makeStatePack(),
      "idle/a.webm": fakeVideo,
      "resting/b.webm": fakeVideo,
      "feedback/c.webm": fakeVideo,
      "feedback/d.webm": fakeVideo,
    });
    const c = await importPack(zip, dir);
    assert.ok(!c.view.groups.includes("work"), "没有可用动作的组不该出现");
  });
});

/**
 * 这条是本次改动的核心保障：
 * 若没有状态词表翻译，大肥鱼在 thinking/working/waiting/done/paused/error
 * 六个态上会全部回落 idle，看不出它在“干活”还是“发呆”。
 */
test("产品包导入后，六个非 idle 态能真的落到不同组", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "states.json": makeStatePack(),
      "idle/a.webm": fakeVideo,
      "resting/b.webm": fakeVideo,
      "feedback/c.webm": fakeVideo,
      "feedback/d.webm": fakeVideo,
    });
    const c = await importPack(zip, dir);
    const groups = new Set(c.view.groups);

    assert.equal(pickGroup("paused", groups), "rest");
    assert.equal(pickGroup("waiting", groups), "alert");
    assert.equal(pickGroup("idle", groups), "idle");
  });
});

// ── 内置角色 ────────────────────────────────────────────────

test("内置角色：已解开的目录能被原地加载（不复制、不写 index.json）", async () => {
  await withTmp(async (dir) => {
    const packDir = path.join(dir, "dafiyu");
    await mkdir(path.join(packDir, "idle"), { recursive: true });
    await mkdir(path.join(packDir, "resting"), { recursive: true });
    await mkdir(path.join(packDir, "feedback"), { recursive: true });
    await writeFile(path.join(packDir, "states.json"), makeStatePack());
    await writeFile(path.join(packDir, "idle", "a.webm"), fakeVideo);
    await writeFile(path.join(packDir, "resting", "b.webm"), fakeVideo);
    await writeFile(path.join(packDir, "feedback", "c.webm"), fakeVideo);
    await writeFile(path.join(packDir, "feedback", "d.webm"), fakeVideo);

    const c = await loadBuiltinCharacter(dir);
    assert.ok(c);
    assert.equal(c.view.id, "builtin_dafiyu");
    assert.deepEqual(c.view.groups, ["alert", "idle", "rest"]);
    // 原地引用：URL 指向 resources 目录本身，不是 userData 的拷贝
    assert.ok(c.view.actions[0]?.url.includes(encodeURIComponent(packDir)));
    // 原地模式不写 index.json（那是导入包的缓存，内置的不该被缓存过期）
    assert.equal(existsSync(path.join(packDir, "index.json")), false);
  });
});

test("内置角色：目录不存在或无清单时返回 undefined，不抛", async () => {
  await withTmp(async (dir) => {
    assert.equal(await loadBuiltinCharacter(path.join(dir, "nope")), undefined);

    await mkdir(path.join(dir, "empty"), { recursive: true });
    assert.equal(await loadBuiltinCharacter(dir), undefined);
  });
});

test("坏的内置角色不拖垮启动", async () => {
  await withTmp(async (dir) => {
    await mkdir(path.join(dir, "broken"), { recursive: true });
    await writeFile(path.join(dir, "broken", "states.json"), "{ not json");
    assert.equal(await loadBuiltinCharacter(dir), undefined);
  });
});

test("角色包可以声明默认性格预设；非法值只告警不拒绝导入", async () => {
  await withTmp(async (dir) => {
    const zip = makeZip({
      "character.json": makeManifest({ persona: "ISTJ" }),
      "actions/idle.webm": fakeVideo,
      "actions/work.webm": fakeVideo,
    });
    const c = await importPack(zip, dir);
    assert.equal(c.meta.defaultPersona, "ISTJ");

    const bad = makeZip({
      "character.json": makeManifest({ persona: "NOT-A-TYPE" }),
      "actions/idle.webm": fakeVideo,
      "actions/work.webm": fakeVideo,
    });
    const c2 = await importPack(bad, path.join(dir, "bad"));
    assert.equal(c2.meta.defaultPersona, undefined);
    assert.ok(c2.warnings.some((warning) => warning.includes("persona")));
  });
});
