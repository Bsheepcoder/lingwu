/**
 * 用户模型服务：持久化非敏感配置、管理本机凭据、执行能力检查与方案请求。
 *
 * 模型配置不进入 settings.json，因此不会随 GitHub 同步；凭据只进 safeStorage
 * 加密文件，状态与返回值都不包含明文。能力检查按配置目标保存，地址、模型或
 * 凭据变化都会使旧结果失效。
 */

import { readFile } from "node:fs/promises";

import type { FeedAnalysis, FeedAnalysisContext, ModelPromptContext } from "@desktop-pet/core";

import {
  MODEL_CAPABILITIES,
  OPENAI_COMPATIBLE_ADAPTER_ID,
  type ModelCallEvent,
  type ModelCapabilityKey,
  type ModelCapabilityState,
  type ModelCredentialState,
  type ModelListResult,
  type ModelOperation,
  type ModelStatus,
  type ModelUsage,
  type ObservationSummaryContext,
} from "../shared/model";
import { writeFileAtomic } from "./atomic-file";
import {
  OpenAiCompatibleModelAdapter,
  type ChatTurn,
  type ModelChatResult,
  type ModelFailure,
  type ModelFeedAnalysisResult,
  type ModelFetch,
  type ModelProposalResult,
  type ModelProbeResult,
} from "./model-adapter";
import { ModelCredentialStore, type CredentialReadResult } from "./model-credential-store";
import {
  DEFAULT_MODEL_TIMEOUT_MS,
  ModelInputError,
  modelConfigView,
  modelRequiresCredential,
  modelTargetFingerprint,
  normalizeModelBaseUrl,
  normalizeModelCredential,
  normalizeModelName,
  parseModelConfigInput,
  parseModelImage,
} from "./model-target";
import type { ModelConfigView, ModelImageInput } from "../shared/model";

interface PersistedCheck {
  status: "verified" | "failed";
  checkedAt: number;
  error?: string;
}

interface PersistedModelConfig extends ModelConfigView {
  version: 1;
  targetFingerprint: string;
  checks: Partial<Record<ModelCapabilityKey, PersistedCheck>>;
}

interface CredentialSnapshot {
  state: ModelCredentialState;
  hasCredential: boolean;
  error?: string;
}

type PreparedTarget =
  | {
      ok: true;
      config: ModelConfigView;
      generation: number;
      credential?: string;
    }
  | { ok: false; message: string };

export interface ModelServiceOptions {
  configFile: string;
  credentialFile: string;
  fetchImpl: ModelFetch;
  timeoutMs?: number;
  now?: () => number;
  /** 每次真正发出模型请求后回调；不包含提示词、响应或凭据。 */
  onCall?: (event: ModelCallEvent) => void;
}

