import assert from "node:assert/strict";
import { test } from "node:test";

import { createPersonaProfile } from "@desktop-pet/core";

import { ChatService } from "../dist/main/chat-service.js";
import {
  buildChatContextOverview,
  inspectChatVision,
} from "../dist/main/chat-context-overview.js";

const NOW = 1_000_000;

function role(over = {}) {
  return {
    characterName: "大肥鱼",
    packageName: "大肥鱼",
    personaName: "好奇联结",
    personaType: "ENFP",
    identityName: "小助手",
    identityTitle: "桌面搭子",
    identityDescription: "住在桌角。",
    identityStyle: "简短直接。",
    actorReady: true,
    ...over,
  };
}

function model(over = {}) {
  const capabilities = {
    text: { status: "verified", checkedAt: NOW - 30_000 },
    structured: { status: "verified", checkedAt: NOW - 20_000 },
    vision: { status: "verified", checkedAt: NOW - 10_000 },
    ...(over.capabilities ?? {}),
  };
  return {
    configured: true,
    hasCredential: false,
    credentialState: "missing",
    credentialRequired: false,
    config: {
      adapterId: "openai-compatible",
      baseUrl: "http://127.0.0.1:3425/v1",
      model: "magpie",
    },
    ...over,
    capabilities,
  };
}

function authorization(over = {}) {
  return {
    id: "auth-1",
    revision: 1,
    characterId: "role-1",
    actionId: "window.observe",
    target: "window:1",
    targetName: "编辑器",
    issuedAt: NOW - 60_000,
    expiresAt: NOW + 600_000,
    status: "available",
    usage: "standing",
    allowProactive: true,
    modelTarget: "magpie",
    scope: "window",
    ...over,
  };
}

function inspection(purpose = "chat", over = {}) {
  const selected = over.authorization === undefined ? authorization() : over.authorization;
  const eligible = over.eligible ?? (selected ? [selected] : []);
  return {
    purpose,
    ready: eligible.length === 1,
    reason: eligible.length > 1 ? "multiple_authorizations" : eligible.length === 1 ? "ready" : "no_authorization",
    ...(eligible.length === 1 ? { authorization: eligible[0] } : {}),
    eligible,
    grantCount: eligible.length,
    modelMismatchCount: 0,
    purposeMismatchCount: 0,
    modelTarget: "magpie",
    ...over,
  };
}

function agentStatus(over = {}) {
  return {
    enabled: true,
    linkedAdapterId: "codex",
    focusKey: "codex:s1",
    adapters: [
      {
        id: "codex",
        displayName: "Codex",
        enabled: true,
        available: true,
        running: true,
      },
    ],
    sessions: [
      {
        key: "codex:s1",
        adapterId: "codex",
        label: "lumi-app",
        cwd: "/Users/alice/private/lumi-app",
        state: "working",
        confidence: "observed",
        updatedAt: NOW - 5_000,
        evidence: "工具 apply_patch",
        active: true,
      },
    ],
    plugins: [],
    ...over,
  };
}

function healthyInput(over = {}) {
  const chat = inspection("chat");
  return {
    capturedAt: NOW,
    role: role(),
    model: model(),
    facts: [
      { kind: "time", expiresAt: NOW + 60_000 },
      { kind: "returned", expiresAt: NOW + 30_000 },
    ],
    agents: agentStatus(),
    historyCount: 4,
    memoryAvailableCount: 2,
    screenPermission: "granted",
    vision: {
      inspection: chat,
      targetNames: ["编辑器"],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    },
    proactive: {
      enabled: true,
      paused: false,
      intervalMin: 5,
      showPet: true,
      locked: false,
      suspended: false,
      inspection: inspection("proactive"),
      targetNames: ["编辑器"],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    },
    ...over,
  };
}

function source(overview, id) {
  const item = overview.sources.find((entry) => entry.id === id);
  assert.ok(item, `缺少来源 ${id}`);
  return item;
}

