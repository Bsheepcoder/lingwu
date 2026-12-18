import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BUILTIN_ACTIONS,
  buildModelPromptContext,
  createPersonaProfile,
} from "@desktop-pet/core";

// 单测在纯 Node 里运行；safeStorage 用一个明确可检测的可逆模拟实现。
let encryptionAvailable = true;
const MOCK_PREFIX = Buffer.from("MODEL-MOCK:");
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "electron") {
    return {
      safeStorage: {
        isEncryptionAvailable: () => encryptionAvailable,
        encryptString: (value) => {
          const bytes = Buffer.from(value, "utf8");
          for (let i = 0; i < bytes.length; i += 1) bytes[i] ^= 0x5a;
          return Buffer.concat([MOCK_PREFIX, bytes]);
        },
        decryptString: (buffer) => {
          if (!buffer.subarray(0, MOCK_PREFIX.length).equals(MOCK_PREFIX)) {
            throw new Error("模拟密文损坏");
          }
          const bytes = Buffer.from(buffer.subarray(MOCK_PREFIX.length));
          for (let i = 0; i < bytes.length; i += 1) bytes[i] ^= 0x5a;
          return bytes.toString("utf8");
        },
      },
    };
  }
  return originalLoad.call(this, request, ...args);
};

const require = createRequire(import.meta.url);
const { ModelService } = require("../dist/main/model-service.js");

const SECRET = "sk-service-super-secret";
const BASE_URL = "https://model.example.test/v1";

function completion(content) {
  return JSON.stringify({
    choices: [{ message: { role: "assistant", content } }],
  });
}

function response(json, { status = 200 } = {}) {
  const text = typeof json === "string" ? json : JSON.stringify(json);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => text,
    body: null,
  };
}

