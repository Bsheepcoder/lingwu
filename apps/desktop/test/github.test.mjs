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