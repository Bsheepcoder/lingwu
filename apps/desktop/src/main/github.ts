/**
 * GitHub API 客户端（只覆盖同步需要的几件事）。
 *
 * - 内容读写：Contents API（设置/索引/设备清单，小文件）
 * - 角色包：Releases 资产（避免仓库历史被二进制撑大）
 * - 授权：OAuth Device Flow（没有服务端，不需要 client secret）
 *
 * 网络实现由调用方注入，单元测试可以喂假的 fetch。
 */

import type { FetchLike, FetchResponse } from "./remote-update";
import { DEFAULT_ZIP_LIMITS } from "./zip-safe";

const API = "https://api.github.com";
const UA = "Lingwu-Sync";
/**
 * 下载上限与角色包解压上限对齐：下载后要在内存里解压，超过解压上限的包
 * 本来也装不进去，没必要先把它整个读进内存。
 */
const MAX_ASSET_BYTES = DEFAULT_ZIP_LIMITS.maxTotalBytes;
const MAX_ASSET_MB = Math.round(MAX_ASSET_BYTES / 1024 / 1024);

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly attempts = 1,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export type GitHubRetryMode = "read" | "idempotent-write" | "non-idempotent-write";
export type GitHubRequestFailureReason = "http" | "network" | "timeout";

export interface GitHubRequestEvent {
  kind: "retry" | "failed";
  method: string;
  endpoint: string;
  label: string;
  attempt: number;
  maxAttempts: number;
  reason: GitHubRequestFailureReason;
  status?: number;
  message: string;
  delayMs?: number;
  willRetry: boolean;
}

export interface GitHubRetryOptions {
  /** 最多尝试次数，包含首次请求。 */
  attempts?: number;
  /** 指数退避基数：第 1 次重试等待 base，第 2 次等待 2×base。 */
  baseDelayMs?: number;
  /** 单次退避与 Retry-After 的等待上限。 */
  maxDelayMs?: number;
  /** 单次请求超时；每次重试重新计时。 */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** 脱敏后的重试与最终失败事件，不包含请求头或令牌。 */
  onRequest?: (event: GitHubRequestEvent) => void;
}

interface RequestPolicy {
  label: string;
  mode: GitHubRetryMode;
  /** 业务上预期会出现的非成功状态（如读取不到文件时的 404），不算请求故障。 */
  expectedStatuses?: readonly number[];
}

interface NormalizedRetryOptions {
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  onRequest?: (event: GitHubRequestEvent) => void;
}

export interface GitHubFile {
  bytes: Uint8Array;
  sha: string;
}

export interface GitHubRelease {
  id: number;
  uploadUrl: string;
  assets: { id: number; name: string; digest?: string; size?: number }[];
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

function encodePath(file: string): string {
  return file.split("/").map(encodeURIComponent).join("/");
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 拿 GitHub 错误体里的 message：状态码本身看不出原因时（比如 422），
 * 把实际理由带出来，用户和日志才有得查。过长的正文截断。
 */
function reasonOf(text: string, token?: string): string {
  let detail = text.trim();
  try {
    const json = JSON.parse(detail) as { message?: unknown };
    if (typeof json.message === "string" && json.message.trim()) {
      detail = json.message.trim();
    }
  } catch {
    /* 不是 JSON 就按原文 */
  }
  return redactDiagnosticText(detail, token, 200);
}

const DIAGNOSTIC_BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const DIAGNOSTIC_GITHUB_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g;

function redactDiagnosticText(text: string, token?: string, maxLength = 400): string {
  let output = token && token.length >= 8 ? text.split(token).join("[redacted]") : text;
  return output
    .replace(DIAGNOSTIC_BEARER, "Bearer [redacted]")
    .replace(DIAGNOSTIC_GITHUB_TOKEN, "[redacted-token]")
    .slice(0, maxLength);
}

function endpointOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split("?")[0] ?? url;
  }
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.aborted && signal.reason instanceof Error) return signal.reason;
  const error = new Error("请求已取消");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