function probeCompletion(body) {
  if (!body.response_format) return completion("LINGWU_OK");
  const user = body.messages[1].content;
  const vision = Array.isArray(user) && user.some((part) => part.type === "image_url");
  const kind = vision ? "vision" : "structured";
  return completion(
    JSON.stringify({ schema: "lingwu.model-probe/1", ok: true, kind }),
  );
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-model-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function serviceAt(dir, fetchImpl, now = () => 100_000) {
  return new ModelService({
    configFile: path.join(dir, "model-config.json"),
    credentialFile: path.join(dir, "model-credential.bin"),
    fetchImpl,
    now,
  });
}

test("模型服务校验地址并允许本机回环 HTTP", async () => {
  await withTempDir(async (dir) => {
    const service = serviceAt(dir, () => Promise.reject(new Error("不应联网")));
    await assert.rejects(
      () => service.saveConfig({ baseUrl: "http://remote.example.com/v1", model: "m" }),
      /远程模型服务必须使用 HTTPS/,
    );
    await assert.rejects(
      () =>
        service.saveConfig({
          baseUrl: "https://user:pass@model.example.com/v1",
          model: "m",
        }),
      /用户名或密码/,
    );
    await assert.rejects(
      () =>
        service.saveConfig({
          baseUrl: "https://model.example.com/v1?key=secret",
          model: "m",
        }),
      /查询参数/,
    );

    const status = await service.saveConfig({
      baseUrl: "http://127.0.0.1:11434/v1/",
      model: " local-model ",
    });
    assert.equal(status.configured, true);
    assert.deepEqual(status.config, {
      adapterId: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "local-model",
    });
    assert.equal(status.hasCredential, false);
  });
});

test("凭据只存加密文件，状态与配置文件都不包含明文", async () => {
  await withTempDir(async (dir) => {
    const service = serviceAt(dir, () => Promise.reject(new Error("不应联网")));
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    const saved = await service.setCredential(SECRET);

    assert.equal(saved.hasCredential, true);
    assert.equal(saved.credentialState, "stored");
    assert.equal(JSON.stringify(saved).includes(SECRET), false);

    const configText = await readFile(path.join(dir, "model-config.json"), "utf8");
    assert.equal(configText.includes(SECRET), false);
    assert.equal(configText.includes("credential"), false);

    const encrypted = await readFile(path.join(dir, "model-credential.bin"));
    assert.equal(encrypted.includes(Buffer.from(SECRET, "utf8")), false);
    assert.equal(encrypted.equals(Buffer.from(SECRET, "utf8")), false);

    const cleared = await service.clearCredential();
    assert.equal(cleared.hasCredential, false);
    assert.equal(cleared.credentialState, "missing");
    await assert.rejects(
      () => readFile(path.join(dir, "model-credential.bin")),
      /ENOENT/,
    );
  });
});

test("三项能力分别检查并持久化，视觉失败不关闭文本与结构化", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ init, body });
      if (body.messages[1].content.some?.((part) => part.type === "image_url")) {
        return response({ error: "bad image" }, { status: 400 });
      }
      return response(probeCompletion(body));
    };
    const service = serviceAt(dir, fetchImpl);
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);

    let status = await service.checkCapability("text");
    assert.equal(status.capabilities.text.status, "verified");
    status = await service.checkCapability("structured");
    assert.equal(status.capabilities.structured.status, "verified");
    status = await service.checkCapability("vision", {
      mimeType: "image/png",
      dataBase64: Buffer.from("test-image").toString("base64"),
    });
    assert.equal(status.capabilities.vision.status, "failed");
    assert.match(status.capabilities.vision.error, /支持图片输入/);
    assert.equal(status.capabilities.text.status, "verified");
    assert.equal(status.capabilities.structured.status, "verified");
    assert.equal(requests.length, 3);
    assert.equal(requests.every((item) => !JSON.stringify(item.body).includes(SECRET)), true);
    assert.equal(requests.every((item) => !("tools" in item.body)), true);
    assert.equal(
      requests.every(
        (item) =>
          item.init.headers.Authorization === `Bearer ${SECRET}` &&
          item.init.redirect === "error",
      ),
      true,
    );

    const reloaded = serviceAt(dir, () => Promise.reject(new Error("不应联网")));
    const persisted = await reloaded.getStatus();
    assert.equal(persisted.capabilities.text.status, "verified");
    assert.equal(persisted.capabilities.structured.status, "verified");
    assert.equal(persisted.capabilities.vision.status, "failed");
    assert.equal(persisted.hasCredential, true);
  });
});

test("改模型重置检查但保留凭据，换服务地址会清除凭据", async () => {
  await withTempDir(async (dir) => {
    const service = serviceAt(dir, async (_url, init) =>
      response(probeCompletion(JSON.parse(init.body))),
    );
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);
    await service.checkCapability("structured");

    const renamed = await service.saveConfig({
      baseUrl: BASE_URL,
      model: "model-b",
    });
    assert.equal(renamed.hasCredential, true);
    assert.equal(renamed.capabilities.structured.status, "unverified");

    const moved = await service.saveConfig({
      baseUrl: "https://other.example.test/v1",
      model: "model-b",
    });
    assert.equal(moved.hasCredential, false);
    assert.equal(moved.credentialState, "missing");
    assert.equal(moved.capabilities.text.status, "unverified");
    await assert.rejects(
      () => readFile(path.join(dir, "model-credential.bin")),
      /ENOENT/,
    );
  });
});

test("结构化能力未验证时不发起方案请求，验证后才走固定方案协议", async () => {
  await withTempDir(async (dir) => {
    const context = buildModelPromptContext({
      persona: createPersonaProfile("ENFP"),
      now: 100_000,
      facts: [],
      actions: BUILTIN_ACTIONS,
      constraints: ["拿不准就不行动"],
    });
    const requests = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (!body.response_format) return response(completion("LINGWU_OK"));
      const user = body.messages[1].content;
      if (typeof user === "string" && user.includes("capability probe")) {
        return response(probeCompletion(body));
      }
      return response(
        completion(
          JSON.stringify({
            schema: 1,
            action: "bubble.say",
            params: { text: "好呀" },
            reason: "简短回应",
          }),
        ),
      );
    };
    const service = serviceAt(dir, fetchImpl);
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);

    const blocked = await service.propose(context);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "unavailable");
    assert.equal(requests.length, 0);

    await service.checkCapability("structured");
    const proposed = await service.propose(context);
    assert.equal(proposed.ok, true);
    assert.equal(proposed.proposal.action, "bubble.say");
    assert.equal(requests.length, 2);
    assert.equal(JSON.stringify(requests[1]).includes(SECRET), false);
    assert.equal("tools" in requests[1], false);
  });
});