test("完整可用时按固定顺序投影 7 个来源与 5 个排除项", () => {
  const input = healthyInput();
  const overview = buildChatContextOverview(input);

  assert.equal(overview.capturedAt, NOW);
  assert.equal(overview.roleName, "小助手");
  assert.equal(overview.modelName, "magpie");
  assert.equal(overview.modelBaseUrl, "http://127.0.0.1:3425/v1");
  assert.equal(overview.agentName, "Codex");
  assert.equal(overview.agentState, "active");
  assert.equal(overview.activeSessionCount, 1);
  assert.deepEqual(
    overview.sources.map((item) => item.id),
    ["profile", "history", "facts", "agent", "memory", "screen", "proactive-screen"],
  );
  assert.deepEqual(
    overview.excluded.map((item) => item.id),
    ["files", "unauthorized-screen", "agent-raw", "other-role", "extensions"],
  );

  const profile = source(overview, "profile");
  assert.equal(profile.state, "included");
  assert.match(profile.detail, /性格类型 ENFP（含四轴倾向与行为说明）/);
  assert.match(profile.detail, /身份名称 小助手/);
  assert.match(profile.detail, /身份定位 桌面搭子/);
  assert.match(profile.detail, /背景设定「住在桌角。」/);
  assert.match(profile.detail, /说话方式「简短直接。」/);
  assert.doesNotMatch(profile.detail, /角色 大肥鱼|性格 好奇联结|角色包/);
  assert.match(profile.reason, /只用于界面/);

  assert.equal(source(overview, "history").state, "included");
  assert.match(source(overview, "history").detail, /下一轮会带入 4 条普通对话消息/);

  const facts = source(overview, "facts");
  assert.equal(facts.state, "included");
  assert.match(facts.detail, /2 条有效事实/);
  assert.match(facts.detail, /系统时间、回到桌面/);

  const agent = source(overview, "agent");
  assert.equal(agent.state, "included");
  assert.match(agent.detail, /Codex：正在执行 · lumi-app · 工具 apply_patch/);
  assert.match(agent.reason, /固定进度词/);
  assert.equal(JSON.stringify(overview).includes("/Users/alice"), false);
  assert.equal(JSON.stringify(overview).includes("codex:s1"), false);

  const memory = source(overview, "memory");
  assert.equal(memory.state, "ready");
  assert.match(memory.detail, /2 条收藏/);
  assert.match(memory.reason, /按轮开启/);

  const screen = source(overview, "screen");
  assert.equal(screen.state, "ready");
  assert.match(screen.detail, /编辑器/);
  assert.match(screen.detail, /magpie/);
  assert.match(screen.detail, /不落盘、不进入后续历史/);

  const proactive = source(overview, "proactive-screen");
  assert.equal(proactive.state, "ready");
  assert.match(proactive.detail, /每 5 分钟/);
  assert.match(proactive.detail, /不进入长期记忆或对话历史/);

  assert.equal(overview.nextAction, undefined);
  assert.equal(inspectChatVision(input).ready, true);
});

test("上下文投影与真实对话系统提示词一致地只声明实际发送的性格与身份字段", async () => {
  const prompts = [];
  const service = new ChatService({
    model: {
      async chat(messages) {
        prompts.push(messages[0].content);
        return { ok: true, text: "收到。" };
      },
    },
  });
  await service.send("你好", {
    characterId: "role-1",
    personaId: "persona-1",
    persona: createPersonaProfile("ENFP"),
    name: "大肥鱼",
    packageName: "大肥鱼",
    personaName: "专属档案名",
    personaType: "ENFP",
    identity: {
      name: "小助手",
      title: "桌面搭子",
      description: "住在桌角。",
      style: "简短直接。",
    },
  });
  assert.equal(prompts.length, 1);
  const prompt = prompts[0];
  const detail = source(
    buildChatContextOverview(
      healthyInput({
        role: role({ personaName: "专属档案名" }),
      }),
    ),
    "profile",
  ).detail;

  assert.match(prompt, /性格类型为 ENFP/);
  for (const fragment of ["ENFP", "小助手", "桌面搭子", "住在桌角", "简短直接"]) {
    assert.match(prompt, new RegExp(fragment));
    assert.match(detail, new RegExp(fragment));
  }
  assert.match(detail, /性格类型 ENFP（含四轴倾向与行为说明）/);
  for (const displayOnly of ["大肥鱼", "专属档案名"]) {
    assert.equal(prompt.includes(displayOnly), false, `${displayOnly} 不应进入提示词`);
    assert.equal(detail.includes(displayOnly), false, `${displayOnly} 不应被宣称为已发送`);
  }
});

