import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

// safeStorage 只在 Electron 里存在；这里用一个明确可检测的可逆实现替身。
let encryptionAvailable = true;
const PREFIX = Buffer.from("CRED-MOCK:");
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "electron") {
    return {
      safeStorage: {
        isEncryptionAvailable: () => encryptionAvailable,
        encryptString: (value) => {
          const bytes = Buffer.from(value, "utf8");
          for (let i = 0; i < bytes.length; i += 1) bytes[i] ^= 0x33;
          return Buffer.concat([PREFIX, bytes]);
        },
        decryptString: (buffer) => {
          if (!buffer.subarray(0, PREFIX.length).equals(PREFIX)) throw new Error("密文损坏");
          const bytes = Buffer.from(buffer.subarray(PREFIX.length));
          for (let i = 0; i < bytes.length; i += 1) bytes[i] ^= 0x33;
          return bytes.toString("utf8");
        },
      },
    };
  }
  return originalLoad.call(this, request, ...args);
};

const require = createRequire(import.meta.url);
const { ModelCredentialStore } = require("../dist/main/model-credential-store.js");

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "pet-cred-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("凭据：加密落盘、读回原文、文件里没有明文", async () => {
  await withTmp(async (dir) => {
    encryptionAvailable = true;
    const file = path.join(dir, "model-credential.bin");
    const store = new ModelCredentialStore(file);

    assert.deepEqual(await store.read(), {}, "没设置过时是空结果");
    await store.set("sk-very-secret");
    assert.deepEqual(await store.read(), { value: "sk-very-secret" });

    const raw = await readFile(file);
    assert.equal(raw.includes(Buffer.from("sk-very-secret")), false, "磁盘上不能出现明文");
  });
});

test("凭据：解密失败保留损坏文件，并允许用户重新填写", async () => {
  await withTmp(async (dir) => {
    encryptionAvailable = true;
    const file = path.join(dir, "model-credential.bin");
    await writeFile(file, "not-encrypted-by-us");
    const store = new ModelCredentialStore(file);

    const result = await store.read();
    assert.equal(result.corrupt, true);
    assert.equal(typeof result.error, "string");
    assert.equal(typeof result.evidencePath, "string");

    // 损坏文件必须先留证据再允许覆盖；覆盖后旧证据仍在。
    const setResult = await store.set("sk-new");
    assert.equal(setResult.evidencePath, result.evidencePath);
    assert.equal(await readFile(result.evidencePath, "utf8"), "not-encrypted-by-us");
    assert.deepEqual(await store.read(), { value: "sk-new" });
  });
});

test("凭据：系统安全存储不可用时不假装成功", async () => {
  await withTmp(async (dir) => {
    encryptionAvailable = false;
    const file = path.join(dir, "model-credential.bin");
    const store = new ModelCredentialStore(file);

    await assert.rejects(() => store.set("sk-x"), /安全存储不可用/);
    assert.equal(await readFile(file, "utf8").catch(() => undefined), undefined, "失败不能留下空文件");
  });
});

test("凭据：清除会删掉文件", async () => {
  await withTmp(async (dir) => {
    encryptionAvailable = true;
    const file = path.join(dir, "model-credential.bin");
    const store = new ModelCredentialStore(file);
    await store.set("sk-x");
    await store.clear();
    assert.deepEqual(await store.read(), {});
  });
});