test("对话、观察摘要和主动方案在准备期间失效时不联网，外发后失效则丢弃响应", async () => {
  await withTempDir(async (dir) => {
    const image = { mimeType: "image/png", dataBase64: "AAAA" };
    const context = buildModelPromptContext({
      persona: createPersonaProfile("ENFP"),
      now: 100_000,
      facts: [],
      actions: BUILTIN_ACTIONS,
      constraints: [],
    });
    let current = true;
    const isCurrent = () => current;
    let probing = true;
    let requests = 0;
    const service = serviceAt(dir, async (_url, init) => {
      const body = JSON.parse(init.body);
      if (probing) return response(probeCompletion(body));
      requests += 1;
      current = false;
      const content = body.response_format
        ? JSON.stringify({ schema: 1, action: "bubble.say", params: { text: "旧提案" }, reason: "回应" })
        : "旧回复";
      return response(completion(content));
    });
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);
    const verified = await service.checkConnection(image);
    for (const capability of ["text", "structured", "vision"]) {
      assert.equal(verified.capabilities[capability].status, "verified");
    }
    probing = false;
    for (const invoke of [
      () => service.chat([{ role: "user", content: "看图" }], undefined, image, isCurrent),
      () => service.summarizeImage(image, undefined, isCurrent),
      () => service.propose(context, undefined, isCurrent),
    ]) {
      const before = requests;
      current = true;
      const queued = invoke();
      current = false;
      assert.equal((await queued).code, "cancelled");
      assert.equal(requests, before);

      current = true;
      const late = await invoke();
      assert.equal(requests, before + 1);
      assert.equal(late.code, "cancelled");
      assert.equal(late.text, undefined);
      assert.equal(late.proposal, undefined);
    }
  });
});

test("检查期间切换模型会丢弃晚到结果，配置保存不被网络阻塞", async () => {
  await withTempDir(async (dir) => {
    let release;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const service = serviceAt(dir, async () => {
      markStarted();
      await held;
      return response(
        completion(
          JSON.stringify({
            schema: "lingwu.model-probe/1",
            ok: true,
            kind: "structured",
          }),
        ),
      );
    });
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);

    const pending = service.checkCapability("structured");
    await started;
    const changed = await service.saveConfig({
      baseUrl: BASE_URL,
      model: "model-b",
    });
    assert.equal(changed.config.model, "model-b");
    assert.equal(changed.capabilities.structured.status, "unverified");
    release();
    const after = await pending;
    assert.equal(after.config.model, "model-b");
    assert.equal(after.capabilities.structured.status, "unverified");
  });
});

test("系统安全存储不可用时如实报错，不把文件当成可用凭据", async () => {
  await withTempDir(async (dir) => {
    const service = serviceAt(dir, () => Promise.reject(new Error("不应联网")));
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);

    encryptionAvailable = false;
    try {
      const unavailable = serviceAt(dir, () => Promise.reject(new Error("不应联网")));
      const status = await unavailable.getStatus();
      assert.equal(status.hasCredential, false);
      assert.equal(status.credentialState, "unavailable");
      assert.match(status.credentialError, /安全存储不可用/);
      await assert.rejects(
        () => unavailable.setCredential("new-secret"),
        /系统安全存储不可用/,
      );
    } finally {
      encryptionAvailable = true;
    }
  });
});