test("未激活或切换角色时阻断所有依赖角色的上下文，并指向数字人选择", () => {
  const noRoleInspection = inspection("chat", {
    ready: false,
    reason: "no_role",
    eligible: [],
    authorization: null,
  });
  const missingInput = healthyInput({
    role: undefined,
    vision: {
      inspection: noRoleInspection,
      targetNames: [],
      captureReady: true,
      screenPermission: "granted",
    },
  });
  const missing = buildChatContextOverview(missingInput);
  for (const id of ["profile", "history", "facts", "agent", "memory", "screen", "proactive-screen"]) {
    assert.equal(source(missing, id).state, "blocked", id);
    assert.match(source(missing, id).reason, /尚未激活数字人/, id);
  }
  assert.equal(missing.nextAction.label, "选择数字人");
  assert.equal(missing.nextAction.view, "library");
  assert.equal(missing.nextAction.section, "digital-humans");
  const missingVision = inspectChatVision(missingInput);
  assert.equal(missingVision.ready, false);
  assert.equal(missingVision.authorizationReady, false);
  assert.deepEqual(missingVision.targetNames, []);
  assert.equal(missingVision.blockedCode, "no_role");
  assert.match(missingVision.blockedMessage, /尚未激活数字人/);

  const changing = healthyInput({ role: role({ changing: true }) });
  const overview = buildChatContextOverview(changing);
  assert.match(source(overview, "profile").reason, /正在切换数字人/);
  assert.equal(inspectChatVision(changing).blockedCode, "no_role");
  assert.match(inspectChatVision(changing).blockedMessage, /正在切换数字人/);
  assert.equal(overview.nextAction.view, "library");

  for (const actorReady of [false, undefined]) {
    const unresolved = healthyInput({
      role: role({ actorReady }),
      vision: {
        inspection: inspection("chat"),
        targetNames: ["编辑器"],
        captureReady: true,
        screenPermission: "granted",
      },
      proactive: {
        ...healthyInput().proactive,
        inspection: inspection("proactive"),
        targetNames: ["编辑器"],
      },
    });
    const unresolvedOverview = buildChatContextOverview(unresolved);
    assert.equal(source(unresolvedOverview, "profile").state, "blocked");
    assert.match(source(unresolvedOverview, "profile").reason, /性格绑定或角色宿主尚未就绪/);
    assert.equal(source(unresolvedOverview, "history").state, "blocked");
    assert.equal(source(unresolvedOverview, "screen").state, "blocked");
    assert.equal(source(unresolvedOverview, "proactive-screen").state, "blocked");
    assert.equal(unresolvedOverview.nextAction.label, "选择数字人");
    assert.equal(unresolvedOverview.nextAction.view, "library");
    assert.equal(inspectChatVision(unresolved).ready, false);
    assert.equal(inspectChatVision(unresolved).blockedCode, "no_role");
    assert.match(inspectChatVision(unresolved).blockedMessage, /性格绑定或角色宿主尚未就绪/);
  }
});

test("模型配置错误、凭据缺失和文字未验证分别给出准确原因且不泄露原文", () => {
  const corrupt = healthyInput({
    model: model({
      configured: false,
      configError: "EACCES /Users/alice/secret/model-config.json token=sk-secret",
      config: undefined,
    }),
  });
  const corruptOverview = buildChatContextOverview(corrupt);
  const corruptProfile = source(corruptOverview, "profile");
  assert.equal(corruptProfile.state, "blocked");
  assert.match(corruptProfile.reason, /配置文件已损坏或无法读取/);
  assert.equal(JSON.stringify(corruptOverview).includes("alice"), false);
  assert.equal(JSON.stringify(corruptOverview).includes("sk-secret"), false);
  assert.equal(corruptOverview.nextAction.view, "settings");
  assert.equal(corruptOverview.nextAction.section, "model");
  assert.equal(inspectChatVision(corrupt).blockedCode, "model_missing");

  const credential = healthyInput({
    model: model({
      hasCredential: false,
      credentialState: "missing",
      credentialRequired: true,
      config: {
        adapterId: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
        model: "magpie",
      },
    }),
  });
  const credentialOverview = buildChatContextOverview(credential);
  assert.match(source(credentialOverview, "profile").reason, /尚未保存.*凭据/);
  assert.equal(inspectChatVision(credential).blockedCode, "credential_missing");
  assert.equal(credentialOverview.nextAction.section, "model");

  const textUnverified = healthyInput({
    model: model({
      capabilities: {
        text: { status: "unverified" },
      },
    }),
  });
  const textOverview = buildChatContextOverview(textUnverified);
  assert.equal(source(textOverview, "profile").state, "blocked");
  assert.match(source(textOverview, "profile").reason, /文字对话能力尚未完成测试/);
  assert.equal(source(textOverview, "history").state, "blocked");
  assert.equal(source(textOverview, "facts").state, "blocked");
  assert.equal(source(textOverview, "memory").state, "blocked");
  assert.equal(inspectChatVision(textUnverified).blockedCode, "text_unverified");
  assert.equal(textOverview.nextAction.label, "配置并验证模型");
});

test("历史、事实与收藏为空时保留空状态原因，未提供数量时给出通用自动说明", () => {
  const empty = buildChatContextOverview(
    healthyInput({
      historyCount: 0,
      memoryAvailableCount: 0,
      facts: [
        { kind: "time", expiresAt: NOW },
        { kind: "returned", expiresAt: NOW - 1 },
        { kind: "idle", expiresAt: Number.NaN },
      ],
    }),
  );
  assert.equal(source(empty, "history").state, "empty");
  assert.match(source(empty, "history").reason, /发出第一条普通对话/);
  assert.equal(source(empty, "memory").state, "empty");
  assert.match(source(empty, "memory").reason, /逐条设为“可用于对话”/);
  assert.equal(source(empty, "facts").state, "empty");
  assert.match(source(empty, "facts").detail, /没有未过期的系统事实/);
  assert.equal(empty.nextAction, undefined);

  const automatic = buildChatContextOverview(
    healthyInput({ historyCount: undefined, memoryAvailableCount: undefined }),
  );
  assert.equal(source(automatic, "history").state, "included");
  assert.match(source(automatic, "history").detail, /下一轮自动带入最近窗口/);
  assert.equal(source(automatic, "memory").state, "empty");
  assert.equal(automatic.nextAction, undefined);
});

