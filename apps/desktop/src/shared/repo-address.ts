/**
 * 同步仓库地址的解析。
 *
 * 用户只需要粘贴 GitHub 常见写法，内部仍然存 owner/repo：
 *  - `https://github.com/owner/repo`
 *  - `https://github.com/owner/repo.git`
 *  - `git@github.com:owner/repo.git`
 *  - `owner/repo`
 *
 * 只做语法解析，不联网；纯函数，单测直接打。
 */

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

export interface RepoRef {
  owner: string;
  repo: string;
}

export function parseRepoAddress(input: unknown): RepoRef | undefined {
  if (typeof input !== "string") return undefined;
  let value = input.trim();
  if (!value) return undefined;

  value = value
    .replace(/^git@github\.com:/i, "")
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");

  const parts = value.split("/").filter(Boolean);
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts;
  if (!owner || !repo || !OWNER_RE.test(owner) || !REPO_RE.test(repo)) return undefined;
  return { owner, repo };
}

/** 展示给用户看的规范地址；没有配置时返回空串。 */
export function repoAddressOf(owner: string | undefined, repo: string | undefined): string {
  return owner && repo ? `https://github.com/${owner}/${repo}` : "";
}
