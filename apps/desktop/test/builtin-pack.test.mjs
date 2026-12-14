import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { loadBuiltinCharacter } from "../dist/main/character-store.js";

const ROOT = fileURLToPath(new URL("../resources/characters", import.meta.url));

test("内置大肥鱼：带 v2 身份与仓库更新源，放大镜已归 working", async () => {
  const c = await loadBuiltinCharacter(ROOT);
  assert.ok(c);
  assert.equal(c.meta.packId, "dafiyu");
  assert.match(c.meta.version ?? "", /^\d+\.\d+\.\d+$/);
  assert.equal(c.meta.legacy, false);
  assert.match(c.meta.updateUrl ?? "", /Bsheepcoder\/lingwu-character-dafiyu/);
  assert.match(c.meta.updateUrl ?? "", /dafiyu\.update[^/]*\.json$/);

  const scene = (key) => c.view.scenes.find((s) => s.key === key);
  assert.deepEqual(scene("working")?.actions.map((a) => a.name), ["放大镜"]);
  assert.deepEqual(scene("feedback")?.actions.map((a) => a.name), ["跳跳举手"]);
  assert.ok(path.isAbsolute(c.dir));
});
