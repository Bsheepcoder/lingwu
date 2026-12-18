import { AGENT_BRIEF_MAX_CHARS } from "@desktop-pet/core";

const INVALID_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function validateAgentTaskDraftText(value: unknown): string | undefined {
  if (typeof value !== "string") return "任务说明格式不合法";
  if (!value.trim()) return "任务说明为空";
  if ([...value].length > AGENT_BRIEF_MAX_CHARS) return "任务说明过长";
  if (INVALID_CONTROL.test(value)) return "任务说明包含无效控制字符";
  return undefined;
}
