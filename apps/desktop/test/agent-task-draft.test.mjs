import assert from "node:assert/strict";
import { test } from "node:test";

import { AGENT_BRIEF_MAX_CHARS } from "@desktop-pet/core";
import { validateAgentTaskDraftText } from "../dist/main/work/agent-task-draft.js";

test("任务说明只接受非空、有界且无控制字符的文本", () => {
  assert.equal(validateAgentTaskDraftText("排查构建错误\n保留用户编辑"), undefined);
  assert.match(validateAgentTaskDraftText("   "), /为空/);
  assert.match(validateAgentTaskDraftText(null), /格式/);
  assert.match(validateAgentTaskDraftText("a\u0007b"), /控制字符/);
  assert.match(validateAgentTaskDraftText("长".repeat(AGENT_BRIEF_MAX_CHARS + 1)), /过长/);
});
