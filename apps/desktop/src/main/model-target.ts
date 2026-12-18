/**
 * 用户模型输入校验与目标标识。
 *
 * 远程只接受 HTTPS；只有本机回环地址允许 HTTP。地址不得携带用户信息、
 * 查询串或片段，避免把凭据混进 URL 或日志。
 */

import { createHash } from "node:crypto";

import {
  OPENAI_COMPATIBLE_ADAPTER_ID,
  type ModelConfigInput,
  type ModelConfigView,
  type ModelImageContext,
  type ModelImageInput,
  type ModelImageMimeType,
} from "../shared/model";

export {
  isLoopbackModelBaseUrl,
  modelRequiresCredential,
} from "../shared/model";

export const DEFAULT_MODEL_TIMEOUT_MS = 45_000;
export const MAX_MODEL_RESPONSE_BYTES = 512 * 1024;
export const MAX_MODEL_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_MODEL_CREDENTIAL_CHARS = 8_192;

export class ModelInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelInputError";
  }
}

function hasControl(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

export function normalizeModelBaseUrl(raw: unknown): string {
  if (typeof raw !== "string") throw new ModelInputError("服务地址必须是文本");
  const input = raw.trim();
  if (!input) throw new ModelInputError("请填写模型服务地址");
  if (input.length > 2048) throw new ModelInputError("模型服务地址过长");
  if (hasControl(input) || /\s/.test(input)) {
    throw new ModelInputError("模型服务地址不能包含空白或控制字符");
  }

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ModelInputError("模型服务地址不是有效 URL");
  }
  if (url.username || url.password) {
    throw new ModelInputError("模型服务地址不能包含用户名或密码，请单独保存凭据");
  }
  if (url.search || url.hash) {
    throw new ModelInputError("模型服务地址不能包含查询参数或片段");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ModelInputError("模型服务地址只支持 HTTPS；本机回环地址可用 HTTP");
  }
  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    throw new ModelInputError("远程模型服务必须使用 HTTPS；只有本机回环地址可用 HTTP");
  }

  return url.toString().replace(/\/+$/, "");
}

export function normalizeModelName(raw: unknown): string {
  if (typeof raw !== "string") throw new ModelInputError("模型名必须是文本");
  const input = raw.trim();
  if (!input) throw new ModelInputError("请填写模型名");
  if ([...input].length > 200) throw new ModelInputError("模型名过长");
  if (hasControl(input)) throw new ModelInputError("模型名不能包含控制字符");
  return input;
}

export function parseModelConfigInput(raw: unknown): ModelConfigInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ModelInputError("模型配置格式无效");
  }
  const input = raw as Partial<ModelConfigInput>;
  return {
    baseUrl: normalizeModelBaseUrl(input.baseUrl),
    model: normalizeModelName(input.model),
  };
}

export function normalizeModelCredential(raw: unknown): string {
  if (typeof raw !== "string") throw new ModelInputError("凭据必须是文本");
  const input = raw.trim();
  if (!input) throw new ModelInputError("请填写模型凭据");
  if (input.length > MAX_MODEL_CREDENTIAL_CHARS) throw new ModelInputError("模型凭据过长");
  if (hasControl(input)) throw new ModelInputError("模型凭据不能包含换行或控制字符");
  return input;
}

export function modelConfigView(baseUrl: string, model: string): ModelConfigView {
  return {
    adapterId: OPENAI_COMPATIBLE_ADAPTER_ID,
    baseUrl,
    model,
  };
}

export function modelTargetFingerprint(config: ModelConfigView): string {
  return createHash("sha256")
    .update(`${config.adapterId}\n${config.baseUrl}\n${config.model}`)
    .digest("hex");
}

export function chatCompletionsUrl(config: ModelConfigView): string {
  return `${config.baseUrl}/chat/completions`;
}

export function modelsUrl(config: ModelConfigView): string {
  return `${config.baseUrl}/models`;
}

const IMAGE_MIME_TYPES: readonly ModelImageMimeType[] = ["image/png", "image/jpeg", "image/webp"];

export function parseModelImage(raw: unknown): ModelImageInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ModelInputError("视觉测试图格式无效");
  }
  const input = raw as Partial<ModelImageInput>;
  if (
    typeof input.mimeType !== "string" ||
    !IMAGE_MIME_TYPES.includes(input.mimeType as ModelImageMimeType)
  ) {
    throw new ModelInputError("视觉测试图只支持 PNG、JPEG 或 WebP");
  }
  if (typeof input.dataBase64 !== "string" || !input.dataBase64) {
    throw new ModelInputError("视觉测试图内容为空");
  }
  const data = input.dataBase64.replace(/\s+/g, "");
  const maxBase64 = Math.ceil(MAX_MODEL_IMAGE_BYTES / 3) * 4;
  if (data.length > maxBase64) throw new ModelInputError("视觉测试图不能超过 5 MB");
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new ModelInputError("视觉测试图编码无效");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0) throw new ModelInputError("视觉测试图内容为空");
  if (bytes.length > MAX_MODEL_IMAGE_BYTES) {
    throw new ModelInputError("视觉测试图不能超过 5 MB");
  }
  const context = parseImageContext(input.context);
  return {
    mimeType: input.mimeType as ModelImageMimeType,
    dataBase64: data,
    ...(context ? { context } : {}),
  };
}

function parseImageContext(raw: unknown): ModelImageContext | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Partial<ModelImageContext>;
  const scope = input.scope === "window" || input.scope === "screen" ? input.scope : undefined;
  const observedAt = validTimestamp(input.observedAt) ? Math.round(input.observedAt!) : undefined;
  const expiresAt = validTimestamp(input.expiresAt) ? Math.round(input.expiresAt!) : undefined;
  if (!scope && observedAt === undefined && expiresAt === undefined) return undefined;
  return {
    ...(scope ? { scope } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 8_640_000_000_000_000;
}
