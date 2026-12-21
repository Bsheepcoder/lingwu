/**
 * 桌宠会话气泡文案（纯函数，主进程与单测共用）。
 * 只做“状态 + Agent 焦点上下文 → 气泡”的映射，不碰 IO。
 */

import type { AgentFocusView, PetBubble, UnifiedState } from "./ipc";
import { isAgentIconDataUrl } from "./agent-icons";

export interface AgentFocusFact extends AgentFocusView {
  connectionEpoch: number;
  revision: number;
  eventId?: string;
}

function basenameOf(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}

function short(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function buildAgentBubble(
  state: UnifiedState,
  focus: AgentFocusView | AgentFocusFact | undefined,
): PetBubble | undefined {
  if (!focus || state === "offline" || state !== focus.state) return undefined;
  const project = short(focus.label ?? basenameOf(focus.cwd), 24);
  const evidence = short(focus.evidence, 48);
  const adapter = short(focus.adapterName ?? focus.adapterId, 18);
  const detailParts = [project, evidence].filter((x): x is string => Boolean(x));
  if (detailParts.length === 0 && adapter) detailParts.push(adapter);

  let title: string;
  let tone: PetBubble["tone"];
  let persistent = false;
  let autoHideMs = 3500;
  switch (state) {
    case "waiting":
      title = "需要你确认";
      tone = "warning";
      persistent = true;
      break;
    case "error":
      title = "出错了";
      tone = "danger";
      autoHideMs = 5000;
      break;
    case "working":
      title = "正在干活";
      tone = "accent";
      autoHideMs = 3200;
      break;
    case "thinking":
      title = "思考中";
      tone = "accent";
      autoHideMs = 2600;
      break;
    case "done":
      title = "完成了";
      tone = "accent";
      autoHideMs = 3400;
      break;
    case "paused":
      title = "已暂停";
      tone = "default";
      autoHideMs = 3600;
      break;
    case "idle":
      title = "待机中";
      tone = "default";
      autoHideMs = 2200;
      break;
    default:
      return undefined;
  }
  const detail = detailParts.join(" · ");
  const id = "connectionEpoch" in focus
    ? JSON.stringify([focus.adapterId, focus.connectionEpoch, focus.session, focus.revision])
    : JSON.stringify([focus.adapterId, focus.session, state, detail]);
  return {
    id,
    state,
    title,
    ...(detail ? { detail } : {}),
    ...(adapter ? { source: adapter } : {}),
    ...(isAgentIconDataUrl(focus.icon) ? { icon: focus.icon } : {}),
    tone,
    ...(persistent ? { persistent: true } : { autoHideMs }),
  };
}
