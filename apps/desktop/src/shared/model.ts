/**
 * 用户模型配置与能力状态的共享契约。
 *
 * 这里只包含可回显、可推送的状态；凭据正文永远不进入这些结构。
 */

export const OPENAI_COMPATIBLE_ADAPTER_ID = "openai-compatible" as const;
export type ModelAdapterId = typeof OPENAI_COMPATIBLE_ADAPTER_ID;

export const MODEL_CAPABILITIES = ["text", "structured", "vision"] as const;
export type ModelCapabilityKey = (typeof MODEL_CAPABILITIES)[number];
export type ModelCapabilityStatus = "unverified" | "verified" | "failed";

export interface ModelCapabilityState {
  status: ModelCapabilityStatus;
  checkedAt?: number;
  error?: string;
}

export interface ModelConfigView {
  adapterId: ModelAdapterId;
  /** 不含用户信息、查询串或片段的 OpenAI-compatible 服务基址。 */
  baseUrl: string;
  model: string;
}

export type ModelCredentialState = "missing" | "stored" | "unavailable" | "error";

export interface ModelStatus {
  configured: boolean;
  /** 配置文件是否存在但无法读取/解析；不会自动用默认值覆盖。 */
  configError?: string;
  hasCredential: boolean;
  credentialState: ModelCredentialState;
  credentialError?: string;
  config?: ModelConfigView;
  capabilities: Record<ModelCapabilityKey, ModelCapabilityState>;
}

export interface ModelConfigInput {
  baseUrl: string;
  model: string;
}

export const MODEL_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ModelImageMimeType = (typeof MODEL_IMAGE_MIME_TYPES)[number];

export interface ModelImageInput {
  mimeType: ModelImageMimeType;
  dataBase64: string;
}
