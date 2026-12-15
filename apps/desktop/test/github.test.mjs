import assert from "node:assert/strict";
import { test } from "node:test";

import { GitHubClient, GitHubError, devicePoll, deviceStart } from "../dist/main/github.js";

function response(json, { status = 200, bytes, headers = {}, statusText = "" } = {}) {
  const buf = bytes ?? new TextEncoder().encode(JSON.stringify(json ?? {}));
  const headerMap = new Map(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value)]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    url: "https://api.github.com/x",
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        return headerMap.get(key) ?? (key === "content-length" ? String(buf.byteLength) : null);
      },
    },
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

test("device flow：外部取消信号会中止请求且不再解析响应", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let preCalls = 0;
  await assert.rejects(
    () =>
      deviceStart("cid", async () => {
        preCalls += 1;
        return response({});
      }, preAborted.signal),
    (error) => error.name === "AbortError",
  );
  assert.equal(preCalls, 0);

  const controller = new AbortController();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const pending = deviceStart(
    "cid",
    async (_url, init) => {
      assert.equal(init.signal.aborted, false);
      await gate;
      return response({
        device_code: "dev",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
      });
    },
    controller.signal,
  );
  controller.abort();
  release();
  await assert.rejects(() => pending, (error) => error.name === "AbortError");

  const pollController = new AbortController();
  let releasePoll;
  const pollGate = new Promise((resolve) => {
    releasePoll = resolve;
  });
  const polling = devicePoll(
    "cid",
    "dev",
    async (_url, init) => {
      assert.equal(init.signal.aborted, false);
      await pollGate;
      return response({ access_token: "should-not-be-used" });
    },
    pollController.signal,
  );
  pollController.abort();
  releasePoll();
  await assert.rejects(() => polling, (error) => error.name === "AbortError");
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

test("Contents：外部取消信号会与请求超时信号合并并中止 fetch", async () => {
  const controller = new AbortController();
  let seenSignal;
  let calls = 0;
  const client = new GitHubClient(
    "t",
    async (_url, init) =>
      new Promise((_resolve, reject) => {
        calls += 1;
        seenSignal = init.signal;
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );

  const pending = client.getFile("o", "r", "x", undefined, controller.signal);
  assert.equal(seenSignal.aborted, false);
  controller.abort();
  await assert.rejects(() => pending, /aborted/);
  assert.equal(seenSignal.aborted, true);
  assert.equal(calls, 1);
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

test("Releases：保留资产 digest 与 size，供同步下载前校验", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const client = new GitHubClient("t", async () =>
    response({
      id: 2,
      upload_url: "https://uploads.github.com/repos/o/r/releases/2/assets{?name,label}",
      assets: [
        { id: 10, name: "fish-2.0.0.petpkg", digest, size: 321 },
        { id: 11, name: "bad", digest: "  ", size: -1 },
      ],
    }),
  );
  const rel = await client.getReleaseByTag("o", "r", "pack-fish-v2.0.0");
  assert.deepEqual(rel.assets[0], {
    id: 10,
    name: "fish-2.0.0.petpkg",
    digest,
    size: 321,
  });
  assert.deepEqual(rel.assets[1], { id: 11, name: "bad" });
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

test("重试：429 遵循 Retry-After，成功后报告 retry 事件", async () => {
  const events = [];
  const sleeps = [];
  let calls = 0;
  const client = new GitHubClient(
    "ghp_1234567890abcdef",
    async () => {
      calls += 1;
      if (calls === 1) {
        return response(
          { message: "rate limited" },
          { status: 429, headers: { "Retry-After": "2" } },
        );
      }
      return response({ content: Buffer.from("ok").toString("base64"), sha: "s1" });
    },
    {
      attempts: 3,
      baseDelayMs: 10,
      maxDelayMs: 5000,
      sleep: async (ms) => sleeps.push(ms),
      onRequest: (event) => events.push(event),
    },
  );

  const file = await client.getFile("o", "r", "sync/settings.json");

  assert.equal(new TextDecoder().decode(file.bytes), "ok");
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "retry");
  assert.equal(events[0].status, 429);
  assert.equal(events[0].attempt, 1);
  assert.equal(events[0].maxAttempts, 3);
  assert.equal(events[0].delayMs, 2000);
  assert.equal(events[0].willRetry, true);
});

test("重试：5xx 指数退避，Retry-After 日期同样受等待上限约束", async () => {
  const sleeps = [];
  const events = [];
  let calls = 0;
  const client = new GitHubClient(
    "t",
    async () => {
      calls += 1;
      return calls < 3
        ? response({ message: "unavailable" }, { status: 503 })
        : response({ content: Buffer.from("ok").toString("base64"), sha: "s1" });
    },
    {
      attempts: 3,
      baseDelayMs: 25,
      maxDelayMs: 40,
      sleep: async (ms) => sleeps.push(ms),
      onRequest: (event) => events.push(event),
    },
  );

  await client.getFile("o", "r", "x");
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [25, 40]);
  assert.deepEqual(
    events.map((event) => [event.attempt, event.delayMs]),
    [
      [1, 25],
      [2, 40],
    ],
  );

  const now = Date.parse("2026-12-15T00:00:00Z");
  const datedSleeps = [];
  const dated = new GitHubClient(
    "t",
    async () =>
      response(
        { message: "rate limited" },
        {
          status: 429,
          headers: { "Retry-After": new Date(now + 10_000).toUTCString() },
        },
      ),
    {
      attempts: 2,
      maxDelayMs: 50,
      now: () => now,
      sleep: async (ms) => datedSleeps.push(ms),
    },
  );
  await assert.rejects(() => dated.getFile("o", "r", "x"), (error) => error.retryAfterMs === 50);
  assert.deepEqual(datedSleeps, [50]);
});

test("重试：网络错误与请求超时按原因重试", async () => {
  const sleeps = [];
  const events = [];
  let calls = 0;
  const client = new GitHubClient(
    "t",
    async (_url, init) => {
      calls += 1;
      if (calls === 1) throw new Error("socket reset");
      if (calls === 2) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }
      return response({ login: "octo" });
    },
    {
      attempts: 3,
      baseDelayMs: 5,
      maxDelayMs: 20,
      timeoutMs: 15,
      sleep: async (ms) => sleeps.push(ms),
      onRequest: (event) => events.push(event),
    },
  );

  assert.equal(await client.getUser(), "octo");
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [5, 10]);
  assert.deepEqual(
    events.map((event) => [event.kind, event.reason, event.attempt, event.delayMs]),
    [
      ["retry", "network", 1, 5],
      ["retry", "timeout", 2, 10],
    ],
  );
});

test("重试：耗尽后报告最终失败、尝试次数与全部事件", async () => {
  const events = [];
  const sleeps = [];
  let calls = 0;
  const client = new GitHubClient(
    "t",
    async () => {
      calls += 1;
      return response({ message: "upstream down" }, { status: 503 });
    },
    {
      attempts: 3,
      baseDelayMs: 10,
      maxDelayMs: 100,
      sleep: async (ms) => sleeps.push(ms),
      onRequest: (event) => events.push(event),
    },
  );

  await assert.rejects(
    () => client.getFile("o", "r", "x"),
    (error) =>
      error instanceof GitHubError &&
      error.status === 503 &&
      error.attempts === 3 &&
      /GitHub 503/.test(error.message) &&
      /upstream down/.test(error.message) &&
      /已尝试 3 次/.test(error.message),
  );
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [10, 20]);
  assert.deepEqual(
    events.map((event) => event.kind),
    ["retry", "retry", "failed"],
  );
  assert.equal(events.at(-1).attempt, 3);
  assert.equal(events.at(-1).willRetry, false);
  assert.match(events.at(-1).message, /已尝试 3 次/);
});

test("重试：400/401/403/404 不重试也不等待", async () => {
  for (const status of [400, 401, 403]) {
    let calls = 0;
    const client = new GitHubClient(
      "t",
      async () => {
        calls += 1;
        return response({ message: "denied" }, { status });
      },
      {
        attempts: 3,
        sleep: async () => {
          throw new Error("不应退避");
        },
      },
    );
    await assert.rejects(
      () => client.getFile("o", "r", "x"),
      (error) =>
        error instanceof GitHubError &&
        error.status === status &&
        error.attempts === 1 &&
        /denied/.test(error.message),
    );
    assert.equal(calls, 1);
  }

  let missingCalls = 0;
  const missing = new GitHubClient(
    "t",
    async () => {
      missingCalls += 1;
      return response({}, { status: 404 });
    },
    {
      attempts: 3,
      sleep: async () => {
        throw new Error("不应退避");
      },
    },
  );
  assert.equal(await missing.getFile("o", "r", "x"), undefined);
  assert.equal(missingCalls, 1);
});

test("重试：退避期间外部取消会立即结束，不再发起请求", async () => {
  const controller = new AbortController();
  const events = [];
  const sleeps = [];
  let calls = 0;
  const client = new GitHubClient(
    "t",
    async () => {
      calls += 1;
      return response(
        { message: "rate limited" },
        { status: 429, headers: { "Retry-After": "60" } },
      );
    },
    {
      attempts: 3,
      maxDelayMs: 120_000,
      onRequest: (event) => events.push(event),
      sleep: (ms) => {
        sleeps.push(ms);
        queueMicrotask(() => controller.abort(new Error("用户取消")));
        return new Promise(() => {});
      },
    },
  );

  await assert.rejects(
    () => client.getFile("o", "r", "x", undefined, controller.signal),
    /用户取消/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, [60_000]);
  assert.deepEqual(
    events.map((event) => event.kind),
    ["retry"],
  );
});

test("重试：资产上传仅在 429 时重放，503 与网络错误不重复上传", async () => {
  for (const failure of ["503", "network"]) {
    let calls = 0;
    const events = [];
    const client = new GitHubClient(
      "t",
      async () => {
        calls += 1;
        if (failure === "503") {
          return response({ message: "bad gateway" }, { status: 503 });
        }
        throw new Error("connection reset");
      },
      {
        attempts: 3,
        sleep: async () => {
          throw new Error("不应重试上传");
        },
        onRequest: (event) => events.push(event),
      },
    );
    await assert.rejects(
      () => client.uploadAsset("https://uploads.test/1/assets{?name}", "fish.petpkg", new Uint8Array([1])),
      (error) => error instanceof GitHubError && error.attempts === 1,
    );
    assert.equal(calls, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "failed");
    assert.equal(events[0].willRetry, false);
  }

  const sleeps = [];
  let calls = 0;
  const limited = new GitHubClient(
    "t",
    async () => {
      calls += 1;
      return calls === 1
        ? response(
            { message: "slow down" },
            { status: 429, headers: { "Retry-After": "1" } },
          )
        : response({ id: 1 });
    },
    {
      attempts: 2,
      maxDelayMs: 5000,
      sleep: async (ms) => sleeps.push(ms),
    },
  );
  await limited.uploadAsset("https://uploads.test/1/assets{?name}", "fish.petpkg", new Uint8Array([1]));
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1000]);
});

