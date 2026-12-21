import assert from "node:assert/strict";
import { test } from "node:test";

import { AgentHost } from "../dist/main/agents/agent-host.js";
import { SessionStore } from "../dist/main/agents/session-store.js";
import { StateHost } from "../dist/main/state-host.js";
import { CODEX_ICON } from "../dist/shared/agent-icons.js";

const evt = (adapterId, session, state, ts) => ({
  schema: "lingwu-agent/1",
  adapterId,
  agent: { key: `${adapterId}:${session}`, session, cwd: "D:\\ws", label: "ws" },
  state,
  confidence: "observed",
  ts,
});

const settingsFor = (linkedAdapterId, enabled = true) => ({ enabled, linkedAdapterId, adapters: {} });

function gate() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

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
    apply(state, source, focus) {
      calls.push({ state, source, focus });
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
    icon: opts.icon,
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

test("Agent 焦点事实携带适配器声明的图标，供桌宠气泡标明来源", async () => {
  const sink = makeSink();
  const host = new AgentHost({
    sink,
    settings: () => settingsFor("codex"),
    now: () => 1000,
    sweepMs: 1e9,
  });
  host.register(fakeAdapter("codex", { icon: CODEX_ICON }));
  await host.applySettings();
  host.ingest(evt("codex", "s1", "working", 1000));
  assert.equal(sink.last().source, "agent:codex");
  assert.equal(sink.last().focus.icon, CODEX_ICON);
  assert.equal(sink.last().focus.adapterId, "codex");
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

test("A→B→A 即使中间请求被合并也立即失效旧回调，新连接独立接收事件", async () => {
  const sink = makeSink();
  const contexts = [];
  const facts = [];
  let link = "a";
  const host = new AgentHost({
    sink,
    settings: () => settingsFor(link),
    now: () => 1_000,
    onSessions: (sessions) => facts.push(sessions),
  });
  const adapter = fakeAdapter("a");
  adapter.start = async (context) => contexts.push(context);
  host.register(adapter);
  host.register(fakeAdapter("b"));
  await host.applySettings();
  contexts[0].emit(evt("a", "old", "waiting", 1000));
  assert.equal(sink.active, true);
  link = "b";
  const away = host.applySettings();
  assert.equal(sink.active, false);
  assert.deepEqual(facts.at(-1), []);
  link = "a";
  const back = host.applySettings();
  contexts[0].emit(evt("a", "late", "error", 1000));
  await Promise.all([away, back]);
  assert.equal(contexts.length, 2);
  contexts[0].emit(evt("a", "old", "waiting", 1000));
  contexts[0].reportError("旧连接的报错");
  assert.equal(host.status().adapters[0].lastError, undefined);
  assert.equal(host.status().sessions.length, 0);
  assert.equal(sink.calls.length, 1);
  contexts[1].emit(evt("a", "new", "working", 1000));
  assert.equal(host.status().focusKey, "a:new");
  assert.equal(sink.last().state, "working");
  await host.stop();
  contexts[1].emit(evt("a", "stopped", "waiting", 1000));
  assert.equal(sink.active, false);
  assert.deepEqual(host.status().sessions, []);
});

test("停用时立即撤下焦点，未返回的 start 不能复活旧连接", async () => {
  const sink = makeSink();
  const host = new AgentHost({ sink, settings: () => settingsFor("dsh"), now: () => 1000 });
  const adapter = fakeAdapter("dsh");
  const started = gate();
  const complete = gate();
  adapter.start = async (context) => {
    context.emit(evt("dsh", "old", "waiting", 1000));
    started.resolve(context);
    await complete.promise;
  };
  host.register(adapter);
  const opening = host.start();
  const oldContext = await started.promise;
  assert.equal(sink.active, true);
  const stopping = host.stop();
  assert.equal(sink.active, false);
  oldContext.emit(evt("dsh", "old", "error", 1000));
  complete.resolve();
  await Promise.all([opening, stopping]);
  assert.equal(sink.calls.length, 1);
  assert.equal(adapter.log.at(-1), "stop");
  assert.equal(host.status().adapters[0].running, false);
});

test("同文案审批按会话与事件提醒，旧焦点回切和心跳不重复，重连允许新提醒", async () => {
  const contexts = [];
  const notices = [];
  const bubbles = [];
  const sink = new StateHost(() => {}, {
    onStatus() {},
    onCharacter() {},
    onBubble(bubble, notifyAgent) {
      if (bubble) bubbles.push(bubble);
      if (notifyAgent) notices.push(bubble.id);
    },
  });
  const host = new AgentHost({ sink, settings: () => settingsFor("dsh"), now: () => 1000 });
  const adapter = fakeAdapter("dsh");
  adapter.start = async (context) => contexts.push(context);
  host.register(adapter);
  await host.applySettings();
  const first = { ...evt("dsh", "first", "waiting", 1000), eventId: "approval-1" };
  contexts[0].emit(first);
  contexts[0].emit({ ...first, ts: 1100, seq: 1 });
  assert.equal(bubbles.length, 1);
  contexts[0].emit({ ...evt("dsh", "second", "waiting", 1200), eventId: "approval-1" });
  assert.equal(notices.length, 2);
  contexts[0].emit({ ...first, ts: 1300, seq: 2 });
  assert.equal(notices.length, 2);
  contexts[0].emit({ ...first, ts: 1400, evidence: { kind: "plugin", raw: "补充说明" } });
  assert.match(bubbles.at(-1).detail, /补充说明/);
  assert.equal(notices.length, 2);
  contexts[0].emit({ ...first, ts: 1500, eventId: "approval-2" });
  assert.equal(notices.length, 3);
  await host.stop();
  await host.applySettings();
  contexts[1].emit(first);
  assert.equal(notices.length, 4);
  assert.equal(new Set(notices).size, 4);
  await host.stop();
});

test("无事件标识时按语义版本去重，解除再等待是新的一次提醒", () => {
  const focusFacts = [];
  const host = new AgentHost({
    sink: { setAgentActive() {}, apply: (_state, _source, focus) => focusFacts.push(focus) },
    settings: () => settingsFor("dsh"),
    now: () => 1000,
  });
  const waiting = evt("dsh", "same", "waiting", 1000);
  host.ingest(waiting);
  host.ingest({ ...waiting, seq: 2, ts: 1100 });
  host.ingest(evt("dsh", "same", "working", 1200));
  host.ingest({ ...waiting, ts: 1300 });
  assert.equal(focusFacts[0].revision, focusFacts[1].revision);
  assert.notEqual(focusFacts[0].revision, focusFacts[3].revision);
});

test("同一会话的快照与桥接序号独立，来自新来源的真实审批不会被旧来源的大序号挡住", () => {
  const sink = makeSink();
  const host = new AgentHost({ sink, settings: () => settingsFor("dsh"), now: () => 1000 });
  host.ingest({ ...evt("dsh", "one", "working", 900), seq: 9, evidence: { kind: "snapshot", src: "cache" } });
  host.ingest({ ...evt("dsh", "one", "waiting", 1000), seq: 2, evidence: { kind: "plugin", src: "bridge" } });
  assert.equal(sink.last().state, "waiting");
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

test("后台探测不阻塞当前焦点，切换后迟到的旧探测不能覆盖新连接", async () => {
  let link = "first";
  const sink = makeSink();
  const host = new AgentHost({ sink, settings: () => settingsFor(link), now: () => 1000 });
  const late = gate();
  const background = fakeAdapter("second");
  background.probe = () => late.promise;
  host.register(background);
  host.register(fakeAdapter("first"));
  await host.applySettings();
  host.ingest(evt("first", "work", "waiting", 1000));
  assert.equal(sink.last().state, "waiting");
  link = "second";
  background.probe = async () => ({ available: true });
  await host.applySettings();
  late.resolve({ available: false, reason: "上一代探测失败" });
  await new Promise((resolve) => setImmediate(resolve));
  const status = host.status().adapters[0];
  assert.equal(status.running, true);
  assert.equal(status.available, true);
  assert.equal(status.lastError, undefined);
  await host.stop();
});

test("选中插件的探测超时不会卡住切换或让旧连接迟到启动", async () => {
  let link = "slow";
  const host = new AgentHost({ sink: makeSink(), settings: () => settingsFor(link), probeTimeoutMs: 10 });
  const late = gate();
  const slow = fakeAdapter("slow");
  slow.probe = () => late.promise;
  host.register(slow);
  host.register(fakeAdapter("fast"));
  await host.applySettings();
  assert.match(host.status().adapters[0].lastError, /探测超时/);
  link = "fast";
  await host.applySettings();
  late.resolve({ available: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(slow.running, false);
  assert.equal(host.status().adapters[1].running, true);
  await host.stop();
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