test("Agent 五态与活跃会话数精确对应实际投影，未接入时不会把配置当作已安装", () => {
  const disabled = buildChatContextOverview(
    healthyInput({ agents: { status: agentStatus({ enabled: false }), configuredAdapterId: "codex" } }),
  );
  assert.equal(disabled.agentState, "disabled");
  assert.equal(disabled.agentName, "Codex");
  assert.equal(source(disabled, "agent").state, "blocked");
  assert.match(source(disabled, "agent").reason, /接入总闸已关闭/);
  assert.equal(disabled.nextAction.label, "接入当前 Agent");
  assert.equal(disabled.nextAction.view, "plugins");

  const unlinked = buildChatContextOverview(
    healthyInput({ agents: { status: agentStatus({ linkedAdapterId: null, adapters: [] }), configuredAdapterId: null } }),
  );
  assert.equal(unlinked.agentState, "unlinked");
  assert.equal(unlinked.agentName, undefined);
  assert.equal(source(unlinked, "agent").state, "blocked");
  assert.match(source(unlinked, "agent").detail, /当前没有链接到任何 Agent/);
  assert.equal(unlinked.activeSessionCount, undefined);

  const stopped = buildChatContextOverview(
    healthyInput({
      agents: {
        status: agentStatus({
          linkedAdapterId: null,
          adapters: [
            {
              id: "codex",
              displayName: "Codex",
              enabled: false,
              available: false,
              running: false,
            },
          ],
          sessions: [],
        }),
        configuredAdapterId: "codex",
      },
    }),
  );
  assert.equal(stopped.agentState, "stopped");
  assert.equal(stopped.agentName, "Codex");
  assert.equal(source(stopped, "agent").state, "blocked");
  assert.match(source(stopped, "agent").reason, /尚未安装或未启用/);
  assert.equal(stopped.activeSessionCount, undefined);
  assert.equal(stopped.nextAction.view, "plugins");

  const stoppedRuntime = buildChatContextOverview(
    healthyInput({
      agents: agentStatus({
        adapters: [
          {
            id: "codex",
            displayName: "Codex",
            enabled: true,
            available: true,
            running: false,
          },
        ],
      }),
    }),
  );
  assert.equal(stoppedRuntime.agentState, "stopped");
  assert.equal(stoppedRuntime.activeSessionCount, undefined);
  assert.match(source(stoppedRuntime, "agent").reason, /尚未运行/);

  const empty = buildChatContextOverview(
    healthyInput({ agents: agentStatus({ sessions: [] }) }),
  );
  assert.equal(empty.agentState, "empty");
  assert.equal(empty.activeSessionCount, 0);
  assert.equal(source(empty, "agent").state, "empty");
  assert.match(source(empty, "agent").detail, /当前没有活跃会话/);
  assert.equal(empty.nextAction, undefined);

  const active = buildChatContextOverview(
    healthyInput({
      agents: agentStatus({
        sessions: [
          ...agentStatus().sessions,
          {
            key: "codex:s2",
            adapterId: "codex",
            label: "second-project",
            state: "thinking",
            confidence: "observed",
            updatedAt: NOW - 2_000,
            evidence: "推理中",
            active: true,
          },
          {
            key: "codex:old",
            adapterId: "codex",
            label: "old-project",
            state: "done",
            confidence: "observed",
            updatedAt: NOW - 500_000,
            active: false,
          },
        ],
      }),
    }),
  );
  assert.equal(active.agentState, "active");
  assert.equal(active.activeSessionCount, 2);
  assert.match(source(active, "agent").detail, /共 2 个活跃会话/);
});

test("Agent 已配置但插件未安装时使用插件名称，并能识别组件未注册", () => {
  const pluginOnly = agentStatus({
    linkedAdapterId: null,
    adapters: [],
    sessions: [],
    plugins: [
      {
        id: "codex",
        name: "Codex 接入插件",
        kind: "observer",
        summary: "只读观察",
        install: { type: "local" },
        installed: false,
        connected: false,
        linked: false,
        available: false,
        running: false,
        status: "未安装",
        sessions: [],
        actions: [],
      },
    ],
  });
  const overview = buildChatContextOverview(
    healthyInput({ agents: { status: pluginOnly, configuredAdapterId: "codex" } }),
  );
  assert.equal(overview.agentState, "stopped");
  assert.equal(overview.agentName, "Codex 接入插件");
  assert.match(source(overview, "agent").detail, /Codex 接入插件 已配置接入/);

  const runtimeMissing = healthyInput({
    agents: agentStatus({ linkedAdapterId: "codex", adapters: [] }),
  });
  const missingOverview = buildChatContextOverview(runtimeMissing);
  assert.equal(missingOverview.agentState, "stopped");
  assert.match(source(missingOverview, "agent").reason, /未启用或未注册/);
});

