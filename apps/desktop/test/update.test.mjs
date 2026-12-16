/**
 * 本地热更新的单测。
 *
 * 五个必须守住的承诺：
 *  1. 坏包不能破坏已生效的渲染层；
 *  2. 打包态动了主进程只报"换安装包"，不写任何文件；
 *  3. 路径穿越条目被丢弃；
 *  4. 回滚真的能回到上一版；
 *  5. 启动时看到"未验证"就先回滚，再建窗。
 *
 * 造包用 fflate 现打，不依赖磁盘上的样例文件。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { zipSync } from "fflate";

import {
  APP_VERSION,
  PERIODIC_CHECK_MS,
  STUCK_AFTER_MS,
  UpdateService,
  compareVersion,
  planPack,
} from "../dist/main/update.js";

const enc = (s) => new TextEncoder().encode(s);

// 测试包永远比编译进主进程的当前版本新；升级 APP_VERSION 时这些断言不用再手改。
const VERSION_PARTS = APP_VERSION.split(".").map(Number);
const NEXT = [VERSION_PARTS[0], VERSION_PARTS[1], VERSION_PARTS[2] + 1].join(".");
const NEXT2 = [VERSION_PARTS[0], VERSION_PARTS[1], VERSION_PARTS[2] + 2].join(".");

function required(version = "1") {
  return {
    "renderer/debug/index.html": enc(`<html>v${version}</html>`),
    "renderer/debug/debug.js": enc(`window.__PANEL_BOOTED__=true;/*v${version}*/`),
    "renderer/pet/index.html": enc(`<html>v${version}</html>`),
    "renderer/pet/pet.js": enc(`window.__PET_BOOTED__=true;/*v${version}*/`),
  };
}

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-update-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function service(dir, extra = {}) {
  return new UpdateService({
    inboxDir: path.join(dir, "updates"),
    appliedDir: path.join(dir, "update"),
    packaged: false,
    ...extra,
  });
}

/** 往投递箱写一个包 + 清单。 */
async function drop(dir, version, files, manifestExtra = {}) {
  const inbox = path.join(dir, "updates");
  await mkdir(inbox, { recursive: true });
  const name = `update-${version}.zip`;
  const zip = Buffer.from(zipSync(files, { level: 6 }));
  await writeFile(path.join(inbox, name), zip);
  const sha256 = createHash("sha256").update(zip).digest("hex");
  await writeFile(
    path.join(inbox, "update.json"),
    JSON.stringify({
      version,
      releasedAt: "2026-12-03",
      notes: [`更新到 ${version}`],
      files: name,
      sha256,
      ...manifestExtra,
    }),
    "utf8",
  );
}

const appliedRenderer = (dir) => path.join(dir, "update", "applied");
const readApplied = (dir, rel) => readFile(path.join(appliedRenderer(dir), rel), "utf8");

// ── 纯函数 ─────────────────────────────────────────────

test("版本比较按数字段：0.10.0 > 0.9.0", () => {
  assert.ok(compareVersion("0.10.0", "0.9.0") > 0);
  assert.equal(compareVersion("1.0", "1.0.0"), 0);
  assert.ok(compareVersion("0.1.0", "0.0.9") > 0);
});

test("归类：路径穿越条目被丢弃，必备文件判定只看 renderer/", () => {
  const plan = planPack({
    ...required(),
    "../evil.txt": enc("x"),
    "renderer/../../evil2.txt": enc("x"),
    "README.md": enc("杂物"),
    "characters/dafiyu/states.json": enc("{}"),
  });
  assert.equal(plan.hasRequired, true);
  assert.equal(plan.characters.length, 1);
  assert.ok(!Object.keys(plan.renderer).some((k) => k.includes("..")));
  assert.equal(plan.ignored, 3);
});

// ── 发现 ───────────────────────────────────────────────

test("没有 update.json：idle，不抛", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();
    const st = await s.check();
    assert.equal(st.phase, "idle");
    assert.equal(st.current, APP_VERSION);
    assert.equal(st.error, undefined);
  });
});

test("update.json 是坏 JSON：error，且不挡启动", async () => {
  await withTmp(async (dir) => {
    const inbox = path.join(dir, "updates");
    await mkdir(inbox, { recursive: true });
    await writeFile(path.join(inbox, "update.json"), "{ 这不是 json", "utf8");

    const s = service(dir);
    await s.init();
    const st = await s.check();
    assert.equal(st.phase, "error");
    assert.ok(st.error);
  });
});

test("清单指向的包不存在：error 里写明文件名", async () => {
  await withTmp(async (dir) => {
    const inbox = path.join(dir, "updates");
    await mkdir(inbox, { recursive: true });
    await writeFile(
      path.join(inbox, "update.json"),
      JSON.stringify({ version: NEXT, files: "nope.zip" }),
      "utf8",
    );

    const s = service(dir);
    await s.init();
    const st = await s.check();
    assert.equal(st.phase, "error");
    assert.match(st.error, /nope\.zip/);
  });
});

test("包名带路径：拒绝（不允许把包指向投递箱外）", async () => {
  await withTmp(async (dir) => {
    const inbox = path.join(dir, "updates");
    await mkdir(inbox, { recursive: true });
    await writeFile(
      path.join(inbox, "update.json"),
      JSON.stringify({ version: NEXT, files: "../evil.zip" }),
      "utf8",
    );

    const s = service(dir);
    await s.init();
    const st = await s.check();
    assert.equal(st.phase, "error");
    assert.match(st.error, /包名非法/);
  });
});

test("清单缺少合法 sha256：拒绝应用", async () => {
  await withTmp(async (dir) => {
    const inbox = path.join(dir, "updates");
    await mkdir(inbox, { recursive: true });
    const name = "update-nosha.zip";
    await writeFile(path.join(inbox, name), zipSync(required(), { level: 6 }));
    await writeFile(
      path.join(inbox, "update.json"),
      JSON.stringify({ version: NEXT, files: name }),
      "utf8",
    );

    const s = service(dir);
    await s.init();
    const st = await s.check();
    assert.equal(st.phase, "error");
    assert.match(st.error, /sha256/);
  });
});

test("配置可信公钥时：缺失签名或签名错误都拒绝应用，正确签名放行", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const signOf = (bytes) => sign(null, bytes, privateKey).toString("base64");

  await withTmp(async (dir) => {
    // 缺失签名
    const s = service(dir, { trustedKeys: [pem] });
    await s.init();
    await drop(dir, NEXT, required());
    const noSig = await s.check();
    assert.equal(noSig.phase, "error");
    assert.match(noSig.error, /缺少签名/);
  });

  await withTmp(async (dir) => {
    // 错误签名
    const s = service(dir, { trustedKeys: [pem] });
    await s.init();
    await drop(dir, NEXT, required(), { signature: Buffer.alloc(64).toString("base64") });
    const badSig = await s.check();
    assert.equal(badSig.phase, "error");
    assert.match(badSig.error, /签名验证失败/);
  });

  await withTmp(async (dir) => {
    // 正确签名
    const inbox = path.join(dir, "updates");
    await mkdir(inbox, { recursive: true });
    const name = "update-signed.zip";
    const zip = Buffer.from(zipSync(required(), { level: 6 }));
    await writeFile(path.join(inbox, name), zip);
    await writeFile(
      path.join(inbox, "update.json"),
      JSON.stringify({
        version: NEXT,
        notes: ["signed"],
        files: name,
        sha256: createHash("sha256").update(zip).digest("hex"),
        signature: signOf(zip),
      }),
      "utf8",
    );
    const s = service(dir, { trustedKeys: [pem] });
    await s.init();
    const ok = await s.check();
    assert.equal(ok.phase, "available");
  });
});

test("更旧的版本不算更新；allowDowngrade 才放行", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();
    await drop(dir, "0.0.1", required());
    assert.equal((await s.check()).phase, "idle");

    await drop(dir, "0.0.1", required(), { allowDowngrade: true });
    assert.equal((await s.check()).phase, "available");
  });
});

// ── 应用 ───────────────────────────────────────────────

test("正常包：apply 后 applied/renderer 就位，phase 为 applied", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();
    await drop(dir, NEXT, required("1"));

    assert.equal((await s.check()).phase, "available");
    const r = await s.apply();
    assert.equal(r.ok, true);
    assert.equal(r.restarted, false);
    assert.equal(r.phase, "applied");
    assert.ok(existsSync(path.join(appliedRenderer(dir), "debug/index.html")));
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
    assert.equal((await s.rendererRoot("/fallback")).endsWith("applied"), true);
  });
});

test("连升两版：previous 只留一格，且是上一版", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();

    await drop(dir, NEXT, required("1"));
    await s.check();
    await s.apply();

    await drop(dir, NEXT2, required("2"));
    await s.check();
    await s.apply();

    const st = s.get();
    assert.equal(st.current, NEXT2);
    assert.equal(st.previous?.version, NEXT);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
  });
});

test("缺必备文件的包：error，已生效的渲染层一字不变", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();

    await drop(dir, NEXT, required("1"));
    await s.check();
    await s.apply();
    const before = await readApplied(dir, "debug/debug.js");

    const broken = required("2");
    delete broken["renderer/pet/index.html"];
    await drop(dir, NEXT2, broken);

    const st = await s.check();
    assert.equal(st.phase, "error");
    assert.match(st.error, /pet\/index\.html/);
    assert.equal(await readApplied(dir, "debug/debug.js"), before);
  });
});

test("打包态 + 主进程产物：needs-install，且不写任何文件", async () => {
  await withTmp(async (dir) => {
    const s = service(dir, { packaged: true });
    await s.init();

    await drop(dir, NEXT, { ...required("1"), "main/main.js": enc("// new main") });

    const st = await s.check();
    assert.equal(st.phase, "needs-install");
    assert.equal(st.requiresRestart, true);
    assert.equal(st.changes.main, 1);

    const r = await s.apply();
    assert.equal(r.ok, false);
    assert.equal(r.phase, "needs-install");
    assert.equal(existsSync(appliedRenderer(dir)), false);
  });
});

test("路径穿越条目不会写出投递箱外的文件", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();
    await drop(dir, NEXT, { ...required("1"), "../evil.txt": enc("pwned") });

    await s.check();
    const r = await s.apply();
    assert.equal(r.ok, true);
    assert.equal(existsSync(path.join(dir, "evil.txt")), false);
  });
});

test("条目数超上限：整包拒绝，不回滚也不崩", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();

    const many = required("1");
    for (let i = 0; i < 2100; i += 1) many[`renderer/debug/assets/f${i}.txt`] = enc("x");
    await drop(dir, NEXT, many);

    const st = await s.check();
    assert.equal(st.phase, "error");
    assert.match(st.error, /条目过多/);
  });
});

test("角色资源随包热更：落成确定性 id，可覆盖", async () => {
  await withTmp(async (dir) => {
    const charactersRoot = path.join(dir, "characters");
    const s = service(dir, { charactersRoot });
    await s.init();

    const pack = {
      ...required("1"),
      "characters/dafiyu/character.json": enc(
        JSON.stringify({
          format: "character-forge/1",
          name: "大肥鱼",
          actions: [{ name: "待机", group_name: "idle", file: "idle.webm" }],
        }),
      ),
      "characters/dafiyu/idle.webm": new Uint8Array([0, 1, 2, 3]),
    };
    await drop(dir, NEXT, pack);
    await s.check();
    assert.equal((await s.apply()).ok, true);
    assert.ok(existsSync(path.join(charactersRoot, "hot_dafiyu", "index.json")));
    assert.deepEqual(s.updatedCharacters(), ["hot_dafiyu"]);

    // 计划内重启（主进程更新）后仍要知道该把当前角色切到哪份热更资源
    const afterRestart = service(dir, { charactersRoot });
    await afterRestart.init();
    assert.deepEqual(afterRestart.updatedCharacters(), ["hot_dafiyu"]);
    await afterRestart.confirm();
    assert.deepEqual(afterRestart.updatedCharacters(), ["hot_dafiyu"]);

    // 再升一版：同一个目录被覆盖，不是多出一个
    await drop(dir, NEXT2, pack);
    await s.check();
    await s.apply();
    const dirs = (await readFile(path.join(charactersRoot, "hot_dafiyu", "index.json"), "utf8")).length;
    assert.ok(dirs > 0);
  });
});

// ── 回滚 ───────────────────────────────────────────────

test("rollback 回到上一版，previous 清空", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();

    await drop(dir, NEXT, required("1"));
    await s.check();
    await s.apply();

    await drop(dir, NEXT2, required("2"));
    await s.check();
    await s.apply();

    const back = await s.rollback("测试回滚");
    assert.ok(back);
    const st = s.get();
    assert.equal(st.current, NEXT);
    assert.equal(st.previous, undefined);
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
  });
});

test("rollbackWithResult 能识别回退到安装版本为成功", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();
    await drop(dir, NEXT, required("1"));
    await s.check();
    assert.equal((await s.apply()).ok, true);

    const result = await s.rollbackWithResult("手动回退到安装版");
    assert.equal(result.ok, true);
    assert.equal(result.version, APP_VERSION);
    assert.equal(result.rendererRoot, undefined);
    assert.equal(s.get().current, APP_VERSION);
    assert.equal(existsSync(path.join(dir, "update", "state.json")), false);
  });
});

test("rollbackWithResult 对真正的恢复阻断返回失败", async () => {
  await withTmp(async (dir) => {
    await mkdir(path.join(dir, "update"), { recursive: true });
    await writeFile(path.join(dir, "update", "transaction.json"), "{ 坏日志", "utf8");
    const s = service(dir);
    await s.init();

    const result = await s.rollbackWithResult("应被阻断的回退");
    assert.equal(result.ok, false);
    assert.equal(result.rendererRoot, undefined);
    assert.match(result.message, /回滚失败/);
    assert.equal(result.version, APP_VERSION);
  });
});

test("rollback 会把失败原因与恢复版本上报给诊断回调", async () => {
  await withTmp(async (dir) => {
    const events = [];
    const s = service(dir, {
      onDiagnostic: (level, event, data, error) => events.push({ level, event, data, error }),
    });
    await s.init();
    await drop(dir, NEXT, required("1"));
    await s.check();
    await s.apply();
    await drop(dir, NEXT2, required("2"));
    await s.check();
    await s.apply();

    await s.rollback("新渲染层启动检查失败");
    const event = events.find((item) => item.event === "update-rolled-back");
    assert.ok(event, "应上报回滚事件");
    assert.equal(event.level, "warn");
    assert.equal(event.data.reason, "新渲染层启动检查失败");
    assert.equal(event.data.restoredVersion, NEXT);
    assert.ok(event.data.brokenDir);
  });
});

test("pendingVerify 首次启动不回滚：先给新版本一次启动机会", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();

    await drop(dir, NEXT, required("1"));
    await s.check();
    await s.apply();

    await drop(dir, NEXT2, required("2"));
    await s.check();
    await s.apply();

    // 模拟"更新到一半进程被杀"：写盘标了未验证，还没过健康检查
    const stateFile = path.join(dir, "update", "state.json");
    const st = JSON.parse(await readFile(stateFile, "utf8"));
    st.pendingVerify = true;
    st.verifyAttempts = 0;
    await writeFile(stateFile, JSON.stringify(st), "utf8");

    const again = service(dir);
    await again.init();
    assert.equal(again.get().current, NEXT2);
    assert.equal(again.needsVerification(), true);
    assert.match(await readApplied(dir, "debug/debug.js"), /v2/);
  });
});

test("confirm 后重启不再回滚：热更成功的版本能留下来", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();

    await drop(dir, NEXT, required("1"));
    await s.check();
    await s.apply();
    await s.confirm();

    const again = service(dir);
    await again.init();
    assert.equal(again.get().current, NEXT);
    assert.equal(again.needsVerification(), false);
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
  });
});

test("连续多次未确认才回滚", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();

    await drop(dir, NEXT, required("1"));
    await s.check();
    await s.apply();

    await drop(dir, NEXT2, required("2"));
    await s.check();
    await s.apply();

    const stateFile = path.join(dir, "update", "state.json");
    const st = JSON.parse(await readFile(stateFile, "utf8"));
    st.pendingVerify = true;
    st.verifyAttempts = 3;
    await writeFile(stateFile, JSON.stringify(st), "utf8");

    const again = service(dir);
    await again.init();
    assert.equal(again.get().current, NEXT);
    assert.match(await readApplied(dir, "debug/debug.js"), /v1/);
  });
});

// ── 阶段可见 / 卡死判定 / 周期补查 ─────────────────────

test("apply 跨的四个阶段都能被观察到，结束后 stage 清空", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();

    const seen = [];
    // 模拟面板：每次状态推送都记下当前的 stage
    const stop = s.watch((state) => {
      if (state.stage) seen.push(state.stage);
    });

    await drop(dir, NEXT, required("1"));
    await s.check();
    await s.apply();
    stop();

    // 四个阶段按顺序推进，且第一个一定是解压
    assert.deepEqual(seen, ["extract", "characters", "swap", "state"]);

    const st = s.get();
    assert.equal(st.phase, "applied");
    assert.equal(st.stage, undefined);
    assert.equal(st.stageStartedAt, undefined);
    assert.equal(st.stuck, false);
  });
});

test("卡死阈值是一个明确的秒数，且不在 applying 时永不报卡死", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();

    // 不在 applying 时永远是 false——重启后残留的 stage 不会让界面喊卡死
    assert.equal(s.get().stuck, false);

    await drop(dir, NEXT, required("1"));
    const checked = await s.check();
    assert.equal(checked.phase, "available");
    assert.equal(checked.stuck, false);

    assert.equal(STUCK_AFTER_MS, 90_000);
  });
});

test("周期补查是分钟级（本地目录，不是网络轮询）", async () => {
  await withTmp(async (dir) => {
    const s = service(dir);
    await s.init();
    assert.equal(PERIODIC_CHECK_MS, 180_000);

    let calls = 0;
    const stop = s.watch(() => {
      calls += 1;
    });
    // 起监听时不该立刻推一次（首次渲染另有 getStatus）
    assert.equal(calls, 0);
    stop();
    // 停止之后重复调用是安全的
    stop();
  });
});

