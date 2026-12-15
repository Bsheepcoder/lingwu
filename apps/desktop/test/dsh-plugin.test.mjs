import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  DSH_PLUGIN_FILES,
  DSH_PLUGIN_NAME,
  DSH_PLUGIN_TRANSACTION_FILE,
  DshPluginService,
  installPluginIntoProfile,
  readLocalPlugin,
  recoverPluginTransaction,
} from "../dist/main/agents/dsh-plugin.js";

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-dsh-plugin-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function makeProfile(dir) {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "dsh-profile-desktop",
        private: true,
        dependencies: {},
        dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
      },
      null,
      2,
    ) + "\n",
  );
}

function fakeResponse(text, status = 200) {
  const bytes = new TextEncoder().encode(text);
  return {
    ok: status >= 200 && status < 300,
    status,
    url: "",
    headers: { get: () => null },
    arrayBuffer: async () => bytes.buffer,
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

function pluginFiles(version) {
  return {
    "package.json": JSON.stringify({ name: DSH_PLUGIN_NAME, version }),
    "cordis.patch.yml": "- insert: []\n",
    "lib/index.js": `// ${version}\nexport const name = "${DSH_PLUGIN_NAME}";\n`,
  };
}

const shaText = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const shaBytes = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function writeDirFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

/** 按 URL 返回插件仓库的 main 版本与 v<version> 文件。 */
function makeFetch(state) {
  return async (url) => {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean); // owner/repo/ref/file...
    const ref = parts[2];
    const file = parts.slice(3).join("/");
    if (state.fail) return fakeResponse("nope", state.fail);
    if (ref === "main" && file === "package.json") {
      return fakeResponse(JSON.stringify({ name: DSH_PLUGIN_NAME, version: state.latest }));
    }
    if (ref === `v${state.latest}`) {
      if (file === "package.json") {
        return fakeResponse(JSON.stringify({ name: DSH_PLUGIN_NAME, version: state.latest }));
      }
      if (file === "cordis.patch.yml") return fakeResponse("- insert: []\n");
      if (file === "lib/index.js") return fakeResponse(`// ${state.latest}\nexport const name = "${DSH_PLUGIN_NAME}";\n`);
    }
    if (ref.startsWith("v")) {
      const version = ref.slice(1);
      if (file === "package.json") return fakeResponse(JSON.stringify({ name: DSH_PLUGIN_NAME, version }));
      if (file === "cordis.patch.yml") return fakeResponse("- insert: []\n");
      if (file === "lib/index.js") return fakeResponse(`// ${version}\nexport const name = "${DSH_PLUGIN_NAME}";\n`);
    }
    return fakeResponse("not found", 404);
  };
}

test("readLocalPlugin：未安装 / 未初始化 profile / 已安装", async () => {
  await withTmp(async (dir) => {
    const empty = await readLocalPlugin(path.join(dir, "missing"));
    assert.equal(empty.profileReady, false);
    assert.equal(empty.installedVersion, undefined);

    const profileDir = path.join(dir, "desktop");
    await makeProfile(profileDir);
    const ready = await readLocalPlugin(profileDir);
    assert.equal(ready.profileReady, true);
    assert.equal(ready.dependency, false);
    assert.equal(ready.bundled, false);
  });
});

test("installPluginIntoProfile：落文件、写依赖与 bundles、保留其他字段", async () => {
  await withTmp(async (dir) => {
    const profileDir = path.join(dir, "desktop");
    await makeProfile(profileDir);
    const files = {
      "package.json": JSON.stringify({ name: DSH_PLUGIN_NAME, version: "0.1.0" }),
      "cordis.patch.yml": "- insert: []\n",
      "lib/index.js": "export const ok = true;\n",
    };
    const result = await installPluginIntoProfile(profileDir, "0.1.0", files);
    assert.equal(result.previousVersion, undefined);

    const installed = await readLocalPlugin(profileDir);
    assert.equal(installed.installedVersion, "0.1.0");
    assert.equal(installed.dependency, true);
    assert.equal(installed.bundled, true);

    const profile = JSON.parse(await readFile(path.join(profileDir, "package.json"), "utf8"));
    assert.equal(profile.name, "dsh-profile-desktop");
    assert.equal(profile.dependencies[DSH_PLUGIN_NAME], "file:./plugins/lingwu-plugin-dsh");
    assert.deepEqual(profile.dsh.profile.bundles, [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      DSH_PLUGIN_NAME,
    ]);
    const code = await readFile(path.join(profileDir, "node_modules", DSH_PLUGIN_NAME, "lib/index.js"), "utf8");
    assert.equal(code, "export const ok = true;\n");
    const sourceCode = await readFile(path.join(profileDir, "plugins", DSH_PLUGIN_NAME, "lib/index.js"), "utf8");
    assert.equal(sourceCode, "export const ok = true;\n");

    // 缺少必要文件时不写入任何东西
    await assert.rejects(
      installPluginIntoProfile(profileDir, "0.2.0", { "package.json": "{}" }),
      /缺少文件/,
    );
    const after = JSON.parse(await readFile(path.join(profileDir, "package.json"), "utf8"));
    assert.equal(after.dependencies[DSH_PLUGIN_NAME], "file:./plugins/lingwu-plugin-dsh");
  });
});

test("DshPluginService：检查更新、安装、再次检查发现更新、更新到新版", async () => {
  await withTmp(async (dir) => {
    const profileDir = path.join(dir, "profiles", "desktop");
    await makeProfile(profileDir);
    const state = { latest: "0.1.0" };
    const service = new DshPluginService({
      fetchImpl: makeFetch(state),
      profileDir: () => profileDir,
      now: () => 1000,
    });

    let status = await service.status();
    assert.equal(status.profileReady, true);
    assert.equal(status.installed, false);
    assert.equal(status.updateAvailable, false);

    let check = await service.check();
    assert.equal(check.ok, true);
    assert.equal(check.status.latestVersion, "0.1.0");
    assert.match(check.message, /尚未安装/);

    const installed = await service.install();
    assert.equal(installed.ok, true);
    assert.match(installed.message, /已安装 v0\.1\.0/);
    assert.match(installed.message, /重启 DeepSeek Harness/);
    status = installed.status;
    assert.equal(status.installed, true);
    assert.equal(status.installedVersion, "0.1.0");
    assert.equal(status.enabled, true);
    assert.equal(status.updateAvailable, false);
    assert.equal(status.restartRequired, true);
    for (const file of DSH_PLUGIN_FILES) {
      await stat(path.join(profileDir, "node_modules", DSH_PLUGIN_NAME, file));
    }

    // 仓库出了 0.2.0：检查到更新，但不会自动装
    state.latest = "0.2.0";
    check = await service.check();
    assert.equal(check.ok, true);
    assert.equal(check.status.updateAvailable, true);
    assert.equal(check.status.latestVersion, "0.2.0");
    assert.match(check.message, /发现插件新版本 v0\.2\.0/);
    const stillOld = await service.status();
    assert.equal(stillOld.installedVersion, "0.1.0");

    const updated = await service.install();
    assert.equal(updated.ok, true);
    assert.match(updated.message, /已更新 v0\.2\.0/);
    assert.equal(updated.status.installedVersion, "0.2.0");
    assert.equal(updated.status.updateAvailable, false);
    const code = await readFile(path.join(profileDir, "node_modules", DSH_PLUGIN_NAME, "lib/index.js"), "utf8");
    assert.match(code, /\/\/ 0\.2\.0/);
  });
});

test("DshPluginService：网络失败与未初始化 profile 都返回 ok=false 且不抛", async () => {
  await withTmp(async (dir) => {
    const profileDir = path.join(dir, "profiles", "desktop");
    await makeProfile(profileDir);
    const state = { latest: "0.1.0", fail: 502 };
    const service = new DshPluginService({ fetchImpl: makeFetch(state), profileDir: () => profileDir });
    const check = await service.check();
    assert.equal(check.ok, false);
    assert.match(check.message, /检查插件更新失败/);
    assert.ok(check.status.error);

    const install = await service.install();
    assert.equal(install.ok, false);
    assert.match(install.message, /安装插件失败/);

    const missing = new DshPluginService({
      fetchImpl: makeFetch({ latest: "0.1.0" }),
      profileDir: () => path.join(dir, "nope"),
    });
    const result = await missing.install();
    assert.equal(result.ok, false);
    assert.match(result.message, /desktop profile/);
  });
});

test("插件事务恢复：新目录已换入但未提交时回滚到旧版并清理备份", async () => {
  await withTmp(async (dir) => {
    const profileDir = path.join(dir, "desktop");
    await makeProfile(profileDir);
    await installPluginIntoProfile(profileDir, "0.1.0", pluginFiles("0.1.0"));
    const oldProfile = await readFile(path.join(profileDir, "package.json"), "utf8");
    const nodeDir = path.join(profileDir, "node_modules", DSH_PLUGIN_NAME);
    const sourceDir = path.join(profileDir, "plugins", DSH_PLUGIN_NAME);
    const oldNodeManifest = await readFile(path.join(nodeDir, "package.json"));
    const oldSourceManifest = await readFile(path.join(sourceDir, "package.json"));
    const id = "11111111-1111-4111-8111-111111111111";
    const nodeStage = path.join(profileDir, "node_modules", `.${DSH_PLUGIN_NAME}.staging-${id}`);
    const nodePrevious = path.join(profileDir, "node_modules", `.${DSH_PLUGIN_NAME}.previous-${id}`);
    const sourceStage = path.join(profileDir, "plugins", `.${DSH_PLUGIN_NAME}.staging-${id}`);
    const sourcePrevious = path.join(profileDir, "plugins", `.${DSH_PLUGIN_NAME}.previous-${id}`);
    const backup = path.join(profileDir, `.${DSH_PLUGIN_NAME}.profile-${id}.json`);
    await writeDirFiles(nodeStage, pluginFiles("0.2.0"));
    await writeDirFiles(sourceStage, pluginFiles("0.2.0"));
    await rename(nodeDir, nodePrevious);
    await rename(sourceDir, sourcePrevious);
    await rename(nodeStage, nodeDir);
    await rename(sourceStage, sourceDir);
    await writeFile(backup, oldProfile, "utf8");
    await writeFile(
      path.join(profileDir, DSH_PLUGIN_TRANSACTION_FILE),
      JSON.stringify({
        version: 1,
        id,
        startedAt: Date.now(),
        hadDest: true,
        hadSourceDest: true,
        previousVersion: "0.1.0",
        previousSourceVersion: "0.1.0",
        previousDestManifestSha256: shaBytes(oldNodeManifest),
        previousSourceManifestSha256: shaBytes(oldSourceManifest),
        previousProfileSha256: shaText(oldProfile),
        nextProfileSha256: shaText(oldProfile),
        nextPackageSha256: shaText(pluginFiles("0.2.0")["package.json"]),
        nextVersion: "0.2.0",
      }),
      "utf8",
    );

    await recoverPluginTransaction(profileDir);
    const restored = await readLocalPlugin(profileDir);
    assert.equal(restored.installedVersion, "0.1.0");
    assert.equal(await readFile(path.join(profileDir, "package.json"), "utf8"), oldProfile);
    assert.equal(shaBytes(await readFile(path.join(nodeDir, "package.json"))), shaBytes(oldNodeManifest));
    assert.equal(shaBytes(await readFile(path.join(sourceDir, "package.json"))), shaBytes(oldSourceManifest));
    for (const leftover of [
      nodeStage,
      nodePrevious,
      sourceStage,
      sourcePrevious,
      backup,
      path.join(profileDir, DSH_PLUGIN_TRANSACTION_FILE),
    ]) {
      assert.equal(existsSync(leftover), false, `恢复后不应残留 ${leftover}`);
    }
  });
});

test("插件事务恢复：提交标记存在时保留新版并清理旧备份", async () => {
  await withTmp(async (dir) => {
    const profileDir = path.join(dir, "desktop");
    await makeProfile(profileDir);
    await installPluginIntoProfile(profileDir, "0.1.0", pluginFiles("0.1.0"));
    const profileRaw = await readFile(path.join(profileDir, "package.json"), "utf8");
    const nodeDir = path.join(profileDir, "node_modules", DSH_PLUGIN_NAME);
    const sourceDir = path.join(profileDir, "plugins", DSH_PLUGIN_NAME);
    const oldNodeManifest = await readFile(path.join(nodeDir, "package.json"));
    const oldSourceManifest = await readFile(path.join(sourceDir, "package.json"));
    const id = "22222222-2222-4222-8222-222222222222";
    const nodeStage = path.join(profileDir, "node_modules", `.${DSH_PLUGIN_NAME}.staging-${id}`);
    const nodePrevious = path.join(profileDir, "node_modules", `.${DSH_PLUGIN_NAME}.previous-${id}`);
    const sourceStage = path.join(profileDir, "plugins", `.${DSH_PLUGIN_NAME}.staging-${id}`);
    const sourcePrevious = path.join(profileDir, "plugins", `.${DSH_PLUGIN_NAME}.previous-${id}`);
    const backup = path.join(profileDir, `.${DSH_PLUGIN_NAME}.profile-${id}.json`);
    await writeDirFiles(nodeStage, pluginFiles("0.2.0"));
    await writeDirFiles(sourceStage, pluginFiles("0.2.0"));
    await rename(nodeDir, nodePrevious);
    await rename(sourceDir, sourcePrevious);
    await rename(nodeStage, nodeDir);
    await rename(sourceStage, sourceDir);
    await writeFile(backup, profileRaw, "utf8");
    await writeFile(
      path.join(profileDir, DSH_PLUGIN_TRANSACTION_FILE),
      JSON.stringify({
        version: 1,
        id,
        startedAt: Date.now(),
        committed: true,
        hadDest: true,
        hadSourceDest: true,
        previousVersion: "0.1.0",
        previousSourceVersion: "0.1.0",
        previousDestManifestSha256: shaBytes(oldNodeManifest),
        previousSourceManifestSha256: shaBytes(oldSourceManifest),
        previousProfileSha256: shaText(profileRaw),
        nextProfileSha256: shaText(profileRaw),
        nextPackageSha256: shaText(pluginFiles("0.2.0")["package.json"]),
        nextVersion: "0.2.0",
      }),
      "utf8",
    );

    await recoverPluginTransaction(profileDir);
    assert.equal((await readLocalPlugin(profileDir)).installedVersion, "0.2.0");
    for (const leftover of [
      nodeStage,
      nodePrevious,
      sourceStage,
      sourcePrevious,
      backup,
      path.join(profileDir, DSH_PLUGIN_TRANSACTION_FILE),
    ]) {
      assert.equal(existsSync(leftover), false, `提交恢复后不应残留 ${leftover}`);
    }
    const code = await readFile(path.join(nodeDir, "lib/index.js"), "utf8");
    assert.match(code, /\/\/ 0\.2\.0/);
  });
});

test("插件事务日志损坏时 fail-closed，状态暴露错误且不覆盖现场", async () => {
  await withTmp(async (dir) => {
    const profileDir = path.join(dir, "desktop");
    await makeProfile(profileDir);
    const journalPath = path.join(profileDir, DSH_PLUGIN_TRANSACTION_FILE);
    await writeFile(journalPath, "{ broken", "utf8");
    await assert.rejects(recoverPluginTransaction(profileDir), /事务日志损坏/);
    const service = new DshPluginService({
      fetchImpl: makeFetch({ latest: "0.1.0" }),
      profileDir: () => profileDir,
    });
    const status = await service.status();
    assert.match(status.error ?? "", /恢复插件安装事务失败/);
    assert.equal(await readFile(journalPath, "utf8"), "{ broken");
    await assert.rejects(
      installPluginIntoProfile(profileDir, "0.1.0", pluginFiles("0.1.0")),
      /事务日志损坏/,
    );
    assert.equal(await readFile(journalPath, "utf8"), "{ broken");
  });
});