test("重试：无 sha 的创建写入按非幂等处理，带 sha 的条件写可重试", async () => {
  let noShaCalls = 0;
  const noSha = new GitHubClient(
    "t",
    async () => {
      noShaCalls += 1;
      return response({ message: "unavailable" }, { status: 503 });
    },
    {
      attempts: 3,
      sleep: async () => {
        throw new Error("创建写入不应自动重放");
      },
    },
  );
  await assert.rejects(
    () => noSha.putFile("o", "r", "sync/index.json", new Uint8Array([1]), "init", "main"),
    (error) => error instanceof GitHubError && error.status === 503 && error.attempts === 1,
  );
  assert.equal(noShaCalls, 1);

  let conditionalCalls = 0;
  const sleeps = [];
  const conditional = new GitHubClient(
    "t",
    async () => {
      conditionalCalls += 1;
      return conditionalCalls === 1
        ? response({ message: "unavailable" }, { status: 503 })
        : response({ content: { sha: "new-sha" } });
    },
    {
      attempts: 2,
      baseDelayMs: 10,
      sleep: async (ms) => sleeps.push(ms),
    },
  );
  assert.equal(
    await conditional.putFile(
      "o",
      "r",
      "sync/settings.json",
      new Uint8Array([1]),
      "sync",
      "main",
      "old-sha",
    ),
    "new-sha",
  );
  assert.equal(conditionalCalls, 2);
  assert.deepEqual(sleeps, [10]);
});