test("open-vetta 接收器运行但 Agent 侧未握手时，不展示为已连接或活跃", () => {
  const base = agentStatus({
    linkedAdapterId: "open-vetta",
    focusKey: "open-vetta:s1",
    adapters: [{
      id: "open-vetta",
      displayName: "open-vetta",
      enabled: true,
      available: true,
      running: true,
    }],
    sessions: [{
      key: "open-vetta:s1",
      adapterId: "open-vetta",
      label: "vetta-demo",
      state: "working",
      confidence: "observed",
      updatedAt: NOW - 1_000,
      evidence: "工具 x1",
      active: true,
    }],
    plugins: [{
      id: "open-vetta",
      name: "open-vetta",
      kind: "reporter",
      summary: "主动上报",
      install: { type: "prompt" },
      installed: false,
      connected: false,
      linked: true,
      available: true,
      running: true,
      status: "等待 Agent 侧插件握手",
      sessions: [],
      actions: [],
    }],
  });
  const disconnected = buildChatContextOverview(healthyInput({ agents: base }));
  assert.equal(disconnected.agentState, "stopped");
  assert.equal(disconnected.agentName, "open-vetta");
  assert.equal(disconnected.activeSessionCount, undefined);
  assert.equal(source(disconnected, "agent").state, "blocked");
  assert.match(source(disconnected, "agent").reason, /尚未完成握手/);
  assert.equal(disconnected.nextAction.view, "plugins");

  const handshaken = buildChatContextOverview(healthyInput({
    agents: {
      ...base,
      plugins: base.plugins.map((plugin) => ({ ...plugin, installed: true, connected: true })),
    },
  }));
  assert.equal(handshaken.agentState, "active");
  assert.equal(handshaken.activeSessionCount, 1);
  assert.equal(source(handshaken, "agent").state, "included");
  assert.match(source(handshaken, "agent").detail, /open-vetta：正在执行 · vetta-demo/);
});

test("文字已验证但看图未验证时必须阻断对话看图，不能报告 ready", () => {
  const input = healthyInput({
    model: model({
      capabilities: {
        vision: { status: "unverified" },
      },
    }),
  });
  const inspectionResult = inspectChatVision(input);
  assert.equal(inspectionResult.ready, false);
  assert.equal(inspectionResult.visionReady, false);
  assert.equal(inspectionResult.authorizationReady, true);
  assert.equal(inspectionResult.blockedCode, "vision_unverified");
  assert.match(inspectionResult.blockedMessage, /对话看图能力尚未完成测试/);
  assert.deepEqual(inspectionResult.targetNames, ["编辑器"]);

  const overview = buildChatContextOverview(input);
  const screen = source(overview, "screen");
  assert.equal(screen.state, "blocked");
  assert.match(screen.reason, /对话看图能力尚未完成测试/);
  assert.equal(overview.nextAction.label, "完成看图测试");
  assert.equal(overview.nextAction.view, "settings");
  assert.equal(overview.nextAction.section, "model");
});

