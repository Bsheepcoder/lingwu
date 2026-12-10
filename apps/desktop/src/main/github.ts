/**
 * GitHub API 客户端（只覆盖同步需要的几件事）。
 *
 * - 内容读写：Contents API（设置/索引/设备清单，小文件）
 * - 角色包：Releases 资产（避免仓库历史被二进制撑大）
 * - 授权：OAuth Device Flow（没有服务端，不需要 client secret）
 *
 * 网络实现由调用方注入，单元测试可以喂假的 fetch。
 */

import type { FetchLike } from "./remote-update";

const API = "https://api.github.com";
const UA = "Homeport-Sync";

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export interface GitHubFile {
  bytes: Uint8Array;
  sha: string;
}

export interface GitHubRelease {
  id: number;
  uploadUrl: string;
  assets: { id: number; name: string }[];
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

export class GitHubClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike,
  ) {}

  private async request(
    url: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string | Uint8Array;
      signal?: AbortSignal;
    } = {},
  ): Promise<Awaited<ReturnType<FetchLike>>> {
    return this.fetchImpl(url, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": UA,
        ...(init.headers ?? {}),
      },
      signal: init.signal ?? AbortSignal.timeout(20_000),
    });
  }

  async getUser(): Promise<string> {
    const res = await this.request(`${API}/user`);
    if (!res.ok) throw new GitHubError(`GitHub ${res.status}`, res.status);
    const json = (await res.json()) as { login?: unknown };
    return String(json.login ?? "");
  }

  async getFile(owner: string, repo: string, file: string, branch?: string): Promise<GitHubFile | undefined> {
    const q = branch ? `?ref=${encodeURIComponent(branch)}` : "";
    const res = await this.request(`${API}/repos/${owner}/${repo}/contents/${encodePath(file)}${q}`);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new GitHubError(`GitHub ${res.status}：${await res.text()}`, res.status);
    const json = (await res.json()) as { content?: unknown; sha?: unknown };
    const content = typeof json.content === "string" ? json.content : "";
    return {
      bytes: new Uint8Array(Buffer.from(content, "base64")),
      sha: String(json.sha ?? ""),
    };
  }

  async putFile(
    owner: string,
    repo: string,
    file: string,
    bytes: Uint8Array,
    message: string,
    branch: string,
    sha?: string,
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
    });
    if (!res.ok) throw new GitHubError(`GitHub ${res.status}：${await res.text()}`, res.status);
    const json = (await res.json()) as { content?: { sha?: unknown } };
    return String(json.content?.sha ?? "");
  }

  async getReleaseByTag(owner: string, repo: string, tag: string): Promise<GitHubRelease | undefined> {
    const res = await this.request(`${API}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new GitHubError(`GitHub ${res.status}`, res.status);
    return releaseOf(await res.json());
  }

  async createRelease(owner: string, repo: string, tag: string, name: string): Promise<GitHubRelease> {
    const res = await this.request(`${API}/repos/${owner}/${repo}/releases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tag_name: tag,
        name,
        body: "Homeport 角色包同步（由应用自动创建）",
        draft: false,
        prerelease: false,
      }),
    });
    if (res.status === 422) {
      // 已存在：直接取回来
      const existing = await this.getReleaseByTag(owner, repo, tag);
      if (existing) return existing;
    }
    if (!res.ok) throw new GitHubError(`GitHub ${res.status}：${await res.text()}`, res.status);
    return releaseOf(await res.json());
  }

  async uploadAsset(uploadUrl: string, name: string, bytes: Uint8Array): Promise<void> {
    const base = uploadUrl.replace(/\{.*\}$/, "");
    const res = await this.request(`${base}?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
    });
    if (!res.ok) throw new GitHubError(`上传资产失败 GitHub ${res.status}：${await res.text()}`, res.status);
  }

  async downloadAsset(owner: string, repo: string, assetId: number): Promise<Uint8Array> {
    const res = await this.request(`${API}/repos/${owner}/${repo}/releases/assets/${assetId}`, {
      headers: { Accept: "application/octet-stream" },
    });
    if (!res.ok) throw new GitHubError(`下载资产失败 GitHub ${res.status}`, res.status);
    return new Uint8Array(await res.arrayBuffer());
  }
}

function releaseOf(json: unknown): GitHubRelease {
  const r = json as {
    id?: unknown;
    upload_url?: unknown;
    assets?: { id?: unknown; name?: unknown }[];
  };
  return {
    id: Number(r.id ?? 0),
    uploadUrl: String(r.upload_url ?? ""),
    assets: Array.isArray(r.assets)
      ? r.assets.map((a) => ({ id: Number(a.id ?? 0), name: String(a.name ?? "") }))
      : [],
  };
}

/** 第一步：拿设备码与验证地址。 */
export async function deviceStart(clientId: string, fetchImpl: FetchLike): Promise<DeviceCode> {
  if (!clientId.trim()) {
    throw new GitHubError("未配置 GitHub OAuth App Client ID", 0);
  }
  const res = await fetchImpl("https://github.com/login/device/code", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": UA,
    },
    body: new URLSearchParams({ client_id: clientId, scope: "repo" }).toString(),
    signal: AbortSignal.timeout(20_000),
  });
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
): Promise<{ token?: string; pending?: boolean; error?: string; interval?: number }> {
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
    signal: AbortSignal.timeout(20_000),
  });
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