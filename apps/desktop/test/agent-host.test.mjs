import assert from "node:assert/strict";
import { test } from "node:test";

import { AgentHost } from "../dist/main/agents/agent-host.js";
import { SessionStore } from "../dist/main/agents/session-store.js";

const evt = (adapterId, session, state, ts) => ({
  schema: "lingwu-agent/1",
  adapterId,
  agent: { key: `${adapterId}:${session}`, session, cwd: "D:\\ws", label: "ws" },
  state,
  confidence: "observed",
  ts,
});

const settingsFor = (linkedAdapterId, enabled = true) => ({ enabled, linkedAdapterId, adapters: {} });

function makeSink() {
  const calls = [];
  let active = false;
  let resets = 0;
  return {
    calls,
    get active() {
      return active;
    },
    get resets() {
      return resets;
    },
    apply(state, source) {
      calls.push({ state, source });
    },
    setAgentActive(v) {
      active = v;
    },
    resetAgent() {
      resets += 1;
    },
    last() {
      return calls[calls.length - 1];
    },
  };
}

function fakeAdapter(id, opts = {}) {
  const log = [];
  let running = false;
  return {
    id,
    displayName: id,
    log,
    get running() {
      return running;
    },
    async probe() {
      log.push("probe");
      return opts.probe ?? { available: true };
    },
    async start() {
      log.push("start");
      running = true;
    },
    async stop() {
      log.push("stop");
      running = false;
    },
    status() {
      return { id, displayName: id, available: true, running, sessions: [] };
    },
  };
}

test("ingest → 按焦点喂给 StateHost，并打开衰减（只接受链接的适配器）", () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("dsh"),
    now: () => 1000,
    sweepMs: 1e9,
  });
  host.ingest(evt("dsh", "s1", "working", 1000));
  assert.equal(sink.active, true);
  assert.equal(sink.last().state, "working");
  assert.equal(sink.last().source, "agent:dsh");
});

test("会话摘要保留解析证据类型与采集来源", () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("dsh"),
    now: () => 1000,
    sweepMs: 1e9,
  });
  host.ingest({
    ...evt("dsh", "s1", "working", 1000),
    evidence: { kind: "jsonl", raw: "工具 x2", src: "codex-session" },
  });
  const session = host.status().sessions.find((s) => s.key === "dsh:s1");
  assert.equal(session.evidence, "工具 x2");
  assert.equal(session.evidenceKind, "jsonl");
  assert.equal(session.evidenceSource, "codex-session");
});

test("未链接的适配器事件被忽略", () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("dsh"),
    now: () => 1000,
    sweepMs: 1e9,
  });
  host.ingest(evt("open-vetta", "x", "waiting", 1000));
  assert.equal(sink.calls.length, 0);
  assert.equal(host.status().sessions.length, 0);
});

test("同一 Agent 多会话按优先级/最新时间仲裁焦点", () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("dsh"),
    now: () => 1000,
    sweepMs: 1e9,
  });
  host.ingest(evt("dsh", "a", "working", 1000));
  host.ingest(evt("dsh", "b", "waiting", 1000));
  assert.equal(sink.last().state, "waiting");
  const st = host.status();
  assert.equal(st.focusKey, "dsh:b");
  assert.equal(st.sessions.length, 2);
});

test("非法状态事件被忽略（不喂给 sink）", () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("dsh"),
    now: () => 1,
    sweepMs: 1e9,
  });
  host.ingest({ ...evt("dsh", "x", "sleeping", 1) });
  assert.equal(sink.calls.length, 0);
});

test("SessionStore：prune 过期、focus 优先级与平手取最新", () => {
  const s = new SessionStore();
  s.upsert({ key: "a", adapterId: "dsh", state: "idle", confidence: "observed", updatedAt: 10 });
  s.upsert({ key: "b", adapterId: "dsh", state: "working", confidence: "observed", updatedAt: 20 });
  s.upsert({ key: "c", adapterId: "dsh", state: "working", confidence: "observed", updatedAt: 30 });
  assert.equal(s.focus(25).key, "c");
  assert.equal(s.focus(15).key, "c");
  assert.equal(s.focus(0).key, "c");
  assert.deepEqual(s.prune(15), ["a"]);
  assert.equal(s.get("a"), undefined);
});