function emptyCapabilities(): Record<ModelCapabilityKey, ModelCapabilityState> {
  return {
    text: { status: "unverified" },
    structured: { status: "unverified" },
    vision: { status: "unverified" },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseCapability(raw: unknown): ModelCapabilityKey {
  if (
    typeof raw === "string" &&
    (MODEL_CAPABILITIES as readonly string[]).includes(raw)
  ) {
    return raw as ModelCapabilityKey;
  }
  throw new ModelInputError("未知的模型能力类型");
}

function storedError(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 240);
  return text || undefined;
}

function credentialSnapshot(result: CredentialReadResult): CredentialSnapshot {
  if (result.value) {
    return { state: "stored", hasCredential: true };
  }
  if (result.unavailable) {
    return {
      state: "unavailable",
      hasCredential: false,
      ...(result.error ? { error: result.error } : {}),
    };
  }
  if (result.error) {
    return {
      state: "error",
      hasCredential: false,
      error: result.error,
    };
  }
  return { state: "missing", hasCredential: false };
}

function copyFailure(result: ModelFailure): ModelFailure {
  return { ok: false, code: result.code, message: result.message };
}

export class ModelService {
  private readonly adapter: OpenAiCompatibleModelAdapter;
  private readonly credentialStore: ModelCredentialStore;
  private loaded: Promise<void> | undefined;
  private mutationTail: Promise<void> = Promise.resolve();
  private generation = 0;
  private config: ModelConfigView | undefined;
  private checks: Partial<Record<ModelCapabilityKey, PersistedCheck>> = {};
  private credential: CredentialSnapshot = { state: "missing", hasCredential: false };
  private configError: string | undefined;

  constructor(private readonly options: ModelServiceOptions) {
    this.adapter = new OpenAiCompatibleModelAdapter(
      options.fetchImpl,
      options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS,
    );
    this.credentialStore = new ModelCredentialStore(options.credentialFile);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** 供主动链路做同步门控：只有通过检查的能力才会被使用。 */
  isTextVerified(): boolean {
    return this.checks.text?.status === "verified";
  }

  isStructuredVerified(): boolean {
    return this.checks.structured?.status === "verified";
  }

  isVisionVerified(): boolean {
    return this.checks.vision?.status === "verified";
  }

  targetFingerprint(): string | undefined {
    return this.config ? modelTargetFingerprint(this.config) : undefined;
  }

  private requestGuard(signal?: AbortSignal, isCurrent?: () => boolean): () => boolean {
    const generation = this.generation;
    return () => generation === this.generation && !signal?.aborted && (isCurrent?.() ?? true);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(task, task);
    this.mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private noteCall(
    operation: ModelOperation,
    result: { ok: boolean; usage?: ModelUsage; message?: string },
  ): void {
    if (!this.options.onCall) return;
    try {
      this.options.onCall({
        operation,
        ok: result.ok,
        ...(this.config?.model ? { model: this.config.model } : {}),
        ...(result.usage ? { usage: { ...result.usage } } : {}),
        ...(!result.ok && result.message ? { error: result.message } : {}),
      });
    } catch {
      /* 观察回调失败不能影响模型请求本身 */
    }
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loaded) this.loaded = this.load();
    return this.loaded;
  }

  private async load(): Promise<void> {
    this.config = undefined;
    this.checks = {};
    this.configError = undefined;
    try {
      const text = await readFile(this.options.configFile, "utf8");
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed) || parsed.version !== 1) {
        throw new Error("unsupported model config");
      }
      if (parsed.adapterId !== OPENAI_COMPATIBLE_ADAPTER_ID) {
        throw new Error("unsupported model adapter");
      }
      const config = modelConfigView(
        normalizeModelBaseUrl(parsed.baseUrl),
        normalizeModelName(parsed.model),
      );
      const fingerprint = modelTargetFingerprint(config);
      if (parsed.targetFingerprint !== fingerprint) {
        throw new Error("model config fingerprint mismatch");
      }
      const checks: Partial<Record<ModelCapabilityKey, PersistedCheck>> = {};
      if (isRecord(parsed.checks)) {
        for (const key of MODEL_CAPABILITIES) {
          const raw = parsed.checks[key];
          if (!isRecord(raw)) continue;
          if (
            (raw.status !== "verified" && raw.status !== "failed") ||
            typeof raw.checkedAt !== "number" ||
            !Number.isFinite(raw.checkedAt)
          ) {
            continue;
          }
          const error = raw.status === "failed" ? storedError(raw.error) : undefined;
          checks[key] = {
            status: raw.status,
            checkedAt: raw.checkedAt,
            ...(error ? { error } : {}),
          };
        }
      }
      this.config = config;
      this.checks = checks;
    } catch (error) {
      const code = isRecord(error) && "code" in error ? String(error.code) : "";
      if (code === "ENOENT") {
        this.configError = undefined;
      } else {
        this.configError =
          code === "EACCES" || code === "EPERM"
            ? "无法读取模型配置，请检查文件权限"
            : "模型配置文件损坏或格式过旧，请重新保存配置";
      }
    }
    await this.refreshCredential();
  }

  private async refreshCredential(): Promise<void> {
    this.credential = credentialSnapshot(await this.credentialStore.read());
  }

  private clearChecks(): void {
    this.checks = {};
  }

  private capabilities(): Record<ModelCapabilityKey, ModelCapabilityState> {
    const out = emptyCapabilities();
    for (const key of MODEL_CAPABILITIES) {
      const item = this.checks[key];
      if (!item) continue;
      out[key] = {
        status: item.status,
        checkedAt: item.checkedAt,
        ...(item.error ? { error: item.error } : {}),
      };
    }
    return out;
  }

  private status(): ModelStatus {
    return {
      configured: Boolean(this.config),
      ...(this.configError ? { configError: this.configError } : {}),
      hasCredential: this.credential.hasCredential,
      credentialState: this.credential.state,
      ...(this.credential.error ? { credentialError: this.credential.error } : {}),
      ...(this.config ? { config: { ...this.config } } : {}),
      credentialRequired: modelRequiresCredential(this.config?.baseUrl),
      capabilities: this.capabilities(),
    };
  }

  private persisted(): PersistedModelConfig | undefined {
    if (!this.config) return undefined;
    const checks: Partial<Record<ModelCapabilityKey, PersistedCheck>> = {};
    for (const key of MODEL_CAPABILITIES) {
      const item = this.checks[key];
      if (!item) continue;
      checks[key] = {
        status: item.status,
        checkedAt: item.checkedAt,
        ...(item.error ? { error: item.error } : {}),
      };
    }
    return {
      version: 1,
      ...this.config,
      targetFingerprint: modelTargetFingerprint(this.config),
      checks,
    };
  }

  private async persist(): Promise<void> {
    const data = this.persisted();
    if (!data) return;
    await writeFileAtomic(this.options.configFile, `${JSON.stringify(data, null, 2)}\n`);
  }

  async getStatus(): Promise<ModelStatus> {
    await this.ensureLoaded();
    return this.status();
  }

  async saveConfig(raw: unknown): Promise<ModelStatus> {
    const input = parseModelConfigInput(raw);
    return this.enqueue(async () => {
      await this.ensureLoaded();
      const previous = this.config;
      const previousError = this.configError;
      const unchanged =
        previous !== undefined &&
        previous.baseUrl === input.baseUrl &&
        previous.model === input.model;
      if (unchanged) {
        await this.refreshCredential();
        return this.status();
      }

      const nextConfig = modelConfigView(input.baseUrl, input.model);
      const addressChanged = !previous || previous.baseUrl !== input.baseUrl || Boolean(previousError);
      if (addressChanged) {
        await this.credentialStore.clear();
      }

      const previousChecks = this.checks;
      const previousCredential = this.credential;
      this.config = nextConfig;
      this.checks = {};
      this.configError = undefined;
      this.generation += 1;
      try {
        await this.persist();
      } catch {
        this.config = previous;
        this.checks = addressChanged ? {} : previousChecks;
        this.configError = previousError;
        this.credential = addressChanged
          ? { state: "missing", hasCredential: false }
          : previousCredential;
        await this.refreshCredential();
        if (previous && addressChanged) {
          try {
            await this.persist();
          } catch {
            /* 旧文件仍在磁盘上；内存已回滚，失败原因由下面统一返回 */
          }
        }
        throw new Error("模型配置写入失败，请检查磁盘权限或剩余空间");
      }
      await this.refreshCredential();
      return this.status();
    });
  }

  async setCredential(raw: unknown): Promise<ModelStatus> {
    const credential = normalizeModelCredential(raw);
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (!this.config) throw new Error("请先保存模型服务地址和模型名");

      this.generation += 1;
      const previousChecks = this.checks;
      this.clearChecks();
      try {
        await this.persist();
      } catch {
        this.checks = previousChecks;
        throw new Error("模型配置写入失败，凭据未变更");
      }
      try {
        await this.credentialStore.set(credential);
      } catch (error) {
        await this.refreshCredential();
        throw error;
      }
      await this.refreshCredential();
      return this.status();
    });
  }

  async clearCredential(): Promise<ModelStatus> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      this.generation += 1;
      const previousChecks = this.checks;
      this.clearChecks();
      if (this.config) {
        try {
          await this.persist();
        } catch {
          this.checks = previousChecks;
          throw new Error("模型配置写入失败，凭据未移除");
        }
      }
      await this.credentialStore.clear();
      await this.refreshCredential();
      return this.status();
    });
  }

  private async readCredentialForRequest(): Promise<string | undefined> {
    const result = await this.credentialStore.read();
    this.credential = credentialSnapshot(result);
    return result.value;
  }

  /**
   * 在同一串行区里取得配置、代号和凭据，保证发送请求时两者属于同一个目标。
   * 真正的网络等待放在串行区之外，用户保存配置不会被模型响应阻塞。
   */
  private snapshotTarget(requireStructured: boolean): Promise<PreparedTarget> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (!this.config) {
        return { ok: false, message: this.configError ?? "请先保存模型配置" };
      }
      if (requireStructured && this.checks.structured?.status !== "verified") {
        return {
          ok: false,
          message: "结构化方案能力尚未通过检查，本次不请求模型",
        };
      }
      const config = { ...this.config };
      const generation = this.generation;
      const credential = await this.readCredentialForRequest();
      if (!credential && (this.credential.state !== "missing" || modelRequiresCredential(config.baseUrl))) {
        return {
          ok: false,
          message:
            this.credential.error ??
            (modelRequiresCredential(config.baseUrl)
              ? "请先保存模型凭据"
              : "无法确认本机模型凭据状态，请检查凭据存储"),
        };
      }
      return {
        ok: true,
        config,
        generation,
        ...(credential ? { credential } : {}),
      };
    });
  }

  async checkCapability(rawCapability: unknown, rawImage?: unknown): Promise<ModelStatus> {
    const capability = parseCapability(rawCapability);
    if (capability === "vision") {
      if (rawImage === undefined) {
        throw new ModelInputError("视觉能力检查必须选择一张测试图");
      }
    } else if (rawImage !== undefined) {
      throw new ModelInputError("只有视觉能力检查可以附带图片");
    }
    const image = capability === "vision" ? parseModelImage(rawImage) : undefined;

    const prepared = await this.snapshotTarget(false);
    if (!prepared.ok) throw new Error(prepared.message);
    const result = await this.adapter.probe(
      capability,
      { config: prepared.config, credential: prepared.credential },
      image,
    );
    this.noteCall(`probe:${capability}`, result);

    return this.enqueue(async () => {
      if (
        this.generation !== prepared.generation ||
        !this.config ||
        this.config.baseUrl !== prepared.config.baseUrl ||
        this.config.model !== prepared.config.model
      ) {
        return this.status();
      }

      this.checks = {
        ...this.checks,
        [capability]: result.ok
          ? { status: "verified", checkedAt: this.now() }
          : {
              status: "failed",
              checkedAt: this.now(),
              error: storedError(result.message) ?? "能力检查未通过",
            },
      };
      await this.persist();
      return this.status();
    });
  }

  /**
   * 统一连通测试：文本、结构化方案一起验证；附带测试图时再验证视觉。
   * 每项结果独立保存，视觉失败不会关闭文本与结构化能力。
   */
  async checkConnection(rawImage?: unknown): Promise<ModelStatus> {
    const image = rawImage === undefined ? undefined : parseModelImage(rawImage);
    const prepared = await this.snapshotTarget(false);
    if (!prepared.ok) throw new Error(prepared.message);
    const target = { config: prepared.config, credential: prepared.credential };
    const capabilities: ModelCapabilityKey[] = image
      ? ["text", "structured", "vision"]
      : ["text", "structured"];
    const results: Partial<Record<ModelCapabilityKey, ModelProbeResult>> = {};
    for (const capability of capabilities) {
      const result =
        capability === "vision"
          ? await this.adapter.probe(capability, target, image)
          : await this.adapter.probe(capability, target);
      results[capability] = result;
      this.noteCall(`probe:${capability}`, result);
    }

    return this.enqueue(async () => {
      if (
        this.generation !== prepared.generation ||
        !this.config ||
        this.config.baseUrl !== prepared.config.baseUrl ||
        this.config.model !== prepared.config.model
      ) {
        return this.status();
      }
      const nextChecks: Partial<Record<ModelCapabilityKey, PersistedCheck>> = {};
      for (const capability of capabilities) {
        const result = results[capability];
        if (!result) continue;
        nextChecks[capability] = result.ok
          ? { status: "verified", checkedAt: this.now() }
          : {
              status: "failed",
              checkedAt: this.now(),
              error: storedError(result.message) ?? "连通测试未通过",
            };
      }
      this.checks = { ...this.checks, ...nextChecks };
      await this.persist();
      return this.status();
    });
  }

  /** 获取模型列表；未保存的地址与凭据只用于这一次只读请求。 */
  async listModels(raw?: unknown): Promise<ModelListResult> {
    let baseUrl: string | undefined;
    let inlineCredential: string | undefined;
    if (raw !== undefined) {
      if (!isRecord(raw)) {
        throw new ModelInputError("模型列表参数格式无效");
      }
      if (raw.baseUrl !== undefined) baseUrl = normalizeModelBaseUrl(raw.baseUrl);
      if (raw.credential !== undefined) {
        inlineCredential = normalizeModelCredential(raw.credential);
      }
    }

    await this.ensureLoaded();
    const resolvedBaseUrl = baseUrl ?? this.config?.baseUrl;
    if (!resolvedBaseUrl) {
      return { ok: false, models: [], message: "请先填写模型服务地址" };
    }
    if (
      !inlineCredential &&
      (this.credential.state === "error" || this.credential.state === "unavailable")
    ) {
      return {
        ok: false,
        models: [],
        message: this.credential.error ?? "无法确认本机模型凭据状态，请检查凭据存储",
      };
    }
    let credential = inlineCredential;
    let credentialError: string | undefined;
    if (!credential && resolvedBaseUrl === this.config?.baseUrl) {
      credential = await this.readCredentialForRequest();
      credentialError = this.credential.error;
    }
    if (!credential && (credentialError || modelRequiresCredential(resolvedBaseUrl))) {
      return {
        ok: false,
        models: [],
        message:
          credentialError ??
          (baseUrl !== undefined
            ? "请先填写此服务的模型凭据"
            : "请先保存模型凭据"),
      };
    }
    const config = modelConfigView(resolvedBaseUrl, this.config?.model ?? "pending");
    const result = await this.adapter.listModels({
      config,
      ...(credential ? { credential } : {}),
    });
    this.noteCall("models", {
      ok: result.ok,
      ...(result.ok ? {} : { message: result.message }),
    });
    return result;
  }

  /**
   * 角色对话：只有文本能力通过检查才发起请求；不带工具、不读取文件。
   * 调用方负责限定消息长度与历史条数。
   */
  async chat(
    messages: readonly ChatTurn[],
    signal?: AbortSignal,
    image?: ModelImageInput,
    isCurrent?: () => boolean,
  ): Promise<ModelChatResult> {
    const valid = this.requestGuard(signal, isCurrent);
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new ModelInputError("对话消息不能为空");
    }
    if (this.checks.text?.status !== "verified") {
      return {
        ok: false,
        code: "unavailable",
        message: "文本能力尚未通过检查，请先在设置 → 模型里验证",
      };
    }
    if (image) {
      if (this.checks.vision?.status !== "verified") {
        return {
          ok: false,
          code: "unavailable",
          message: "视觉能力尚未通过检查，无法查看页面",
        };
      }
      try {
        image = parseModelImage(image);
      } catch (error) {
        const message = error instanceof Error ? error.message : "页面图片格式无效";
        return {
          ok: false,
          code: "invalid_response",
          message,
        };
      }
    }
    const prepared = await this.snapshotTarget(false);
    if (!prepared.ok) {
      return { ok: false, code: "unavailable", message: prepared.message };
    }
    if (!valid()) return { ok: false, code: "cancelled", message: "本次对话已取消" };
    const result = await this.adapter.complete(
      messages,
      { config: prepared.config, credential: prepared.credential },
      signal,
      image,
    );
    if (!valid()) {
      return { ok: false, code: "cancelled", message: "模型配置已变更，本次回复已丢弃" };
    }
    this.noteCall("chat", result);
    return result;
  }

  /**
   * 观察摘要：只有视觉能力通过检查才请求模型。
   * 调用方负责只在内存传递图片，不把原始图片写入日志或磁盘。
   */
  async summarizeImage(
    image: { mimeType: "image/png" | "image/jpeg" | "image/webp"; dataBase64: string },
    signal?: AbortSignal,
    isCurrent?: () => boolean,
    context?: ObservationSummaryContext,
  ): Promise<ModelChatResult> {
    const valid = this.requestGuard(signal, isCurrent);
    if (this.checks.vision?.status !== "verified") {
      return {
        ok: false,
        code: "unavailable",
        message: "视觉能力尚未通过检查，本次不自动观察窗口",
      };
    }
    const prepared = await this.snapshotTarget(false);
    if (!prepared.ok) {
      return { ok: false, code: "unavailable", message: prepared.message };
    }
    if (!valid()) return { ok: false, code: "cancelled", message: "本次观察已取消" };
    const result = await this.adapter.describeImage(
      image,
      { config: prepared.config, credential: prepared.credential },
      signal,
      context,
    );
    if (!valid()) {
      return { ok: false, code: "cancelled", message: "模型配置已变更，本次摘要已丢弃" };
    }
    this.noteCall("describe", result);
    return result;
  }

  /**
   * 投喂整理：文字/链接/文件要求文本能力已通过；图片要求视觉能力已通过。
   * 未通过时返回 unavailable，由投喂存储层用本地规则兜底，不偷偷换供应商。
   */
  async analyzeFeed(
    input: {
      context: FeedAnalysisContext;
      image?: { mimeType: "image/png" | "image/jpeg" | "image/webp"; dataBase64: string };
    },
    signal?: AbortSignal,
    isCurrent?: () => boolean,
  ): Promise<
    | { ok: true; analysis: FeedAnalysis; model?: string }
    | ModelFailure
  > {
    const valid = this.requestGuard(signal, isCurrent);
    if (input.image) {
      if (this.checks.vision?.status !== "verified") {
        return {
          ok: false,
          code: "unavailable",
          message: "视觉能力尚未通过检查，先按来源整理",
        };
      }
    } else if (input.context.kind === "image") {
      return {
        ok: false,
        code: "unavailable",
        message: "这张图片格式暂不支持 AI 看图，先按来源整理",
      };
    } else if (this.checks.text?.status !== "verified") {
      return {
        ok: false,
        code: "unavailable",
        message: "文本能力尚未通过检查，先按来源整理",
      };
    }
    const prepared = await this.snapshotTarget(false);
    if (!prepared.ok) {
      return { ok: false, code: "unavailable", message: prepared.message };
    }
    if (!valid()) return { ok: false, code: "cancelled", message: "投喂已取消" };
    const result: ModelFeedAnalysisResult = await this.adapter.analyzeFeed(
      input.context,
      input.image,
      { config: prepared.config, credential: prepared.credential },
      signal,
    );
    if (!valid()) {
      return {
        ok: false,
        code: "cancelled",
        message: "模型配置已变更，本次投喂整理结果已丢弃",
      };
    }
    this.noteCall("feed", result);
    if (!result.ok) return copyFailure(result);
    return {
      ok: true,
      analysis: result.analysis,
      model: prepared.config.model,
    };
  }

  /**
   * 供主动链路取得严格 JSON 方案。只有结构化能力检查通过后才会发起请求。
   */
  async propose(
    context: ModelPromptContext,
    signal?: AbortSignal,
    isCurrent?: () => boolean,
  ): Promise<ModelProposalResult> {
    const valid = this.requestGuard(signal, isCurrent);
    if (
      !context ||
      context.version !== 1 ||
      typeof context.system !== "string" ||
      typeof context.user !== "string"
    ) {
      throw new ModelInputError("模型上下文格式无效");
    }
    const prepared = await this.snapshotTarget(true);
    if (!prepared.ok) {
      return { ok: false, code: "unavailable", message: prepared.message };
    }
    if (!valid()) return { ok: false, code: "cancelled", message: "本次主动机会已失效" };
    const result = await this.adapter.propose(
      context,
      { config: prepared.config, credential: prepared.credential },
      signal,
    );
    if (!valid()) {
      return {
        ok: false,
        code: "cancelled",
        message: "模型配置已变更，本次结果已丢弃",
      };
    }
    this.noteCall("propose", result);
    return result.ok
      ? { ok: true, proposal: result.proposal }
      : copyFailure(result);
  }
}