test("损坏配置不会被默认值覆盖，损坏凭据文件先保留再允许重写", async () => {
  await withTempDir(async (dir) => {
    await writeFile(path.join(dir, "model-config.json"), "{broken", "utf8");
    const service = serviceAt(dir, () => Promise.reject(new Error("不应联网")));
    const broken = await service.getStatus();
    assert.equal(broken.configured, false);
    assert.match(broken.configError, /损坏/);
    assert.equal(
      await readFile(path.join(dir, "model-config.json"), "utf8"),
      "{broken",
    );

    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await writeFile(path.join(dir, "model-credential.bin"), Buffer.from("corrupt"));
    const corrupt = await serviceAt(dir, () =>
      Promise.reject(new Error("不应联网")),
    ).getStatus();
    assert.equal(corrupt.hasCredential, false);
    assert.match(corrupt.credentialError, /无法解密/);
  });
});

test("对话只在文本能力通过后请求，且不带工具与凭据", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const system = String(body.messages[0]?.content ?? "");
      if (!body.response_format) {
        return response(completion(system.includes("connectivity probe") ? "LINGWU_OK" : "我在呢。"));
      }
      return response(completion("{}"));
    };
    const service = serviceAt(dir, fetchImpl);
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);

    const blocked = await service.chat([
      { role: "system", content: "你是灵坞里的角色" },
      { role: "user", content: "在吗" },
    ]);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "unavailable");
    assert.equal(requests.length, 0);

    await service.checkCapability("text");
    const replied = await service.chat([
      { role: "system", content: "你是灵坞里的角色" },
      { role: "user", content: "在吗" },
    ]);
    assert.deepEqual(replied, { ok: true, text: "我在呢。" });
    assert.equal(requests.length, 2);
    assert.equal(requests[1].max_tokens, 600);
    assert.equal("tools" in requests[1], false);
    assert.equal(JSON.stringify(requests[1]).includes(SECRET), false);
  });
});

test("观察摘要只在视觉能力通过后请求，并把图片作为 data URL 发送", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const content = body.messages[1]?.content;
      const hasImage = Array.isArray(content) && content.some((part) => part.type === "image_url");
      if (hasImage) {
        const text = content.find((part) => part.type === "text")?.text ?? "";
        if (text.includes("capability probe")) {
          return response(completion(JSON.stringify({ schema: "lingwu.model-probe/1", ok: true, kind: "vision" })));
        }
        return response(completion("画面里是一份正在编辑的文档。"));
      }
      return response(completion("LINGWU_OK"));
    };
    const service = serviceAt(dir, fetchImpl);
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);
    const image = { mimeType: "image/png", dataBase64: "AAAA" };

    const blocked = await service.summarizeImage(image);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "unavailable");
    assert.equal(requests.length, 0);

    await service.checkCapability("vision", image);
    const summarized = await service.summarizeImage(image);
    assert.deepEqual(summarized, { ok: true, text: "画面里是一份正在编辑的文档。" });
    const last = requests[requests.length - 1];
    const parts = last.messages[1].content;
    assert.ok(parts.some((part) => part.type === "image_url" && part.image_url.url === "data:image/png;base64,AAAA"));
    assert.equal(JSON.stringify(last).includes(SECRET), false);
  });
});

test("统一连通测试一次检查文本与结构化，带图再检查视觉并记录用量", async () => {
  await withTempDir(async (dir) => {
    const calls = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      return response({
        ...JSON.parse(probeCompletion(body)),
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    };
    const service = new ModelService({
      configFile: path.join(dir, "model-config.json"),
      credentialFile: path.join(dir, "model-credential.bin"),
      fetchImpl,
      now: () => 200_000,
      onCall: (event) => calls.push(event),
    });
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);

    const plain = await service.checkConnection();
    assert.equal(plain.capabilities.text.status, "verified");
    assert.equal(plain.capabilities.structured.status, "verified");
    assert.equal(plain.capabilities.vision.status, "unverified");
    assert.equal(calls.length, 2);

    const visual = await service.checkConnection({
      mimeType: "image/png",
      dataBase64: "AAAA",
    });
    assert.equal(visual.capabilities.vision.status, "verified");
    assert.equal(calls.length, 5);
    assert.ok(calls.every((event) => event.usage?.totalTokens === 15));
    assert.ok(calls.every((event) => event.operation.startsWith("probe:")));
  });
});

