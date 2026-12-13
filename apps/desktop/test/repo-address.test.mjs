import assert from "node:assert/strict";
import { test } from "node:test";

import { parseRepoAddress, repoAddressOf } from "../dist/shared/repo-address.js";

test("仓库地址：常见 GitHub 写法都能解析成 owner/repo", () => {
  const expected = { owner: "Bsheepcoder", repo: "desktop-pet-hub" };
  assert.deepEqual(parseRepoAddress("https://github.com/Bsheepcoder/desktop-pet-hub"), expected);
  assert.deepEqual(parseRepoAddress("https://github.com/Bsheepcoder/desktop-pet-hub.git"), expected);
  assert.deepEqual(parseRepoAddress("https://github.com/Bsheepcoder/desktop-pet-hub/"), expected);
  assert.deepEqual(parseRepoAddress("git@github.com:Bsheepcoder/desktop-pet-hub.git"), expected);
  assert.deepEqual(parseRepoAddress("Bsheepcoder/desktop-pet-hub"), expected);
  assert.deepEqual(parseRepoAddress("  Bsheepcoder/desktop-pet-hub  "), expected);
});

test("仓库地址：缺段、非 GitHub 或非法字符都拒绝", () => {
  assert.equal(parseRepoAddress(""), undefined);
  assert.equal(parseRepoAddress("   "), undefined);
  assert.equal(parseRepoAddress("owner"), undefined);
  assert.equal(parseRepoAddress("https://gitlab.com/owner/repo"), undefined);
  assert.equal(parseRepoAddress("https://github.com/owner/repo/tree/main"), undefined);
  assert.equal(parseRepoAddress("owner/repo?x=1"), undefined);
  assert.equal(parseRepoAddress(42), undefined);
});

test("规范地址：只在两段都齐全时拼出来", () => {
  assert.equal(repoAddressOf("owner", "repo"), "https://github.com/owner/repo");
  assert.equal(repoAddressOf("", "repo"), "");
  assert.equal(repoAddressOf("owner", ""), "");
});