async function sleepUnlessAborted(
  ms: number,
  signal: AbortSignal | undefined,
  sleepImpl: (ms: number) => Promise<void>,
): Promise<void> {
  throwIfAborted(signal);
  if (ms <= 0) return;
  if (!signal) {
    await sleepImpl(ms);
    throwIfAborted(signal);
    return;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([sleepImpl(ms), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
  throwIfAborted(signal);
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * 写请求只有在重复执行不会制造第二份结果时才自动重试：
 * - read：任意次读取；
 * - idempotent-write：带 sha 的条件写，或由 tag/ref 唯一性保护且已有 409/422 对账；
 * - non-idempotent-write：例如资产上传，只在服务器明确拒绝的 429 下重试。
 */
function retryAllowedForStatus(mode: GitHubRetryMode, status: number): boolean {
  if (!isTransientStatus(status)) return false;
  if (mode === "non-idempotent-write") return status === 429;
  return true;
}

function retryAllowedForTransport(mode: GitHubRetryMode): boolean {
  return mode !== "non-idempotent-write";
}

function parseRetryAfter(
  res: FetchResponse,
  now: number,
  maxDelayMs: number,
): number | undefined {
  const raw = res.headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, maxDelayMs);
  }
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(Math.max(at - now, 0), maxDelayMs);
  return undefined;
}

async function responseDetail(res: FetchResponse, token?: string): Promise<string> {
  try {
    return reasonOf(await res.text(), token);
  } catch {
    return "";
  }
}

function boundedNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): number {
  const candidate = value === undefined ? fallback : value;
  if (!Number.isFinite(candidate)) return fallback;
  const normalized = integer ? Math.floor(candidate) : candidate;
  return Math.min(max, Math.max(min, normalized));
}

function withAttempts(message: string, attempts: number): string {
  return attempts > 1 ? `${message}（已尝试 ${attempts} 次）` : message;
}

export class GitHubClient {
  private readonly retry: NormalizedRetryOptions;

  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike,
    retry: GitHubRetryOptions = {},
  ) {
    this.retry = {
      attempts: boundedNumber(retry.attempts, 3, 1, 10, true),
      baseDelayMs: boundedNumber(retry.baseDelayMs, 500, 0, 2_147_483_647),
      maxDelayMs: boundedNumber(retry.maxDelayMs, 30_000, 0, 2_147_483_647),
      timeoutMs: boundedNumber(retry.timeoutMs, 20_000, 1, 2_147_483_647),
      sleep: retry.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
      now: retry.now ?? Date.now,
      ...(retry.onRequest ? { onRequest: retry.onRequest } : {}),
    };
  }

  private notify(event: GitHubRequestEvent): void {
    if (!this.retry.onRequest) return;
    try {
      this.retry.onRequest({
        ...event,
        message: redactDiagnosticText(event.message, this.token),
      });
    } catch {
      /* 诊断回调失败不能影响同步 */
    }
  }

  private backoffMs(attempt: number): number {
    return Math.min(
      this.retry.baseDelayMs * 2 ** Math.max(0, attempt - 1),
      this.retry.maxDelayMs,
    );
  }

  private async request(
    url: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string | Uint8Array;
      signal?: AbortSignal;
    } = {},
    policy: RequestPolicy = { label: "GitHub 请求", mode: "read" },
  ): Promise<FetchResponse> {
    const method = (init.method ?? "GET").toUpperCase();
    const endpoint = endpointOf(url);
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": UA,
      ...(init.headers ?? {}),
    };
    const maxAttempts = this.retry.attempts;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      throwIfAborted(init.signal);
      const timeout = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        timeout.abort();
      }, this.retry.timeoutMs);
      const requestSignal = init.signal
        ? AbortSignal.any([init.signal, timeout.signal])
        : timeout.signal;
      let res: FetchResponse;
      let responseArrived = false;
      try {
        res = await this.fetchImpl(url, {
          ...init,
          headers,
          signal: requestSignal,
        });
        responseArrived = true;
      } catch (error) {
        if (init.signal?.aborted) throw abortError(init.signal);
        const reason: GitHubRequestFailureReason = timedOut ? "timeout" : "network";
        const message = `${policy.label}失败：${
          reason === "timeout"
            ? "请求超时"
            : redactDiagnosticText(messageOf(error), this.token)
        }`;
        if (attempt < maxAttempts && retryAllowedForTransport(policy.mode)) {
          const delayMs = this.backoffMs(attempt);
          this.notify({
            kind: "retry",
            method,
            endpoint,
            label: policy.label,
            attempt,
            maxAttempts,
            reason,
            message,
            delayMs,
            willRetry: true,
          });
          await sleepUnlessAborted(delayMs, init.signal, this.retry.sleep);
          continue;
        }
        this.notify({
          kind: "failed",
          method,
          endpoint,
          label: policy.label,
          attempt,
          maxAttempts,
          reason,
          message: withAttempts(message, attempt),
          willRetry: false,
        });
        throw new GitHubError(
          redactDiagnosticText(withAttempts(message, attempt), this.token),
          0,
          attempt,
        );
      } finally {
        if (responseArrived) timer.unref?.();
        else clearTimeout(timer);
      }

      if (init.signal?.aborted) throw abortError(init.signal);
      if (res.ok) return res;
      if (!retryAllowedForStatus(policy.mode, res.status)) {
        if (!isTransientStatus(res.status)) {
          if (!policy.expectedStatuses?.includes(res.status)) {
            this.notify({
              kind: "failed",
              method,
              endpoint,
              label: policy.label,
              attempt,
              maxAttempts,
              reason: "http",
              status: res.status,
              message: `${policy.label}失败（GitHub ${res.status}）`,
              willRetry: false,
            });
          }
          return res;
        }
        const detail = await responseDetail(res, this.token);
        throwIfAborted(init.signal);
        const message = `${policy.label}失败（GitHub ${res.status}）${
          detail ? `：${detail}` : ""
        }`;
        this.notify({
          kind: "failed",
          method,
          endpoint,
          label: policy.label,
          attempt,
          maxAttempts,
          reason: "http",
          status: res.status,
          message,
          willRetry: false,
        });
        throw new GitHubError(redactDiagnosticText(message, this.token), res.status, attempt);
      }

      const detail = await responseDetail(res, this.token);
      throwIfAborted(init.signal);
      const message = `${policy.label}失败（GitHub ${res.status}）${
        detail ? `：${detail}` : ""
      }`;
      const serverDelay = parseRetryAfter(res, this.retry.now(), this.retry.maxDelayMs);
      if (attempt < maxAttempts) {
        const delayMs = serverDelay ?? this.backoffMs(attempt);
        this.notify({
          kind: "retry",
          method,
          endpoint,
          label: policy.label,
          attempt,
          maxAttempts,
          reason: "http",
          status: res.status,
          message,
          delayMs,
          willRetry: true,
        });
        await sleepUnlessAborted(delayMs, init.signal, this.retry.sleep);
        continue;
      }
      this.notify({
        kind: "failed",
        method,
        endpoint,
        label: policy.label,
        attempt,
        maxAttempts,
        reason: "http",
        status: res.status,
        message: withAttempts(message, attempt),
        ...(serverDelay !== undefined ? { delayMs: serverDelay } : {}),
        willRetry: false,
      });
      throw new GitHubError(
        redactDiagnosticText(withAttempts(message, attempt), this.token),
        res.status,
        attempt,
        serverDelay,
      );
    }
    throw new GitHubError(`${policy.label}失败`, 0, maxAttempts);
  }

  async getUser(signal?: AbortSignal): Promise<string> {
    const res = await this.request(
      `${API}/user`,
      { signal },
      { label: "读取 GitHub 用户", mode: "read" },
    );
    if (!res.ok) {
      const detail = await responseDetail(res, this.token);
      throw new GitHubError(
        `读取 GitHub 用户失败（GitHub ${res.status}）${detail ? `：${detail}` : ""}`,
        res.status,
      );
    }
    const json = (await res.json()) as { login?: unknown };
    return String(json.login ?? "");
  }

  async getFile(
    owner: string,
    repo: string,
    file: string,
    branch?: string,
    signal?: AbortSignal,
  ): Promise<GitHubFile | undefined> {
    const q = branch ? `?ref=${encodeURIComponent(branch)}` : "";
    const res = await this.request(
      `${API}/repos/${owner}/${repo}/contents/${encodePath(file)}${q}`,
      { signal },
      { label: `读取云端文件 ${file}`, mode: "read", expectedStatuses: [404] },
    );
    if (res.status === 404) return undefined;
    if (!res.ok) {
      const detail = await responseDetail(res, this.token);
      throw new GitHubError(`GitHub ${res.status}${detail ? `：${detail}` : ""}`, res.status);
    }
    const json = (await res.json()) as { content?: unknown; sha?: unknown };
    const content = typeof json.content === "string" ? json.content : "";
    return {
      bytes: new Uint8Array(Buffer.from(content, "base64")),
      sha: String(json.sha ?? ""),
    };
  }

  /**
   * 测试仓库与分支是否可达。
   *
   * 读两个端点：仓库本身（含当前 Token 的 push 权限）与分支。分支不存在时**直接创建**——
   * 同步分支通常是用户为了同步新起的名字，没必要先让人去网页上点一遍。
   * 错误文案直接给人看，不把 GitHub 的英文原文丢到界面上。
   */
  async checkRepo(
    owner: string,
    repo: string,
    branch: string,
    bootstrap?: { path: string; bytes: Uint8Array },
    signal?: AbortSignal,
  ): Promise<{ defaultBranch: string; branchCreated: boolean }> {
    const repoRes = await this.request(
      `${API}/repos/${owner}/${repo}`,
      { signal },
      { label: `读取仓库 ${owner}/${repo}`, mode: "read" },
    );
    if (repoRes.status === 401) throw new GitHubError("Token 无效或已过期（401）", 401);
    if (repoRes.status === 403) {
      throw new GitHubError("Token 权限不足，需要仓库读写权限（403）", 403);
    }
    if (repoRes.status === 404) {
      throw new GitHubError(`仓库 ${owner}/${repo} 不存在，或当前 Token 无权访问`, 404);
    }
    if (!repoRes.ok) throw new GitHubError(`GitHub ${repoRes.status}`, repoRes.status);
    const repoJson = (await repoRes.json()) as {
      default_branch?: unknown;
      permissions?: { push?: unknown };
    };
    const defaultBranch = String(repoJson.default_branch ?? "");
    if (repoJson.permissions && repoJson.permissions.push === false) {
      throw new GitHubError("Token 只有读权限，需要仓库写入权限", 403);
    }

    const targetBranch = branch || defaultBranch;
    const branchCreated = targetBranch
      ? await this.ensureBranch(owner, repo, targetBranch, defaultBranch, bootstrap, signal)
      : false;
    return { defaultBranch, branchCreated };
  }

  /**
   * 确保分支存在；没有就从默认分支的 HEAD 建一条。返回是否新建。
   *
   * 空仓库没有提交可作起点，Git Data API 会直接 409；只能先用 Contents API 写入
   * 一个文件（调用方给首个同步文件）完成初始化，再按需补建目标分支。
   */
  async ensureBranch(
    owner: string,
    repo: string,
    branch: string,
    defaultBranch = "",
    bootstrap?: { path: string; bytes: Uint8Array },
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!branch) return false;
    const existing = await this.request(
      `${API}/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`,
      { signal },
      { label: `读取同步分支 ${branch}`, mode: "read", expectedStatuses: [404] },
    );
    if (existing.ok) return false;
    if (existing.status !== 404) {
      throw new GitHubError(`读取分支失败 GitHub ${existing.status}`, existing.status);
    }

    const base = defaultBranch ? await this.headOf(owner, repo, defaultBranch, signal) : undefined;
    if (base) return this.createRef(owner, repo, branch, base, signal);

    if (!bootstrap) {
      throw new GitHubError("仓库还是空的，需要先写入一个文件才能建分支", 409);
    }
    const initBranch = defaultBranch || (await this.defaultBranchOf(owner, repo, signal)) || branch;
    // 上一次初始化可能已经写入成功但响应丢失；有提交就直接复用，不重复创建文件。
    let head = await this.headOf(owner, repo, initBranch, signal);
    if (!head) {
      await this.putFile(
        owner,
        repo,
        bootstrap.path,
        bootstrap.bytes,
        "lingwu: init sync",
        initBranch,
        undefined,
        signal,
      );
      head = await this.headOf(owner, repo, initBranch, signal);
    }
    head ??= await this.headOf(owner, repo, await this.defaultBranchOf(owner, repo, signal), signal);
    if (!head) {
      throw new GitHubError(`初始化仓库后仍找不到提交，无法创建分支「${branch}」`, 409);
    }
    if (initBranch !== branch || !(await this.headOf(owner, repo, branch, signal))) {
      // 空仓库的首个提交可能落在默认分支上，目标分支需要从这里补建。
      await this.createRef(owner, repo, branch, head, signal);
    }
    return true;
  }

  /** 建一条 ref；并发下别人已建好同名分支时返回 false，不报错。 */
  private async createRef(
    owner: string,
    repo: string,
    branch: string,
    sha: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const res = await this.request(`${API}/repos/${owner}/${repo}/git/refs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
      signal,
    }, {
      label: `创建分支「${branch}」`,
      mode: "idempotent-write",
      expectedStatuses: [422],
    });
    if (res.ok) return true;
    if (res.status === 422) {
      const again = await this.request(
        `${API}/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`,
        { signal },
        {
          label: `确认分支「${branch}」是否已存在`,
          mode: "read",
          expectedStatuses: [404],
        },
      );
      if (again.ok) return false;
    }
    const reason = reasonOf(await res.text(), this.token);
    throw new GitHubError(
      `创建分支「${branch}」失败（GitHub ${res.status}）${reason ? `：${reason}` : ""}。请确认 Token 有仓库写入权限`,
      res.status,
    );
  }

  /** 仓库的默认分支名；拿不到返回空串。 */
  private async defaultBranchOf(
    owner: string,
    repo: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const res = await this.request(
      `${API}/repos/${owner}/${repo}`,
      { signal },
      { label: "读取默认分支", mode: "read", expectedStatuses: [404] },
    );
    if (!res.ok) return "";
    const json = (await res.json()) as { default_branch?: unknown };
    return String(json.default_branch ?? "");
  }

  /** 分支 HEAD 的提交 sha；分支或仓库还没有提交时返回 undefined。 */
  private async headOf(
    owner: string,
    repo: string,
    branch: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const res = await this.request(
      `${API}/repos/${owner}/${repo}/git/ref/heads/${encodePath(branch)}`,
      { signal },
      { label: `读取分支 ${branch} 的 HEAD`, mode: "read", expectedStatuses: [404, 409] },
    );
    if (res.status === 404 || res.status === 409) return undefined;
    if (!res.ok) throw new GitHubError(`读取分支 ${branch} 失败 GitHub ${res.status}`, res.status);
    const json = (await res.json()) as { object?: { sha?: unknown } };
    const sha = String(json.object?.sha ?? "");
    return sha || undefined;
  }

  async putFile(
    owner: string,
    repo: string,
    file: string,
    bytes: Uint8Array,
    message: string,
    branch: string,
    sha?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const body = JSON.stringify({
      message,
      content: Buffer.from(bytes).toString("base64"),
      branch,
      ...(sha ? { sha } : {}),
    });
    const res = await this.request(`${API}/repos/${owner}/${repo}/contents/${encodePath(file)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body,
      signal,
    }, {
      label: `写入云端文件 ${file}`,
      mode: sha ? "idempotent-write" : "non-idempotent-write",
      expectedStatuses: [409, 422],
    });
    if (!res.ok) {
      const detail = await responseDetail(res, this.token);
      throw new GitHubError(`GitHub ${res.status}${detail ? `：${detail}` : ""}`, res.status);
    }
    const json = (await res.json()) as { content?: { sha?: unknown } };
    return String(json.content?.sha ?? "");
  }

  async getReleaseByTag(
    owner: string,
    repo: string,
    tag: string,
    signal?: AbortSignal,
  ): Promise<GitHubRelease | undefined> {
    const res = await this.request(
      `${API}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`,
      { signal },
      { label: `读取 Release ${tag}`, mode: "read", expectedStatuses: [404] },
    );
    if (res.status === 404) return undefined;
    if (!res.ok) {
      const detail = await responseDetail(res, this.token);
      throw new GitHubError(`GitHub ${res.status}${detail ? `：${detail}` : ""}`, res.status);
    }
    return releaseOf(await res.json());
  }

  async createRelease(
    owner: string,
    repo: string,
    tag: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<GitHubRelease> {
    const res = await this.request(`${API}/repos/${owner}/${repo}/releases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tag_name: tag,
        name,
        body: "灵坞角色包同步（由应用自动创建）",
        draft: false,
        prerelease: false,
      }),
      signal,
    }, {
      label: `创建 Release ${tag}`,
      mode: "idempotent-write",
      expectedStatuses: [422],
    });
    if (res.status === 422) {
      // 已存在：直接取回来
      const existing = await this.getReleaseByTag(owner, repo, tag, signal);
      if (existing) return existing;
    }
    if (!res.ok) {
      const detail = await responseDetail(res, this.token);
      throw new GitHubError(`GitHub ${res.status}${detail ? `：${detail}` : ""}`, res.status);
    }
    return releaseOf(await res.json());
  }

  async uploadAsset(
    uploadUrl: string,
    name: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    const base = uploadUrl.replace(/\{.*\}$/, "");
    const res = await this.request(`${base}?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
      signal,
    }, { label: `上传资产 ${name}`, mode: "non-idempotent-write" });
    if (!res.ok) {
      const detail = await responseDetail(res, this.token);
      throw new GitHubError(
        `上传资产失败 GitHub ${res.status}${detail ? `：${detail}` : ""}`,
        res.status,
      );
    }
  }

  async downloadAsset(
    owner: string,
    repo: string,
    assetId: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const res = await this.request(`${API}/repos/${owner}/${repo}/releases/assets/${assetId}`, {
      headers: { Accept: "application/octet-stream" },
      signal,
    }, { label: `下载资产 ${assetId}`, mode: "read" });
    if (!res.ok) throw new GitHubError(`下载资产失败 GitHub ${res.status}`, res.status);
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_ASSET_BYTES) {
      throw new GitHubError(`角色包超过 ${MAX_ASSET_MB}MB 上限`, 413);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_ASSET_BYTES) {
      throw new GitHubError(`角色包超过 ${MAX_ASSET_MB}MB 上限`, 413);
    }
    return bytes;
  }
}

