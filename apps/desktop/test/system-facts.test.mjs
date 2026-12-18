import assert from "node:assert/strict";
import { test } from "node:test";

import { SystemFacts } from "../dist/main/system-facts.js";

test("时间事实按 5 分钟分桶：摘要稳定、到期即换 revision", () => {
  const at = new Date(2026, 11, 15, 9, 3, 0, 0).getTime();
  const facts = new SystemFacts({ now: () => at, idleSeconds: () => 0 });
  const [time] = facts.snapshot();
  assert.equal(time.id, "system.time");
  assert.equal(time.summary, "现在是上午");
  assert.equal(time.expiresAt, new Date(2026, 11, 15, 9, 5, 0, 0).getTime());
  assert.match(time.revision, /^time-\d{12}$/);

  const later = new SystemFacts({ now: () => at + 5 * 60_000, idleSeconds: () => 0 });
  assert.notEqual(later.snapshot()[0].revision, time.revision);
});

test("空闲不到阈值不产生事实；超过阈值带分钟数和短有效期", () => {
  const now = new Date(2026, 11, 15, 14, 0, 0, 0).getTime();
  const active = new SystemFacts({ now: () => now, idleSeconds: () => 299 });
  assert.equal(active.snapshot().some((fact) => fact.id === "system.idle"), false);

  const away = new SystemFacts({ now: () => now, idleSeconds: () => 12 * 60 });
  const idle = away.snapshot().find((fact) => fact.id === "system.idle");
  assert.ok(idle);
  assert.equal(idle.summary, "你已经离开 12 分钟");
  assert.equal(idle.expiresAt, now + 60_000);
  assert.equal(idle.revision, "idle-12");
});

test("刚回来只在短期有效，过期后从事实与 refs 中消失", () => {
  const now = 1_700_000_000_000;
  const facts = new SystemFacts({ now: () => now, idleSeconds: () => 0 });
  facts.markReturned(now);
  const returned = facts.snapshot().find((fact) => fact.id === "system.returned");
  assert.ok(returned);
  assert.equal(returned.summary, "你刚回到桌面");
  assert.equal(returned.expiresAt, now + 120_000);
  assert.equal(facts.refs().some((ref) => ref.id === "system.returned"), true);

  const expired = new SystemFacts({ now: () => now + 120_000, idleSeconds: () => 0 });
  expired.markReturned(now);
  assert.equal(expired.snapshot().some((fact) => fact.id === "system.returned"), false);
  assert.equal(expired.refs().some((ref) => ref.id === "system.returned"), false);
});

test("同一次恢复的多种信号不刷新返回事实或重复创建机会", () => {
  const facts = new SystemFacts({ now: () => 1_000 });
  assert.equal(facts.markReturned(), true);
  const original = facts.refs();
  assert.equal(facts.markReturned(1_200), false);
  assert.deepEqual(facts.refs(), original);
  assert.equal(facts.markReturned(6_000), true);
  assert.notDeepEqual(facts.refs(), original);
});

test("refs 只带身份与有效期，按 id 排序且不泄露摘要", () => {
  const now = new Date(2026, 11, 15, 21, 0, 0, 0).getTime();
  const facts = new SystemFacts({ now: () => now, idleSeconds: () => 8 * 60 });
  facts.markReturned(now);
  const refs = facts.refs();
  assert.deepEqual(refs.map((ref) => ref.id), ["system.idle", "system.returned", "system.time"]);
  for (const ref of refs) {
    assert.deepEqual(Object.keys(ref).sort(), ["expiresAt", "id", "revision"]);
    assert.ok(ref.expiresAt > now);
  }
});
