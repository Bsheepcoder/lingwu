/**
 * 用户模型配置与能力状态的共享契约。
 *
 * 这里只包含可回显、可推送的状态；凭据正文永远不进入这些结构。
 */

export const OPENAI_COMPATIBLE_ADAPTER_ID = "openai-compatible" as const;
export type ModelAdapterId = typeof OPENAI_COMPATIBLE_ADAPTER_ID;

function isLoopbackModelHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/** 服务地址是否指向本机回环；只有解析成功的 http(s) URL 才算。 */
export function isLoopbackModelBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      isLoopbackModelHostname(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

/** 远程模型服务必须提供凭据；本机回环服务允许留空。 */
export function modelRequiresCredential(baseUrl: string | undefined): boolean {
  return !isLoopbackModelBaseUrl(baseUrl);
}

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
  /** 当前服务地址是否必须提供凭据；本机回环服务允许留空。 */
  credentialRequired?: boolean;
  config?: ModelConfigView;
  capabilities: Record<ModelCapabilityKey, ModelCapabilityState>;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type ModelOperation =
  | "probe:text"
  | "probe:structured"
  | "probe:vision"
  | "chat"
  | "propose"
  | "describe"
  | "feed"
  | "models";

export interface ModelCallEvent {
  operation: ModelOperation;
  ok: boolean;
  usage?: ModelUsage;
  error?: string;
  model?: string;
}

export interface ModelConfigInput {
  baseUrl: string;
  model: string;
}

export interface ModelListInput {
  baseUrl?: string;
  /** 仅用于这一次请求，不保存、不回显、不进入日志。 */
  credential?: string;
}

export const MODEL_INPUT_MODALITIES = ["text", "image", "audio", "video", "pdf"] as const;
export type ModelInputModality = (typeof MODEL_INPUT_MODALITIES)[number];

export interface ModelListEntry {
  id: string;
  /** 服务声明的输入模态；未声明时保持 undefined，不猜测。 */
  inputModalities?: ModelInputModality[];
  /** 仅当模型声明支持 image 输入时为 true。 */
  supportsVision?: boolean;
}

export interface ModelListResult {
  ok: boolean;
  models: string[];
  /** 服务在 /models 中声明了模态信息时，按同一顺序附带白名单字段。 */
  entries?: ModelListEntry[];
  message?: string;
}

export const MODEL_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ModelImageMimeType = (typeof MODEL_IMAGE_MIME_TYPES)[number];

export type ImageCaptureScope = "window" | "screen";

/**
 * 经授权画面的可信元数据。
 *
 * 只包含主进程生成的固定结构与时间；窗口标题、目标 id 等外部文本不进入模型提示词。
 */
export interface ModelImageContext {
  scope?: ImageCaptureScope;
  observedAt?: number;
  expiresAt?: number;
}

export interface ModelImageInput {
  mimeType: ModelImageMimeType;
  dataBase64: string;
  /** 仅本轮请求使用，不写入历史、不落盘。 */
  context?: ModelImageContext;
}

export interface ObservationSummaryContext {
  scope: ImageCaptureScope;
}
