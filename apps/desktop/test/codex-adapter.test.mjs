import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { CodexAdapter } from "../dist/main/agents/adapters/codex.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function line(type, payload, timestamp = "2026-12-11T08:24:31.721Z") {
  return `${JSON.stringify({ timestamp, type, payload })}\n`;
}

test("只读观察：session_meta + reasoning + function_call 驱动状态，task_complete 收尾", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-codex-"));
  const events = [];
  const adapter = new CodexAdapter({ dir: () => dir, pollMs: 60 });
  try {
    const probe = await adapter.probe();
    assert.equal(probe.available, true);

    await adapter.start({
      emit: (event) => events.push(event),
      reportError: () => {},
      now: () => 1_800_000_000_000,
    });

    const file = path.join(dir, "2026", "12", "11", "rollout-2026-12-11T16-24-30-01a26434-2b4e-7a40-8bbe-141f0126ee2a.jsonl");
    await writeFile(
      path.join(dir, "seed.jsonl"),
      line("session_meta", { id: "01a26434-2b4e-7a40-8bbe-141f0126ee2a", cwd: "/w/demo" }),
    );
    await wait(200);

    const mkdirp = path.dirname(file);
    await import("node:fs/promises").then((fs) => fs.mkdir(mkdirp, { recursive: true }));
    await writeFile(file, "");
    await wait(200);

    await appendFile(file, line("response_item", { type: "reasoning" }));
    await wait(300);
    assert.equal(events.at(-1)?.state, "thinking");

    await appendFile(file, line("response_item", { type: "function_call", name: "exec_command" }));
    await wait(320);
    assert.equal(events.at(-1)?.state, "working");
    assert.equal(events.at(-1)?.adapterId, "codex");

    await appendFile(file, line("event_msg", { type: "task_complete" }));
    await wait(320);
    assert.equal(events.at(-1)?.state, "done");

    const status = adapter.status();
    assert.equal(status.id, "codex");
    assert.match(status.detail, /只读观察/);
  } finally {
    await adapter.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("目录不存在时 probe 不可用并说明原因", async () => {
  const adapter = new CodexAdapter({ dir: () => path.join(tmpdir(), "lingwu-codex-missing-xyz") });
  const probe = await adapter.probe();
  assert.equal(probe.available, false);
  assert.match(probe.reason, /未找到/);
  assert.equal(adapter.status().available, false);
});
