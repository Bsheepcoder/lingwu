import { useEffect, useState, useSyncExternalStore } from "react";

import { bridgeStore } from "./store";

export interface StatusViewProps {
  pluginId: string;
  viewId: string;
  onSaveCode?: (code: string) => void;
}

/** 配对与诊断页：粘贴配对码、查看连接状态、最近一条事件。 */
export function StatusView(props: StatusViewProps) {
  const state = useSyncExternalStore(bridgeStore.subscribe, bridgeStore.get);
  const [draft, setDraft] = useState(state.code);
  useEffect(() => setDraft(state.code), [state.code]);

  const status = state.connected
    ? `已连接灵坞${state.boundPort ? ` · 端口 ${state.boundPort}` : ""}`
    : state.boundPort
      ? `已找到灵坞但配对码不匹配（端口 ${state.boundPort}）`
      : "未连接（请确认灵坞已启动并粘贴配对码）";

  return (
    <div className="lingwu-bridge">
      <h1>灵坞桌宠桥接</h1>
      <p>{status}</p>
      <label>
        配对码
        <input
          value={draft}
          placeholder="lw_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
          onChange={(event) => setDraft(event.target.value.trim())}
        />
      </label>
      <button
        onClick={() => {
          props.onSaveCode?.(draft);
          bridgeStore.patch({ code: draft });
        }}
      >
        保存并重新探测
      </button>
      {state.lastError ? <p>最近错误：{state.lastError}</p> : null}
      <p>
        最近事件：
        {state.lastSnapshot
          ? `${state.lastSnapshot.state} · ${state.lastSnapshot.evidence?.raw ?? "—"} · ${new Date(state.lastSnapshot.ts).toLocaleTimeString()}`
          : "暂无"}
      </p>
    </div>
  );
}