test("模型列表可使用临时地址与凭据，不改写已保存配置", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url, init });
      return response(JSON.stringify({ data: [{ id: "beta" }, { id: "alpha" }] }));
    };
    const service = serviceAt(dir, fetchImpl);
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);

    const saved = await service.listModels();
    assert.deepEqual(saved, { ok: true, models: ["alpha", "beta"] });
    assert.equal(requests[0].url, `${BASE_URL}/models`);
    assert.equal(requests[0].init.headers.Authorization, `Bearer ${SECRET}`);

    const inline = await service.listModels({
      baseUrl: "https://other.example.test/v1",
      credential: "sk-temp-secret",
    });
    assert.equal(inline.ok, true);
    assert.equal(requests[1].url, "https://other.example.test/v1/models");
    assert.equal(requests[1].init.headers.Authorization, "Bearer sk-temp-secret");

    const status = await service.getStatus();
    assert.equal(status.config?.baseUrl, BASE_URL);
    assert.equal(JSON.stringify(status).includes("sk-temp-secret"), false);
    assert.equal(JSON.stringify(status).includes(SECRET), false);
  });
});

test("带页面的角色对话要求视觉能力已验证，且不发送工具声明", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (body.response_format) return response(probeCompletion(body));
      if (String(body.messages[0]?.content ?? "").includes("connectivity probe")) {
        return response(completion("LINGWU_OK"));
      }
      return response(completion("我看清页面了"));
    };
    const service = serviceAt(dir, fetchImpl);
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);
    const image = { mimeType: "image/png", dataBase64: Buffer.from("page").toString("base64") };

    await service.checkConnection();
    const unverified = await service.chat([{ role: "user", content: "看看" }], undefined, image);
    assert.equal(unverified.ok, false);
    assert.equal(unverified.code, "unavailable");
    assert.match(unverified.message, /视觉能力尚未通过检查/);
    const beforeChat = requests.length;

    await service.checkConnection(image);
    const before = requests.length;
    const result = await service.chat([{ role: "user", content: "看看" }], undefined, image);
    assert.equal(result.ok, true);
    assert.equal(requests.length, before + 1);
    const body = requests.at(-1);
    assert.equal("tools" in body, false);
    assert.equal(body.messages.at(-1).content[1].type, "image_url");
  });
});

test("模型服务拒绝绕过主进程校验的超大图片", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (body.response_format || String(body.messages?.[0]?.content ?? "").includes("connectivity probe")) {
        return response(probeCompletion(body));
      }
      return response(completion("不应该被调用"));
    };
    const service = serviceAt(dir, fetchImpl);
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    await service.setCredential(SECRET);
    const textCheck = await service.checkConnection();
    assert.equal(textCheck.capabilities.text.status, "verified");
    const visionCheck = await service.checkConnection({
      mimeType: "image/png",
      dataBase64: "AAAA",
    });
    assert.equal(visionCheck.capabilities.vision.status, "verified");
    const before = requests.length;
    const oversized = { mimeType: "image/png", dataBase64: "A".repeat(7_000_000) };
    const result = await service.chat([{ role: "user", content: "看看" }], undefined, oversized);
    assert.equal(result.ok, false);
    assert.equal(result.code, "invalid_response");
    assert.match(result.message, /5 MB/);
    assert.equal(requests.length, before);
  });
});