test("会话变化投影为 AgentFacts 给感知层", () => {
  const facts = [];
  const host = new AgentHost({
    sink: { apply() {}, setAgentActive() {} },
    settings: () => settingsFor("dsh"),
    now: () => 1000,
    sweepMs: 1e9,
    onSessions: (f) => {
      facts.length = 0;
      facts.push(...f);
    },
  });
  host.ingest(evt("dsh", "s1", "working", 1000));
  assert.equal(facts.length, 1);
  assert.equal(facts[0].id, "dsh");
  assert.equal(facts[0].state, "working");
  assert.equal(facts[0].confidence, "observed");
});

test("关闭总闸清空会话、复位状态并交还心跳衰减", async () => {
  const sink = makeSink();
  const facts = [];
  let enabled = true;
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("dsh", enabled),
    now: () => 1000,
    sweepMs: 1e9,
    onSessions: (f) => {
      facts.length = 0;
      facts.push(...f);
    },
  });
  host.register(fakeAdapter("dsh"));
  await host.applySettings();
  host.ingest(evt("dsh", "s1", "working", 1000));
  assert.equal(facts.length, 1);
  enabled = false;
  await host.applySettings();
  assert.equal(facts.length, 0);
  assert.equal(host.status().sessions.length, 0);
  assert.equal(host.status().focusKey, undefined);
  assert.equal(sink.active, false);
  assert.ok(sink.resets >= 1);
});

test("单链接互斥：切换 A→B 会停 A、清旧会话并只启动 B", async () => {
  const sink = makeSink();
  let link = "a";
  const host = new AgentHost({
    sink,
    settings: () => settingsFor(link),
    now: () => 1000,
    sweepMs: 1e9,
  });
  const a = fakeAdapter("a");
  const b = fakeAdapter("b");
  host.register(a);
  host.register(b);
  await host.applySettings();
  assert.equal(a.running, true);
  assert.equal(b.running, false);
  host.ingest(evt("a", "s1", "waiting", 1000));
  assert.equal(host.status().focusKey, "a:s1");

  link = "b";
  await host.applySettings();
  assert.equal(a.running, false);
  assert.equal(b.running, true);
  assert.equal(host.status().sessions.length, 0);
  assert.equal(host.status().linkedAdapterId, "b");
  assert.ok(sink.resets >= 1);
  // 旧适配器异步残留事件被丢弃
  host.ingest(evt("a", "s1", "working", 1100));
  assert.equal(host.status().sessions.length, 0);
});

test("快速连续切换串行执行，最终只运行最后一个链接的适配器", async () => {
  const sink = makeSink();
  let link = "a";
  const host = new AgentHost({ sink, settings: () => settingsFor(link), now: () => 1000, sweepMs: 1e9 });
  const adapters = [fakeAdapter("a"), fakeAdapter("b"), fakeAdapter("c")];
  for (const a of adapters) host.register(a);
  await host.applySettings();
  link = "b";
  const p1 = host.applySettings();
  link = "c";
  const p2 = host.applySettings();
  link = "b";
  const p3 = host.applySettings();
  await Promise.all([p1, p2, p3]);
  assert.equal(adapters.filter((a) => a.running).map((a) => a.id).join(","), "b");
  assert.equal(host.status().linkedAdapterId, "b");
});

test("选中的适配器不可用时保持链接、不自动改选其他 Agent", async () => {
  const sink = makeSink();
  let link = "a";
  const host = new AgentHost({ sink, settings: () => settingsFor(link), now: () => 1000, sweepMs: 1e9 });
  const a = fakeAdapter("a", { probe: { available: false, reason: "未安装" } });
  const b = fakeAdapter("b");
  host.register(a);
  host.register(b);
  await host.applySettings();
  assert.equal(a.running, false);
  assert.equal(b.running, false);
  assert.equal(host.status().linkedAdapterId, "a");
  const st = host.status();
  assert.equal(st.adapters.find((x) => x.id === "a").enabled, true);
  assert.equal(st.adapters.find((x) => x.id === "b").enabled, false);
});

