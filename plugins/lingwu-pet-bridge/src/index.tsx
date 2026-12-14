import { definePlugin, type PluginContext } from "@vetta-org/plugin-sdk";
import { createElement } from "react";

import {
  reduceConversationEvent,
  reduceHookEvent,
  type ConversationLike,
  type HookLike,
  type SessionRecord,
  type Snapshot,
} from "./reducer";
import { StatusView } from "./StatusView";
import { bridgeStore } from "./store";
import "./style.css";

const PLUGIN_ID = "lingwu-pet-bridge";
const PLUGIN_VERSION = "0.1.0";
const PLUGIN = { id: PLUGIN_ID, version: PLUGIN_VERSION };
const SCHEMA = "lingwu-ingest/1";
const PAIRING_RE = /^lw_[A-Za-z0-9_-]{32}$/;
const SCOPES = ["im-claw", "conversation", "project", "batch", "automation", "kb-processing", "cli"] as const;
const HOOKS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "PostCompact",
  "SubagentStart",
  "SubagentStop",
  "Stop",
] as const;

export default definePlugin({
  async activate(ctx: PluginContext) {
    const records = new Map<string, SessionRecord>();
    let activeSession: string | undefined;
    let seq = 0;
    let latest: Snapshot | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inflight = false;
    let connectedPort: number | undefined;
    let rejected = new Set<number>();
    let failures = 0;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let disposed = false;

    async function loadCode(): Promise<void> {
      try {
        const raw = await ctx.storage.readFile("pairing.json", "utf8");
        if (!raw) return;
        const parsed = JSON.parse(raw) as { code?: string };
        if (parsed.code && PAIRING_RE.test(parsed.code)) bridgeStore.patch({ code: parsed.code });
      } catch {
        /* 没有配对文件：等用户在状态页输入 */
      }
    }

    async function saveCode(code: string): Promise<void> {
      if (!PAIRING_RE.test(code)) return;
      bridgeStore.patch({ code });
      rejected = new Set();
      connectedPort = undefined;
      bridgeStore.patch({ boundPort: undefined, connected: false, lastError: undefined });
      await ctx.storage.writeFile("pairing.json", JSON.stringify({ code }), "utf8");
      void probePorts();
    }

    async function probePorts(): Promise<number | undefined> {
      const { code, ports } = bridgeStore.get();
      if (!PAIRING_RE.test(code)) return undefined;
      for (const port of ports) {
        if (rejected.has(port) || disposed) continue;
        try {
          const res = await ctx.network.request({
            url: `http://127.0.0.1:${port}/v1/selftest`,
            method: "GET",
            headers: { authorization: `Bearer ${code}` },
            timeoutMs: 500,
            responseType: "json",
          });
          if (res.status === 200) {
            connectedPort = port;
            failures = 0;
            bridgeStore.patch({ boundPort: port, connected: true, lastError: undefined });
            return port;
          }
          if (res.status === 401) rejected.add(port); // 只是不匹配，继续扫其余端口
        } catch {
          /* 该端口没有灵坞：继续 */
        }
      }
      connectedPort = undefined;
      bridgeStore.patch({ boundPort: undefined, connected: false });
      return undefined;
    }

    async function flush(): Promise<void> {
      timer = null;
      const snap = latest;
      if (!snap || disposed) return;
      if (inflight) {
        timer = setTimeout(() => void flush(), 60);
        return;
      }
      const { code } = bridgeStore.get();
      const port = connectedPort ?? (await probePorts());
      if (!port) return;
      inflight = true;
      try {
        const res = await ctx.network.request({
          url: `http://127.0.0.1:${port}/v1/events`,
          method: "POST",
          timeoutMs: 1200,
          headers: { authorization: `Bearer ${code}` },
          body: { type: "json", value: { schema: SCHEMA, plugin: PLUGIN, events: [{ ...snap, seq: ++seq }] } },
          responseType: "json",
        });
        if (res.status === 200) {
          failures = 0;
          bridgeStore.patch({ connected: true, lastSentAt: Date.now(), lastError: undefined });
        } else if (res.status === 401) {
          rejected.add(port);
          connectedPort = undefined;
          bridgeStore.patch({ boundPort: undefined, connected: false, lastError: "配对码不匹配" });
        } else if (res.status === 429) {
          failures += 1;
        } else if (res.status >= 500) {
          failures += 1;
        }
      } catch (error) {
        failures += 1;
        bridgeStore.patch({ lastError: error instanceof Error ? error.message : String(error) });
        if (failures >= 3) {
          connectedPort = undefined;
          await probePorts();
        }
      } finally {
        inflight = false;
        if (latest !== snap) timer = setTimeout(() => void flush(), 0);
        // 失败退避：1/2/5/15s，封顶 15s
        if (failures > 0 && !timer) {
          const delay = [1000, 2000, 5000, 15000][Math.min(failures - 1, 3)];
          timer = setTimeout(() => void flush(), delay);
        }
      }
    }

    function hasLiveSession(): boolean {
      for (const record of records.values()) {
        if (record.state !== "idle" && record.state !== "offline" && record.state !== "done" && record.state !== "error" && record.state !== "paused") {
          return true;
        }
      }
      return false;
    }

    function syncHeartbeat(): void {
      const needed = hasLiveSession();
      if (needed && !heartbeat) {
        heartbeat = setInterval(() => {
          if (!latest) return;
          // 心跳只发当前非终态；终态由灵坞状态机 3s 回落，不重发 done/error
          if (latest.state === "done" || latest.state === "error" || latest.state === "paused") {
            latest = { ...latest, state: "idle", confidence: "observed", ts: Date.now() };
          } else {
            latest = { ...latest, ts: Date.now() };
          }
          void flush();
        }, 15_000);
      } else if (!needed && heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    }

    function report(snapshot: Snapshot | null): void {
      if (!snapshot) return;
      latest = snapshot;
      bridgeStore.patch({ lastSnapshot: snapshot });
      syncHeartbeat();
      if (!timer) timer = setTimeout(() => void flush(), 120);
    }

    await loadCode();
    void probePorts();

    const disposables: Array<{ dispose(): void }> = [];
    for (const eventName of HOOKS) {
      disposables.push(
        ctx.agent.registerHook({
          id: `lingwu-${eventName}`,
          eventName,
          scope_use: SCOPES,
          handler: ({ event }) => {
            try {
              report(reduceHookEvent(records, event as unknown as HookLike));
            } catch {
              /* 永不向宿主抛错 */
            }
            return { action: "continue" };
          },
        }),
      );
    }

    disposables.push(
      ctx.conversation.on((event) => {
        try {
          if (event.type === "conversation-changed") {
            activeSession = event.conversation.id ?? undefined;
          }
          report(reduceConversationEvent(records, event as unknown as ConversationLike, Date.now(), activeSession));
        } catch {
          /* 永不向宿主抛错 */
        }
      }),
    );

    disposables.push(
      ctx.ui.registerWorkspaceView({
        id: "status",
        label: "灵坞桌宠桥接",
        description: "配对与连接状态",
        sidebar: false,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        component: (props: any) => createElement(StatusView, { ...props, onSaveCode: (code: string) => void saveCode(code) }),
      }),
    );

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      if (heartbeat) clearInterval(heartbeat);
      for (const d of disposables) {
        try {
          d.dispose();
        } catch {
          /* 忽略 */
        }
      }
      records.clear();
    };
  },
});