test("投喂整理按能力门控：文字需文本通过，图片另需视觉通过", async () => {
  await withTempDir(async (dir) => {
    const feedAnswer = JSON.stringify({
      title: "一条记录",
      summary: "记录摘要",
      destination: "notebook",
      category: "摘录",
      tags: [],
    });
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      if (String(body.messages?.[0]?.content ?? "").includes("投喂整理助手")) {
        return response(completion(feedAnswer));
      }
      return response(probeCompletion(body));
    };
    const service = serviceAt(dir, fetchImpl);
    await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });

    const noCredential = await service.analyzeFeed({ context: { kind: "text", text: "你好" } });
    assert.equal(noCredential.ok, false);
    assert.equal(noCredential.code, "unavailable");

    await service.setCredential(SECRET);
    const unverified = await service.analyzeFeed({ context: { kind: "text", text: "你好" } });
    assert.equal(unverified.ok, false);
    assert.match(unverified.message, /文本能力尚未通过检查/);

    await service.checkConnection();
    const textResult = await service.analyzeFeed({ context: { kind: "text", text: "你好" } });
    assert.equal(textResult.ok, true);
    assert.equal(textResult.model, "model-a");
    assert.equal(textResult.analysis.destination, "notebook");

    const imageInput = {
      context: { kind: "image", fileName: "a.png", mime: "image/png", sizeBytes: 10, hasImage: true },
      image: { mimeType: "image/png", dataBase64: Buffer.from("img").toString("base64") },
    };
    const visionMissing = await service.analyzeFeed(imageInput);
    assert.equal(visionMissing.ok, false);
    assert.match(visionMissing.message, /视觉能力尚未通过检查/);

    await service.checkConnection({
      mimeType: "image/png",
      dataBase64: Buffer.from("probe").toString("base64"),
    });
    const withVision = await service.analyzeFeed(imageInput);
    assert.equal(withVision.ok, true);
  });
});

test("本机回环模型无需凭据即可检查、看图、列表和对话，且不发送 Authorization", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const observedAt = 1_800_000_000_000;
    const fetchImpl = async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ url, init, body });
      if (init.method === "GET") {
        return response({
          data: [
            { id: "text-only", modalities: { input: ["text"] } },
            { id: "qoder/fast", modalities: { input: ["text", "image"] } },
          ],
        });
      }
      if (body.response_format) return response(probeCompletion(body));
      if (String(body.messages[0]?.content ?? "").includes("connectivity probe")) {
        return response(completion("LINGWU_OK"));
      }
      if (String(body.messages[0]?.content ?? "").includes("屏幕观察摘要器")) {
        return response(completion("整屏显示代码编辑器和终端输出。"));
      }
      return response(completion("我看到左侧是项目目录，右侧是编辑器。"));
    };
    const service = serviceAt(dir, fetchImpl);
    const saved = await service.saveConfig({
      baseUrl: "http://127.0.0.1:3425/v1",
      model: "qoder/fast",
    });
    assert.equal(saved.hasCredential, false);
    assert.equal(saved.credentialRequired, false);

    const image = {
      mimeType: "image/png",
      dataBase64: Buffer.from("page").toString("base64"),
    };
    const checked = await service.checkConnection(image);
    assert.equal(checked.capabilities.text.status, "verified");
    assert.equal(checked.capabilities.structured.status, "verified");
    assert.equal(checked.capabilities.vision.status, "verified");

    const listed = await service.listModels();
    assert.deepEqual(listed.models, ["qoder/fast", "text-only"]);
    assert.deepEqual(listed.entries, [
      {
        id: "qoder/fast",
        inputModalities: ["text", "image"],
        supportsVision: true,
      },
      { id: "text-only", inputModalities: ["text"], supportsVision: false },
    ]);

    const chatted = await service.chat(
      [{ role: "user", content: "帮我看看当前窗口" }],
      undefined,
      { ...image, context: { scope: "window", observedAt } },
    );
    assert.equal(chatted.ok, true);
    const chatBody = requests.at(-1).body;
    const parts = chatBody.messages.at(-1).content;
    assert.equal(parts[0].text, "帮我看看当前窗口");
    assert.match(parts[1].text, /窗口画面/);
    assert.match(parts[1].text, /2027-01-15T08:00:00\.000Z/);
    assert.equal(parts[2].type, "image_url");

    const summarized = await service.summarizeImage(image, undefined, undefined, { scope: "screen" });
    assert.equal(summarized.ok, true);
    assert.match(requests.at(-1).body.messages[1].content[0].text, /整屏画面/);
    assert.equal(requests.some((item) => "Authorization" in item.init.headers), false);
    assert.equal(JSON.stringify(requests).includes("Bearer"), false);
  });
});