function releaseOf(json: unknown): GitHubRelease {
  const r = json as {
    id?: unknown;
    upload_url?: unknown;
    assets?: { id?: unknown; name?: unknown; digest?: unknown; size?: unknown }[];
  };
  return {
    id: Number(r.id ?? 0),
    uploadUrl: String(r.upload_url ?? ""),
    assets: Array.isArray(r.assets)
      ? r.assets.map((a) => ({
          id: Number(a.id ?? 0),
          name: String(a.name ?? ""),
          ...(typeof a.digest === "string" && a.digest.trim()
            ? { digest: a.digest.trim() }
            : {}),
          ...(typeof a.size === "number" && Number.isFinite(a.size) && a.size >= 0
            ? { size: a.size }
            : {}),
        }))
      : [],
  };
}

/** 第一步：拿设备码与验证地址。 */
export async function deviceStart(
  clientId: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<DeviceCode> {
  if (!clientId.trim()) {
    throw new GitHubError("未配置 GitHub OAuth App Client ID", 0);
  }
  throwIfAborted(signal);
  const timeout = AbortSignal.timeout(20_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetchImpl("https://github.com/login/device/code", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": UA,
    },
    body: new URLSearchParams({ client_id: clientId, scope: "repo" }).toString(),
    signal: requestSignal,
  });
  throwIfAborted(signal);
  if (!res.ok) throw new GitHubError(`GitHub 授权失败 ${res.status}`, res.status);
  const json = (await res.json()) as Record<string, unknown>;
  if (json.error) throw new GitHubError(String(json.error_description ?? json.error), 0);
  return {
    deviceCode: String(json.device_code ?? ""),
    userCode: String(json.user_code ?? ""),
    verificationUri: String(json.verification_uri ?? "https://github.com/login/device"),
    expiresIn: Number(json.expires_in ?? 900),
    interval: Number(json.interval ?? 5),
  };
}

/** 第二步：轮询。返回 token 表示成功；pending 表示继续等。 */
export async function devicePoll(
  clientId: string,
  deviceCode: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<{ token?: string; pending?: boolean; error?: string; interval?: number }> {
  throwIfAborted(signal);
  const timeout = AbortSignal.timeout(20_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetchImpl("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": UA,
    },
    body: new URLSearchParams({
      client_id: clientId,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    signal: requestSignal,
  });
  throwIfAborted(signal);
  if (!res.ok) return { error: `GitHub ${res.status}` };
  const json = (await res.json()) as Record<string, unknown>;
  if (typeof json.access_token === "string") return { token: json.access_token };
  const error = String(json.error ?? "");
  if (error === "authorization_pending" || error === "slow_down") {
    return { pending: true, interval: Number(json.interval ?? 0) || undefined };
  }
  return { error: String(json.error_description ?? (error || "授权失败")) };
}

export { messageOf };