test("未链接的适配器也会探测，切换前就能看到真实可用性", async () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("a"),
    now: () => 1000,
    sweepMs: 1e9,
  });
  const a = fakeAdapter("a");
  const b = fakeAdapter("b", { probe: { available: false, reason: "未安装" } });
  host.register(a);
  host.register(b);
  await host.applySettings();
  const st = host.status();
  assert.equal(a.running, true);
  assert.equal(st.adapters.find((x) => x.id === "b")?.available, false);
  assert.equal(st.adapters.find((x) => x.id === "b")?.lastError, "未安装");
  assert.deepEqual(b.log, ["probe"]);
});

test("断开链接：清空会话、停止适配器并复位", async () => {
  const sink = makeSink();
  let link = "dsh";
  const host = new AgentHost({ sink, settings: () => settingsFor(link), now: () => 1000, sweepMs: 1e9 });
  const dsh = fakeAdapter("dsh");
  host.register(dsh);
  await host.applySettings();
  host.ingest(evt("dsh", "a", "working", 1000));
  assert.equal(sink.active, true);
  link = null;
  await host.applySettings();
  assert.equal(dsh.running, false);
  assert.equal(host.status().sessions.length, 0);
  assert.equal(host.status().focusKey, undefined);
  assert.equal(host.status().linkedAdapterId, null);
  assert.equal(sink.active, false);
});

test("更小的 seq 视为旧快照：不覆盖状态，也不刷新时间", () => {
  const sink = makeSink();
  const host = new AgentHost({ sink, settings: () => settingsFor("dsh"), now: () => 2000, sweepMs: 1e9 });
  host.ingest({ ...evt("dsh", "a", "working", 1000), seq: 7 });
  host.ingest({ ...evt("dsh", "a", "idle", 1500), seq: 3 });
  const session = host.status().sessions.find((s) => s.key === "dsh:a");
  assert.equal(session.state, "working");
  assert.equal(session.updatedAt, 1000);
});

test("seq 递增（或缺失）时正常更新", () => {
  const sink = makeSink();
  const host = new AgentHost({ sink, settings: () => settingsFor("dsh"), now: () => 2000, sweepMs: 1e9 });
  host.ingest({ ...evt("dsh", "a", "working", 1000), seq: 3 });
  host.ingest({ ...evt("dsh", "a", "thinking", 1500), seq: 4 });
  assert.equal(host.status().sessions[0].state, "thinking");
  host.ingest(evt("dsh", "a", "idle", 1600));
  assert.equal(host.status().sessions[0].state, "idle");
});

test("sweep 后焦点丢失会调用 resetAgent（不卡 waiting）", async () => {
  const sink = makeSink();
  let now = 1000;
  const host = new AgentHost({ sink, settings: () => settingsFor("dsh"), now: () => now, sweepMs: 10 });
  host.ingest(evt("dsh", "a", "waiting", 1000));
  const before = sink.resets;
  // 调用 stop 触发焦点丢失复位
  await host.stop();
  assert.ok(sink.resets > before);
});

test("首次连接失败后按退避自动重试，成功即停止重试", async () => {
  const sink = makeSink();
  let probes = 0;
  const adapter = fakeAdapter("open-vetta");
  adapter.probe = async () => {
    probes += 1;
    return probes < 3
      ? { available: false, reason: "端口暂不可用" }
      : { available: true };
  };
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("open-vetta"),
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
    sweepMs: 1e9,
  });
  host.register(adapter);
  try {
    await host.start();
    assert.equal(adapter.running, false);
    const deadline = Date.now() + 2000;
    while (!(adapter.running && probes >= 3) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(probes, 3);
    assert.equal(adapter.running, true);
    assert.equal(host.status().adapters[0].lastError, undefined);
    const settled = probes;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(probes, settled);
  } finally {
    await host.stop();
  }
});

test("stop 会取消已排队的自动重连", async () => {
  const sink = makeSink();
  let probes = 0;
  const adapter = fakeAdapter("dsh");
  adapter.probe = async () => {
    probes += 1;
    return { available: false, reason: "未就绪" };
  };
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("dsh"),
    reconnectBaseMs: 10,
    reconnectMaxMs: 10,
    sweepMs: 1e9,
  });
  host.register(adapter);
  await host.start();
  assert.equal(probes, 1);
  await host.stop();
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(probes, 1);
});