test("远程模型仍强制凭据，且不会把已保存凭据发给另一个地址", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url, init });
      return response(JSON.stringify({ data: [{ id: "local" }] }));
    };
    const service = serviceAt(dir, fetchImpl);
    const saved = await service.saveConfig({ baseUrl: BASE_URL, model: "model-a" });
    assert.equal(saved.credentialRequired, true);
    assert.equal(saved.hasCredential, false);
    await assert.rejects(() => service.checkConnection(), /凭据/);
    const noSavedCredential = await service.listModels();
    assert.equal(noSavedCredential.ok, false);
    assert.match(noSavedCredential.message, /保存模型凭据/);
    assert.equal((await service.chat([{ role: "user", content: "在吗" }])).ok, false);
    assert.equal(requests.length, 0);

    await service.setCredential(SECRET);
    const otherRemote = await service.listModels({ baseUrl: "https://other.example.test/v1" });
    assert.equal(otherRemote.ok, false);
    assert.match(otherRemote.message, /此服务的模型凭据/);
    assert.equal(requests.length, 0, "不能把原服务的凭据发给临时远端地址");

    const otherLocal = await service.listModels({ baseUrl: "http://127.0.0.1:3425/v1" });
    assert.equal(otherLocal.ok, true);
    assert.equal(requests.length, 1);
    assert.equal("Authorization" in requests[0].init.headers, false);
    assert.equal(requests[0].url, "http://127.0.0.1:3425/v1/models");
  });
});

test("本机回环模型也不能绕过损坏或不可用的凭据存储", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url, init });
      return response("不应联网");
    };
    const service = serviceAt(dir, fetchImpl);
    await service.saveConfig({ baseUrl: "http://127.0.0.1:3425/v1", model: "qoder/fast" });
    await service.setCredential(SECRET);

    encryptionAvailable = false;
    try {
      const blocked = serviceAt(dir, fetchImpl);
      const status = await blocked.getStatus();
      assert.equal(status.credentialRequired, false);
      assert.equal(status.credentialState, "unavailable");
      await assert.rejects(() => blocked.checkConnection(), /安全存储不可用/);
      const listed = await blocked.listModels();
      assert.equal(listed.ok, false);
      assert.match(listed.message, /安全存储不可用/);
      const otherLocal = await blocked.listModels({
        baseUrl: "http://127.0.0.1:3430/v1",
      });
      assert.equal(otherLocal.ok, false);
      assert.match(otherLocal.message, /安全存储不可用/);
      assert.equal(requests.length, 0);
    } finally {
      encryptionAvailable = true;
    }
  });
});

test("本机回环模型遇到损坏凭据文件仍 fail-closed", async () => {
  await withTempDir(async (dir) => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url, init });
      return response("不应联网");
    };
    const initial = serviceAt(dir, fetchImpl);
    await initial.saveConfig({ baseUrl: "http://127.0.0.1:3425/v1", model: "qoder/fast" });
    await writeFile(path.join(dir, "model-credential.bin"), Buffer.from("damaged credential"));

    const blocked = serviceAt(dir, fetchImpl);
    const status = await blocked.getStatus();
    assert.equal(status.credentialRequired, false);
    assert.equal(status.credentialState, "error");
    await assert.rejects(() => blocked.checkConnection(), /无法解密/);
    const listed = await blocked.listModels();
    assert.equal(listed.ok, false);
    assert.match(listed.message, /无法解密/);
    const otherLocal = await blocked.listModels({
      baseUrl: "http://127.0.0.1:3430/v1",
    });
    assert.equal(otherLocal.ok, false);
    assert.match(otherLocal.message, /无法解密/);
    assert.equal(requests.length, 0);
  });
});
