import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  DSH_PLUGIN_FILES,
  DSH_PLUGIN_NAME,
  DshPluginService,
  installPluginIntoProfile,
  readLocalPlugin,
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