test("重试：事件和异常消息均脱敏 Bearer、令牌与自定义 token", async () => {
  const token = "custom-token-123456789";
  const events = [];
  const client = new GitHubClient(
    token,
    async () =>
      response(
        {
          message: `Bearer secret-value ${token} ghp_abcdefghijklmnop`,
        },
        { status: 503 },
      ),
    {
      attempts: 2,
      baseDelayMs: 1,
      sleep: async () => {},
      onRequest: (event) => events.push(event),
    },
  );

  const error = await client.getFile("o", "r", "x").then(
    () => undefined,
    (reason) => reason,
  );
  assert.ok(error instanceof GitHubError);
  assert.match(error.message, /已尝试 2 次/);
  const observed = [error.message, ...events.map((event) => event.message)];
  for (const text of observed) {
    assert.doesNotMatch(text, /secret-value/);
    assert.doesNotMatch(text, /custom-token-123456789/);
    assert.doesNotMatch(text, /ghp_abcdefghijklmnop/);
    assert.doesNotMatch(text, /Bearer\s+(?!\[redacted\])/);
  }
});

test("请求事件：永久错误上报 failed，预期 404/409 不误报", async () => {
  const events = [];
  const client = new GitHubClient(
    "t",
    async (url) => {
      if (url.includes("/contents/missing")) return response({}, { status: 404 });
      if (url.includes("/contents/conflict")) {
        return response({ message: "sha mismatch" }, { status: 409 });
      }
      return response({ message: "forbidden" }, { status: 403 });
    },
    {
      attempts: 2,
      sleep: async () => {
        throw new Error("不应退避");
      },
      onRequest: (event) => events.push(event),
    },
  );

  await assert.rejects(
    () => client.getFile("o", "r", "forbidden"),
    (error) => error instanceof GitHubError && error.status === 403,
  );
  assert.equal(await client.getFile("o", "r", "missing"), undefined);
  await assert.rejects(
    () =>
      client.putFile(
        "o",
        "r",
        "conflict",
        new Uint8Array([1]),
        "sync",
        "main",
        "old-sha",
      ),
    (error) => error instanceof GitHubError && error.status === 409,
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "failed");
  assert.equal(events[0].status, 403);
  assert.equal(events[0].method, "GET");
  assert.equal(events[0].willRetry, false);
});

