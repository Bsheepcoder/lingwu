import assert from "node:assert/strict";
import { test } from "node:test";

import { GitHubClient, GitHubError, devicePoll, deviceStart } from "../dist/main/github.js";

function response(json, { status = 200, bytes } = {}) {
  const buf = bytes ?? new TextEncoder().encode(JSON.stringify(json ?? {}));
  return {
    ok: status >= 200 && status < 300,
    status,
    url: "https://api.github.com/x",
    headers: { get: () => String(buf.byteLength) },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    json: async () => JSON.parse(new TextDecoder().decode(buf)),
    text: async () => new TextDecoder().decode(buf),
  };
}

test("device flow：请求带 client_id，解析设备码", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, body: String(init.body) };
    return response({
      device_code: "dev",
      user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device",
      expires_in: 900,
      interval: 5,
    });
  };
  const code = await deviceStart("cid", fetchImpl);
  assert.match(seen.url, /github\.com\/login\/device\/code/);
  assert.match(seen.body, /client_id=cid/);
  assert.equal(code.userCode, "ABCD-1234");
  assert.equal(code.interval, 5);
});

test("device flow：pending 与 token", async () => {
  const pending = await devicePoll("cid", "dev", async () =>
    response({ error: "authorization_pending" }),
  );
  assert.equal(pending.pending, true);

  const ok = await devicePoll("cid", "dev", async () =>
    response({ access_token: "tok" }),
  );
  assert.equal(ok.token, "tok");
});

test("Contents：读文件（base64）与 404", async () => {
  let seen;
  const client = new GitHubClient("t", async (url, init) => {
    seen = { url, auth: init.headers.Authorization };
    return response({ content: Buffer.from("hello").toString("base64"), sha: "s1" });
  });
  const file = await client.getFile("o", "r", "sync/settings.json", "main");
  assert.match(seen.url, /repos\/o\/r\/contents\/sync\/settings\.json\?ref=main/);
  assert.equal(seen.auth, "Bearer t");
  assert.equal(new TextDecoder().decode(file.bytes), "hello");
  assert.equal(file.sha, "s1");

  const missing = new GitHubClient("t", async () => response({}, { status: 404 }));
  assert.equal(await missing.getFile("o", "r", "x"), undefined);
});

test("Contents：写文件带 sha，冲突抛 GitHubError", async () => {
  let body;
  const client = new GitHubClient("t", async (_url, init) => {
    body = JSON.parse(String(init.body));
    return response({ content: { sha: "s2" } });
  });
  const sha = await client.putFile(
    "o",
    "r",
    "sync/settings.json",
    new TextEncoder().encode("{}"),
    "msg",
    "main",
    "s1",
  );
  assert.equal(sha, "s2");
  assert.equal(body.sha, "s1");
  assert.equal(body.branch, "main");

  const conflict = new GitHubClient("t", async () => response({}, { status: 409 }));
  await assert.rejects(
    () => conflict.putFile("o", "r", "x", new Uint8Array(), "m", "main"),
    (e) => e instanceof GitHubError && e.status === 409,
  );
});

test("Releases：取 release 与资产", async () => {
  const client = new GitHubClient("t", async () =>
    response({
      id: 1,
      upload_url: "https://uploads.github.com/repos/o/r/releases/1/assets{?name,label}",
      assets: [{ id: 9, name: "fish-1.0.0.petpkg" }],
    }),
  );
  const rel = await client.getReleaseByTag("o", "r", "pack-fish-v1.0.0");
  assert.equal(rel.id, 1);
  assert.match(rel.uploadUrl, /uploads\.github\.com/);
  assert.equal(rel.assets[0].name, "fish-1.0.0.petpkg");
});

test("checkRepo：仓库与分支可读；仓库 404 说清是无权访问", async () => {
  const seen = [];
  const ok = new GitHubClient("t", async (url) => {
    seen.push(url);
    return url.includes("/branches/")
      ? response({ name: "dev" })
      : response({ default_branch: "main" });
  });
  const info = await ok.checkRepo("o", "r", "dev");
  assert.equal(info.defaultBranch, "main");
  assert.equal(info.branchCreated, false);
  assert.ok(seen.some((u) => u.includes("/repos/o/r/branches/dev")));

  const noRepo = new GitHubClient("t", async () => response({}, { status: 404 }));
  await assert.rejects(
    () => noRepo.checkRepo("o", "r", "main"),
    (e) => e instanceof GitHubError && e.status === 404 && /无权访问/.test(e.message),
  );
});

