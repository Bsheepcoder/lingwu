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

/**
 * 拿 GitHub 错误体里的 message：状态码本身看不出原因时（比如 422），
 * 把实际理由带出来，用户和日志才有得查。过长的正文截断。
 */
function reasonOf(text: string): string {
  try {
    const json = JSON.parse(text) as { message?: unknown };
    if (typeof json.message === "string" && json.message.trim()) {
      return json.message.trim().slice(0, 200);
    }
  } catch {
    /* 不是 JSON 就按原文 */
  }
  return text.trim().slice(0, 200);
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
  ): Promise<{ defaultBranch: string; branchCreated: boolean }> {
    const repoRes = await this.request(`${API}/repos/${owner}/${repo}`);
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
      ? await this.ensureBranch(owner, repo, targetBranch, defaultBranch, bootstrap)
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
  ): Promise<boolean> {
    if (!branch) return false;
    const existing = await this.request(
      `${API}/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`,
    );
    if (existing.ok) return false;
    if (existing.status !== 404) {
      throw new GitHubError(`读取分支失败 GitHub ${existing.status}`, existing.status);
    }

    const base = defaultBranch ? await this.headOf(owner, repo, defaultBranch) : undefined;
    if (base) return this.createRef(owner, repo, branch, base);

    if (!bootstrap) {
      throw new GitHubError("仓库还是空的，需要先写入一个文件才能建分支", 409);
    }
    const initBranch = defaultBranch || (await this.defaultBranchOf(owner, repo)) || branch;
    await this.putFile(
      owner,
      repo,
      bootstrap.path,
      bootstrap.bytes,
      "lingwu: init sync",
      initBranch,
    );
    const head =
      (await this.headOf(owner, repo, initBranch)) ??
      (await this.headOf(owner, repo, await this.defaultBranchOf(owner, repo)));
    if (!head) {
      throw new GitHubError(`初始化仓库后仍找不到提交，无法创建分支「${branch}」`, 409);
    }
    if (initBranch !== branch || !(await this.headOf(owner, repo, branch))) {
      // 空仓库的首个提交可能落在默认分支上，目标分支需要从这里补建。
      await this.createRef(owner, repo, branch, head);
    }
    return true;
  }

  /** 建一条 ref；并发下别人已建好同名分支时返回 false，不报错。 */
  private async createRef(
    owner: string,
    repo: string,
    branch: string,
    sha: string,
  ): Promise<boolean> {
    const res = await this.request(`${API}/repos/${owner}/${repo}/git/refs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
    });
    if (res.ok) return true;
    if (res.status === 422) {
      const again = await this.request(
        `${API}/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`,
      );
      if (again.ok) return false;
    }
    const reason = reasonOf(await res.text());
    throw new GitHubError(
      `创建分支「${branch}」失败（GitHub ${res.status}）${reason ? `：${reason}` : ""}。请确认 Token 有仓库写入权限`,
      res.status,
    );
  }

  /** 仓库的默认分支名；拿不到返回空串。 */
  private async defaultBranchOf(owner: string, repo: string): Promise<string> {
    const res = await this.request(`${API}/repos/${owner}/${repo}`);
    if (!res.ok) return "";
    const json = (await res.json()) as { default_branch?: unknown };
    return String(json.default_branch ?? "");
  }

  /** 分支 HEAD 的提交 sha；分支或仓库还没有提交时返回 undefined。 */
  private async headOf(owner: string, repo: string, branch: string): Promise<string | undefined> {
    const res = await this.request(
      `${API}/repos/${owner}/${repo}/git/ref/heads/${encodePath(branch)}`,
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
        body: "灵坞角色包同步（由应用自动创建）",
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