test("ensureBranch：默认分支已有提交时直接建分支，不重复写 bootstrap", async () => {
  const calls = [];
  const client = new GitHubClient("t", async (url, init) => {
    calls.push({ url, method: init.method ?? "GET" });
    if (url.includes("/branches/sync")) return response({}, { status: 404 });
    if (url.endsWith("/repos/o/r")) return response({ default_branch: "main" });
    if (url.includes("/git/ref/heads/main")) {
      return response({ object: { sha: "base-1" } });
    }
    if (url.endsWith("/git/refs")) return response({ ref: "refs/heads/sync" });
    if (url.includes("/contents/sync/index.json")) {
      throw new Error("不应写 bootstrap");
    }
    throw new Error(`unexpected ${url}`);
  });

  assert.equal(
    await client.ensureBranch("o", "r", "sync", "", {
      path: "sync/index.json",
      bytes: new Uint8Array([1]),
    }),
    true,
  );
  assert.equal(calls.some((call) => call.method === "PUT"), false);
  const ref = calls.find((call) => call.method === "POST");
  assert.match(ref.url, /git\/refs$/);
});

test("ensureBranch：bootstrap 已提交但响应丢失后，下一轮从已有 HEAD 补建分支", async () => {
  let committed = false;
  let puts = 0;
  const client = new GitHubClient(
    "t",
    async (url, init) => {
      if (url.includes("/branches/sync")) return response({}, { status: 404 });
      if (url.endsWith("/repos/o/r")) return response({ default_branch: "main" });
      if (url.includes("/git/ref/heads/main")) {
        return committed
          ? response({ object: { sha: "init-1" } })
          : response({}, { status: 409 });
      }
      if (url.includes("/contents/sync/index.json") && init.method === "PUT") {
        puts += 1;
        committed = true;
        return response({ message: "bad gateway" }, { status: 503 });
      }
      if (url.endsWith("/git/refs")) return response({ ref: "refs/heads/sync" });
      throw new Error(`unexpected ${url}`);
    },
    {
      attempts: 3,
      sleep: async () => {
        throw new Error("创建写入不应重试");
      },
    },
  );
  const bootstrap = {
    path: "sync/index.json",
    bytes: new Uint8Array([1]),
  };

  await assert.rejects(
    () => client.ensureBranch("o", "r", "sync", "", bootstrap),
    (error) => error instanceof GitHubError && error.status === 503 && error.attempts === 1,
  );
  assert.equal(puts, 1);

  assert.equal(await client.ensureBranch("o", "r", "sync", "", bootstrap), true);
  assert.equal(puts, 1, "第二轮不应重复写已提交的 bootstrap 文件");
});

test("幂等写入：Release 创建响应丢失后，重试 422 对账取回已有 Release", async () => {
  const events = [];
  const sleeps = [];
  let posts = 0;
  const client = new GitHubClient(
    "t",
    async (url, init) => {
      if (url.endsWith("/releases") && init.method === "POST") {
        posts += 1;
        return posts === 1
          ? response({ message: "bad gateway" }, { status: 503 })
          : response({ message: "already_exists" }, { status: 422 });
      }
      if (url.includes("/releases/tags/pack-fish-v2.0.0")) {
        return response({
          id: 7,
          upload_url: "https://uploads.test/7/assets{?name}",
          assets: [],
        });
      }
      throw new Error(`unexpected ${url}`);
    },
    {
      attempts: 2,
      baseDelayMs: 10,
      sleep: async (ms) => sleeps.push(ms),
      onRequest: (event) => events.push(event),
    },
  );

  const release = await client.createRelease("o", "r", "pack-fish-v2.0.0", "鱼 2.0.0");

  assert.equal(release.id, 7);
  assert.equal(posts, 2);
  assert.deepEqual(sleeps, [10]);
  assert.deepEqual(
    events.map((event) => event.kind),
    ["retry"],
  );
});