test("对话看图逐个报告系统权限、捕获层与观察授权问题", () => {
  const denied = healthyInput({
    screenPermission: "denied",
    vision: {
      inspection: inspection("chat"),
      targetNames: ["编辑器"],
      captureReady: false,
      screenPermission: "denied",
    },
  });
  assert.equal(inspectChatVision(denied).blockedCode, "screen_permission");
  assert.match(inspectChatVision(denied).blockedMessage, /屏幕录制权限未允许/);
  assert.equal(source(buildChatContextOverview(denied), "screen").state, "blocked");

  const captureDown = healthyInput({
    vision: {
      inspection: inspection("chat"),
      targetNames: ["编辑器"],
      captureReady: false,
      screenPermission: "granted",
    },
  });
  assert.equal(inspectChatVision(captureDown).blockedCode, "observation_unavailable");
  assert.match(inspectChatVision(captureDown).blockedMessage, /捕获层不可用/);

  const noResult = healthyInput({
    vision: {
      targetNames: [],
      captureReady: true,
      screenPermission: "granted",
    },
  });
  assert.equal(inspectChatVision(noResult).blockedCode, "observation_unavailable");
  assert.match(inspectChatVision(noResult).blockedMessage, /尚未返回屏幕权限检查结果/);

  const none = healthyInput({
    vision: {
      inspection: inspection("chat", { eligible: [], authorization: null }),
      targetNames: [],
      captureReady: true,
      screenPermission: "granted",
    },
  });
  const noneInspection = inspectChatVision(none);
  assert.equal(noneInspection.blockedCode, "no_authorization");
  assert.equal(noneInspection.authorizationReady, false);
  assert.deepEqual(noneInspection.targetNames, []);
  assert.match(source(buildChatContextOverview(none), "screen").reason, /设置 → 权限.*重新开启/);

  const permissionDisabled = healthyInput({
    vision: {
      inspection: inspection("chat", {
        ready: false,
        reason: "permission_disabled",
        eligible: [],
        authorization: null,
      }),
      targetNames: [],
      captureReady: true,
      screenPermission: "granted",
    },
  });
  const disabledInspection = inspectChatVision(permissionDisabled);
  assert.equal(disabledInspection.blockedCode, "permission_disabled");
  assert.match(disabledInspection.blockedMessage, /设置 → 权限/);
  const disabledOverview = buildChatContextOverview(permissionDisabled);
  assert.match(source(disabledOverview, "screen").reason, /设置 → 权限/);
  assert.deepEqual(disabledOverview.nextAction, {
    label: "打开权限设置",
    view: "settings",
    section: "permissions",
  });

  const mismatch = healthyInput({
    vision: {
      inspection: inspection("chat", {
        ready: false,
        reason: "model_mismatch",
        eligible: [],
        authorization: null,
        modelMismatchCount: 1,
      }),
      targetNames: [],
      captureReady: true,
      screenPermission: "granted",
    },
  });
  assert.equal(inspectChatVision(mismatch).blockedCode, "model_mismatch");
  assert.match(source(buildChatContextOverview(mismatch), "screen").reason, /仍绑定旧模型.*设置 → 权限/);

  const multipleGrant = authorization({ id: "auth-2", target: "window:2", targetName: "邮件" });
  const multiple = healthyInput({
    vision: {
      inspection: inspection("chat", {
        eligible: [authorization(), multipleGrant],
        authorization: null,
      }),
      targetNames: [],
      captureReady: true,
      screenPermission: "granted",
    },
  });
  const multipleInspection = inspectChatVision(multiple);
  assert.equal(multipleInspection.blockedCode, "multiple_authorizations");
  assert.equal(multipleInspection.authorizationReady, false);
  assert.equal(multipleInspection.authorizationCount, 2);
  assert.match(source(buildChatContextOverview(multiple), "screen").reason, /屏幕观察状态异常.*设置 → 权限/);

  const gatewayNoRole = healthyInput({
    vision: {
      inspection: inspection("chat", {
        ready: false,
        reason: "no_role",
        eligible: [],
        authorization: null,
      }),
      targetNames: [],
      captureReady: true,
      screenPermission: "granted",
    },
  });
  const gatewayInspection = inspectChatVision(gatewayNoRole);
  assert.equal(gatewayInspection.blockedCode, "observation_unavailable");
  assert.match(gatewayInspection.blockedMessage, /观察网关当前不可用/);
});

test("主动观察分别报告关闭、暂停、结构化/视觉未验证、隐藏与锁屏", () => {
  const disabled = healthyInput({
    proactive: {
      ...healthyInput().proactive,
      enabled: false,
    },
  });
  const disabledSource = source(buildChatContextOverview(disabled), "proactive-screen");
  assert.equal(disabledSource.state, "blocked");
  assert.match(disabledSource.reason, /在「设置 → 权限」开启/);
  assert.match(disabledSource.reason, /主动陪伴/);

  const disabledWithModelGap = healthyInput({
    model: model({
      capabilities: {
        structured: { status: "unverified" },
      },
    }),
    proactive: {
      ...healthyInput().proactive,
      enabled: false,
    },
  });
  const combined = source(buildChatContextOverview(disabledWithModelGap), "proactive-screen");
  assert.match(combined.reason, /主动行动当前关闭，且开启后仍不可用/);
  assert.match(combined.reason, /主动判断能力尚未完成测试/);

  const paused = buildChatContextOverview(
    healthyInput({
      proactive: {
        ...healthyInput().proactive,
        paused: true,
      },
    }),
  );
  assert.match(source(paused, "proactive-screen").detail, /本次会话已暂停主动观察/);
  assert.match(source(paused, "proactive-screen").reason, /恢复主动后/);

  const structuredGap = healthyInput({
    model: model({
      capabilities: {
        structured: { status: "unverified" },
      },
    }),
  });
  const structuredOverview = buildChatContextOverview(structuredGap);
  assert.match(source(structuredOverview, "proactive-screen").reason, /主动判断能力尚未完成测试/);
  assert.equal(structuredOverview.nextAction.label, "完成结构化测试");
  assert.equal(structuredOverview.nextAction.section, "model");

  const visionGap = healthyInput({
    model: model({
      capabilities: {
        vision: { status: "failed" },
      },
    }),
  });
  const visionOverview = buildChatContextOverview(visionGap);
  assert.match(source(visionOverview, "proactive-screen").reason, /主动看图能力检查未通过/);
  assert.equal(visionOverview.nextAction.label, "完成看图测试");

  const hidden = healthyInput({
    proactive: {
      ...healthyInput().proactive,
      showPet: false,
    },
  });
  const hiddenOverview = buildChatContextOverview(hidden);
  assert.match(source(hiddenOverview, "proactive-screen").reason, /隐藏桌宠时主动观察不会运行/);
  assert.equal(hiddenOverview.nextAction.label, "恢复桌面角色");
  assert.equal(hiddenOverview.nextAction.view, "settings");
  assert.equal(hiddenOverview.nextAction.section, "appearance");

  const locked = buildChatContextOverview(
    healthyInput({
      proactive: {
        ...healthyInput().proactive,
        locked: true,
      },
    }),
  );
  assert.match(source(locked, "proactive-screen").reason, /锁屏或休眠期间主动链路被暂停/);

  const suspended = buildChatContextOverview(
    healthyInput({
      proactive: {
        ...healthyInput().proactive,
        suspended: true,
      },
    }),
  );
  assert.match(source(suspended, "proactive-screen").reason, /锁屏或休眠期间主动链路被暂停/);
});