test("checkRepo：分支不存在时从默认分支 HEAD 建一条，而不是报错", async () => {
  const calls = [];
  const client = new GitHubClient("t", async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/repos/o/r")) return response({ default_branch: "main" });
    if (url.includes("/branches/sync")) return response({}, { status: 404 });
    if (url.includes("/git/ref/heads/main")) return response({ object: { sha: "abc123" } });
    if (url.endsWith("/git/refs")) return response({ ref: "refs/heads/sync" });
    throw new Error(`unexpected ${url}`);
  });
  const info = await client.checkRepo("o", "r", "sync");
  assert.equal(info.branchCreated, true);
  const created = calls.find((c) => c.method === "POST");
  assert.match(created.url, /repos\/o\/r\/git\/refs$/);
  assert.deepEqual(created.body, { ref: "refs/heads/sync", sha: "abc123" });
});

test("ensureBranch：空仓库用 Contents API 写首个文件，再从默认分支补建目标分支", async () => {
  const calls = [];
  const bootstrap = {
    path: "sync/index.json",
    bytes: new TextEncoder().encode('{"schema":1,"characters":{}}'),
  };
  const client = new GitHubClient("t", async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("/branches/sync")) return response({}, { status: 404 });
    if (url.includes("/git/ref/heads/main")) {
      return calls.some((c) => c.method === "PUT")
        ? response({ object: { sha: "init-1" } })
        : response({}, { status: 409 });
    }
    if (url.includes("/contents/sync/index.json")) return response({ content: { sha: "blob" } });
    if (url.endsWith("/git/refs")) return response({ ref: "refs/heads/sync" });
    throw new Error(`unexpected ${url}`);
  });
  assert.equal(await client.ensureBranch("o", "r", "sync", "main", bootstrap), true);
  const put = calls.find((c) => c.method === "PUT");
  assert.match(put.url, /repos\/o\/r\/contents\/sync\/index\.json$/);
  assert.equal(put.body.branch, "main");
  assert.equal(
    new TextDecoder().decode(Buffer.from(put.body.content, "base64")),
    '{"schema":1,"characters":{}}',
  );
  const ref = calls.find((c) => c.method === "POST" && c.url.endsWith("/git/refs"));
  assert.deepEqual(ref.body, { ref: "refs/heads/sync", sha: "init-1" });
});

test("ensureBranch：同步分支就是默认分支时，首个提交落上去即可", async () => {
  let putDone = false;
  const client = new GitHubClient("t", async (url, init) => {
    if (url.includes("/branches/main")) return response({}, { status: 404 });
    if (url.endsWith("/repos/o/r")) return response({ default_branch: "main" });
    if (url.includes("/git/ref/heads/main")) {
      return putDone ? response({ object: { sha: "init-1" } }) : response({}, { status: 409 });
    }
    if (url.includes("/contents/sync/index.json") && init.method === "PUT") {
      putDone = true;
      return response({ content: { sha: "blob" } });
    }
    throw new Error(`unexpected ${url}`);
  });
  assert.equal(
    await client.ensureBranch("o", "r", "main", "", {
      path: "sync/index.json",
      bytes: new TextEncoder().encode("{}"),
    }),
    true,
  );
  assert.equal(putDone, true);
});

test("ensureBranch：空仓库且没有初始化文件时，直接说清原因", async () => {
  const client = new GitHubClient("t", async (url) => {
    if (url.includes("/branches/sync")) return response({}, { status: 404 });
    if (url.includes("/git/ref/heads/main")) return response({}, { status: 409 });
    throw new Error(`unexpected ${url}`);
  });
  await assert.rejects(
    () => client.ensureBranch("o", "r", "sync", "main"),
    (e) => e instanceof GitHubError && e.status === 409 && /仓库还是空的/.test(e.message),
  );
});

test("ensureBranch：并发下另一台设备已建好同名分支时不算失败", async () => {
  let branchReads = 0;
  const client = new GitHubClient("t", async (url) => {
    if (url.includes("/branches/sync")) {
      branchReads += 1;
      return branchReads === 1 ? response({}, { status: 404 }) : response({ name: "sync" });
    }
    if (url.includes("/git/ref/heads/main")) return response({ object: { sha: "abc" } });
    if (url.endsWith("/git/refs")) return response({ message: "Reference already exists" }, { status: 422 });
    throw new Error(`unexpected ${url}`);
  });
  assert.equal(await client.ensureBranch("o", "r", "sync", "main"), false);
});

test("checkRepo：只有读权限的 Token 提前拒绝", async () => {
  const readOnly = new GitHubClient("t", async () =>
    response({ default_branch: "main", permissions: { push: false } }),
  );
  await assert.rejects(
    () => readOnly.checkRepo("o", "r", "main"),
    (e) => e instanceof GitHubError && e.status === 403 && /写入权限/.test(e.message),
  );
});

test("checkRepo：分支留空时校验仓库默认分支", async () => {
  const seen = [];
  const client = new GitHubClient("t", async (url) => {
    seen.push(url);
    return url.includes("/branches/")
      ? response({ name: "trunk" })
      : response({ default_branch: "trunk" });
  });
  const info = await client.checkRepo("o", "r", "");
  assert.equal(info.defaultBranch, "trunk");
  assert.ok(seen.some((u) => u.includes("/repos/o/r/branches/trunk")));
});
