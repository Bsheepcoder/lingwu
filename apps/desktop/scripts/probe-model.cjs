/**
 * 用真实 OpenAI-compatible 服务验收模型适配与主动方案。
 *
 * 用法（密钥只从环境变量读，不写入任何文件）：
 *   LUMI_MODEL_BASE_URL=http://127.0.0.1:3425/v1 \
 *   LUMI_MODEL_NAME=auto/deepseek-v4-flash \
 *   LUMI_MODEL_KEY=... npm run probe:model -w @desktop-pet/desktop
 *
 * 会依次检查文本、结构化能力，再用固定情境要一份方案；不发送截图、
 * 不写用户目录、不打印密钥。视觉能力需要单独提供测试图，这里不自动跑。
 */

const { app, net } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createPersonaProfile } = require("@desktop-pet/core");
const { ModelService } = require("../dist/main/model-service.js");
const { modelProposalSource } = require("../dist/main/model-proposal-source.js");
const { InitiativeService } = require("../dist/main/initiative-service.js");

const baseUrl = process.env.LUMI_MODEL_BASE_URL;
const modelName = process.env.LUMI_MODEL_NAME;
const apiKey = process.env.LUMI_MODEL_KEY;

function fail(message) {
  console.error(message);
  app.exit(1);
}

app.whenReady().then(async () => {
  if (!baseUrl || !modelName || !apiKey) {
    return fail("需要 LUMI_MODEL_BASE_URL / LUMI_MODEL_NAME / LUMI_MODEL_KEY");
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumi-model-probe-"));
  try {
    const model = new ModelService({
      configFile: path.join(dir, "model-config.json"),
      credentialFile: path.join(dir, "model-credential.bin"),
      fetchImpl: (url, init) => net.fetch(url, init),
    });
    await model.saveConfig({ baseUrl, model: modelName });
    await model.setCredential(apiKey);

    const text = await model.checkCapability("text");
    const structured = await model.checkCapability("structured");
    let vision;
    if (process.env.LUMI_MODEL_VISION === "1") {
      const imagePath =
        process.env.LUMI_MODEL_IMAGE ||
        path.join(__dirname, "..", "src", "renderer", "debug", "assets", "dafiyu.png");
      const data = fs.readFileSync(imagePath);
      vision = await model.checkCapability("vision", {
        mimeType: imagePath.endsWith(".jpg") || imagePath.endsWith(".jpeg") ? "image/jpeg" : "image/png",
        dataBase64: data.toString("base64"),
      });
    }
    console.log(JSON.stringify({ capabilities: {
      text: text.capabilities.text.status,
      structured: structured.capabilities.structured.status,
      ...(vision ? { vision: vision.capabilities.vision.status } : {}),
    } }));
    // 主动方案只依赖结构化能力；文本失败只影响文本功能，不阻止本探测。
    if (
      structured.capabilities.structured.status !== "verified" ||
      (vision && vision.capabilities.vision.status !== "verified")
    ) {
      throw new Error("结构化或视觉能力未通过，无法继续验收主动方案");
    }

    const now = Date.now();
    const facts = [
      { id: "system.time", revision: `probe-${now}`, observedAt: now, expiresAt: now + 300_000, summary: "现在是上午" },
      { id: "system.returned", revision: `probe-${now}`, observedAt: now, expiresAt: now + 60_000, summary: "你刚回到桌面" },
    ];
    const service = new InitiativeService({
      presence: { presentInitiative: () => "shown" },
      now: () => now,
      getFacts: () => facts.map(({ id, revision, expiresAt }) => ({ id, revision, expiresAt })),
      getModelFacts: () => facts,
      proposalSource: modelProposalSource(model),
      getActor: () => ({
        characterId: "role-probe",
        personaId: "persona-probe",
        persona: createPersonaProfile("ENFP"),
      }),
    });

    const result = await service.fakePropose();
    console.log(JSON.stringify({ proposal: result }));
    if (!result.ok) throw new Error(`方案请求失败：${result.code ?? "unknown"} ${result.message ?? ""}`);

    const chat = await model.chat([
      { role: "system", content: "你是灵坞里的桌面角色，用一句自然中文回答，不要写 Markdown。" },
      { role: "user", content: "在吗" },
    ]);
    console.log(JSON.stringify({ chat: chat.ok ? { ok: true, text: chat.text } : chat }));
    if (!chat.ok) throw new Error(`对话请求失败：${chat.code} ${chat.message}`);
  } catch (error) {
    console.error(error && error.stack ? error.stack : String(error));
    process.exitCode = 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    app.exit(process.exitCode ?? 0);
  }
});