test("主动观察遇到权限、授权不匹配或非持续授权时给出对应原因", () => {
  const denied = healthyInput({
    proactive: {
      ...healthyInput().proactive,
      screenPermission: "not-determined",
      captureReady: false,
    },
  });
  assert.match(source(buildChatContextOverview(denied), "proactive-screen").reason, /尚未确认系统屏幕录制权限/);

  const captureDown = healthyInput({
    proactive: {
      ...healthyInput().proactive,
      captureReady: false,
    },
  });
  assert.match(source(buildChatContextOverview(captureDown), "proactive-screen").reason, /捕获层不可用/);

  const noInspection = healthyInput({
    proactive: {
      ...healthyInput().proactive,
      inspection: undefined,
    },
  });
  assert.match(source(buildChatContextOverview(noInspection), "proactive-screen").reason, /未返回屏幕权限检查结果/);

  const noAuthorization = healthyInput({
    proactive: {
      ...healthyInput().proactive,
      inspection: inspection("proactive", {
        ready: false,
        reason: "no_authorization",
        eligible: [],
        authorization: null,
      }),
    },
  });
  const noAuthOverview = buildChatContextOverview(noAuthorization);
  assert.match(source(noAuthOverview, "proactive-screen").reason, /没有可用于主动观察的屏幕权限/);
  assert.equal(noAuthOverview.nextAction.label, "检查屏幕权限");
  assert.equal(noAuthOverview.nextAction.section, "permissions");

  const permissionDisabled = healthyInput({
    proactive: {
      ...healthyInput().proactive,
      inspection: inspection("proactive", {
        ready: false,
        reason: "permission_disabled",
        eligible: [],
        authorization: null,
      }),
    },
  });
  const permissionDisabledOverview = buildChatContextOverview(permissionDisabled);
  assert.match(source(permissionDisabledOverview, "proactive-screen").reason, /设置 → 权限/);
  assert.equal(permissionDisabledOverview.nextAction.label, "打开权限设置");
  assert.equal(permissionDisabledOverview.nextAction.section, "permissions");

  const proactiveMismatch = healthyInput({
    proactive: {
      ...healthyInput().proactive,
      inspection: inspection("proactive", {
        ready: false,
        reason: "proactive_not_allowed",
        eligible: [],
        authorization: null,
        purposeMismatchCount: 1,
      }),
    },
  });
  assert.match(source(buildChatContextOverview(proactiveMismatch), "proactive-screen").reason, /未允许主动观察.*设置 → 权限/);

  const multiple = healthyInput({
    proactive: {
      ...healthyInput().proactive,
      inspection: inspection("proactive", {
        eligible: [authorization(), authorization({ id: "auth-2", target: "window:2" })],
        authorization: null,
      }),
    },
  });
  assert.match(source(buildChatContextOverview(multiple), "proactive-screen").reason, /屏幕观察状态异常.*设置 → 权限/);
});

test("主动观察就绪时区分仅回桌面触发与定时触发，截图范围保持清晰", () => {
  const onReturn = buildChatContextOverview(
    healthyInput({
      proactive: {
        ...healthyInput().proactive,
        intervalMin: 0,
      },
    }),
  );
  assert.match(source(onReturn, "proactive-screen").detail, /只在回到桌面时触发/);

  const timed = buildChatContextOverview(
    healthyInput({
      proactive: {
        ...healthyInput().proactive,
        intervalMin: 15,
        inspection: inspection("proactive"),
        targetNames: ["主屏"],
        targetScope: "screen",
      },
    }),
  );
  assert.match(source(timed, "proactive-screen").detail, /在回到桌面或每 15 分钟触发/);
  assert.match(source(timed, "proactive-screen").detail, /主屏/);
});

test("主动关闭时不会因模型未验证而抢占下一步，结构化未完成为启用态首要动作", () => {
  const disabledStructured = healthyInput({
    model: model({
      capabilities: {
        structured: { status: "unverified" },
      },
    }),
    agents: { status: agentStatus({ linkedAdapterId: null, adapters: [] }), configuredAdapterId: null },
    proactive: {
      ...healthyInput().proactive,
      enabled: false,
    },
  });
  const disabledOverview = buildChatContextOverview(disabledStructured);
  assert.equal(disabledOverview.nextAction.label, "接入当前 Agent");
  assert.equal(disabledOverview.nextAction.view, "plugins");

  const enabledStructured = healthyInput({
    model: model({
      capabilities: {
        structured: { status: "unverified" },
      },
    }),
    agents: { status: agentStatus({ linkedAdapterId: null, adapters: [] }), configuredAdapterId: null },
  });
  const enabledOverview = buildChatContextOverview(enabledStructured);
  assert.equal(enabledOverview.nextAction.label, "完成结构化测试");
  assert.equal(enabledOverview.nextAction.section, "model");
});

test("未授权时给出可执行入口，并从目标 id 中提炼安全名称", () => {
  const screenInspection = inspection("chat", {
    authorization: authorization({
      id: "auth-screen",
      target: "screen:primary",
      targetName: undefined,
      scope: "screen",
    }),
  });
  const input = healthyInput({
    vision: {
      inspection: screenInspection,
      captureReady: true,
      screenPermission: "granted",
    },
  });
  const inspectionResult = inspectChatVision(input);
  assert.equal(inspectionResult.ready, true);
  assert.equal(inspectionResult.targetScope, "screen");
  assert.deepEqual(inspectionResult.targetNames, ["整屏（主显示器）"]);

  const windowNoName = inspectChatVision(
    healthyInput({
      vision: {
        inspection: inspection("chat", {
          authorization: authorization({ target: "window:private-session-key", targetName: undefined }),
        }),
        captureReady: true,
        screenPermission: "granted",
      },
    }),
  );
  assert.deepEqual(windowNoName.targetNames, ["已授权窗口"]);
  assert.equal(JSON.stringify(windowNoName).includes("private-session-key"), false);

  const allScreens = inspectChatVision(
    healthyInput({
      vision: {
        inspection: inspection("chat", {
          authorization: authorization({ target: "screen:all", targetName: undefined, scope: "screen" }),
        }),
        captureReady: true,
        screenPermission: "granted",
      },
    }),
  );
  assert.deepEqual(allScreens.targetNames, ["整屏（自动取首块可捕获屏幕）"]);
});

test("角色名、目标名和模型地址中的敏感信息与方向控制字符不会原样展示", () => {
  const hostileInput = healthyInput({
    role: role({
      characterName: "大肥鱼\u202e\n隐藏行",
      identityName: "小助手\u0000\n主管",
    }),
    model: model({
      config: {
        adapterId: "openai-compatible",
        baseUrl: "https://alice:super-pass@api.example.com/v1?token=sk-query-secret#frag",
        model: "magpie\u0007",
      },
    }),
    vision: {
      inspection: inspection("chat", {
        authorization: authorization({
          target: "window:secret-session",
          targetName: `编辑器\u0000/Users/alice/secret.txt token=sk-target-secret ${"x".repeat(140)}`,
        }),
      }),
      captureReady: true,
      screenPermission: "granted",
    },
  });
  const overview = buildChatContextOverview(hostileInput);
  const serialized = JSON.stringify(overview);
  assert.equal(serialized.includes("super-pass"), false);
  assert.equal(serialized.includes("sk-query-secret"), false);
  assert.equal(serialized.includes("sk-target-secret"), false);
  assert.equal(serialized.includes("/Users/alice"), false);
  assert.equal(serialized.includes("\u202e"), false);
  assert.equal(serialized.includes("\u0000"), false);
  assert.equal(overview.modelBaseUrl, "https://api.example.com/v1");
  assert.equal([...overview.roleName].length <= 60, true);
  const screen = source(overview, "screen");
  assert.equal([...screen.detail].length < 300, true);
  assert.match(screen.detail, /已授权窗口/);
  assert.equal(JSON.stringify(inspectChatVision(hostileInput)).includes("sk-target-secret"), false);
});
