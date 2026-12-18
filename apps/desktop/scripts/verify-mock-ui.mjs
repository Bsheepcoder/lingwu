/**
 * 面板全功能 mock 自动化回归。
 *
 * 用真实 debug/index.html + debug.js，配一份内存中的可控 DebugBridge，
 * 不访问网络、不读写用户目录，串起六个视图与跨视图动作：
 *  - 面板：角色状态、位置感知、预览收起、标题栏窗口按钮与应用更新弹窗
 *  - 设置：分类 Tab、外观、同步配置/错误回执/刷新/断开、热更新与回退
 *  - 角色库：导出包、角色独立更新通道、更新/回退、创作台、导入
 *  - 状态树与场景动作：状态归属、分支展开、试播动作
 *  - Agent 接入：每插件自己的图标/会话/审批/提示词/连接与错误回执
 *
 * 运行前需已构建 desktop（npm run build）；由 npm run verify:mock:ui 负责。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CODEX_ICON,
  DEEPSEEK_HARNESS_ICON,
  OPEN_VETTA_ICON,
} from "../dist/shared/agent-icons.js";
import { BUILTIN_AGENT_CATALOG_RAW } from "../dist/shared/agent-catalog-data.js";
import { buildChatContextOverview } from "../dist/main/chat-context-overview.js";
import {
  PERSONA_DIMENSIONS,
  PERSONA_PRESETS,
  createPersonaProfile,
  personaType,
} from "@desktop-pet/core";
import { removeTestDir, stopTestProcess } from "./test-cleanup.mjs";

const require = createRequire(import.meta.url);
const electron = require("electron");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const keepArtifacts = process.argv.includes("--keep");
const NOW = Date.now();
const PORTRAIT =
  "data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2064%2064%22%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2216%22%20fill%3D%22%232b3548%22%2F%3E%3Ccircle%20cx%3D%2232%22%20cy%3D%2232%22%20r%3D%2218%22%20fill%3D%22%2347d7a8%22%2F%3E%3C%2Fsvg%3E";

function actionsOf(group) {
  const fallback = {
    idle: { id: "idle-1", name: "东张西望", loop: true, autoDuration: [6000, 10000] },
    work: { id: "work-1", name: "放大镜", loop: true, autoDuration: [8000, 12000] },
    rest: { id: "rest-1", name: "打盹", loop: true },
    alert: { id: "alert-1", name: "跳跳举手", loop: false },
  };
  return { ...fallback[group], group, url: "" };
}

function scenesWith(prefix) {
  return [
    {
      key: "idle",
      label: "待机",
      group: "idle",
      required: true,
      actions: [{ ...actionsOf("idle"), id: `${prefix}-idle-1` }],
    },
    {
      key: "working",
      label: "工作",
      group: "work",
      required: true,
      actions: [{ ...actionsOf("work"), id: `${prefix}-work-1`, states: ["working", "thinking"] }],
    },
    {
      key: "resting",
      label: "休息",
      group: "rest",
      required: true,
      actions: [{ ...actionsOf("rest"), id: `${prefix}-rest-1` }],
    },
    {
      key: "feedback",
      label: "反馈",
      group: "alert",
      required: true,
      actions: [{ ...actionsOf("alert"), id: `${prefix}-alert-1` }],
    },
    {
      key: "greet",
      label: "打招呼",
      group: "greet",
      required: false,
      binds: ["done"],
      actions: [
        {
          id: `${prefix}-greet-1`,
          name: "挥挥手",
          group: "greet",
          url: "",
          loop: false,
          states: ["done"],
        },
      ],
    },
  ];
}

const dafiyuScenes = scenesWith("dafiyu");
const catScenes = scenesWith("cat");
const dafiyuActions = dafiyuScenes.flatMap((scene) => scene.actions);
const catActions = catScenes.flatMap((scene) => scene.actions);

const dafiyuView = {
  id: "dafiyu",
  name: "大肥鱼",
  description: "一条住在桌面右下角的大肥鱼。",
  groups: ["alert", "idle", "rest", "work"],
  scenes: dafiyuScenes,
  actions: dafiyuActions,
  portrait: PORTRAIT,
  appearance: { themeId: "glass", accentId: "ether", mode: "dark" },
  actionFile: "放大镜",
  actionId: "dafiyu-work-1",
};

const catView = {
  id: "custom-cat",
  name: "云朵猫",
  description: "用户自己制作的一只小猫。",
  groups: ["alert", "idle", "rest", "work"],
  scenes: catScenes,
  actions: catActions,
  portrait: PORTRAIT,
  actionFile: "东张西望",
  actionId: "cat-idle-1",
};

const characterViews = {
  dafiyu: dafiyuView,
  "custom-cat": catView,
};

const dafiyuSummary = {
  id: "dafiyu",
  name: "大肥鱼",
  groups: dafiyuView.groups,
  sceneCount: dafiyuScenes.length,
  actions: dafiyuActions.length,
  builtin: true,
  active: true,
  portrait: PORTRAIT,
  meta: {
    id: "dafiyu",
    packId: "dafiyu",
    version: "1.1.0",
    source: "builtin",
    updateUrl: "https://example.invalid/dafiyu.update.json",
    license: "CC-BY-NC-4.0",
    appearance: { themeId: "glass", accentId: "ether", mode: "dark" },
    legacy: false,
  },
  updateSource: "https://example.invalid/dafiyu.update.json",
  canRollback: false,
};

const catSummary = {
  id: "custom-cat",
  name: "云朵猫",
  groups: catView.groups,
  sceneCount: catScenes.length,
  actions: catActions.length,
  builtin: false,
  active: false,
  portrait: PORTRAIT,
  meta: {
    id: "custom-cat",
    packId: "cat",
    version: "2.0.0",
    source: "imported",
    legacy: false,
  },
  canRollback: true,
};

const personaEnfp = createPersonaProfile("ENFP");
const personaIstj = createPersonaProfile("ISTJ");

const initialStatus = {
  view: "panel",
  state: "working",
  pending: undefined,
  group: "work",
  actionFile: "放大镜",
  actionId: "dafiyu-work-1",
  tried: ["work", "idle"],
  character: dafiyuView,
  settings: {
    appearance: {
      version: 2,
      themeId: "native",
      mode: "system",
      accentId: "cobalt",
      density: "comfortable",
      motion: "standard",
    },
    theme: "auto",
    scale: 50,
    autostart: false,
    showPet: true,
    tray: true,
    previewCollapsed: false,
    updateCheck: true,
    updateBehavior: "download",
    deviceId: "mock-device",
    autoPlay: true,
    appAutoUpdate: true,
  },
  autostartEffective: true,
  update: {
    phase: "available",
    blocked: false,
    version: "0.3.7",
    current: "0.3.6",
    releasedAt: "2026-12-15T00:00:00.000Z",
    notes: ["模拟热更新包", "用于覆盖设置页更新与回退"],
    requiresRestart: false,
    changes: { renderer: 2, characters: 0, main: 0, preload: 0 },
    previous: undefined,
    appliedAt: undefined,
    error: undefined,
    inboxDir: "C:\\Users\\Mock\\AppData\\Roaming\\Lumi\\updates",
    stage: undefined,
    stageStartedAt: undefined,
    stuck: false,
  },
  bubble: {
    id: "mock-bubble-1",
    state: "working",
    title: "正在干活",
    detail: "niop-atsp-doc · 工具 x1",
    tone: "accent",
    autoHideMs: 60000,
  },
  log: [
    { at: NOW - 2000, from: "idle", to: "thinking", reason: "mock" },
    { at: NOW - 1000, from: "thinking", to: "working", reason: "mock" },
  ],
  characters: [dafiyuSummary, catSummary],
  settingsSaveError: undefined,
  perception: {
    schema: 1,
    seq: 3,
    at: NOW,
    stale: false,
    pet: {
      bounds: { x: 1590, y: 730, width: 320, height: 320 },
      body: { x: 52, y: 0, width: 216, height: 320 },
      displayId: 1,
      normalized: { x: 0.92, y: 0.89 },
      margins: { left: 1590, right: 10, top: 730, bottom: 30 },
      edges: { horizontal: "right", vertical: "bottom" },
      corner: "br",
      visibleRatio: 1,
      dragging: false,
      space: { left: 1590, right: 10, top: 730, bottom: 30 },
    },
    displays: [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        scaleFactor: 1.25,
        rotation: 0,
        primary: true,
        label: "主屏",
      },
    ],
    system: {
      platform: process.platform === "darwin" ? "darwin" : "win32",
      idleSeconds: 0,
      onBattery: undefined,
      darkMode: true,
      locale: "zh-CN",
      timezone: "Asia/Shanghai",
    },
    agents: [],
  },
  treeCharacterId: undefined,
  appVersion: "0.3.6",
  effectiveVersion: "0.3.6",
  characterUpdates: {
    enabled: true,
    behavior: "download",
    lastCheckAt: undefined,
    entries: [
      {
        id: "dafiyu",
        name: "大肥鱼",
        currentVersion: "1.1.0",
        version: "1.2.0",
        phase: "available",
        notes: ["新增打招呼动作"],
        sourceUrl: "https://example.invalid/dafiyu.update.json",
      },
    ],
  },
  sync: { configured: false, connected: false, syncing: false },
  agents: {
    enabled: true,
    linkedAdapterId: "deepseek-harness",
    focusKey: "deepseek-harness:s1",
    adapters: [
      {
        id: "deepseek-harness",
        displayName: "DeepSeek Harness",
        enabled: true,
        available: true,
        running: true,
        detail: "只读观察 · 最近事件 2s 前",
      },
      {
        id: "codex",
        displayName: "Codex",
        enabled: false,
        available: true,
        running: false,
        detail: "插件尚未安装",
      },
      {
        id: "open-vetta",
        displayName: "open-vetta",
        enabled: false,
        available: true,
        running: false,
        detail: "等待主动上报插件连接",
      },
    ],
    sessions: [
      {
        key: "deepseek-harness:s1",
        adapterId: "deepseek-harness",
        label: "niop-atsp-doc",
        cwd: "D:\\Code\\niop\\niop-atsp-doc",
        state: "working",
        confidence: "observed",
        updatedAt: NOW,
        evidence: "工具 x1",
        evidenceKind: "plugin",
        evidenceSource: "dsh-plugin",
        active: true,
      },
      {
        key: "open-vetta:v1",
        adapterId: "open-vetta",
        label: "vetta-demo",
        cwd: "/work/vetta-demo",
        state: "thinking",
        confidence: "observed",
        updatedAt: NOW - 4000,
        evidence: "主动上报",
        evidenceKind: "plugin",
        evidenceSource: "open-vetta",
        active: true,
      },
    ],
    plugins: [
      {
        id: "deepseek-harness",
        name: "DeepSeek Harness",
        icon: DEEPSEEK_HARNESS_ICON,
        kind: "observer",
        summary: "连接时按需安装本机观察插件，只读会话投影；可另装桥接插件读取审批与过程。",
        location: "~/.dsh/storages/session_projcache/sessions",
        install: { type: "local" },
        installed: true,
        connected: true,
        linked: true,
        available: true,
        running: true,
        status: "只读观察 · 最近事件 2s 前 · 桥接插件 v0.1.0（有更新 v0.1.1）",
        version: "0.1.0",
        latestVersion: "0.1.1",
        updateAvailable: true,
        actions: ["link", "unlink", "uninstall", "check", "install", "open", "cancel-session"],
        actionLabels: {
          check: "检查插件更新",
          install: "安装桥接插件",
          open: "打开 DeepSeek Harness",
        },
        approvals: [
          {
            id: "ap-1",
            sessionId: "s1",
            toolName: "bash",
            detail: "npm test",
            reason: "需要在工作区外执行命令",
            askedAt: NOW - 1000,
          },
        ],
        canCancelSessions: true,
        sessions: [
          {
            key: "deepseek-harness:s1",
            adapterId: "deepseek-harness",
            label: "niop-atsp-doc",
            cwd: "D:\\Code\\niop\\niop-atsp-doc",
            state: "working",
            confidence: "observed",
            updatedAt: NOW,
            evidence: "工具 x1",
            evidenceKind: "plugin",
            evidenceSource: "dsh-plugin",
            active: true,
          },
        ],
      },
      {
        id: "codex",
        name: "Codex",
        icon: CODEX_ICON,
        kind: "observer",
        summary: "连接时按需安装本机观察插件，只读 Codex 的会话日志，不修改 Codex 配置。",
        location: "~/.codex/sessions",
        install: { type: "local" },
        installed: false,
        connected: false,
        linked: false,
        available: true,
        running: false,
        status: "连接插件尚未安装 · 连接时按需准备",
        actions: ["link", "unlink", "uninstall"],
        sessions: [],
      },
      {
        id: "open-vetta",
        name: "open-vetta",
        icon: OPEN_VETTA_ICON,
        kind: "reporter",
        summary: "由 open-vetta Agent 安装 lingwu-plugin-vetta 并主动上报；灵坞只提供安装提示词。",
        install: {
          type: "prompt",
          steps: [
            "复制安装提示词交给 open-vetta Agent",
            "由 Agent 安装并授权 lingwu-plugin-vetta",
            "插件握手成功后自动连接",
          ],
          prompt:
            "请为本机灵坞安装 open-vetta 主动上报插件 lingwu-plugin-vetta，并按仓库说明完成授权。",
        },
        installed: false,
        connected: false,
        linked: false,
        available: true,
        running: false,
        status: "尚未启用 · 复制安装提示词交给 open-vetta Agent 安装插件",
        actions: ["link", "unlink", "check", "copy-prompt"],
        actionLabels: {
          check: "检查插件更新",
          "copy-prompt": "复制安装提示词",
        },
        sessions: [
          {
            key: "open-vetta:v1",
            adapterId: "open-vetta",
            label: "vetta-demo",
            cwd: "/work/vetta-demo",
            state: "thinking",
            confidence: "observed",
            updatedAt: NOW - 4000,
            evidence: "主动上报",
            evidenceKind: "plugin",
            evidenceSource: "open-vetta",
            active: true,
          },
        ],
      },
    ],
  },
  roleInstances: [
    {
      roleId: "role-dafiyu",
      packageId: "dafiyu",
      packageName: "大肥鱼",
      personaId: "persona-1",
      personaName: "好奇联结",
      personaType: "ENFP",
      identityId: "identity-1",
      identityName: "小助手",
      active: true,
      createdAt: NOW - 10_000,
    },
  ],
  roleStamp: {
    roleId: "role-dafiyu",
    activationEpoch: 1,
    profileRevision: 0,
    runtimeNonce: "mock-runtime-1",
  },
  identity: {
    roleId: "role-dafiyu",
    identityId: "identity-1",
    packageId: "dafiyu",
    characterName: "大肥鱼",
    personaName: "ENFP",
    personaType: "ENFP",
    name: "小助手",
    title: "桌面搭子",
    description: "住在桌面右下角的鱼。",
    style: "简短、放松。",
    updatedAt: NOW - 1000,
  },
  identityProfiles: [
    {
      id: "identity-1",
      name: "小助手",
      title: "桌面搭子",
      description: "住在桌面右下角的鱼。",
      style: "简短、放松。",
      createdAt: NOW - 20_000,
      updatedAt: NOW - 1000,
    },
    {
      id: "identity-2",
      name: "稳稳",
      title: "把小事收好的搭档",
      description: "先确认眼前的事情有没有被收住。",
      style: "简洁、可靠。",
      createdAt: NOW - 10_000,
      updatedAt: NOW - 500,
    },
  ],
  personaStudio: {
    personas: [
      { id: "persona-1", name: "好奇联结", type: personaType(personaEnfp), profile: personaEnfp },
      { id: "persona-2", name: "稳当执行", type: personaType(personaIstj), profile: personaIstj },
    ],
    bindings: [
      { packageId: "dafiyu", roleId: "role-dafiyu", personaId: "persona-1" },
    ],
    presets: PERSONA_PRESETS.map((preset) => ({ ...preset, traits: { ...preset.traits } })),
    axes: PERSONA_DIMENSIONS.map((axis) => ({
      id: axis.id,
      lowLabel: axis.lowLabel,
      highLabel: axis.highLabel,
    })),
  },
  model: {
    configured: true,
    hasCredential: true,
    credentialState: "stored",
    config: {
      adapterId: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      model: "example-model",
    },
    capabilities: {
      text: { status: "verified", checkedAt: NOW - 60_000 },
      structured: { status: "verified", checkedAt: NOW - 50_000 },
      vision: { status: "unverified" },
    },
  },
  proactive: {
    enabled: true,
    paused: false,
    last: {
      at: NOW - 30_000,
      ok: true,
      actionId: "window.observe",
      reason: "刚回到桌面",
      summary: "刚刚想看看你在做什么",
    },
  },
  lifecycle: {
    events: [
      {
        id: "life-4",
        at: NOW - 2_000,
        stage: "act",
        status: "success",
        title: "轻轻说了一句",
        detail: "“需要我帮你看看吗？”",
        actionId: "bubble.say",
        model: "example-model",
      },
      {
        id: "life-3",
        at: NOW - 4_000,
        stage: "decide",
        status: "success",
        title: "性格裁决通过",
        detail: "体察度 0.8 · 决定靠近",
        actorName: "小助手",
      },
      {
        id: "life-2",
        at: NOW - 6_000,
        stage: "model",
        status: "success",
        title: "理解当前情境",
        detail: "建议轻量互动",
        model: "example-model",
        usage: { promptTokens: 320, completionTokens: 42, totalTokens: 362 },
      },
      {
        id: "life-1",
        at: NOW - 8_000,
        stage: "observe",
        status: "success",
        title: "观察已授权窗口",
        detail: "代码编辑器",
        targetName: "编辑器",
      },
    ],
    observers: [
      { stage: "observe", label: "观察", enabled: true, detail: "full", source: "系统事实 + 已授权窗口", input: "事实与授权", output: "短期观察", description: "看见机会", eventCount: 1, lastAt: NOW - 8000, lastStatus: "success", configTarget: "capabilities" },
      { stage: "model", label: "理解", enabled: true, detail: "full", source: "用户配置的模型", input: "性格与事实", output: "受限方案", description: "提出方案", eventCount: 1, lastAt: NOW - 6000, lastStatus: "success", configTarget: "model" },
      { stage: "decide", label: "裁决", enabled: true, detail: "full", source: "性格规则", input: "方案与授权", output: "执行或不行动", description: "性格裁决", eventCount: 1, lastAt: NOW - 4000, lastStatus: "success", configTarget: "personas" },
      { stage: "act", label: "行动", enabled: true, detail: "full", source: "表现协调器", input: "裁决结果", output: "气泡或静默", description: "唯一出口", eventCount: 1, lastAt: NOW - 2000, lastStatus: "success", configTarget: "capabilities" },
    ],
    totals: { calls: 2, promptTokens: 640, completionTokens: 84, totalTokens: 724 },
    observing: {
      target: "window:1",
      targetName: "编辑器",
      summary: "正在查看一份文档",
      observedAt: NOW - 8_000,
      expiresAt: NOW + 52_000,
      bytes: 48_000,
    },
    updatedAt: NOW,
  },
  capabilities: {
    sources: [
      { id: "system.time", name: "系统时间", kind: "system", category: "default", layer: "lumi", provider: "Lumi 系统观察", description: "当前时间", status: "active", detail: "默认提供", requiresAuthorization: false },
      { id: "window.authorized", name: "已授权窗口", kind: "window", category: "extension", layer: "mcp", provider: "lingwu-window", description: "可在对话中按轮查看，也可由主动观察节点调用；只截取唯一已授权目标。", status: "ready", detail: "需要当前模型绑定的唯一授权", requiresAuthorization: true, interfaceName: "lumi.source.window@1" },
    ],
    components: [
      { id: "orchestrator", name: "表现协调器", role: "唯一表现出口", description: "统一展示", source: "Lumi 内置组件", state: "ready" },
      { id: "decision", name: "主动裁决器", role: "硬条件与性格裁决", description: "决定行动或静默", source: "Lumi 内置组件", state: "ready" },
    ],
    facts: [
      { id: "system.time", kind: "time", summary: "现在是上午", observedAt: NOW - 60_000, expiresAt: NOW + 240_000, sourceId: "system.time", sourceName: "系统时间" },
      { id: "system.returned", kind: "returned", summary: "你刚回到桌面", observedAt: NOW - 5_000, expiresAt: NOW + 115_000, sourceId: "system.returned", sourceName: "回到桌面" },
    ],
    chatContext: {
      capturedAt: NOW,
      roleName: "小助手",
      modelName: "example-model",
      modelBaseUrl: "https://api.example.com/v1",
      agentName: "DeepSeek Harness",
      agentState: "active",
      activeSessionCount: 1,
      sources: [
        {
          id: "profile",
          label: "角色设定与身份",
          mode: "automatic",
          state: "included",
          source: "当前角色实例 · 系统提示词",
          detail: "性格类型 ENFP（含四轴倾向与行为说明） · 身份名称 小助手 · 身份定位 桌面搭子 · 背景设定「住在桌面右下角的鱼。」 · 说话方式「简短、放松。」；每轮作为系统提示词发送，并随角色、性格与身份切换更新。",
          reason:
            "角色显示名、角色包名与性格档案显示名只用于界面；这里列出的性格字段与已填写的身份字段才会实际进入系统提示词。",
        },
        {
          id: "history",
          label: "当前会话历史",
          mode: "automatic",
          state: "empty",
          source: "ChatService 当前内存会话",
          detail: "当前还没有会带入下一轮的普通对话消息。",
          reason: "还没有可带入的历史；发出第一条普通对话后开始累积，重启或切换角色、性格会清空。",
        },
        {
          id: "facts",
          label: "系统事实",
          mode: "automatic",
          state: "included",
          source: "SystemFacts.snapshot() · 每轮实时读取",
          detail: "本轮带入 2 条有效事实：系统时间、回到桌面。",
          reason: "只读且带有效期；过期后自动移除，不读取窗口内容或键鼠输入。",
        },
        {
          id: "agent",
          label: "已接入 Agent 进度",
          mode: "automatic",
          state: "included",
          source: "AgentHost.status() → buildAgentChatContext · 只读投影",
          detail: "DeepSeek Harness：正在执行 · niop-atsp-doc · 工具 x1",
          reason: "每轮提问时实时读取；仅保留固定进度词、内置工具名与校验过的项目名，不进入长期历史。",
        },
        {
          id: "memory",
          label: "收藏引用",
          mode: "on-demand",
          state: "empty",
          source: "已允许对话引用的收藏 · 按角色与当前模型隔离",
          detail: "当前没有绑定到该角色与当前模型的对话收藏。",
          reason: "收藏需逐条设为“可用于对话”并绑定当前模型；请到收藏管理允许引用。",
        },
        {
          id: "screen",
          label: "对话查看屏幕",
          mode: "on-demand",
          state: "blocked",
          source: "当前数字人的观察授权 · 当前模型绑定",
          detail: "本轮无法附带任何窗口或整屏画面。",
          reason: "对话看图能力尚未完成测试；请先在设置 → 模型完成对应检查。",
        },
        {
          id: "proactive-screen",
          label: "主动观察屏幕",
          mode: "triggered",
          state: "blocked",
          source: "主动观察链路 · 仅内存摘要",
          detail: "主动链路当前无法取得授权画面。",
          reason: "主动看图能力尚未完成测试；请先在设置 → 模型完成对应检查。",
        },
      ],
      excluded: [
        {
          id: "files",
          label: "本机文件、命令与任意工具",
          reason: "Lumi 对话不接工具、不读取文件、不执行命令或 MCP；上下文只来自上方列出的来源。",
        },
        {
          id: "unauthorized-screen",
          label: "未授权或未选中的屏幕与窗口",
          reason: "没有当前角色、当前模型唯一匹配的授权时不会截图；窗口授权不会放宽成整屏，失败后也不换目标。",
        },
        {
          id: "agent-raw",
          label: "Agent 的原始日志、路径、会话键与提示词",
          reason: "只读取字段白名单校验后的进度摘要；完整路径、会话键、原始日志、外部指令与凭据都不会进入模型。",
        },
        {
          id: "other-role",
          label: "其他数字人的设定、历史、收藏与授权",
          reason: "角色实例、投喂、观察、对话与委托按 RoleStamp 隔离；切换角色或重启后旧上下文不会串入。",
        },
        {
          id: "extensions",
          label: "应用标题、网页正文与其他扩展来源",
          reason: "应用与网页只读适配器尚未接入对话；不会静默抓取窗口文字或网页，只能查看你为本轮授权的那一张画面。",
        },
      ],
      nextAction: {
        label: "完成看图测试",
        view: "settings",
        section: "model",
      },
    },
    actions: [
      { id: "bubble.say", label: "说一句话", kind: "connect", description: "说一句话", origin: "lumi", component: "表现协调器", requiresAuthorization: false, available: true },
      { id: "pet.approach", label: "靠近一点", kind: "connect", description: "靠近一点", origin: "lumi", component: "动作执行器", requiresAuthorization: false, available: true },
      { id: "window.observe", label: "看看已授权的窗口", kind: "observe", description: "观察已授权窗口", origin: "mcp", component: "一次性授权守卫", requiresAuthorization: true, available: true },
    ],
    window: {
      available: 1,
      standing: 1,
      once: 0,
      consumed: 0,
      captureReady: true,
      screenPermission: "granted",
    },
    mcp: { official: { name: "本机窗口观察网关", status: "ready" }, thirdParty: false, customConfig: true, servers: [] },
  },
  feed: {
    roleId: "role-dafiyu",
    aiReady: true,
    visionReady: false,
    modelName: "example-model",
    notebook: [
      {
        id: "feed-mock-1",
        roleId: "role-dafiyu",
        kind: "text",
        destination: "notebook",
        category: "灵感",
        title: "周末的小计划",
        summary: "去河边走走，把没看完的书读完。",
        tags: ["周末"],
        source: {},
        createdAt: NOW - 120_000,
        analyzedBy: "ai",
        analysisModel: "example-model",
        hasContent: true,
        hasAsset: false,
      },
    ],
    treasure: [
      {
        id: "feed-mock-2",
        roleId: "role-dafiyu",
        kind: "link",
        destination: "treasure",
        category: "工具",
        title: "在线配色工具",
        summary: "一个可以生成配色方案的网页工具。",
        tags: ["设计"],
        source: { url: "https://example.com/colors" },
        createdAt: NOW - 300_000,
        analyzedBy: "local",
        analysisNote: "视觉能力尚未通过检查，先按来源整理",
        hasContent: true,
        hasAsset: false,
      },
    ],
  },
  appUpdate: {
    enabled: true,
    currentVersion: "0.3.6",
    latestVersion: "0.3.7",
    phase: "available",
    canInstall: true,
    releaseUrl: "https://github.com/Bsheepcoder/lingwu/releases/latest",
    releaseName: "灵坞 v0.3.7",
    releaseDate: "2026-12-15T00:00:00.000Z",
    releaseNotes: "## 灵坞 v0.3.7\n\n- 全功能 mock 自动化回归\n- 点击更新先确认更新内容",
  },
};

function contextAuthorization(over = {}) {
  return {
    id: "auth-context-1",
    revision: 1,
    characterId: "role-dafiyu",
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

function contextInspection(purpose, options = {}) {
  const eligible = options.eligible ?? [contextAuthorization()];
  const reason =
    options.reason ??
    (eligible.length > 1
      ? "multiple_authorizations"
      : eligible.length === 1
        ? "ready"
        : "no_authorization");
  return {
    purpose,
    ready: reason === "ready",
    reason,
    ...(reason === "ready" && eligible[0] ? { authorization: eligible[0] } : {}),
    eligible,
    grantCount: eligible.length,
    modelMismatchCount: options.modelMismatchCount ?? 0,
    purposeMismatchCount: options.purposeMismatchCount ?? 0,
    modelTarget: "magpie",
  };
}

function contextModel(over = {}) {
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
    capabilities: {
      text: { status: "verified", checkedAt: NOW - 30_000 },
      structured: { status: "verified", checkedAt: NOW - 20_000 },
      vision: { status: "verified", checkedAt: NOW - 10_000 },
      ...(over.capabilities ?? {}),
    },
  };
}

function contextOverview(over = {}) {
  const vision =
    over.vision ?? {
      inspection: contextInspection("chat"),
      targetNames: ["编辑器"],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    };
  const proactive =
    over.proactive ?? {
      enabled: true,
      paused: false,
      intervalMin: 5,
      showPet: true,
      locked: false,
      suspended: false,
      inspection: contextInspection("proactive"),
      targetNames: ["编辑器"],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    };
  return buildChatContextOverview({
    capturedAt: NOW,
    role:
      over.role === undefined
        ? {
            characterName: "大肥鱼",
            packageName: "大肥鱼",
            personaName: "好奇联结",
            personaType: "ENFP",
            identityName: "小助手",
            identityTitle: "桌面搭子",
            identityDescription: "住在桌面右下角的鱼。",
            identityStyle: "简短、放松。",
            actorReady: true,
          }
        : over.role,
    model: over.model ?? contextModel(),
    facts: over.facts ?? initialStatus.capabilities.facts,
    agents: over.agents ?? initialStatus.agents,
    historyCount: over.historyCount ?? 6,
    memoryAvailableCount: over.memoryAvailableCount ?? 2,
    screenPermission: over.screenPermission ?? "granted",
    vision,
    proactive,
  });
}

const contextScenarios = {
  ready: contextOverview(),
  empty: contextOverview({ historyCount: 0, memoryAvailableCount: 0 }),
  agentEmpty: contextOverview({
    agents: { ...initialStatus.agents, sessions: [] },
  }),
  agentUnlinked: contextOverview({
    agents: { ...initialStatus.agents, linkedAdapterId: null, sessions: [] },
  }),
  agentStopped: contextOverview({
    agents: {
      status: { ...initialStatus.agents, linkedAdapterId: null, sessions: [] },
      configuredAdapterId: "codex",
    },
  }),
  actorNotReady: contextOverview({
    role: {
      characterName: "大肥鱼",
      packageName: "大肥鱼",
      actorReady: false,
    },
  }),
  visionFailed: contextOverview({
    model: contextModel({ capabilities: { vision: { status: "failed" } } }),
  }),
  multipleAuth: contextOverview({
    vision: {
      inspection: contextInspection("chat", {
        eligible: [
          contextAuthorization(),
          contextAuthorization({ id: "auth-context-2", target: "window:2", targetName: "邮件" }),
        ],
      }),
      targetNames: [],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    },
  }),
  noAuth: contextOverview({
    vision: {
      inspection: contextInspection("chat", { eligible: [] }),
      targetNames: [],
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
      inspection: contextInspection("proactive", { eligible: [] }),
      targetNames: [],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    },
  }),
  modelMismatch: contextOverview({
    vision: {
      inspection: contextInspection("chat", {
        eligible: [],
        reason: "model_mismatch",
        modelMismatchCount: 1,
      }),
      targetNames: [],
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
      inspection: contextInspection("proactive", {
        eligible: [],
        reason: "model_mismatch",
        modelMismatchCount: 1,
      }),
      targetNames: [],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    },
  }),
  proactiveDisabled: contextOverview({
    proactive: {
      enabled: false,
      paused: false,
      intervalMin: 5,
      showPet: true,
      locked: false,
      suspended: false,
      inspection: contextInspection("proactive"),
      targetNames: ["编辑器"],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    },
  }),
  proactivePaused: contextOverview({
    proactive: {
      enabled: true,
      paused: true,
      intervalMin: 5,
      showPet: true,
      locked: false,
      suspended: false,
      inspection: contextInspection("proactive"),
      targetNames: ["编辑器"],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    },
  }),
  proactiveMismatch: contextOverview({
    proactive: {
      enabled: true,
      paused: false,
      intervalMin: 5,
      showPet: true,
      locked: false,
      suspended: false,
      inspection: contextInspection("proactive", {
        eligible: [],
        reason: "model_mismatch",
        modelMismatchCount: 1,
      }),
      targetNames: [],
      targetScope: "window",
      captureReady: true,
      screenPermission: "granted",
    },
  }),
};

const preloadSource = `
const { inspectChatVision } = require(${JSON.stringify(path.join(root, "dist", "main", "chat-context-overview.js"))});
const initial = ${JSON.stringify(initialStatus)};
const characterViews = ${JSON.stringify(characterViews)};
const agentCatalogEntries = ${JSON.stringify(BUILTIN_AGENT_CATALOG_RAW)};
const clone = (value) => structuredClone(value);
const merge = (base, patch, key) => {
  if (key === "chatContext" || !patch || typeof patch !== "object" || Array.isArray(patch)) {
    return patch;
  }
  const out = { ...(base && typeof base === "object" ? base : {}) };
  for (const [entryKey, value] of Object.entries(patch)) {
    out[entryKey] = merge(out[entryKey], value, entryKey);
  }
  return out;
};

let status = clone(initial);
let behavior = {};
const calls = [];
const statusListeners = [];
const toastListeners = [];
const runtimeErrors = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let bootReleased = false;
let releaseBootWait;
const bootWait = new Promise((resolve) => {
  releaseBootWait = resolve;
});
const snapshot = () => clone(status);
const emit = () => {
  const next = snapshot();
  queueMicrotask(() => {
    for (const listener of statusListeners) listener(next);
  });
};
const record = (method, args = []) => calls.push({ method, args: clone(args) });
const update = (patch) => {
  status = merge(status, patch);
  emit();
  return snapshot();
};

window.addEventListener("error", (event) => {
  if (event.error) runtimeErrors.push(String(event.error.stack || event.message));
});
window.addEventListener("unhandledrejection", (event) => {
  runtimeErrors.push(String(event.reason?.stack || event.reason));
});

const mockWindows = [
  { id: "window:1", name: "编辑器" },
  { id: "window:2", name: "邮件" },
];
let mockAuthorizations = [];
let mockChatMessages = [];
let feedAddedSeq = 0;
const mockFeeds = new Map([[status.feed.roleId, status.feed]]);
let finishFeedClipboard;
let finishAgentCopy;
let finishAgentCatalog;
let finishWorkHistory;
let finishFeedRemove;
let mockObservation;
const MOCK_PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const activeRole = () => (status.roleInstances ?? []).find((item) => item.active);
const bumpedProfileStamp = () =>
  status.roleStamp
    ? {
        ...status.roleStamp,
        profileRevision: status.roleStamp.profileRevision + 1,
      }
    : undefined;
const mockPersonaProfile = (type) => {
  const preset =
    status.personaStudio?.presets?.find((item) => item.id === type) ||
    status.personaStudio?.presets?.[0];
  return {
    presetId: preset?.id || type,
    presetVersion: preset?.version || 1,
    traits: { ...(preset?.traits || {}) },
  };
};
const mockPersonaType = (profile) => {
  const traits = profile.traits;
  return (
    (traits.approach >= 0.5 ? "E" : "I") +
    (traits.curiosity >= 0.5 ? "N" : "S") +
    (traits.consideration >= 0.5 ? "F" : "T") +
    (traits.spontaneity >= 0.5 ? "P" : "J")
  );
};
const chatContext = () => {
  const role = activeRole();
  return {
    characterName: role?.identityName || role?.packageName || "角色",
    packageName: role?.packageName || "角色包",
    personaName: role?.personaName || "未关联性格",
    personaType: role?.personaType || "—",
    identityName: status.identity?.name,
    identityTitle: status.identity?.title,
    info: ["现在是上午", "你刚回到桌面"],
  };
};
const chatVision = () => {
  const role = activeRole();
  const authorizations = mockAuthorizations.filter(
    (item) =>
      item.status === "available" &&
      item.actionId === "window.observe" &&
      (!item.characterId || !role || item.characterId === role.roleId) &&
      (!item.modelTarget || item.modelTarget === status.modelTarget),
  );
  const inspection = {
    purpose: "chat",
    ready: authorizations.length === 1,
    reason:
      authorizations.length > 1
        ? "multiple_authorizations"
        : authorizations.length === 1
          ? "ready"
          : "no_authorization",
    ...(authorizations.length === 1 ? { authorization: authorizations[0] } : {}),
    eligible: authorizations,
    grantCount: authorizations.length,
    modelMismatchCount: mockAuthorizations.some(
      (item) =>
        item.status === "available" &&
        item.actionId === "window.observe" &&
        item.modelTarget &&
        item.modelTarget !== status.modelTarget,
    )
      ? 1
      : 0,
    purposeMismatchCount: 0,
    modelTarget: status.modelTarget,
  };
  const permission = status.capabilities?.window?.screenPermission ?? "granted";
  const targetNames = authorizations.map((item) =>
    item.scope === "screen"
      ? item.target === "screen:all"
        ? "整屏（自动取首块可捕获屏幕）"
        : "整屏（主显示器）"
      : item.targetName || "已授权窗口",
  );
  return inspectChatVision({
    role: role ? { actorReady: true } : undefined,
    model: status.model,
    screenPermission: permission,
    vision: {
      inspection,
      targetNames,
      ...(authorizations[0]?.scope
        ? { targetScope: authorizations[0].scope }
        : String(authorizations[0]?.target ?? "").startsWith("screen:")
          ? { targetScope: "screen" }
          : {}),
      captureReady: status.capabilities?.window?.captureReady ?? true,
      screenPermission: permission,
    },
  });
};
const roleStampMatches = (expected) =>
  Boolean(
    expected &&
    status.roleStamp &&
    expected.roleId === status.roleStamp.roleId &&
    expected.activationEpoch === status.roleStamp.activationEpoch &&
    expected.profileRevision === status.roleStamp.profileRevision &&
    expected.runtimeNonce === status.roleStamp.runtimeNonce
  );
const mockAgentPlatform = () => {
  const platform = status.perception?.system?.platform;
  return platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
};
const mockAgentCatalog = () => {
  const now = Date.now();
  const plugins = status.agents?.plugins ?? [];
  const adapters = status.agents?.adapters ?? [];
  const enabled = status.agents?.enabled === true;
  const items = agentCatalogEntries.map((entry) => {
    const plugin = plugins.find((item) => item.id === entry.id);
    const adapter = adapters.find((item) => item.id === entry.id);
    const linked = enabled && status.agents?.linkedAdapterId === entry.id;
    const connected = linked && (
      plugin ? plugin.connected === true : adapter?.running === true
    );
    return {
      entry: clone(entry),
      local: {
        catalogId: entry.id,
        connectorSupported: Boolean(plugin || adapter),
        connectorInstalled: plugin?.installed === true,
        linked,
        connected,
        productInstalled: "unknown",
        observedAt: now,
      },
      stale: false,
    };
  });
  return {
    schema: 1,
    revision: "mock-catalog-v1",
    platform: mockAgentPlatform(),
    generatedAt: now,
    items,
  };
};
const mockRecommendAgents = (input) => {
  if (
    input.budget &&
    (typeof input.budget.unit !== "string" || !input.budget.unit.trim())
  ) {
    throw new Error("推荐条件不合法：预算必须填写计价单位");
  }
  const snapshot = mockAgentCatalog();
  const required = Array.isArray(input.requiredCapabilities) ? input.requiredCapabilities : [];
  const excluded = [];
  const candidates = snapshot.items.flatMap((item) => {
    const reasons = [];
    if (!item.entry.platforms.includes(snapshot.platform)) {
      reasons.push("当前平台不在目录声明的支持范围");
    }
    if (required.some((id) => !item.entry.capabilities.some((capability) => capability.id === id))) {
      reasons.push("缺少所需能力");
    }
    if (input.dataScope === "local-only" && item.entry.dataPolicy.kind !== "local-only") {
      reasons.push("数据去向未核实为仅本机，不能按仅本机推荐");
    }
    if (input.budget) reasons.push("费用未知或声明已过期，无法确认是否在预算内");
    if (input.handoff === "automatic") reasons.push("尚未接通可核验的执行器，不能自动执行");
    if (reasons.length) {
      excluded.push({ catalogId: item.entry.id, name: item.entry.name, reasons });
      return [];
    }
    const level = input.handoff === "learn-only" ? "learn-only" : "manual-handoff";
    const localReason = item.local.linked && item.local.connected
      ? "当前已链接且已连接；是否执行仍由你在 Agent 中确认"
      : item.local.connectorSupported
        ? "支持灵坞接入，当前未连接；连接后可在 Lumi 查看只读进度"
        : "尚无灵坞观察通道；本次只能手动复制说明";
    const brief = [
      \`目标 Agent：\${item.entry.name}\`,
      "",
      "任务：",
      input.task,
      "",
      "范围与限制：",
      "- 本次只生成说明，由你手动复制并交给目标 Agent；Lumi 不会提交、启动、批准、取消或跟踪执行。",
      "- 开始前请由你在目标 Agent 中确认任务、数据、费用和权限。",
    ].join("\\n");
    return [{
      item,
      level,
      reasons: [
        "目录声明支持当前平台：" + snapshot.platform,
        localReason,
        "费用未知，不代表免费",
      ],
      limitations: [...item.entry.limitations],
      taskBrief: brief,
    }];
  });
  const missingRequirements = [];
  if (input.handoff === "automatic") {
    missingRequirements.push("阶段④只支持了解或手动复制，尚无已核验的执行器");
  }
  if (candidates.length === 0) {
    for (const entry of excluded) {
      for (const reason of entry.reasons) {
        if (!missingRequirements.includes(reason)) missingRequirements.push(reason);
      }
    }
  }
  candidates.sort((left, right) => {
    const score = (candidate) =>
      candidate.item.local.connected
        ? 0
        : candidate.item.local.linked
          ? 1
          : candidate.item.local.connectorInstalled
            ? 2
            : candidate.item.local.connectorSupported
              ? 3
              : 4;
    return score(left) - score(right) || left.item.entry.name.localeCompare(right.item.entry.name);
  });
  return {
    generatedAt: snapshot.generatedAt,
    platform: snapshot.platform,
    request: {
      task: input.task,
      requiredCapabilities: required,
      dataScope: input.dataScope,
      handoff: input.handoff,
      ...(input.budget ? { budget: input.budget } : {}),
    },
    candidates,
    excluded,
    missingRequirements,
  };
};

const bridge = new Proxy({
  setState(state) {
    record("setState", [state]);
    update({ state });
  },
  async playAction(actionId) {
    record("playAction", [actionId]);
    const hit = status.character?.actions.find((action) => action.id === actionId);
    if (hit && status.character) {
      status = {
        ...status,
        actionId: hit.id,
        actionFile: hit.name,
        group: hit.group,
        character: { ...status.character, actionId: hit.id, actionFile: hit.name },
      };
      emit();
    }
    return snapshot();
  },
  flood(count) {
    record("flood", [count]);
  },
  async getStatus() {
    if (!bootReleased) await bootWait;
    return snapshot();
  },
  onStatus(cb) {
    statusListeners.push(cb);
    return () => {
      const index = statusListeners.indexOf(cb);
      if (index >= 0) statusListeners.splice(index, 1);
    };
  },
  onToast(cb) {
    toastListeners.push(cb);
    return () => {
      const index = toastListeners.indexOf(cb);
      if (index >= 0) toastListeners.splice(index, 1);
    };
  },
  async navigate(view) {
    record("navigate", [view]);
    return update({ view });
  },
  async loadCharacterDetail(id) {
    record("loadCharacterDetail", [id]);
    return characterViews[id] ? clone(characterViews[id]) : undefined;
  },
  async createRoleInstance(packageId) {
    record("createRoleInstance", [packageId]);
    const id = "role-mock-" + (status.roleInstances?.length ?? 0) + 1;
    const persona = status.personaStudio?.personas?.[0];
    const item = {
      roleId: id,
      packageId,
      packageName: status.characters.find((entry) => entry.id === packageId)?.name ?? packageId,
      personaId: persona?.id,
      personaName: persona?.name,
      personaType: persona?.type,
      identityName: "新数字人",
      active: false,
      createdAt: Date.now(),
    };
    status = { ...status, roleInstances: [...(status.roleInstances ?? []), item] };
    emit();
    return snapshot();
  },
  async useRoleInstance(roleId) {
    record("useRoleInstance", [roleId]);
    const target = (status.roleInstances ?? []).find((item) => item.roleId === roleId);
    if (!target) return snapshot();
    mockChatMessages = [];
    status = {
      ...status,
      feed: mockFeeds.get(roleId) ?? { ...status.feed, roleId, notebook: [], treasure: [] },
      character: clone(characterViews[target.packageId] ?? status.character),
      roleInstances: (status.roleInstances ?? []).map((item) => ({
        ...item,
        active: item.roleId === roleId,
      })),
      characters: status.characters.map((item) => ({
        ...item,
        active: item.id === target.packageId,
      })),
      identity: {
        ...status.identity,
        roleId: target.roleId,
        packageId: target.packageId,
        characterName: target.packageName,
        personaName: target.personaName,
        personaType: target.personaType,
        name: target.identityName ?? target.packageName,
      },
      roleStamp: {
        roleId: target.roleId,
        activationEpoch: (status.roleStamp?.activationEpoch ?? 0) + 1,
        profileRevision: status.roleStamp?.profileRevision ?? 0,
        runtimeNonce: status.roleStamp?.runtimeNonce ?? "mock-runtime-1",
      },
      settings: { ...status.settings, characterId: target.packageId },
    };
    emit();
    return snapshot();
  },
  async deleteRoleInstance(roleId) {
    record("deleteRoleInstance", [roleId]);
    status = {
      ...status,
      roleInstances: (status.roleInstances ?? []).filter((item) => item.roleId !== roleId),
    };
    emit();
    return snapshot();
  },
  async listWindows() {
    record("listWindows", []);
    return mockWindows.map((item) => ({ ...item }));
  },
  async listAuthorizations() {
    record("listAuthorizations", []);
    return mockAuthorizations.map((item) => ({ ...item }));
  },
  async grantWindowAuthorization(target, options) {
    record("grantWindowAuthorization", options === undefined ? [target] : [target, options]);
    const scope = options?.scope === "screen" || String(target).startsWith("screen:") ? "screen" : "window";
    const usage = options?.usage === "once" ? "once" : "standing";
    const item = {
      id: "auth-mock-" + (mockAuthorizations.length + 1),
      status: "available",
      actionId: "window.observe",
      target,
      ...(mockWindows.find((entry) => entry.id === target)
        ? { targetName: mockWindows.find((entry) => entry.id === target).name }
        : {}),
      issuedAt: Date.now(),
      expiresAt: Date.now() + (usage === "standing" ? 24 * 60 * 60_000 : 600_000),
      usage,
      scope,
    };
    mockAuthorizations = [item, ...mockAuthorizations];
    return { ...item };
  },
  async revokeAuthorization(id) {
    record("revokeAuthorization", [id]);
    const found = mockAuthorizations.find((item) => item.id === id);
    if (!found) return undefined;
    found.status = "revoked";
    return { ...found };
  },
  async getChat() {
    const vision = chatVision();
    const items = [...(status.feed?.notebook ?? []), ...(status.feed?.treasure ?? [])];
    return {
      messages: mockChatMessages.map((item) => ({ ...item })),
      modelReady: true,
      memoryAvailableCount: items.filter(item => item.memoryPurpose === "chat" && item.memoryModelTarget === status.modelTarget && item.roleId === activeRole()?.roleId).length,
      memoryTarget: status.modelTarget,
      memoryRevision: status.feed?.memoryRevision,
      personaName: activeRole()?.personaName || "未关联性格",
      context: chatContext(),
      vision,
    };
  },
  async sendChat(input) {
    record("sendChat", [input]);
    const text = typeof input === "string" ? input : input.text;
    const includeScreen = typeof input === "object" && input.includeScreen === true;
    const screen = chatVision();
    if (includeScreen && !screen.visionReady) {
      return { ok: false, code: "vision_required", message: "请先完成看图测试", chat: await bridge.getChat() };
    }
    if (includeScreen && !screen.authorizationReady) {
      return { ok: false, code: "no_authorization", message: "没有可用的页面授权", chat: await bridge.getChat() };
    }
    const at = Date.now();
    const firstItem = mockAuthorizations.find((item) => item.status === "available");
    const targetName = firstItem?.targetName;
    const reference = typeof input === "object" && input.allowMemory === true && input.memoryTarget === status.modelTarget
      ? [...(status.feed?.notebook ?? []), ...(status.feed?.treasure ?? [])].find(item =>
        item.memoryPurpose === "chat" && item.memoryModelTarget === status.modelTarget && item.roleId === activeRole()?.roleId)
      : undefined;
    mockChatMessages = [
      ...mockChatMessages,
      { id: "chat-user-" + at, role: "user", text, at },
      {
        id: "chat-reply-" + at, role: "assistant", text: reference ? "你打算给植物浇水。" : "我在呢。", at: at + 1,
        ...(reference ? { memorySources: [{ id: reference.id, title: reference.title }] } : {}),
      },
    ];
    return {
      ok: true,
      chat: await bridge.getChat(),
      reply: mockChatMessages[mockChatMessages.length - 1],
      ...(includeScreen ? { includedScreen: true, ...(targetName ? { screenTargetName: targetName } : {}) } : {}),
    };
  },
  async clearChat() {
    record("clearChat", []);
    mockChatMessages = [];
    return {
      messages: [],
      modelReady: true,
      personaName: activeRole()?.personaName || "未关联性格",
      vision: chatVision(),
    };
  },
  async saveIdentity(patch) {
    record("saveIdentity", [patch]);
    const role = activeRole();
    status = {
      ...status,
      ...(status.roleStamp ? { roleStamp: bumpedProfileStamp() } : {}),
      identity: { ...status.identity, ...patch, updatedAt: Date.now() },
      roleInstances: (status.roleInstances ?? []).map((item) =>
        role && item.roleId === role.roleId
          ? { ...item, identityName: patch.name?.trim() || item.identityName }
          : item,
      ),
    };
    emit();
    return snapshot();
  },
  async createIdentity(input) {
    record("createIdentity", [input]);
    const id = "identity-mock-" + ((status.identityProfiles ?? []).length + 1);
    status = {
      ...status,
      identityProfiles: [
        ...(status.identityProfiles ?? []),
        { id, name: input?.name || "新身份", title: input?.title, description: input?.description, style: input?.style, createdAt: Date.now(), updatedAt: Date.now() },
      ],
    };
    emit();
    return id;
  },
  async updateIdentityProfile(identityId, patch) {
    record("updateIdentityProfile", [identityId, patch]);
    if (behavior.identityUpdateError) throw new Error(behavior.identityUpdateError);
    const affectsActive =
      status.identity?.identityId === identityId || activeRole()?.identityId === identityId;
    status = {
      ...status,
      ...(affectsActive ? { roleStamp: bumpedProfileStamp() } : {}),
      identityProfiles: (status.identityProfiles ?? []).map((item) =>
        item.id === identityId ? { ...item, ...patch, updatedAt: Date.now() } : item,
      ),
      roleInstances: (status.roleInstances ?? []).map((item) =>
        item.identityId === identityId ? { ...item, identityName: patch.name || item.identityName } : item,
      ),
      identity: status.identity?.identityId === identityId ? { ...status.identity, ...patch, updatedAt: Date.now() } : status.identity,
    };
    emit();
    return snapshot();
  },
  async deleteIdentityProfile(identityId) {
    record("deleteIdentityProfile", [identityId]);
    const affectsActive = activeRole()?.identityId === identityId;
    status = {
      ...status,
      ...(affectsActive ? { roleStamp: bumpedProfileStamp() } : {}),
      identityProfiles: (status.identityProfiles ?? []).filter((item) => item.id !== identityId),
      roleInstances: (status.roleInstances ?? []).map((item) =>
        item.identityId === identityId ? { ...item, identityId: undefined, identityName: undefined } : item,
      ),
    };
    emit();
    return snapshot();
  },
  async bindRoleIdentity(roleId, identityId) {
    record("bindRoleIdentity", [roleId, identityId]);
    const profile = (status.identityProfiles ?? []).find((item) => item.id === identityId);
    const affectsActive = activeRole()?.roleId === roleId;
    const roles = (status.roleInstances ?? []).map((item) =>
      item.roleId === roleId ? { ...item, identityId: identityId ?? undefined, identityName: profile?.name } : item,
    );
    const active = roles.find((item) => item.active);
    status = {
      ...status,
      ...(affectsActive ? { roleStamp: bumpedProfileStamp() } : {}),
      roleInstances: roles,
      identity: active ? { ...status.identity, identityId: active.identityId, name: profile?.name, title: profile?.title } : status.identity,
    };
    emit();
    return snapshot();
  },
  async bindRolePackage(roleId, packageId) {
    record("bindRolePackage", [roleId, packageId]);
    const name = status.characters.find((item) => item.id === packageId)?.name || packageId;
    status = {
      ...status,
      roleInstances: (status.roleInstances ?? []).map((item) =>
        item.roleId === roleId ? { ...item, packageId, packageName: name } : item,
      ),
    };
    emit();
    return snapshot();
  },
  async setLifecycleObserver(stage, patch) {
    record("setLifecycleObserver", [stage, patch]);
    status = {
      ...status,
      lifecycle: {
        ...status.lifecycle,
        observers: status.lifecycle.observers.map((item) =>
          item.stage === stage ? { ...item, ...patch } : item,
        ),
      },
    };
    emit();
    return snapshot();
  },
  async addMcpServer(input) {
    record("addMcpServer", [input]);
    const now = Date.now();
    const server = { id: "mcp-mock-" + now, ...input, enabled: input.enabled !== false, state: input.enabled === false ? "disabled" : "configured", createdAt: now, updatedAt: now };
    status = {
      ...status,
      capabilities: {
        ...status.capabilities,
        mcp: { ...status.capabilities.mcp, servers: [server, ...(status.capabilities.mcp.servers ?? [])] },
      },
    };
    emit();
    return snapshot();
  },
  async updateMcpServer(id, patch) {
    record("updateMcpServer", [id, patch]);
    status = {
      ...status,
      capabilities: {
        ...status.capabilities,
        mcp: {
          ...status.capabilities.mcp,
          servers: (status.capabilities.mcp.servers ?? []).map((item) =>
            item.id === id ? { ...item, ...patch, state: (patch.enabled ?? item.enabled) ? "configured" : "disabled", updatedAt: Date.now() } : item,
          ),
        },
      },
    };
    emit();
    return snapshot();
  },
  async removeMcpServer(id) {
    record("removeMcpServer", [id]);
    status = {
      ...status,
      capabilities: {
        ...status.capabilities,
        mcp: { ...status.capabilities.mcp, servers: (status.capabilities.mcp.servers ?? []).filter((item) => item.id !== id) },
      },
    };
    emit();
    return snapshot();
  },
  async verifyMcpServer(id) {
    record("verifyMcpServer", [id]);
    const checkedAt = Date.now();
    const server = (status.capabilities.mcp.servers ?? []).find((item) => item.id === id);
    if (!server) {
      return { ok: false, code: "invalid_endpoint", message: "MCP 配置不存在。", checkedAt };
    }
    if (server.transport === "stdio") {
      return {
        ok: false,
        code: "stdio_not_runnable",
        message: "当前版本只验证 HTTP(S) MCP；stdio 配置仅登记，不会启动本机命令。",
        checkedAt,
      };
    }
    if (server.endpoint.includes("fail")) {
      return {
        ok: false,
        code: "network",
        message: "无法连接 MCP 服务，请检查地址、网络与证书。",
        checkedAt,
      };
    }
    return {
      ok: true,
      message: "握手成功；只读发现 2 个工具、1 个资源。发现结果不会自动注册，也不会进入模型上下文或执行。",
      checkedAt,
      protocolVersion: "2026-07-28",
      serverName: server.name,
      serverVersion: "1.0.0",
      tools: 2,
      resources: 1,
    };
  },
  async createPersona(input) {
    record("createPersona", [input]);
    const studio = status.personaStudio;
    const preset = input?.preset || "ENFP";
    const profile = mockPersonaProfile(preset);
    const id = "persona-mock-" + (studio.personas.length + 1);
    studio.personas.push({
      id,
      name: studio.presets.find((item) => item.id === preset)?.name || "新性格",
      type: mockPersonaType(profile),
      profile,
    });
    emit();
    return id;
  },
  async renamePersona(personaId, name) {
    record("renamePersona", [personaId, name]);
    if (behavior.renamePersonaError) throw new Error(behavior.renamePersonaError);
    const persona = status.personaStudio?.personas.find((item) => item.id === personaId);
    if (persona && name.trim()) persona.name = name.trim();
    if (activeRole()?.personaId === personaId) status.roleStamp = bumpedProfileStamp();
    emit();
    return snapshot();
  },
  async deletePersona(personaId) {
    record("deletePersona", [personaId]);
    if (activeRole()?.personaId === personaId) status.roleStamp = bumpedProfileStamp();
    const studio = status.personaStudio;
    if (studio) {
      studio.personas = studio.personas.filter((item) => item.id !== personaId);
    }
    emit();
    return snapshot();
  },
  async setPersona(update) {
    record("setPersona", [update]);
    const persona = status.personaStudio?.personas.find((item) => item.id === update.personaId);
    if (persona) {
      if (update.preset) {
        const profile = mockPersonaProfile(update.preset);
        persona.profile = profile;
        persona.type = mockPersonaType(profile);
      } else if (update.traits) {
        persona.profile = {
          ...persona.profile,
          traits: { ...persona.profile.traits, ...update.traits },
        };
        persona.type = mockPersonaType(persona.profile);
      }
      for (const role of status.roleInstances ?? []) {
        if (role.personaId === persona.id) {
          role.personaName = persona.name;
          role.personaType = persona.type;
        }
      }
    }
    if (activeRole()?.personaId === update.personaId) status.roleStamp = bumpedProfileStamp();
    emit();
    return snapshot();
  },
  async bindPersona(packageId, personaId) {
    record("bindPersona", [packageId, personaId]);
    return snapshot();
  },
  async bindRolePersona(roleId, personaId) {
    record("bindRolePersona", [roleId, personaId]);
    const persona = status.personaStudio?.personas.find((item) => item.id === personaId);
    const affectsActive = activeRole()?.roleId === roleId;
    status = {
      ...status,
      ...(affectsActive ? { roleStamp: bumpedProfileStamp() } : {}),
      roleInstances: (status.roleInstances ?? []).map((item) =>
        item.roleId === roleId
          ? {
              ...item,
              personaId: personaId ?? undefined,
              personaName: persona?.name,
              personaType: persona?.type,
            }
          : item,
      ),
    };
    emit();
    return snapshot();
  },
  async testModelConnection(image) {
    record("testModelConnection", [image ? true : false]);
    const checkedAt = Date.now();
    const model = status.model;
    model.capabilities = {
      text: { status: "verified", checkedAt },
      structured: { status: "verified", checkedAt },
      vision: image ? { status: "verified", checkedAt } : model.capabilities.vision,
    };
    status.lifecycle = {
      ...status.lifecycle,
      events: [
        {
          id: "life-check-" + checkedAt,
          at: checkedAt,
          stage: "model",
          status: "success",
          title: "模型连通测试通过",
          model: model.config.model,
          usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
        },
        ...(status.lifecycle?.events ?? []),
      ],
      totals: {
        calls: (status.lifecycle?.totals?.calls ?? 0) + 1,
        promptTokens: (status.lifecycle?.totals?.promptTokens ?? 0) + 30,
        completionTokens: (status.lifecycle?.totals?.completionTokens ?? 0) + 10,
        totalTokens: (status.lifecycle?.totals?.totalTokens ?? 0) + 40,
      },
      updatedAt: checkedAt,
    };
    emit();
    return snapshot();
  },
  async listModels(input) {
    record("listModels", [input]);
    if (!input?.baseUrl && !status.model?.config?.baseUrl) {
      return { ok: false, models: [], message: "请填写服务地址" };
    }
    return { ok: true, models: ["example-model", "gpt-4.1-mini", "qwen-plus"] };
  },
  async getLatestObservation() {
    return mockObservation;
  },
  async captureWindowObservation() {
    record("captureWindowObservation", []);
    const at = Date.now();
    mockObservation = {
      target: "window:1",
      targetName: "编辑器",
      summary: "已捕获窗口画面",
      observedAt: at,
      expiresAt: at + 60_000,
      bytes: 68,
      imageDataUrl: MOCK_PIXEL,
    };
    status = {
      ...status,
      capabilities: {
        ...status.capabilities,
        window: { ...status.capabilities.window, available: 0, consumed: 1 },
      },
    };
    emit();
    return { ok: true, observation: mockObservation };
  },
  async openCharacterTree(id) {
    record("openCharacterTree", [id]);
    return update({ view: "tree", treeCharacterId: id });
  },
  async setTheme(theme) {
    record("setTheme", [theme]);
    return update({ settings: { theme } });
  },
  async setAppearance(patch) {
    record("setAppearance", [patch]);
    const current = status.settings.appearance ?? {
      version: 2,
      themeId: "native",
      mode: "system",
      accentId: "cobalt",
      density: "comfortable",
      motion: "standard",
    };
    // 用户手动改主题 = 不再跟随角色定调，与主进程行为一致。
    const followRoleAppearance = false;
    const appearance = { ...current, version: 2 };
    for (const key of ["themeId", "mode", "accentId", "density", "motion"]) {
      if (patch[key] !== undefined) appearance[key] = patch[key];
    }
    const themeMeta = {
      native: ["cobalt", ["light", "dark"]],
      glass: ["ether", ["light", "dark"]],
      studio: ["ink", ["light", "dark"]],
      organic: ["leaf", ["light", "dark"]],
      atelier: ["amber", ["dark"]],
      lab: ["acid", ["dark"]],
    };
    const [fallbackAccent, modes] = themeMeta[appearance.themeId] ?? themeMeta.native;
    if (!modes.includes(appearance.mode) && appearance.mode !== "system") appearance.mode = modes[0];
    if (appearance.mode === "system" && modes.length === 1) appearance.mode = modes[0];
    if (!Object.values(themeMeta).some((item) => item[0] === appearance.accentId)) {
      appearance.accentId = fallbackAccent;
    }
    return update({
      settings: {
        ...status.settings,
        followRoleAppearance,
        appearance,
        ...(patch.pattern ? { pattern: patch.pattern } : {}),
      },
    });
  },
  async setFollowRoleAppearance(on) {
    record("setFollowRoleAppearance", [on]);
    return update({ settings: { ...status.settings, followRoleAppearance: on } });
  },
  async useRoleAppearance() {
    record("useRoleAppearance");
    return update({
      settings: {
        ...status.settings,
        appearance: {
          version: 2,
          themeId: "glass",
          mode: "dark",
          accentId: "ether",
          density: "comfortable",
          motion: "standard",
        },
        followRoleAppearance: true,
      },
    });
  },
  async setScale(scale) {
    record("setScale", [scale]);
    return update({ settings: { scale } });
  },
  async setAutostart(on) {
    record("setAutostart", [on]);
    return update({ settings: { autostart: on } });
  },
  async setShowPet(on) {
    record("setShowPet", [on]);
    return update({ settings: { showPet: on } });
  },
  async setTray(on) {
    record("setTray", [on]);
    return update({ settings: { tray: on } });
  },
  async setPreviewCollapsed(on) {
    record("setPreviewCollapsed", [on]);
    return update({ settings: { previewCollapsed: on } });
  },
  async retrySaveSettings() {
    record("retrySaveSettings");
    await wait(20);
    status = { ...status, settingsSaveError: behavior.settingsSaveRetryError };
    emit();
    return snapshot();
  },
  async setAutoPlay(on) {
    record("setAutoPlay", [on]);
    return update({ settings: { autoPlay: on } });
  },
  async setAgentsEnabled(on) {
    record("setAgentsEnabled", [on]);
    return update({ agents: { enabled: on } });
  },
  async setAgentLink(adapterId) {
    record("setAgentLink", [adapterId]);
    if (behavior.agentLinkError) throw new Error(behavior.agentLinkError);
    const agents = status.agents;
    if (agents) {
      const nextPlugins = agents.plugins.map((plugin) => {
        const linked = plugin.id === adapterId;
        if (plugin.kind === "reporter") {
          return {
            ...plugin,
            linked,
            running: linked,
            connected: false,
            installed: false,
            status: linked
              ? "等待 open-vetta Agent 安装并连接 lingwu-plugin-vetta 插件"
              : "尚未启用 · 复制安装提示词交给 open-vetta Agent 安装插件",
          };
        }
        return {
          ...plugin,
          linked,
          running: linked,
          installed: linked ? true : plugin.installed,
          connected: linked,
          status: linked ? "只读观察 · 已连接" : "连接插件尚未安装 · 连接时按需准备",
        };
      });
      const sessions = [...agents.sessions];
      if (adapterId === "codex" && !sessions.some((item) => item.key.startsWith("codex:"))) {
        sessions.push({
          key: "codex:c1",
          adapterId: "codex",
          label: "codex-mock",
          cwd: "D:\\\\Code\\\\mock\\\\codex",
          state: "working",
          confidence: "observed",
          updatedAt: Date.now(),
          evidence: "只读会话日志",
          evidenceKind: "jsonl",
          evidenceSource: "codex-session",
          active: true,
        });
        const codex = nextPlugins.find((plugin) => plugin.id === "codex");
        if (codex) codex.sessions = sessions.filter((item) => item.adapterId === "codex");
      }
      status = {
        ...status,
        agents: {
          ...agents,
          linkedAdapterId: adapterId,
          focusKey: adapterId ? sessions.find((item) => item.adapterId === adapterId)?.key : undefined,
          adapters: agents.adapters.map((adapter) => ({
            ...adapter,
            enabled: adapter.id === adapterId,
            running: adapter.id === adapterId,
          })),
          plugins: nextPlugins,
          sessions,
        },
      };
      emit();
    }
    return snapshot();
  },
  async setAgentAdapterEnabled(id, on) {
    return bridge.setAgentLink(on ? id : status.agents?.linkedAdapterId === id ? null : status.agents?.linkedAdapterId ?? null);
  },
  async getAgentCatalog() {
    record("getAgentCatalog");
    const snapshot = mockAgentCatalog();
    if (behavior.holdAgentCatalog) {
      await new Promise((resolve) => {
        finishAgentCatalog = resolve;
      });
      finishAgentCatalog = undefined;
    }
    if (behavior.agentCatalogError) {
      throw new Error(behavior.agentCatalogError);
    }
    return snapshot;
  },
  async getWorkHistory(expected) {
    record("getWorkHistory", [expected]);
    if (!roleStampMatches(expected)) return { kind: "role-changed" };
    const runs = clone(behavior.workHistoryByRole?.[expected.roleId] ?? []);
    const result = {
      kind: "ready",
      roleStamp: clone(expected),
      runs,
      totalRuns: runs.length,
      globalActiveRuns: behavior.globalActiveWorkRuns ?? 0,
    };
    if (behavior.holdWorkHistory) {
      await new Promise((resolve) => { finishWorkHistory = resolve; });
      finishWorkHistory = undefined;
    }
    return result;
  },
  async recommendAgents(input) {
    record("recommendAgents", [input]);
    await wait(20);
    if (!roleStampMatches(input.expectedRoleStamp)) {
      throw new Error("当前数字人或设定已切换，请刷新后重试");
    }
    return mockRecommendAgents(input);
  },
  async copyAgentTaskDraft(text, expected) {
    record("copyAgentTaskDraft", [text, expected]);
    if (behavior.holdAgentCopy) {
      await new Promise((resolve) => {
        finishAgentCopy = resolve;
      });
      finishAgentCopy = undefined;
    }
    if (!roleStampMatches(expected)) {
      return { ok: false, message: "当前数字人或设定已切换，请刷新后重试" };
    }
    if (behavior.agentCopyError) {
      return { ok: false, message: behavior.agentCopyError };
    }
    if (!text.trim() || [...text].length > 12000) {
      return { ok: false, message: "任务说明为空或过长" };
    }
    return { ok: true, message: "已复制任务说明；未创建任务，也未发送给 Agent" };
  },
  async runAgentPluginAction(pluginId, action, payload) {
    record("runAgentPluginAction", [pluginId, action, ...(payload ? [payload] : [])]);
    await wait(20);
    if (behavior.pluginError?.action === action) {
      return { ok: false, message: behavior.pluginError.message };
    }
    if (action === "copy-prompt") {
      const plugin = status.agents?.plugins.find((item) => item.id === pluginId);
      return { ok: true, message: plugin?.updateAvailable ? "已复制更新提示词" : "已复制安装提示词" };
    }
    if (action === "cancel-session") return { ok: true, message: "已终止会话" };
    if (action === "open") return { ok: true, message: "已打开对应 Agent" };
    if (action === "install") {
      const agents = status.agents;
      if (agents) {
        status = {
          ...status,
          agents: {
            ...agents,
            plugins: agents.plugins.map((plugin) =>
              plugin.id === pluginId
                ? {
                    ...plugin,
                    version: plugin.latestVersion || plugin.version,
                    latestVersion: plugin.latestVersion || plugin.version,
                    updateAvailable: false,
                  }
                : plugin,
            ),
          },
        };
        emit();
      }
      return { ok: true, message: "插件已更新" };
    }
    if (action === "uninstall") {
      const agents = status.agents;
      if (agents) {
        const wasLinked = agents.linkedAdapterId === pluginId;
        status = {
          ...status,
          agents: {
            ...agents,
            linkedAdapterId: wasLinked ? null : agents.linkedAdapterId,
            focusKey: wasLinked ? undefined : agents.focusKey,
            adapters: agents.adapters.map((adapter) =>
              adapter.id === pluginId
                ? { ...adapter, enabled: false, running: false }
                : adapter,
            ),
            plugins: agents.plugins.map((plugin) =>
              plugin.id === pluginId
                ? { ...plugin, installed: false, connected: false, linked: false, running: false }
                : plugin,
            ),
            sessions: agents.sessions.filter((session) => session.adapterId !== pluginId),
          },
        };
        emit();
      }
      return { ok: true, message: "插件已卸载" };
    }
    if (action === "check") return { ok: true, message: "检查完成，发现 1 个更新" };
    if (action === "open-folder") return { ok: true, message: "已打开所在文件夹" };
    return { ok: false, message: \`不支持动作：\${action}\` };
  },
  async useCharacter(id) {
    record("useCharacter", [id]);
    const view = characterViews[id];
    if (!view) return snapshot();
    status = {
      ...status,
      character: clone(view),
      characters: status.characters.map((summary) => ({ ...summary, active: summary.id === id })),
      settings: { ...status.settings, characterId: id },
    };
    emit();
    return snapshot();
  },
  async importPack() {
    record("importPack");
    if (behavior.importError) {
      return { ok: false, code: "MOCK", message: behavior.importError, warnings: [] };
    }
    return { ok: true, code: "OK", message: "已导入角色包", warnings: [] };
  },
  async importPackFromUrl(url) {
    record("importPackFromUrl", [url]);
    return { ok: false, code: "MOCK", message: "mock 不访问网络", warnings: [] };
  },
  async exportCharacter(id) {
    record("exportCharacter", [id]);
    if (behavior.exportError) {
      return { ok: false, message: behavior.exportError, warnings: [] };
    }
    return {
      ok: true,
      message: "已导出角色包：mock-export.petpkg",
      path: "C:\\\\Users\\\\Mock\\\\mock-export.petpkg",
      warnings: [],
    };
  },
  async setCharacterUpdateSource(id, url) {
    record("setCharacterUpdateSource", [id, url]);
    status = {
      ...status,
      characters: status.characters.map((summary) =>
        summary.id === id
          ? {
              ...summary,
              updateSource: url || summary.meta.updateUrl,
              updateSourceOverride: Boolean(url),
            }
          : summary,
      ),
    };
    emit();
    return snapshot();
  },
  async checkCharacterUpdates() {
    record("checkCharacterUpdates");
    const entry = {
      id: "dafiyu",
      name: "大肥鱼",
      currentVersion: "1.1.0",
      version: "1.2.0",
      phase: "available",
      notes: ["新增打招呼动作"],
      sourceUrl: status.characters.find((item) => item.id === "dafiyu")?.updateSource,
    };
    return update({
      characterUpdates: {
        lastCheckAt: Date.now(),
        entries: [entry],
      },
    }).characterUpdates;
  },
  async checkCharacterUpdate(id) {
    record("checkCharacterUpdate", [id]);
    if (behavior.characterUpdateError) {
      const errorEntry = {
        id,
        name: status.characters.find((item) => item.id === id)?.name || id,
        currentVersion: undefined,
        version: "",
        phase: "error",
        notes: [],
        error: behavior.characterUpdateError,
      };
      return update({ characterUpdates: { entries: [errorEntry] } }).characterUpdates;
    }
    const entry = {
      id,
      name: status.characters.find((item) => item.id === id)?.name || id,
      currentVersion: "1.1.0",
      version: "1.2.0",
      phase: "ready",
      notes: ["新增打招呼动作"],
    };
    return update({ characterUpdates: { entries: [entry] } }).characterUpdates;
  },
  async applyCharacterUpdate(id) {
    record("applyCharacterUpdate", [id]);
    await wait(20);
    if (behavior.characterApplyError) {
      return { ok: false, code: "MOCK", message: behavior.characterApplyError, warnings: [] };
    }
    return { ok: true, code: "OK", message: "角色更新已安装", warnings: [], updated: true };
  },
  async importCharacterUpdate(id) {
    record("importCharacterUpdate", [id]);
    if (behavior.characterImportError) {
      return { ok: false, code: "MOCK", message: behavior.characterImportError, warnings: [] };
    }
    return { ok: true, code: "OK", message: "已手动导入角色更新", warnings: [], updated: true };
  },
  async rollbackCharacter(id) {
    record("rollbackCharacter", [id]);
    if (behavior.characterRollbackError) {
      return { ok: false, code: "MOCK", message: behavior.characterRollbackError, warnings: [] };
    }
    return { ok: true, code: "OK", message: "已回到上一版角色", warnings: [] };
  },
  async setUpdatePrefs(patch) {
    record("setUpdatePrefs", [patch]);
    return update({
      settings: patch,
      characterUpdates: {
        ...(patch.updateCheck !== undefined ? { enabled: patch.updateCheck } : {}),
        ...(patch.updateBehavior !== undefined ? { behavior: patch.updateBehavior } : {}),
      },
    });
  },
  async getCharacterSkill() {
    record("getCharacterSkill");
    return {
      name: "lingwu-character",
      version: "1.0.0",
      packFormat: "homeport-pack/2",
      content: "# mock skill",
      sha256: "0".repeat(64),
    };
  },
  async copyCharacterSkill(targetId) {
    record("copyCharacterSkill", [targetId]);
    return { ok: true, chars: 500, message: "已复制完整规则（500 字）" };
  },
  async createCharacterScaffold(input) {
    record("createCharacterScaffold", [input]);
    await wait(20);
    return {
      ok: true,
      message: input.kind === "repo" ? "已生成角色 Git 仓库" : "已生成标准角色包",
      dir:
        input.kind === "repo"
          ? "C:\\\\Users\\\\Mock\\\\repo"
          : "C:\\\\Users\\\\Mock\\\\my-character",
      packPath:
        input.kind === "repo"
          ? undefined
          : "C:\\\\Users\\\\Mock\\\\my-character\\\\my-character.petpkg",
      warnings: [],
    };
  },
  async createCharacterRepoFrom(id) {
    record("createCharacterRepoFrom", [id]);
    return {
      ok: true,
      message: "已生成角色 Git 仓库",
      dir: "C:\\\\Users\\\\Mock\\\\repo",
      warnings: [],
    };
  },
  showCharacterFolder(id) {
    record("showCharacterFolder", [id]);
  },
  async syncConnect() {
    record("syncConnect");
    return clone(status.sync);
  },
  async syncTest(input) {
    record("syncTest", [input]);
    await wait(25);
    if (behavior.syncTestError) {
      status = {
        ...status,
        sync: {
          configured: true,
          connected: false,
          syncing: false,
          error: behavior.syncTestError,
        },
      };
      emit();
      return clone(status.sync);
    }
    const match = String(input.repoUrl).match(/github\\.com[/:]([^/]+)\\/([^/#]+?)(?:\\.git)?$/);
    const owner = match?.[1] || "tester";
    const repo = match?.[2] || "lingwu-sync";
    status = {
      ...status,
      settings: {
        ...status.settings,
        sync: {
          ...(status.settings.sync || {
            syncSettings: true,
            syncCharacters: true,
          }),
          enabled: true,
          owner,
          repo,
          branch: input.branch || "main",
        },
      },
      sync: {
        configured: true,
        connected: true,
        user: "mock-user",
        syncing: false,
        summary: "连接正常，配置已保存",
      },
    };
    emit();
    return clone(status.sync);
  },
  async syncSetToken(token) {
    record("syncSetToken", [token]);
    return clone(status.sync);
  },
  async saveModelConfig(input) {
    record("saveModelConfig", [input]);
    const previous = status.model?.config?.baseUrl;
    const changed = Boolean(previous && previous !== input.baseUrl);
    const current = status.model || {};
    status = {
      ...status,
      model: {
        ...current,
        configured: true,
        hasCredential: changed ? false : current.hasCredential,
        credentialState: changed ? "missing" : current.credentialState,
        config: {
          adapterId: "openai-compatible",
          baseUrl: input.baseUrl,
          model: input.model,
        },
        capabilities: changed
          ? {
              text: { status: "unverified" },
              structured: { status: "unverified" },
              vision: { status: "unverified" },
            }
          : current.capabilities,
      },
    };
    emit();
    return snapshot();
  },
  async syncPoll() {
    record("syncPoll");
    return clone(status.sync);
  },
  async setSyncConfig(config) {
    record("setSyncConfig", [config]);
    const enabled = Boolean(config.enabled);
    const hasRepo = Boolean(config.owner && config.repo);
    status = {
      ...status,
      settings: { ...status.settings, sync: clone(config) },
      sync: {
        ...status.sync,
        configured: hasRepo,
        connected: enabled && hasRepo && status.sync.connected,
        syncing: false,
      },
    };
    emit();
    return snapshot();
  },
  async syncNow() {
    record("syncNow");
    await wait(25);
    if (behavior.syncNowError) {
      const failed = {
        ...status.sync,
        configured: true,
        syncing: false,
        error: behavior.syncNowError,
      };
      status = { ...status, sync: failed };
      emit();
      return clone(failed);
    }
    const connected = {
      ...status.sync,
      configured: true,
      connected: true,
      syncing: false,
      lastSyncAt: Date.now(),
      summary: "已同步设置与角色库",
      error: undefined,
    };
    status = { ...status, sync: connected };
    emit();
    return clone(connected);
  },
  async syncDisconnect() {
    record("syncDisconnect");
    status = {
      ...status,
      settings: { ...status.settings, sync: undefined },
      sync: { configured: false, connected: false, syncing: false },
    };
    emit();
    return snapshot();
  },
  async checkUpdate() {
    record("checkUpdate");
    if (behavior.updateCheckError) {
      status = {
        ...status,
        update: {
          ...status.update,
          phase: "error",
          blocked: false,
          error: behavior.updateCheckError,
        },
      };
      emit();
    }
    return snapshot();
  },
  async applyUpdate() {
    record("applyUpdate");
    await wait(20);
    const previous =
      status.update.current !== status.update.version
        ? { version: status.update.current, appliedAt: Date.now() }
        : status.update.previous;
    status = {
      ...status,
      update: {
        ...status.update,
        phase: "applied",
        current: status.update.version,
        previous,
        appliedAt: Date.now(),
      },
    };
    emit();
    return {
      ok: true,
      phase: "applied",
      message: \`\${status.update.version} 已生效\`,
      restarted: false,
    };
  },
  openUpdateFolder() {
    record("openUpdateFolder");
  },
  openDiagnosticsFolder() {
    record("openDiagnosticsFolder");
  },
  async exportDiagnostics() {
    record("exportDiagnostics");
    await wait(20);
    if (behavior.diagnosticsExportError) {
      return { ok: false, error: behavior.diagnosticsExportError };
    }
    if (behavior.diagnosticsExportCancelled) {
      return { ok: false, cancelled: true, message: "已取消导出" };
    }
    return {
      ok: true,
      fileName: "lingwu-diagnostics-mock.zip",
      bytes: 2048,
      message: "已导出 lingwu-diagnostics-mock.zip",
    };
  },
  async rollbackUpdate() {
    record("rollbackUpdate");
    await wait(20);
    const previous = status.update.previous;
    status = {
      ...status,
      update: {
        ...status.update,
        phase: "idle",
        current: previous?.version || status.update.current,
        previous: undefined,
      },
    };
    emit();
    return { ok: true, phase: "idle", message: "已回到上一版", restarted: false };
  },
  openExternal(url) {
    record("openExternal", [url]);
  },
  async checkAppUpdate() {
    record("checkAppUpdate");
    status = {
      ...status,
      appUpdate: {
        ...status.appUpdate,
        phase: "not-available",
        error: undefined,
      },
    };
    emit();
    return clone(status.appUpdate);
  },
  async downloadAppUpdate() {
    record("downloadAppUpdate");
    await wait(20);
    status = {
      ...status,
      appUpdate: { ...status.appUpdate, phase: "ready", progress: 100 },
    };
    emit();
    return clone(status.appUpdate);
  },
  async installAppUpdate() {
    record("installAppUpdate");
    return false;
  },
  openAppRelease() {
    record("openAppRelease");
  },
  async setAppAutoUpdate(on) {
    record("setAppAutoUpdate", [on]);
    return update({ settings: { appAutoUpdate: on }, appUpdate: { enabled: on } });
  },
  async addFeed(input, expectedRoleId) {
    record("addFeed", [input, expectedRoleId]);
    const feed = status.feed;
    if (expectedRoleId !== undefined && expectedRoleId !== activeRole()?.roleId) {
      return { ok: false, message: "当前数字人已切换，请重新操作" };
    }
    const destination = input.kind === "text" ? "notebook" : "treasure";
    const category =
      destination === "notebook"
        ? "摘录"
        : input.kind === "link"
          ? "网页"
          : input.kind === "image"
            ? "图片"
            : "文件";
    const title =
      input.kind === "text"
        ? input.text.trim().split(/\\r?\\n/)[0].slice(0, 24)
        : input.kind === "link"
          ? "示例链接"
          : input.name || "未命名";
    feedAddedSeq += 1;
    const item = {
      id: "feed-added-" + feedAddedSeq,
      roleId: feed.roleId,
      kind: input.kind,
      destination,
      category,
      title,
      summary: "AI 整理的结果",
      tags: [],
      source:
        input.kind === "link"
          ? { url: input.url }
          : "name" in input && input.name
            ? { name: input.name }
            : {},
      createdAt: Date.now() + feedAddedSeq,
      analyzedBy: "ai",
      analysisModel: "example-model",
      hasContent: input.kind !== "image",
      hasAsset: false,
    };
    status = {
      ...status,
      feed: {
        ...feed,
        [destination]: [item, ...feed[destination]],
      },
    };
    mockFeeds.set(feed.roleId, status.feed);
    emit();
    return {
      ok: true,
      message: "已收进" + (destination === "notebook" ? "小记事本" : "藏宝箱") + " · " + category,
      item: clone(item),
      usedAi: true,
    };
  },
  async pickFeedFiles(expectedRoleId) {
    record("pickFeedFiles", [expectedRoleId]);
    if (expectedRoleId !== undefined && expectedRoleId !== activeRole()?.roleId) {
      return { ok: false, added: [], failed: [], message: "当前数字人已切换，请重新操作" };
    }
    return { ok: true, cancelled: true, added: [], failed: [] };
  },
  async getFeedDetail(id, expectedRoleId) {
    record("getFeedDetail", [id, expectedRoleId]);
    if (expectedRoleId !== undefined && expectedRoleId !== activeRole()?.roleId) return undefined;
    const feed = status.feed;
    const item = feed ? [...feed.notebook, ...feed.treasure].find((entry) => entry.id === id) : undefined;
    if (!item) return undefined;
    const detail = {
      ...clone(item),
      ...(item.kind === "text"
        ? { content: "一段详细正文" }
        : item.source.url
          ? { content: item.source.url }
          : {}),
    };
    await wait(behavior.feedDetailDelay ?? 0);
    return detail;
  },
  async removeFeedItem(id, expectedRoleId) {
    record("removeFeedItem", [id, expectedRoleId]);
    if (expectedRoleId !== undefined && expectedRoleId !== activeRole()?.roleId) {
      throw new Error("当前数字人已切换，请重新操作");
    }
    const feed = status.feed;
    if (feed) {
      status = {
        ...status,
        feed: {
          ...feed,
          notebook: feed.notebook.filter((entry) => entry.id !== id),
          treasure: feed.treasure.filter((entry) => entry.id !== id),
        },
      };
      mockFeeds.set(feed.roleId, status.feed);
      emit();
    }
    const next = snapshot();
    if (behavior.holdFeedRemove) await new Promise((resolve) => { finishFeedRemove = resolve; });
    return next;
  },
  async setFeedMemoryPurpose(id, purpose, stamp, modelTarget) {
    record("setFeedMemoryPurpose", [id, purpose, stamp, modelTarget]);
    const feed = status.feed;
    if (!feed || feed.roleId !== activeRole()?.roleId || (purpose === "chat" && modelTarget !== status.modelTarget)) {
      throw new Error("角色或模型已切换");
    }
    const update = items => items.map(item => item.id === id ? {
      ...item, memoryPurpose: purpose, memoryModelTarget: purpose === "chat" ? modelTarget : undefined,
    } : item);
    status = { ...status, feed: {
      ...feed, notebook: update(feed.notebook), treasure: update(feed.treasure), memoryRevision: (feed.memoryRevision ?? 0) + 1,
    } };
    mockFeeds.set(feed.roleId, status.feed);
    if (purpose === "collection") mockChatMessages = mockChatMessages.filter(message => !message.memorySources?.some(source => source.id === id));
    emit();
    return snapshot();
  },
  async readFeedClipboard(expectedRoleId) {
    record("readFeedClipboard", [expectedRoleId]);
    if (expectedRoleId !== undefined && expectedRoleId !== activeRole()?.roleId) {
      return { ok: false, message: "当前数字人已切换，请重新操作" };
    }
    if (behavior.holdFeedClipboard) {
      await new Promise((resolve) => { finishFeedClipboard = resolve; });
      return { ok: true, kind: "image", mime: "image/png", dataBase64: MOCK_PIXEL.split(",")[1] };
    }
    return { ok: true, kind: "text", text: "剪贴板里的一段话" };
  },
  async openFeedLink(id, expectedRoleId) {
    record("openFeedLink", [id, expectedRoleId]);
    return expectedRoleId === undefined || expectedRoleId === activeRole()?.roleId;
  },
  minimizePanel() {
    record("minimizePanel");
  },
  closePanel() {
    record("closePanel");
  },
  quit() {
    record("quit");
  },
}, {
  get(target, prop) {
    if (prop === "copyAgentTaskDraft" && behavior.legacyAgentCopyMissing) return undefined;
    if (prop === "getWorkHistory" && behavior.legacyWorkHistoryMissing) return undefined;
    if (prop in target) return target[prop];
    return () => undefined;
  },
});

window.debug = bridge;
window.__mock = {
  calls: () => clone(calls),
  clearCalls: () => {
    calls.length = 0;
  },
  status: () => snapshot(),
  errors: () => clone(runtimeErrors),
  setBehavior: (patch) => {
    behavior = { ...behavior, ...patch };
    return clone(behavior);
  },
  pushStatus: (patch) => update(patch),
  releaseFeedClipboard: () => finishFeedClipboard?.(),
  releaseAgentCopy: () => finishAgentCopy?.(),
  releaseAgentCatalog: () => finishAgentCatalog?.(),
  releaseWorkHistory: () => finishWorkHistory?.(),
  releaseFeedRemove: () => finishFeedRemove?.(),
  toast: (text, kind = "ok") => {
    queueMicrotask(() => {
      for (const listener of toastListeners) listener({ text, kind });
    });
  },
  releaseBoot: () => {
    bootReleased = true;
    if (releaseBootWait) releaseBootWait();
  },
};
`;

const mainSource = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "userdata"));
app.commandLine.appendSwitch("disable-gpu");
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 640,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  await win.loadFile(path.join(${JSON.stringify(root)}, "src", "renderer", "debug", "index.html"));
});
app.on("window-all-closed", () => app.quit());
`;

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const work = await mkdtemp(path.join(os.tmpdir(), "lingwu-mock-ui-"));
const PORT = await freePort();
await mkdir(path.join(work, "userdata"), { recursive: true });
await writeFile(path.join(work, "package.json"), JSON.stringify({ name: "lingwu-mock-ui", main: "main.cjs" }));
await writeFile(path.join(work, "main.cjs"), mainSource, "utf8");
await writeFile(path.join(work, "preload.cjs"), preloadSource, "utf8");

const child = spawn(electron, [work, `--remote-debugging-port=${PORT}`], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (log += data.toString()));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const waiters = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.id || !waiters.has(msg.id)) return;
      const { res, rej } = waiters.get(msg.id);
      waiters.delete(msg.id);
      if (msg.error) rej(new Error(JSON.stringify(msg.error)));
      else res(msg.result);
    };
    ws.onclose = () => {
      for (const { rej } of waiters.values()) rej(new Error("CDP 连接已关闭"));
      waiters.clear();
    };
    ws.onerror = reject;
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          const mid = ++id;
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              waiters.delete(mid);
              rej(new Error(`CDP 超时：${method}`));
            }, 15000);
            waiters.set(mid, {
              res: (value) => {
                clearTimeout(timer);
                res(value);
              },
              rej: (error) => {
                clearTimeout(timer);
                rej(error);
              },
            });
            ws.send(JSON.stringify({ id: mid, method, params }));
          });
        },
        close: () => ws.close(),
      });
  });
}

async function pageTarget() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((item) => item.type === "page" && item.url.includes("debug/index.html"));
      if (page) return page;
    } catch {
      /* Electron 还没启动完成 */
    }
    await wait(150);
  }
  throw new Error("面板页没有启动");
}

const passed = [];
let cdp;
let failed = false;

try {
  const page = await pageTarget();
  cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");

  const evalJs = async (expression) => {
    const result = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async (expression, timeout = 6000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try {
        if (await evalJs(expression)) return;
      } catch {
        /* 页面刷新或重绘期间可以重试 */
      }
      await wait(40);
    }
    const context = await evalJs(`({
      toast: document.getElementById("toast")?.textContent,
      errors: window.__mock?.errors?.() ?? [],
      calls: window.__mock?.calls?.().slice(-5) ?? [],
      feedFeedback: document.getElementById("feed-feedback")?.textContent,
      feedList: document.getElementById("feed-list")?.textContent,
      feedCounts: document.querySelector(".feed-counts")?.textContent,
      chatHint: document.getElementById("chat-hint")?.textContent,
      chatLoaded: Boolean(document.getElementById("chat-log")?.childElementCount),
      chatVisionState: document.getElementById("chat-vision-state")?.textContent,
      chatFeedback: document.getElementById("chat-feedback")?.textContent,
    })`).catch(() => undefined);
    throw new Error(
      `等待超时：${expression}${context ? `；现场：${JSON.stringify(context)}` : ""}`,
    );
  };
  const calls = () => evalJs("window.__mock.calls()");
  const callsOf = async (method) => (await calls()).filter((item) => item.method === method);
  const waitCall = (method, count = 1) =>
    waitFor(
      `window.__mock.calls().filter((item) => item.method === ${JSON.stringify(method)}).length >= ${count}`,
    );
  const clickText = (scope, text) =>
    evalJs(`(() => {
      const root = document.querySelector(${JSON.stringify(scope)});
      if (!root) throw new Error("找不到范围 ${scope}");
      const button = [...root.querySelectorAll("button")].find(
        (item) => item.textContent.trim().includes(${JSON.stringify(text)}),
      );
      if (!button) throw new Error("找不到按钮「${text}」");
      button.click();
      return true;
    })()`);
  const clickCardButton = (cardText, buttonText) =>
    evalJs(`(() => {
      const card = [...document.querySelectorAll(".character-card")].find(
        (item) => item.textContent.includes(${JSON.stringify(cardText)}),
      );
      if (!card) throw new Error("找不到角色卡「${cardText}」");
      const button = [...card.querySelectorAll("button")].find(
        (item) => item.textContent.trim() === ${JSON.stringify(buttonText)},
      );
      if (!button) throw new Error("找不到卡片按钮「${buttonText}」");
      button.click();
      return true;
    })()`);
  const clickPluginButton = (pluginText, buttonText) =>
    evalJs(`(() => {
      const card = [...document.querySelectorAll(".agent-link-card")].find(
        (item) => item.textContent.includes(${JSON.stringify(pluginText)}),
      );
      if (!card) throw new Error("找不到插件卡「${pluginText}」");
      const button = [...card.querySelectorAll("button")].find(
        (item) => item.textContent.trim().includes(${JSON.stringify(buttonText)}),
      );
      if (!button) throw new Error("找不到插件按钮「${buttonText}」");
      button.click();
      return true;
    })()`);
  const step = async (name, fn) => {
    await fn();
    passed.push(name);
    console.log(`[verify-mock-ui] ✓ ${name}`);
  };

  await waitFor(`document.querySelectorAll(".view").length > 0`);
  assert.equal(
    await evalJs(`document.querySelectorAll(".view:not([hidden])").length`),
    0,
    "首份状态到达前不应同时显示多个视图",
  );
  passed.push("启动首帧：状态未到时视图不会叠在一起");
  console.log("[verify-mock-ui] ✓ 启动首帧：状态未到时视图不会叠在一起");
  await evalJs(`window.__mock.releaseBoot()`);
  await waitFor("window.__PANEL_BOOTED__ === true");

  await step("面板：角色状态、位置感知、预览收起与窗口控制", async () => {
    const view = await evalJs(`({
      active: document.querySelector(".view:not([hidden])")?.dataset.view,
      name: document.getElementById("stage-name")?.textContent,
      state: document.getElementById("p-state")?.textContent,
      whereHidden: document.querySelector(".place-card")?.hidden,
      where: document.querySelector(".place-card")?.textContent,
      now: document.getElementById("p-now")?.textContent,
      bubble: document.getElementById("stage-bubble")?.dataset.show,
      location: document.querySelector(".place-note")?.textContent,
      diagnosticsCollapsed: document.querySelector(".lifecycle-details")?.open === false,
      readinessActions: [...document.querySelectorAll(".readiness-item .button")].filter((button) => !button.hidden).length,
      navItems: document.querySelectorAll(".primary-nav-item").length,
      activeNav: document.querySelector(".primary-nav-item[aria-current='page']")?.dataset.primaryNav,
      legacyNav: document.querySelectorAll(".nav-grid").length,
      nextTitle: document.getElementById("p-next-title")?.textContent,
      nextAction: document.getElementById("p-next-action")?.textContent,
    })`);
    assert.equal(view.active, "panel");
    assert.equal(view.name, "大肥鱼");
    assert.equal(view.state, "干活");
    assert.equal(view.whereHidden, false);
    assert.match(view.where, /主屏/);
    assert.match(view.where, /右下/);
    assert.match(view.location, /右下/);
    assert.equal(view.diagnosticsCollapsed, true);
    assert.ok(view.readinessActions >= 1);
    assert.equal(view.now, "放大镜");
    assert.equal(view.bubble, "1");
    assert.equal(view.navItems, 7);
    assert.equal(view.activeNav, "panel");
    assert.equal(view.legacyNav, 0, "首页不应继续保留重复的四宫格入口");
    assert.match(view.nextTitle, /角色正在响应/);
    assert.match(view.nextAction, /查看场景动作/);

    await evalJs(`document.querySelector(".lifecycle-details-summary").click()`);
    await waitFor(`document.querySelector(".lifecycle-details").open`);
    await evalJs(`document.querySelector('.flow-node[data-stage="observe"]').click()`);
    await waitFor(`document.getElementById("p-lifecycle-observer").hidden === false`);
    assert.equal(await evalJs(`(() => {
      const main = document.querySelector(".overview-main");
      return getComputedStyle(main).overflowY === "auto" && main.scrollHeight > main.clientHeight;
    })()`), true, "展开运行链路后应能滚动查看完整内容");

    await evalJs(`document.getElementById("preview-toggle").click()`);
    await waitFor(`document.querySelector(".app-shell").classList.contains("preview-collapsed")`);
    assert.deepEqual((await callsOf("setPreviewCollapsed")).slice(-1)[0].args, [true]);
    const collapsed = await evalJs(`({
      pressed: document.getElementById("preview-toggle").getAttribute("aria-pressed"),
      label: document.getElementById("preview-toggle-label").textContent,
      stageW: document.querySelector(".stage").getBoundingClientRect().width,
    })`);
    assert.equal(collapsed.pressed, "true");
    assert.match(collapsed.label, /展开/);
    assert.ok(collapsed.stageW < 20, "收起后左侧预览不应继续占宽");

    await evalJs(`document.getElementById("preview-toggle").click()`);
    await waitFor(`!document.querySelector(".app-shell").classList.contains("preview-collapsed")`);
    assert.deepEqual((await callsOf("setPreviewCollapsed")).slice(-1)[0].args, [false]);

    await evalJs(`document.getElementById("win-minimize").click(), document.getElementById("win-close").click()`);
    assert.equal((await callsOf("minimizePanel")).length, 1);
    assert.equal((await callsOf("closePanel")).length, 1);
  });

  await step("应用更新：标题栏先看说明再确认，取消不下载", async () => {
    const before = await evalJs(`({
      label: document.getElementById("tb-update-label")?.textContent,
      hidden: document.getElementById("tb-update")?.hidden,
      version: document.getElementById("tb-version")?.textContent,
    })`);
    assert.equal(before.hidden, false);
    assert.match(before.label, /更新 v0\.3\.7/);
    assert.equal(before.version, "v0.3.6");

    await evalJs(`document.getElementById("tb-update").click()`);
    await waitFor(`document.getElementById("app-update-layer").hidden === false`);
    const dialog = await evalJs(`({
      title: document.getElementById("app-update-title")?.textContent,
      notes: document.getElementById("app-update-notes")?.textContent,
      confirm: document.getElementById("app-update-confirm")?.textContent,
      expanded: document.getElementById("tb-update")?.getAttribute("aria-expanded"),
    })`);
    assert.match(dialog.title, /发现新版本 v0\.3\.7/);
    assert.match(dialog.notes, /全功能 mock 自动化回归/);
    assert.equal(dialog.confirm, "下载更新");
    assert.equal(dialog.expanded, "true");
    assert.equal((await callsOf("downloadAppUpdate")).length, 0);

    await evalJs(`document.getElementById("app-update-cancel").click()`);
    await waitFor(`document.getElementById("app-update-layer").hidden === true`);
    assert.equal((await callsOf("downloadAppUpdate")).length, 0);
  });

  await step("设置：侧边栏 Tab 键盘切换、外观项与保存回执", async () => {
    await evalJs(`document.querySelector('.primary-nav [data-go="settings"]').click()`);
    await waitFor(`document.querySelector(".view-settings:not([hidden])")`);
    assert.equal(
      await evalJs(`document.querySelector(".primary-nav-item[aria-current='page']")?.dataset.primaryNav`),
      "settings",
    );
    await evalJs(`document.querySelector('[data-primary-nav="settings"]').focus()`);
    await evalJs(`document.querySelector('[data-primary-nav="settings"]').dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })
    )`);
    assert.equal(
      await evalJs(`document.activeElement?.dataset.primaryNav`),
      "plugins",
      "主导航应支持方向键移动焦点",
    );

    await evalJs(`document.getElementById("settings-tab-appearance").focus()`);
    await evalJs(`document.getElementById("settings-tab-appearance").dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
    )`);
    await waitFor(`document.getElementById("settings-tab-model").getAttribute("aria-selected") === "true"`);
    assert.equal(await evalJs(`document.activeElement.id`), "settings-tab-model");
    assert.equal(await evalJs(`document.getElementById("settings-panel-model").hidden`), false);
    assert.match(
      await evalJs(`document.getElementById("nav-active-role").textContent`),
      /小助手|小肥|大肥鱼/,
      "全局工作区应显示当前数字人上下文",
    );
    const modelCopy = await evalJs(`document.getElementById("settings-panel-model").textContent`);
    assert.match(modelCopy, /文字对话.*现在可以对话/);
    assert.match(modelCopy, /情境理解.*现在可以理解情境/);
    assert.match(modelCopy, /看图.*尚未测试/);
    assert.match(modelCopy, /已通过/);
    assert.match(modelCopy, /待测试/);

    const originalSettingsModel = await evalJs(`window.__mock.status().model`);
    await evalJs(`window.__mock.pushStatus({
      model: {
        configured: true,
        hasCredential: false,
        credentialState: "missing",
        credentialRequired: true,
        config: {
          adapterId: "openai-compatible",
          baseUrl: "https://remote.example.com/v1",
          model: "example-model",
        },
        capabilities: {
          text: { status: "verified", checkedAt: ${NOW} },
          structured: { status: "verified", checkedAt: ${NOW} },
          vision: { status: "unverified" }
        }
      }
    })`);
    await waitFor(`document.getElementById("s-model-base-url").value === "https://remote.example.com/v1"`);
    assert.equal(
      await evalJs(`document.getElementById("s-model-models-fetch").disabled`),
      true,
      "远程服务且没有凭据时不应允许获取模型列表",
    );
    assert.match(
      await evalJs(`document.getElementById("s-model-key").placeholder`),
      /输入 API Key/,
    );
    await evalJs(`(() => {
      const input = document.getElementById("s-model-base-url");
      input.value = "http://127.0.0.1:3425/v1";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(`document.getElementById("s-model-models-fetch").disabled === false`);
    assert.match(
      await evalJs(`document.getElementById("s-model-key").placeholder`),
      /本机服务可留空/,
    );
    assert.match(
      await evalJs(`document.querySelectorAll("#s-model-flow .model-flow-step")[1].textContent`),
      /本机服务可留空/,
    );
    await evalJs(`document.getElementById("s-model-models-fetch").click()`);
    await waitCall("listModels");
    assert.deepEqual((await callsOf("listModels")).slice(-1)[0].args[0], {
      baseUrl: "http://127.0.0.1:3425/v1",
    });
    await evalJs(`window.__mock.pushStatus({ model: ${JSON.stringify(originalSettingsModel)} })`);
    await evalJs(`(() => {
      const input = document.getElementById("s-model-base-url");
      input.value = "https://api.example.com/v1";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(`document.getElementById("s-model-base-url").value === "https://api.example.com/v1"`);

    const originalModel = await evalJs(`window.__mock.status().model`);
    await evalJs(`(() => {
      const input = document.getElementById("s-model-base-url");
      input.value = "https://changed.example.com/v1";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById("s-model-save").click()`);
    await waitFor(`document.getElementById("s-model-save").textContent.includes("确认更换并清除凭据")`);
    assert.equal((await callsOf("saveModelConfig")).length, 0);
    await evalJs(`document.getElementById("s-model-save").click()`);
    await waitCall("saveModelConfig");
    assert.deepEqual((await callsOf("saveModelConfig")).slice(-1)[0].args[0], {
      baseUrl: "https://changed.example.com/v1",
      model: "example-model",
    });
    await evalJs(`window.__mock.pushStatus({ model: ${JSON.stringify(originalModel)} })`);
    await waitFor(`document.getElementById("s-model-status").textContent.includes("模型配置已就绪")`);
    await evalJs(`document.getElementById("settings-tab-model").dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
    )`);
    await waitFor(`document.getElementById("settings-tab-sync").getAttribute("aria-selected") === "true"`);
    assert.equal(await evalJs(`document.activeElement.id`), "settings-tab-sync");
    assert.equal(await evalJs(`document.getElementById("settings-panel-sync").hidden`), false);
    await evalJs(`document.getElementById("settings-tab-sync").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true })
    )`);
    await waitFor(`document.getElementById("settings-tab-appearance").getAttribute("aria-selected") === "true"`);

    await clickText("#s-theme", "深色");
    await waitFor(`window.__mock.status().settings.appearance.mode === "dark"`);
    assert.equal(await evalJs(`document.documentElement.classList.contains("light")`), false);
    await waitFor(
      `document.getElementById("appearance-role-name").textContent === window.__mock.status().roleInstances.find((item) => item.active).identityName`,
    );
    await evalJs(`document.querySelector(".appearance-role-use").click()`);
    await waitFor(`window.__mock.status().settings.appearance.themeId === "glass"`);
    await waitFor(`document.querySelector('[data-theme-card="glass"]').getAttribute("aria-pressed") === "true"`);
    assert.equal(await evalJs(`window.__mock.status().settings.followRoleAppearance`), true);
    await evalJs(`document.querySelector('[data-theme-card="organic"]').click()`);
    await waitFor(`window.__mock.status().settings.appearance.themeId === "organic"`);
    assert.equal(await evalJs(`window.__mock.status().settings.followRoleAppearance`), false);
    assert.equal(await evalJs(`document.documentElement.dataset.theme`), "organic");
    assert.equal(await evalJs(`document.documentElement.dataset.themeRecipe`), "organic");

    await evalJs(`(() => {
      const input = document.getElementById("s-scale");
      input.value = "75";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    assert.ok((await callsOf("setScale")).some((item) => item.args[0] === 75));

    for (const [id, method, expected] of [
      ["s-show-pet", "setShowPet", false],
      ["s-auto-play", "setAutoPlay", false],
      ["s-tray", "setTray", false],
      ["s-autostart", "setAutostart", true],
    ]) {
      await evalJs(`document.getElementById(${JSON.stringify(id)}).click()`);
      await waitCall(method);
      assert.deepEqual((await callsOf(method)).slice(-1)[0].args, [expected]);
    }
    await waitFor(`document.getElementById("stage-meta").textContent.includes("桌面已隐藏")`);
  });

  await step("能力页：对话上下文来源、阻断原因、空态与下一步导航", async () => {
    await evalJs(`document.querySelector('[data-primary-nav="capabilities"]').click()`);
    await waitFor(`document.querySelector(".view-capabilities:not([hidden])")`);
    await waitFor(`document.getElementById("cap-chat-context")?.dataset.state === "partial"`);

    const initialContext = await evalJs(`(() => {
      const card = document.getElementById("cap-chat-context");
      const tabs = document.querySelector(".view-capabilities .capability-tabs");
      const position = card.compareDocumentPosition(tabs);
      return {
        sourceIds: [...card.querySelectorAll("[data-source-id]")].map((el) => el.dataset.sourceId),
        exclusionIds: [...card.querySelectorAll("[data-exclusion-id]")].map((el) => el.dataset.exclusionId),
        beforeTabs: Boolean(position & Node.DOCUMENT_POSITION_FOLLOWING) &&
          !Boolean(position & Node.DOCUMENT_POSITION_PRECEDING),
        badge: card.querySelector(".capability-context-status .badge")?.textContent,
        meta: document.getElementById("cap-context-meta").textContent,
        screenReason: document.querySelector('#cap-context-screen [data-context-reason="true"]')?.textContent,
        proactiveReason: document.querySelector('#cap-context-proactive-screen [data-context-reason="true"]')?.textContent,
        actionLabel: document.querySelector("#cap-context-action span")?.textContent,
        actionHidden: document.getElementById("cap-context-next").hidden,
        visible: card.offsetParent !== null,
      };
    })()`);
    assert.deepEqual(initialContext.sourceIds, [
      "profile",
      "history",
      "facts",
      "agent",
      "memory",
      "screen",
      "proactive-screen",
    ]);
    assert.deepEqual(initialContext.exclusionIds, [
      "files",
      "unauthorized-screen",
      "agent-raw",
      "other-role",
      "extensions",
    ]);
    assert.equal(initialContext.beforeTabs, true, "对话上下文卡片必须位于能力 Tab 上方");
    assert.equal(initialContext.visible, true);
    assert.equal(initialContext.badge, "部分不可用");
    assert.match(initialContext.meta, /小助手/);
    assert.match(initialContext.meta, /example-model/);
    assert.match(initialContext.meta, /DeepSeek Harness · 已连接 · 有活跃会话 · 1 个活跃会话/);
    assert.match(initialContext.screenReason, /对话看图能力尚未完成测试/);
    assert.match(initialContext.proactiveReason, /主动看图能力尚未完成测试/);
    assert.equal(initialContext.actionLabel, "完成看图测试");
    assert.equal(initialContext.actionHidden, false);

    for (const label of ["信息源", "能力清单", "授权", "MCP"]) {
      await evalJs(`(() => {
        const tab = [...document.querySelectorAll(".view-capabilities .capability-tabs .segmented-option")]
          .find((el) => el.textContent.trim() === ${JSON.stringify(label)});
        if (!tab) throw new Error("找不到能力 Tab：${label}");
        tab.click();
      })()`);
      await waitFor(`document.querySelector(".view-capabilities .capability-tabs .segmented-option[aria-pressed='true']")?.textContent.trim() === ${JSON.stringify(label)}`);
      assert.equal(
        await evalJs(`document.getElementById("cap-chat-context").offsetParent !== null`),
        true,
        `切到「${label}」后上下文卡片仍应可见`,
      );
    }

    const pushContext = async (overview) => {
      await evalJs(`window.__mock.pushStatus({
        capabilities: { chatContext: ${JSON.stringify(overview)} }
      })`);
    };

    await pushContext(contextScenarios.ready);
    await waitFor(`document.getElementById("cap-context-history")?.textContent.includes("6 条普通对话消息")`);
    const readyUi = await evalJs(`({
      state: document.getElementById("cap-chat-context").dataset.state,
      badge: document.querySelector("#cap-chat-context .capability-context-status .badge").textContent,
      sourceStates: [...document.querySelectorAll("#cap-context-sources [data-source-id]")]
        .map((el) => [el.dataset.sourceId, el.dataset.state]),
      actionHidden: document.getElementById("cap-context-next").hidden,
      agent: document.getElementById("cap-context-agent-meta").textContent,
      profileDetail: document.querySelector("#cap-context-profile .capability-context-source-detail").textContent,
      profileReason: document.querySelector("#cap-context-profile .capability-context-reason").textContent,
    })`);
    assert.equal(readyUi.state, "ready");
    assert.equal(readyUi.badge, "已就绪");
    assert.deepEqual(readyUi.sourceStates, [
      ["profile", "included"],
      ["history", "included"],
      ["facts", "included"],
      ["agent", "included"],
      ["memory", "ready"],
      ["screen", "ready"],
      ["proactive-screen", "ready"],
    ]);
    assert.equal(readyUi.actionHidden, true);
    assert.match(readyUi.agent, /Codex|DeepSeek Harness/);
    assert.match(readyUi.profileDetail, /性格类型 ENFP（含四轴倾向与行为说明）/);
    assert.match(readyUi.profileDetail, /背景设定「住在桌面右下角的鱼。」/);
    assert.match(readyUi.profileDetail, /说话方式「简短、放松。」/);
    assert.match(readyUi.profileReason, /只用于界面/);
    assert.doesNotMatch(readyUi.profileDetail, /角色 大肥鱼|性格 好奇联结|角色包/);

    await pushContext(contextScenarios.empty);
    await waitFor(`document.getElementById("cap-context-history")?.dataset.state === "empty"`);
    const emptyUi = await evalJs(`({
      state: document.getElementById("cap-chat-context").dataset.state,
      badge: document.querySelector("#cap-chat-context .capability-context-status .badge").textContent,
      history: document.getElementById("cap-context-history").textContent,
      memory: document.getElementById("cap-context-memory").textContent,
      actionHidden: document.getElementById("cap-context-next").hidden,
    })`);
    assert.equal(emptyUi.state, "ready", "仅有空来源时不应判为部分不可用");
    assert.equal(emptyUi.badge, "已就绪 · 部分为空");
    assert.match(emptyUi.history, /还没有可带入的历史/);
    assert.match(emptyUi.memory, /逐条设为“可用于对话”/);
    assert.equal(emptyUi.actionHidden, true, "收藏为空不应成为下一步阻断");

    await pushContext(contextScenarios.agentEmpty);
    await waitFor(`document.getElementById("cap-chat-context")?.dataset.agentState === "empty"`);
    const agentEmptyUi = await evalJs(`({
      state: document.getElementById("cap-chat-context").dataset.state,
      badge: document.querySelector("#cap-chat-context .capability-context-status .badge").textContent,
      meta: document.getElementById("cap-context-agent-meta").textContent,
      source: document.getElementById("cap-context-agent").textContent,
      actionHidden: document.getElementById("cap-context-next").hidden,
    })`);
    assert.equal(agentEmptyUi.state, "ready");
    assert.equal(agentEmptyUi.badge, "已就绪 · 部分为空");
    assert.match(agentEmptyUi.meta, /DeepSeek Harness · 已连接 · 暂无活跃会话/);
    assert.match(agentEmptyUi.source, /当前没有活跃会话/);
    assert.equal(agentEmptyUi.actionHidden, true);

    await pushContext(contextScenarios.agentUnlinked);
    await waitFor(`document.getElementById("cap-chat-context")?.dataset.agentState === "unlinked"`);
    const unlinkedUi = await evalJs(`({
      meta: document.getElementById("cap-context-agent-meta").textContent,
      source: document.getElementById("cap-context-agent").textContent,
      actionLabel: document.querySelector("#cap-context-action span").textContent,
      actionHidden: document.getElementById("cap-context-next").hidden,
    })`);
    assert.match(unlinkedUi.meta, /未接入 Agent · 未接入/);
    assert.match(unlinkedUi.source, /还没有接入 Agent；在「接入」页连接后/);
    assert.equal(unlinkedUi.actionLabel, "接入当前 Agent");
    assert.equal(unlinkedUi.actionHidden, false);
    await evalJs(`document.getElementById("cap-context-action").click()`);
    await waitFor(`document.querySelector(".view-plugins:not([hidden])")`);
    await evalJs(`document.querySelector('[data-primary-nav="capabilities"]').click()`);
    await waitFor(`document.querySelector(".view-capabilities:not([hidden])")`);

    await pushContext(contextScenarios.agentStopped);
    await waitFor(`document.getElementById("cap-chat-context")?.dataset.agentState === "stopped"`);
    const stoppedUi = await evalJs(`({
      meta: document.getElementById("cap-context-agent-meta").textContent,
      source: document.getElementById("cap-context-agent").textContent,
      actionLabel: document.querySelector("#cap-context-action span").textContent,
    })`);
    assert.match(stoppedUi.meta, /Codex · 已配置但组件未就绪/);
    assert.match(stoppedUi.source, /尚未安装或未启用/);
    assert.equal(stoppedUi.actionLabel, "接入当前 Agent");

    await pushContext(contextScenarios.actorNotReady);
    await waitFor(`document.getElementById("cap-chat-context")?.dataset.state === "unavailable"`);
    const actorUi = await evalJs(`({
      badge: document.querySelector("#cap-chat-context .capability-context-status .badge").textContent,
      profile: document.getElementById("cap-context-profile").textContent,
      screen: document.getElementById("cap-context-screen").textContent,
      actionLabel: document.querySelector("#cap-context-action span").textContent,
    })`);
    assert.equal(actorUi.badge, "不可用");
    assert.match(actorUi.profile, /性格绑定或角色宿主尚未就绪/);
    assert.match(actorUi.screen, /性格绑定或角色宿主尚未就绪/);
    assert.equal(actorUi.actionLabel, "选择数字人");
    await evalJs(`document.getElementById("cap-context-action").click()`);
    await waitFor(`document.querySelector(".view-library:not([hidden])")`);
    await waitFor(`document.querySelector('[data-role-tab="digital-humans"]').getAttribute("aria-pressed") === "true"`);
    await evalJs(`document.querySelector('[data-primary-nav="capabilities"]').click()`);
    await waitFor(`document.querySelector(".view-capabilities:not([hidden])")`);

    await pushContext(contextScenarios.visionFailed);
    await waitFor(`document.getElementById("cap-context-screen")?.textContent.includes("检查未通过")`);
    const visionFailedUi = await evalJs(`({
      screenState: document.getElementById("cap-context-screen").dataset.state,
      screen: document.getElementById("cap-context-screen").textContent,
      proactive: document.getElementById("cap-context-proactive-screen").textContent,
      actionLabel: document.querySelector("#cap-context-action span").textContent,
    })`);
    assert.equal(visionFailedUi.screenState, "blocked");
    assert.match(visionFailedUi.screen, /对话看图能力检查未通过/);
    assert.match(visionFailedUi.proactive, /主动看图能力检查未通过/);
    assert.equal(visionFailedUi.actionLabel, "完成看图测试");
    await evalJs(`document.getElementById("cap-context-action").click()`);
    await waitFor(`document.querySelector(".view-settings:not([hidden])")`);
    await waitFor(`document.getElementById("settings-tab-model").getAttribute("aria-selected") === "true"`);
    await evalJs(`document.querySelector('[data-primary-nav="capabilities"]').click()`);
    await waitFor(`document.querySelector(".view-capabilities:not([hidden])")`);

    await pushContext(contextScenarios.multipleAuth);
    await waitFor(`document.getElementById("cap-context-screen")?.textContent.includes("2 个匹配当前模型的目标")`);
    assert.equal(
      await evalJs(`document.querySelector("#cap-context-action span").textContent`),
      "处理屏幕授权",
    );
    await evalJs(`document.getElementById("cap-context-action").click()`);
    await waitFor(`document.querySelector('.capability-panel[data-capability-panel="authorization"]')?.hidden === false`);
    assert.equal(
      await evalJs(`[...document.querySelectorAll(".view-capabilities .capability-tabs .segmented-option")].find((el) => el.textContent.trim() === "授权").getAttribute("aria-pressed")`),
      "true",
    );

    await pushContext(contextScenarios.noAuth);
    await waitFor(`document.getElementById("cap-context-screen")?.textContent.includes("尚未为当前数字人授权观察目标")`);
    const noAuthUi = await evalJs(`({
      screen: document.getElementById("cap-context-screen").textContent,
      proactive: document.getElementById("cap-context-proactive-screen").textContent,
    })`);
    assert.match(noAuthUi.screen, /尚未为当前数字人授权观察目标/);
    assert.match(noAuthUi.proactive, /没有可用于主动观察的持续授权目标/);

    await pushContext(contextScenarios.modelMismatch);
    await waitFor(`document.getElementById("cap-context-screen")?.textContent.includes("旧模型或缺少模型绑定")`);
    assert.match(
      await evalJs(`document.getElementById("cap-context-proactive-screen").textContent`),
      /旧模型或缺少模型绑定/,
    );
    assert.equal(
      await evalJs(`document.querySelector("#cap-context-action span").textContent`),
      "处理屏幕授权",
    );

    await pushContext(contextScenarios.proactiveDisabled);
    await waitFor(`document.getElementById("cap-context-proactive-screen")?.textContent.includes("允许角色主动行动")`);
    const proactiveDisabledUi = await evalJs(`({
      state: document.getElementById("cap-context-proactive-screen").dataset.state,
      text: document.getElementById("cap-context-proactive-screen").textContent,
      actionHidden: document.getElementById("cap-context-next").hidden,
    })`);
    assert.equal(proactiveDisabledUi.state, "blocked");
    assert.match(proactiveDisabledUi.text, /在「能力 → 主动性」开启「允许角色主动行动」/);
    assert.equal(proactiveDisabledUi.actionHidden, true);

    await pushContext(contextScenarios.proactivePaused);
    await waitFor(`document.getElementById("cap-context-proactive-screen")?.textContent.includes("本次会话已暂停主动观察")`);
    assert.equal(
      await evalJs(`document.getElementById("cap-context-next").hidden`),
      true,
    );

    await pushContext(contextScenarios.proactiveMismatch);
    await waitFor(`document.getElementById("cap-context-proactive-screen")?.textContent.includes("现有观察授权属于旧模型或缺少模型绑定")`);
    assert.equal(
      await evalJs(`document.querySelector("#cap-context-action span").textContent`),
      "处理屏幕授权",
    );

    await evalJs(`window.__mock.pushStatus({
      capabilities: { chatContext: undefined }
    })`);
    await waitFor(`document.getElementById("cap-chat-context")?.dataset.state === "unavailable"`);
    const fallbackUi = await evalJs(`({
      fallbackHidden: document.getElementById("cap-context-fallback").hidden,
      sourcesHidden: document.getElementById("cap-context-sources").closest(".capability-context-section").hidden,
      excludedHidden: document.getElementById("cap-context-excluded").closest(".capability-context-section").hidden,
      nextHidden: document.getElementById("cap-context-next").hidden,
      sources: document.querySelectorAll("#cap-context-sources [data-source-id]").length,
      role: document.getElementById("cap-context-role").textContent,
    })`);
    assert.equal(fallbackUi.fallbackHidden, false);
    assert.equal(fallbackUi.sourcesHidden, true);
    assert.equal(fallbackUi.excludedHidden, true);
    assert.equal(fallbackUi.nextHidden, true);
    assert.equal(fallbackUi.sources, 0);
    assert.match(fallbackUi.role, /尚未同步/);
    assert.match(
      await evalJs(`document.getElementById("cap-context-fallback").textContent`),
      /不会根据旧字段猜测对话实际拿到了什么/,
    );

    await pushContext(initialStatus.capabilities.chatContext);
    await waitFor(`document.querySelectorAll("#cap-context-sources [data-source-id]").length === 7`);

    const proactiveReasons = [
      ["observe_empty", "没有取得可用的画面摘要"],
      ["model_mismatch", "现有授权绑定的是旧模型"],
      ["multiple_authorizations", "存在多个可用授权目标"],
      ["proactive_not_allowed", "当前授权未允许主动观察"],
      ["no_role", "没有当前数字人"],
      ["no_authorization", "没有可用的观察授权"],
    ];
    for (const [code, expected] of proactiveReasons) {
      await evalJs(`window.__mock.pushStatus({
        proactive: {
          ...${JSON.stringify(initialStatus.proactive)},
          last: { at: ${NOW}, ok: false, actionId: "window.observe", reason: ${JSON.stringify(code)} },
        },
      })`);
      await waitFor(`document.getElementById("cap-proactive-note").textContent.includes(${JSON.stringify(expected)})`);
      const text = await evalJs(`document.getElementById("cap-proactive-note").textContent`);
      assert.match(text, /没有行动/);
      assert.equal(text.includes(code), false, `主动提示不应回显英文 code：${code}`);
    }

    await evalJs(`document.querySelector('[data-primary-nav="panel"]').click()`);
    await waitFor(`document.querySelector(".view-panel:not([hidden])")`);
    for (const [code, expected] of proactiveReasons) {
      await evalJs(`window.__mock.pushStatus({
        proactive: {
          ...${JSON.stringify(initialStatus.proactive)},
          last: { at: ${NOW}, ok: false, actionId: "window.observe", reason: ${JSON.stringify(code)} },
        },
      })`);
      await waitFor(`document.querySelector('.readiness-item[data-readiness="proactive"] .readiness-item-note').textContent.includes(${JSON.stringify(expected)})`);
      const text = await evalJs(`document.querySelector('.readiness-item[data-readiness="proactive"] .readiness-item-note').textContent`);
      assert.match(text, /未行动/);
      assert.equal(text.includes(code), false, `准备度提示不应回显英文 code：${code}`);
    }
    await evalJs(`window.__mock.pushStatus({ proactive: ${JSON.stringify(initialStatus.proactive)} })`);
  });

  await step("能力授权：窗口列表、授予一次与撤销（从模型页迁入）", async () => {
    await evalJs(`document.querySelector('[data-primary-nav="capabilities"]').click()`);
    await waitFor(`document.querySelector(".view-capabilities:not([hidden])")`);
    await evalJs(`Array.from(document.querySelectorAll(".view-capabilities .segmented-option")).find((el) => el.textContent.includes("授权")).click()`);
    await waitFor(`document.getElementById("cap-window-refresh") !== null`);
    assert.match(
      await evalJs(`document.getElementById("cap-current-role").textContent`),
      /当前数字人.*小助手.*大肥鱼.*好奇联结.*身份 小助手/,
    );
    assert.match(
      await evalJs(`document.getElementById("cap-screen-permission").textContent`),
      /系统屏幕录制权限.*已允许/,
    );
    assert.equal(
      await evalJs(`document.getElementById("cap-open-screen-settings").hidden`),
      true,
    );

    await evalJs(`document.getElementById("cap-window-refresh").click()`);
    await waitCall("listWindows");
    await waitFor(`document.querySelectorAll("#cap-window-target option").length === 2`);
    assert.equal(await evalJs(`document.getElementById("cap-window-target").value`), "window:1");

    await evalJs(`document.getElementById("cap-window-grant").click()`);
    await waitCall("grantWindowAuthorization");
    assert.deepEqual((await callsOf("grantWindowAuthorization")).slice(-1)[0].args[0], "window:1");
    await waitFor(`document.getElementById("cap-authorization-list").textContent.includes("已配置")`);
    assert.match(await evalJs(`document.getElementById("cap-authorization-list").textContent`), /窗口 · 编辑器/);

    await evalJs(`document.querySelector("#cap-authorization-list .authorization-row button").click()`);
    await waitCall("revokeAuthorization");
    await waitFor(`document.getElementById("cap-authorization-list").textContent.includes("已撤销")`);
    assert.match(await evalJs(`document.getElementById("cap-authorization-feedback").textContent`), /已撤销/);

    // 整屏持续授权：切到整屏范围，授予后可反复观察。
    await evalJs(`Array.from(document.querySelectorAll(".view-capabilities .segmented-option")).find((el) => el.textContent.includes("整屏")).click()`);
    await waitFor(`document.getElementById("cap-window-target").value === "screen:primary"`);
    await evalJs(`document.getElementById("cap-window-grant").click()`);
    await waitFor(`window.__mock.calls().filter((c) => c.method === "grantWindowAuthorization").at(-1).args[1]?.scope === "screen"`);
    await waitFor(`document.getElementById("cap-authorization-list").textContent.includes("整屏")`);
    assert.match(await evalJs(`document.getElementById("cap-window-grant").textContent`), /开启整屏授权/);
    const authText = await evalJs(`document.getElementById("cap-authorization-list").textContent`);
    assert.match(authText, /整屏（主显示器）/);
    assert.equal(authText.includes("整屏（主显示器） · 整屏"), false);
  });

  await step("对话与能力：发一句、收到回复、查看信息源与能力清单", async () => {
    await evalJs(`document.querySelector('[data-primary-nav="chat"]').click()`);
    await waitFor(`document.querySelector(".view-chat:not([hidden])")`);
    await waitFor(`document.getElementById("chat-hint").textContent.includes("好奇联结")`);
    assert.match(
      await evalJs(`document.getElementById("chat-vision-state").textContent`),
      /对话看图能力尚未完成测试/,
    );
    const ordinaryChatBefore = (await callsOf("sendChat")).length;
    await evalJs(`(() => {
      const input = document.getElementById("chat-input");
      input.value = "在吗";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById("chat-send").click()`);
    await waitCall("sendChat");
    await waitFor(`document.getElementById("chat-log").textContent.includes("我在呢")`);
    assert.deepEqual((await callsOf("sendChat")).slice(-1)[0].args[0], {
      text: "在吗",
      includeScreen: false,
    });
    await evalJs(`document.getElementById("chat-clear").click()`);
    await waitFor(`document.getElementById("chat-clear-confirm").hidden === false`);
    assert.match(
      await evalJs(`document.getElementById("chat-clear-confirm-copy").textContent`),
      /当前 2 条消息/,
    );
    await evalJs(`document.getElementById("chat-clear-cancel").click()`);
    await waitFor(`document.getElementById("chat-clear-confirm").hidden === true`);
    assert.match(await evalJs(`document.getElementById("chat-log").textContent`), /我在呢/);
    await evalJs(`document.getElementById("chat-clear").click()`);
    await waitFor(`document.getElementById("chat-clear-confirm").hidden === false`);
    await evalJs(`document.getElementById("chat-clear-confirm-button").click()`);
    await waitCall("clearChat");
    await waitFor(`document.getElementById("chat-log").textContent.includes("还没开口")`);

    await evalJs(`(() => {
      const input = document.getElementById("chat-input");
      input.value = "正在组合输入";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", bubbles: true, cancelable: true, isComposing: true, keyCode: 229,
      }));
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await callsOf("sendChat")).length, 1, "输入法组合态按 Enter 不应发送消息");
    await evalJs(`(() => {
      const input = document.getElementById("chat-input");
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

    await evalJs(`window.__mock.pushStatus({ model: { capabilities: { vision: { status: "verified", checkedAt: Date.now() } } } })`);
    await waitFor(`document.getElementById("chat-vision-toggle").disabled === false`);
    await evalJs(`document.getElementById("chat-vision-toggle").click()`);
    await waitFor(`document.getElementById("chat-vision").dataset.on === "true"`);
    await evalJs(`(() => {
      const input = document.getElementById("chat-input");
      input.value = "看看这个页面";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById("chat-send").click()`);
    await waitFor(`window.__mock.calls().filter((c) => c.method === "sendChat").at(-1)?.args[0]?.includeScreen === true`);
    const screenRequest = (await callsOf("sendChat")).slice(-1)[0].args[0];
    assert.equal(screenRequest.text, "看看这个页面");
    assert.equal(screenRequest.includeScreen, true);
    assert.match(screenRequest.authorizationId, /^auth-mock-/);
    await waitFor(`document.getElementById("chat-feedback").textContent.includes("本轮已查看")`);
    assert.ok((await callsOf("sendChat")).length > ordinaryChatBefore);

    await evalJs(`window.__mock.pushStatus({
      model: { capabilities: { vision: { status: "unverified" } } }
    })`);
    await waitFor(`document.getElementById("chat-vision-toggle").disabled === true`);
    await waitFor(`document.getElementById("chat-vision-state").textContent.includes("对话看图能力尚未完成测试")`);
    const staleVisionUi = await evalJs(`({
      state: document.getElementById("chat-vision-state").textContent,
      action: document.querySelector("#chat-vision-action span")?.textContent,
      actionHidden: document.getElementById("chat-vision-action").hidden,
      toggleDisabled: document.getElementById("chat-vision-toggle").disabled,
      includeScreen: document.getElementById("chat-vision").dataset.on,
    })`);
    assert.match(staleVisionUi.state, /对话看图能力尚未完成测试/);
    assert.equal(staleVisionUi.action, "模型设置");
    assert.equal(staleVisionUi.actionHidden, false);
    assert.equal(staleVisionUi.toggleDisabled, true);
    assert.equal(staleVisionUi.includeScreen, "false");

    await evalJs(`document.querySelector('[data-primary-nav="capabilities"]').click()`);
    await waitFor(`document.querySelector(".view-capabilities:not([hidden])")`);
    const originalCapabilities = await evalJs(`window.__mock.status().capabilities`);
    const originalCapabilityModel = await evalJs(`window.__mock.status().model`);
    await evalJs(`window.__mock.pushStatus({
      model: { capabilities: { vision: { status: "verified", checkedAt: Date.now() } } },
      capabilities: { window: { available: 0, standing: 0, once: 0, consumed: 0 } }
    })`);
    await waitFor(`document.getElementById("cap-readiness-action").hidden === false`);
    assert.match(await evalJs(`document.getElementById("cap-readiness-next").textContent`), /授权观察目标/);
    await evalJs(`document.getElementById("cap-readiness-action").click()`);
    await waitFor(`document.querySelector('.capability-panel[data-capability-panel="authorization"]')?.hidden === false`);
    assert.equal(
      await evalJs(`Array.from(document.querySelectorAll(".view-capabilities .capability-tabs .segmented-option")).find((el) => el.textContent.trim() === "授权").getAttribute("aria-pressed")`),
      "true",
      "准备清单跳转到授权分区后，Tab 选中态应与内容面板一致",
    );
    await evalJs(`window.__mock.pushStatus({
      model: { capabilities: { vision: { status: "unverified" } } },
      capabilities: ${JSON.stringify(originalCapabilities)}
    })`);
    await evalJs(`Array.from(document.querySelectorAll(".view-capabilities .capability-tabs .segmented-option")).find((el) => el.textContent.trim() === "信息源").click()`);
    await waitFor(`document.getElementById("cap-facts").textContent.includes("现在是上午")`);
    assert.match(await evalJs(`document.getElementById("cap-actions").textContent`), /window\.observe/);
    await evalJs(`Array.from(document.querySelectorAll(".view-capabilities .capability-tabs .segmented-option")).find((el) => el.textContent.trim() === "能力清单").click()`);
    await waitFor(`document.querySelector('.capability-panel[data-capability-panel="capability"]')?.hidden === false`);
    await waitFor(`document.getElementById("cap-actions").textContent.includes("需完成看图测试")`);
    assert.match(await evalJs(`document.getElementById("cap-actions").textContent`), /需完成看图测试/);
    assert.match(await evalJs(`document.getElementById("cap-window-note").textContent`), /持续 1/);
    assert.equal(await evalJs(`document.getElementById("cap-components-details").open`), false);
    await evalJs(`document.querySelector("#cap-components-details summary").click()`);
    await waitFor(`document.getElementById("cap-components-details").open === true`);
    assert.match(await evalJs(`document.getElementById("cap-components").textContent`), /表现协调器/);
    assert.match(await evalJs(`document.body.textContent`), /本机窗口观察网关/);

    await evalJs(`document.getElementById("cap-observation-capture").click()`);
    await waitCall("captureWindowObservation");
    await waitFor(`document.getElementById("cap-observation-image").hidden === false`);
    assert.match(await evalJs(`document.getElementById("cap-observation-summary").textContent`), /编辑器/);

    await evalJs(`document.querySelector('[data-primary-nav="library"]').click()`);
    await waitFor(`document.querySelector(".view-library:not([hidden])")`);
    await evalJs(`document.querySelector('[data-role-tab="identity"]').click()`);
    await waitFor(`document.querySelector('.role-tab-button[data-role-tab="identity"]').getAttribute("aria-pressed") === "true"`);
    await evalJs(`(() => {
      const input = document.getElementById("identity-name");
      input.value = "小助手";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById("identity-save").click()`);
    await waitCall("updateIdentityProfile");
    await waitFor(`document.getElementById("identity-feedback").textContent.includes("已保存")`);

    await evalJs(`document.querySelector('[data-primary-nav="chat"]').click()`);
    await waitFor(`document.querySelector(".view-chat:not([hidden])")`);
    await waitFor(`document.getElementById("chat-context").textContent.includes("小助手")`);

    await evalJs(`document.querySelector('[data-primary-nav="settings"]').click()`);
    await waitFor(`document.querySelector(".view-settings:not([hidden])")`);
  });

  await step("投喂：文字进小记事本、链接进藏宝箱、查看详情与删除", async () => {
    await evalJs(`document.querySelector('[data-primary-nav="feed"]').click()`);
    await waitFor(`document.querySelector(".view-feed:not([hidden])")`);
    await waitFor(`document.getElementById("feed-role-title").textContent.includes("小助手")`);
    assert.match(await evalJs(`document.querySelector(".feed-counts").textContent`), /小记事本 1 · 藏宝箱 1/);
    await waitFor(`document.getElementById("feed-list").textContent.includes("周末的小计划")`);

    // 切到藏宝箱：按分类筛选、查看链接详情。
    await evalJs(`Array.from(document.querySelectorAll(".view-feed .segmented-option")).find((el) => el.textContent.includes("藏宝箱")).click()`);
    await waitFor(`document.getElementById("feed-list").textContent.includes("在线配色工具")`);
    assert.match(await evalJs(`document.getElementById("feed-categories").textContent`), /工具/);
    await evalJs(`Array.from(document.querySelectorAll(".feed-item .button")).find((el) => el.textContent.trim() === "查看").click()`);
    await waitCall("getFeedDetail");
    await waitFor(`document.querySelector(".feed-item-detail")?.textContent.includes("https://example.com/colors")`);

    // 切回小记事本：投喂一段文字与一个链接。
    await evalJs(`Array.from(document.querySelectorAll(".view-feed .segmented-option")).find((el) => el.textContent.includes("小记事本")).click()`);
    await evalJs(`(() => {
      const input = document.getElementById("feed-text");
      input.value = "明天记得给植物浇水";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById("feed-submit").click()`);
    await waitCall("addFeed");
    const firstSubmission = (await callsOf("addFeed")).slice(-1)[0].args;
    assert.equal(firstSubmission[0].kind, "text");
    assert.equal(firstSubmission[1], "role-dafiyu");
    await waitFor(`document.getElementById("feed-list").textContent.includes("明天记得给植物浇水")`);
    assert.match(await evalJs(`document.getElementById("feed-feedback").textContent`), /已收进小记事本/);

    await evalJs(`(() => {
      const input = document.getElementById("feed-text");
      input.value = "https://example.org/tool";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById("feed-submit").click()`);
    await waitFor(`window.__mock.calls().filter((c) => c.method === "addFeed").length >= 2`);
    assert.equal((await callsOf("addFeed")).slice(-1)[0].args[0].kind, "link");
    await waitFor(`document.getElementById("feed-feedback").textContent.includes("藏宝箱")`);

    // 粘贴剪贴板：文字填入输入框。
    await evalJs(`document.getElementById("feed-clipboard").click()`);
    await waitCall("readFeedClipboard");
    await waitFor(`document.getElementById("feed-text").value === "剪贴板里的一段话"`);

    // 删除需要二次确认，删完计数同步。
    await evalJs(`(() => {
      const item = [...document.querySelectorAll(".feed-item")].find((el) => el.textContent.includes("周末的小计划"));
      [...item.querySelectorAll("button")].find((el) => el.textContent.trim() === "删除").click();
    })()`);
    await waitFor(`Array.from(document.querySelectorAll(".feed-item .button")).some((el) => el.textContent.trim() === "确认删除")`);
    assert.equal(
      await evalJs(`(() => {
        const item = [...document.querySelectorAll(".feed-item")].find((el) => el.textContent.includes("周末的小计划"));
        return [...item.querySelectorAll("button")].some((el) => el.textContent.trim() === "取消删除");
      })()`),
      true,
      "删除确认应提供明确的取消入口",
    );
    await evalJs(`(() => {
      const item = [...document.querySelectorAll(".feed-item")].find((el) => el.textContent.includes("周末的小计划"));
      [...item.querySelectorAll("button")].find((el) => el.textContent.trim() === "确认删除").click();
    })()`);
    await waitCall("removeFeedItem");
    await waitFor(`!document.getElementById("feed-list").textContent.includes("周末的小计划")`);
    assert.match(await evalJs(`document.querySelector(".feed-counts").textContent`), /小记事本 1/);

    const feed = await evalJs(`window.__mock.status().feed`);
    await evalJs(`window.__mock.pushStatus({ feed: { ...${JSON.stringify(feed)}, roleId: undefined } })`);
    await waitFor(`document.getElementById("feed-submit").disabled === true`);
    assert.equal(await evalJs(`document.getElementById("feed-pick").disabled`), true);
    assert.equal(await evalJs(`document.getElementById("feed-clipboard").disabled`), true);
    assert.equal(await evalJs(`document.getElementById("feed-dropzone").getAttribute("aria-disabled")`), "true");
    const feedCalls = (await callsOf("addFeed")).length;
    await evalJs(`document.getElementById("feed-text").value = "不应发送"`);
    await evalJs(`document.getElementById("feed-submit").click()`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await callsOf("addFeed")).length, feedCalls, "没有可用角色时不应提交投喂");
    await evalJs(`window.__mock.pushStatus({ feed: ${JSON.stringify(feed)} })`);
    await waitFor(`document.getElementById("feed-submit").disabled === false`);

    const roles = await evalJs(`window.__mock.status().roleInstances`);
    const otherRole = { ...roles[0], roleId: "feed-other-role", identityName: "另一位数字人" };
    const otherRoles = [...roles.map((role) => ({ ...role, active: false })), { ...otherRole, active: true }];
    const otherFeed = { ...feed, roleId: otherRole.roleId, notebook: [], treasure: [] };
    await evalJs(`window.__mock.setBehavior({ holdFeedClipboard: true })`);
    await evalJs(`document.getElementById("feed-clipboard").click()`);
    await waitCall("readFeedClipboard", 2);
    await evalJs(`window.__mock.pushStatus({ roleInstances: ${JSON.stringify(otherRoles)} })`);
    await waitFor(`document.getElementById("feed-list").textContent.includes("同步收藏")`);
    assert.doesNotMatch(await evalJs(`document.getElementById("feed-list").textContent`), /浇水/);
    assert.equal(await evalJs(`document.getElementById("feed-text").value`), "");
    await evalJs(`window.__mock.pushStatus({ feed: ${JSON.stringify(otherFeed)} })`);
    await evalJs(`window.__mock.releaseFeedClipboard()`);
    await waitFor(`document.getElementById("feed-submit").disabled === false`);
    assert.equal((await callsOf("addFeed")).length, feedCalls, "切换后不得提交原角色正在读取的剪贴板图片");
    assert.equal(await evalJs(`document.getElementById("feed-text").value`), "");
    await evalJs(`window.__mock.setBehavior({ holdFeedClipboard: false, holdFeedRemove: true })`);
    await evalJs(`window.__mock.pushStatus({ roleInstances: ${JSON.stringify(roles)}, feed: ${JSON.stringify(feed)} })`);
    await waitFor(`document.getElementById("feed-list").textContent.includes("浇水")`);
    assert.equal(await evalJs(`document.getElementById("feed-text").value`), "不应发送");
    await evalJs(`(() => {
      const article = document.querySelector(".feed-item");
      [...article.querySelectorAll("button")].find((control) => control.textContent.trim() === "删除").click();
      [...document.querySelector(".feed-item").querySelectorAll("button")]
        .find((control) => control.textContent.trim() === "确认删除").click();
    })()`);
    await waitCall("removeFeedItem", 2);
    await evalJs(`window.__mock.pushStatus({ roleInstances: ${JSON.stringify(otherRoles)}, feed: ${JSON.stringify(otherFeed)} })`);
    await waitFor(`document.getElementById("feed-role-title").textContent.includes("另一位数字人")`);
    await evalJs(`window.__mock.releaseFeedRemove()`);
    assert.match(await evalJs(`document.getElementById("feed-role-title").textContent`), /另一位数字人/);
    assert.match(await evalJs(`document.querySelector(".feed-counts").textContent`), /小记事本 0 · 藏宝箱 0/);
    await evalJs(`window.__mock.setBehavior({ holdFeedRemove: false })`);
    await evalJs(`window.__mock.pushStatus({ roleInstances: ${JSON.stringify(roles)}, feed: ${JSON.stringify(feed)} })`);

    // 后续步骤从设置页继续。
    await evalJs(`document.querySelector('[data-primary-nav="settings"]').click()`);
    await waitFor(`document.querySelector(".view-settings:not([hidden])")`);
  });

  await step("记忆引用：按收藏授权、当轮开启、显示来源与撤回", async () => {
    await evalJs(`window.__mock.pushStatus({modelTarget: "mock-model"})`);
    await evalJs(`document.querySelector('[data-primary-nav="feed"]').click()`);
    await waitFor(`document.querySelector(".view-feed:not([hidden])")`);
    const openNote = `(() => {
      const item = [...document.querySelectorAll(".feed-item")].find(el => el.textContent.includes("明天记得给植物浇水"));
      if (!item) return false;
      if (!item.querySelector(".feed-item-detail")) [...item.querySelectorAll("button")].find(button => button.textContent.trim() === "查看").click();
      return true;
    })()`;
    await waitFor(openNote);
    await waitFor(`[...document.querySelectorAll(".feed-item-detail button")].some(button => button.textContent.includes("允许对话引用") && !button.disabled)`);
    await evalJs(`[...document.querySelectorAll(".feed-item-detail button")].find(button => button.textContent.includes("允许对话引用")).click()`);
    await waitCall("setFeedMemoryPurpose");
    await waitFor(`[...document.querySelectorAll(".feed-item-detail button")].some(button => button.textContent.includes("撤回对话引用"))`);
    await evalJs(`document.querySelector('[data-primary-nav="chat"]').click()`);
    await waitFor(`document.querySelector(".view-chat:not([hidden])") && !document.getElementById("chat-memory-toggle").hidden`);
    assert.equal(await evalJs(`document.getElementById("chat-memory-toggle").getAttribute("aria-pressed")`), "false");
    await evalJs(`document.getElementById("chat-memory-toggle").click()`);
    await evalJs(`(() => {
      const input = document.getElementById("chat-input");
      input.value = "明天植物要做什么？";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("chat-send").click();
    })()`);
    await waitFor(`document.getElementById("chat-log").textContent.includes("参考收藏 · 明天记得给植物浇水")`);
    assert.equal((await callsOf("sendChat")).at(-1).args[0].allowMemory, true);
    assert.equal((await callsOf("sendChat")).at(-1).args[0].memoryTarget, "mock-model");
    assert.equal(await evalJs(`document.getElementById("chat-memory-toggle").getAttribute("aria-pressed")`), "false");
    await evalJs(`document.querySelector('[data-primary-nav="feed"]').click()`);
    await waitFor(`document.querySelector(".view-feed:not([hidden])")`);
    await waitFor(openNote);
    await waitFor(`[...document.querySelectorAll(".feed-item-detail button")].some(button => button.textContent.includes("撤回对话引用") && !button.disabled)`);
    await evalJs(`[...document.querySelectorAll(".feed-item-detail button")].find(button => button.textContent.includes("撤回对话引用")).click()`);
    await waitCall("setFeedMemoryPurpose", 2);
    await waitFor(`[...document.querySelectorAll(".feed-item-detail button")].some(button => button.textContent.includes("允许对话引用"))`);
    await evalJs(`document.querySelector('[data-primary-nav="chat"]').click()`);
    await waitFor(`document.querySelector(".view-chat:not([hidden])") && document.getElementById("chat-memory-toggle").hidden && !document.getElementById("chat-log").textContent.includes("你打算给植物浇水")`);
    await evalJs(`document.querySelector('[data-primary-nav="settings"]').click()`);
    await waitFor(`document.querySelector(".view-settings:not([hidden])")`);
  });

  await step("多设备同步：独立勾选、异常弹出、连接测试、刷新与断开", async () => {
    await evalJs(`document.getElementById("settings-tab-sync").click()`);
    await waitFor(`document.getElementById("settings-panel-sync").hidden === false`);

    const initial = await evalJs(`({
      enabled: document.getElementById("s-sync-enabled").getAttribute("aria-checked"),
      settings: document.getElementById("s-sync-settings").getAttribute("aria-checked"),
      chars: document.getElementById("s-sync-characters").getAttribute("aria-checked"),
      refreshDisabled: document.getElementById("s-sync-now").disabled,
    })`);
    assert.equal(initial.enabled, "false");
    assert.equal(initial.settings, "true");
    assert.equal(initial.chars, "true");
    assert.equal(initial.refreshDisabled, true);

    const syncSavesBeforeInvalid = (await callsOf("setSyncConfig")).length;
    await evalJs(`(() => {
      const repo = document.getElementById("s-sync-repo-url");
      repo.value = "not-a-repo";
      repo.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("s-sync-settings").click();
    })()`);
    await waitFor(`document.getElementById("toast").textContent.includes("仓库地址应形如")`);
    assert.equal((await callsOf("setSyncConfig")).length, syncSavesBeforeInvalid);
    assert.equal(await evalJs(`document.activeElement?.id`), "s-sync-repo-url");
    assert.equal(
      await evalJs(`document.getElementById("s-sync-settings").getAttribute("aria-checked")`),
      "true",
    );
    await evalJs(`(() => {
      const repo = document.getElementById("s-sync-repo-url");
      repo.value = "";
      repo.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

    await evalJs(`document.getElementById("s-sync-test").click()`);
    await waitFor(`document.getElementById("toast").textContent.includes("请填写仓库地址")`);

    await evalJs(`(() => {
      const repo = document.getElementById("s-sync-repo-url");
      repo.value = "not-a-repo";
      repo.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("s-sync-token").value = "ghp_mock_token";
      document.getElementById("s-sync-test").click();
    })()`);
    await waitFor(`document.getElementById("toast").textContent.includes("仓库地址应形如")`);
    assert.equal((await callsOf("syncTest")).length, 0);

    await evalJs(`(() => {
      document.getElementById("s-sync-token").value = "";
      const set = (id, value) => {
        const input = document.getElementById(id);
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set("s-sync-repo-url", "https://github.com/tester/lingwu-sync");
      document.getElementById("s-sync-test").click();
    })()`);
    await waitFor(`document.getElementById("toast").textContent.includes("先填写 GitHub Token")`);
    assert.equal((await callsOf("syncTest")).length, 0);

    await evalJs(`(() => {
      const set = (id, value) => {
        const input = document.getElementById(id);
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set("s-sync-repo-url", "https://github.com/tester/lingwu-sync");
      set("s-sync-branch", "sync-test");
      set("s-sync-token", "ghp_mock_token");
    })()`);
    await evalJs(
      `document.getElementById("s-sync-enabled").click(), document.getElementById("s-sync-characters").click(),
       document.getElementById("s-sync-settings").click()`,
    );
    await waitFor(`(() => {
      const config = window.__mock.status().settings.sync;
      return Boolean(config && config.enabled && !config.syncSettings && !config.syncCharacters);
    })()`);
    await waitFor(`!document.querySelector(".sync-selection-hint").hidden`);

    const saved = (await callsOf("setSyncConfig")).map((item) => item.args[0]);
    assert.ok(saved.some((item) => item.enabled && item.syncSettings && !item.syncCharacters));
    assert.ok(saved.some((item) => item.enabled && !item.syncSettings && !item.syncCharacters));

    await evalJs(
      `document.getElementById("s-sync-settings").click(), document.getElementById("s-sync-characters").click()`,
    );
    await waitFor(`(() => {
      const config = window.__mock.status().settings.sync;
      return Boolean(config && config.syncSettings && config.syncCharacters);
    })()`);

    await evalJs(`window.__mock.setBehavior({ syncTestError: "仓库无权访问（模拟 403）" })`);
    await evalJs(`document.getElementById("s-sync-test").click()`);
    await waitCall("syncTest");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟 403")`);
    await waitFor(`document.getElementById("s-sync-status").textContent.includes("连接失败")`);

    await evalJs(`window.__mock.setBehavior({ syncTestError: undefined })`);
    await evalJs(`document.getElementById("s-sync-test").click()`);
    await waitCall("syncTest", 2);
    await waitFor(`document.getElementById("s-sync-status").textContent.includes("已连接 mock-user")`);
    assert.equal(await evalJs(`document.getElementById("s-sync-token").value`), "");
    assert.equal(await evalJs(`document.getElementById("s-sync-now").disabled`), false);

    await evalJs(`window.__mock.setBehavior({ syncNowError: "模拟同步冲突" })`);
    await evalJs(`document.getElementById("s-sync-now").click()`);
    await waitCall("syncNow");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟同步冲突")`);
    await evalJs(`window.__mock.setBehavior({ syncNowError: undefined })`);

    await evalJs(`document.getElementById("s-sync-now").click()`);
    await waitCall("syncNow", 2);
    await waitFor(`document.getElementById("toast").textContent.includes("已同步设置与角色库")`);
    await waitFor(`document.getElementById("s-sync-off").hidden === false`);

    await evalJs(`document.getElementById("s-sync-off").click()`);
    await waitFor(`document.getElementById("s-sync-off").textContent.includes("再点一次断开")`);
    assert.equal((await callsOf("syncDisconnect")).length, 0);
    await evalJs(`document.getElementById("s-sync-off").click()`);
    await waitCall("syncDisconnect");
    await waitFor(`document.getElementById("s-sync-status").textContent.includes("未连接 GitHub")`);
    await waitFor(`document.getElementById("s-sync-enabled").getAttribute("aria-checked") === "false"`);
  });

  await step("设置写盘失败：持久提示、草稿保留与重试恢复", async () => {
    await evalJs(`(() => {
      const set = (id, value) => {
        const input = document.getElementById(id);
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set("s-sync-repo-url", "https://github.com/tester/settings-draft");
      set("s-sync-branch", "draft-branch");
      set("s-sync-token", "ghp_draft_token");
    })()`);
    const saveError = "EACCES: permission denied, open '[home]/settings.json'";
    await evalJs(`window.__mock.pushStatus({ settingsSaveError: ${JSON.stringify(saveError)} })`);
    await waitFor(`!document.getElementById("s-save-error").hidden`);
    const alert = await evalJs(`({
      text: document.getElementById("s-save-error").textContent,
      detail: document.getElementById("s-save-error-detail").textContent,
    })`);
    assert.match(alert.text, /设置尚未写入磁盘/);
    assert.match(alert.detail, /permission denied/);
    assert.match(alert.detail, /仍保留在当前会话/);
    const errorLayout = await evalJs(`(() => {
      const rect = document.getElementById("s-save-error").getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > innerWidth + 1,
        left: rect.left,
        right: rect.right,
        height: rect.height,
      };
    })()`);
    assert.equal(errorLayout.overflowX, false);
    assert.ok(errorLayout.left >= 0 && errorLayout.right <= 1000 + 1);
    assert.ok(errorLayout.height >= 48);

    await evalJs(`document.getElementById("settings-tab-appearance").click()`);
    await waitFor(`document.getElementById("settings-panel-appearance").hidden === false`);
    await evalJs(`window.__mock.pushStatus({ settingsSaveError: ${JSON.stringify(saveError)} })`);
    await waitFor(`document.getElementById("s-save-error").hidden === false`);
    await evalJs(`document.getElementById("settings-tab-sync").click()`);
    await waitFor(`document.getElementById("settings-panel-sync").hidden === false`);
    const drafts = await evalJs(`({
      repo: document.getElementById("s-sync-repo-url").value,
      branch: document.getElementById("s-sync-branch").value,
      token: document.getElementById("s-sync-token").value,
    })`);
    assert.equal(drafts.repo, "https://github.com/tester/settings-draft");
    assert.equal(drafts.branch, "draft-branch");
    assert.equal(drafts.token, "ghp_draft_token");
    assert.equal(await evalJs(`document.getElementById("s-save-error").hidden`), false);

    await evalJs(`window.__mock.setBehavior({ settingsSaveRetryError: "EACCES: 磁盘仍然不可写" })`);
    await evalJs(`document.getElementById("s-save-retry").click()`);
    await waitCall("retrySaveSettings");
    await waitFor(`document.getElementById("s-save-error-detail").textContent.includes("磁盘仍然不可写")`);
    await waitFor(`document.getElementById("toast").textContent.includes("设置仍未保存")`);
    assert.equal(await evalJs(`document.getElementById("s-save-error").hidden`), false);
    assert.equal(await evalJs(`document.getElementById("s-save-retry").disabled`), false);
    assert.equal(
      await evalJs(`document.getElementById("s-save-retry").textContent.trim()`),
      "重试保存",
    );

    await evalJs(`window.__mock.setBehavior({ settingsSaveRetryError: undefined })`);
    await evalJs(`document.getElementById("s-save-retry").click()`);
    await waitCall("retrySaveSettings", 2);
    await waitFor(`document.getElementById("s-save-error").hidden === true`);
    await waitFor(`document.getElementById("toast").textContent.includes("设置已保存")`);
    assert.equal(
      await evalJs(`document.getElementById("s-sync-repo-url").value`),
      "https://github.com/tester/settings-draft",
    );
    assert.equal(await evalJs(`document.getElementById("s-sync-branch").value`), "draft-branch");
    assert.equal(await evalJs(`document.getElementById("s-sync-token").value`), "ghp_draft_token");
  });

  await step("设置更新：热更新、回到上一版与自动检查开关", async () => {
    await evalJs(`document.getElementById("settings-tab-update").click()`);
    await waitFor(`document.getElementById("settings-panel-update").hidden === false`);
    const before = await evalJs(`({
      label: document.getElementById("s-update-action-label").textContent,
      phase: document.getElementById("s-update-action").dataset.phase,
      dirTitle: document.getElementById("s-update-dir").title,
    })`);
    assert.equal(before.label, "立即更新");
    assert.equal(before.phase, "available");
    assert.match(before.dirTitle, /updates$/);

    await evalJs(`document.getElementById("s-update-action").click()`);
    await waitCall("applyUpdate");
    await waitFor(`document.getElementById("s-update-action-label").textContent === "已生效"`);
    await waitFor(`document.getElementById("s-rollback").hidden === false`);
    assert.equal((await callsOf("openUpdateFolder")).length, 0);
    assert.match(
      await evalJs(`document.getElementById("s-rollback").title`),
      /上一版 v0\.3\.6/,
    );

    await evalJs(`document.getElementById("s-rollback").click()`);
    await waitCall("rollbackUpdate");
    await waitFor(`window.__mock.status().update.current === "0.3.6"`);

    await evalJs(`document.getElementById("s-app-auto-update").click()`);
    await waitCall("setAppAutoUpdate");
    assert.deepEqual((await callsOf("setAppAutoUpdate")).slice(-1)[0].args, [false]);
  });

  await step("设置关于：版本展示、诊断目录与退出回执", async () => {
    await evalJs(`document.getElementById("settings-tab-about").click()`);
    await waitFor(`document.getElementById("settings-panel-about").hidden === false`);
    assert.match(await evalJs(`document.getElementById("version").textContent`), /v0\.3\.6/);
    await evalJs(`document.getElementById("s-diagnostics").click()`);
    await waitCall("openDiagnosticsFolder");

    await evalJs(`window.__mock.setBehavior({ diagnosticsExportCancelled: true })`);
    await evalJs(`document.getElementById("s-diagnostics-export").click()`);
    await waitCall("exportDiagnostics");
    await waitFor(`document.getElementById("s-diagnostics-feedback").textContent.includes("已取消导出诊断包")`);
    assert.equal(await evalJs(`document.getElementById("s-diagnostics-export").disabled`), false);

    await evalJs(
      `window.__mock.setBehavior({ diagnosticsExportCancelled: false, diagnosticsExportError: "模拟目标目录不可写" })`,
    );
    await evalJs(`document.getElementById("s-diagnostics-export").click()`);
    await waitCall("exportDiagnostics", 2);
    await waitFor(`document.getElementById("s-diagnostics-feedback").textContent.includes("模拟目标目录不可写")`);
    await waitFor(`document.getElementById("toast").textContent.includes("模拟目标目录不可写")`);
    await evalJs(`window.__mock.pushStatus({})`);
    await waitFor(`document.getElementById("s-diagnostics-feedback").textContent.includes("导出失败")`);

    await evalJs(
      `window.__mock.setBehavior({ diagnosticsExportError: undefined, diagnosticsExportCancelled: false })`,
    );
    await evalJs(`document.getElementById("s-diagnostics-export").click()`);
    await waitCall("exportDiagnostics", 3);
    await waitFor(
      `document.getElementById("s-diagnostics-feedback").textContent.includes("lingwu-diagnostics-mock.zip")`,
    );
    await waitFor(`document.getElementById("toast").textContent.includes("已导出 lingwu-diagnostics-mock.zip")`);
    const exported = await evalJs(`({
      text: document.getElementById("s-diagnostics-feedback").textContent,
      button: document.getElementById("s-diagnostics-export").textContent.trim(),
      disabled: document.getElementById("s-diagnostics-export").disabled,
    })`);
    assert.match(exported.text, /2 KB/);
    assert.equal(exported.button, "导出诊断包");
    assert.equal(exported.disabled, false);
    const aboutLayout = await evalJs(`(() => {
      const body = document.querySelector(".settings-body");
      const feedback = document.getElementById("s-diagnostics-feedback").getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > innerWidth + 1,
        bodyOverflowX: body.scrollWidth > body.clientWidth + 1,
        right: feedback.right,
      };
    })()`);
    assert.equal(aboutLayout.overflowX, false);
    assert.equal(aboutLayout.bodyOverflowX, false);
    assert.ok(aboutLayout.right <= 1000 + 1);

    await evalJs(`document.getElementById("s-quit").click()`);
    assert.equal((await callsOf("quit")).length, 1);
  });

  await step("角色库：筛选更新偏好、导出角色包与创作台", async () => {
    await evalJs(`document.querySelector('.primary-nav [data-go="panel"]').click()`);
    await waitFor(`document.querySelector(".view-panel:not([hidden])")`);
    await evalJs(`document.querySelector('.primary-nav [data-go="library"]').click()`);
    await waitFor(`document.querySelector(".view-library:not([hidden])")`);
    await waitFor(`document.querySelectorAll(".character-card").length === 2`);

    await evalJs(`document.getElementById("l-char-check").click()`);
    await waitCall("setUpdatePrefs");
    assert.equal((await callsOf("setUpdatePrefs")).slice(-1)[0].args[0].updateCheck, false);
    await clickText(".library-prefs-card", "仅提醒");
    assert.ok(
      (await callsOf("setUpdatePrefs")).some((item) => item.args[0].updateBehavior === "notify"),
    );

    await clickCardButton("云朵猫", "创造数字人");
    await waitCall("createRoleInstance");
    await waitCall("useRoleInstance");
    assert.deepEqual((await callsOf("createRoleInstance")).slice(-1)[0].args, ["custom-cat"]);
    await waitFor(
      `window.__mock.status().character?.id === "custom-cat" &&
       document.getElementById("stage-name").textContent === "云朵猫"`,
    );

    await clickText(".library-actions", "全部检查");
    await waitCall("checkCharacterUpdates");
    await waitFor(`document.getElementById("toast").textContent.includes("发现 1 个角色更新")`);

    await evalJs(`window.__mock.setBehavior({ exportError: "模拟磁盘空间不足" })`);
    await clickCardButton("大肥鱼", "导出");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟磁盘空间不足")`);
    await evalJs(`window.__mock.setBehavior({ exportError: undefined })`);

    await clickCardButton("大肥鱼", "导出");
    await waitCall("exportCharacter", 2);
    assert.deepEqual((await callsOf("exportCharacter")).slice(-1)[0].args, ["dafiyu"]);
    await waitFor(`document.getElementById("toast").textContent.includes("mock-export.petpkg")`);

    await clickText(".library-creator-card", "复制完整 Skill 规则");
    await waitCall("copyCharacterSkill");
    await waitFor(`document.getElementById("toast").textContent.includes("已复制完整规则")`);

    await clickText(".library-creator-card", "新建角色");
    await waitFor(`document.querySelector(".creator-form").hidden === false`);
    await evalJs(`(() => {
      const inputs = document.querySelectorAll(".creator-form input");
      inputs[0].value = "mock-builder";
      inputs[1].value = "Mock Builder";
      inputs[0].dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await clickText(".creator-form", "生成");
    await waitCall("createCharacterScaffold");
    const scaffold = (await callsOf("createCharacterScaffold")).slice(-1)[0].args[0];
    assert.equal(scaffold.id, "mock-builder");
    assert.equal(scaffold.kind, "pack");
    await waitFor(`document.querySelector(".creator-result").hidden === false`);
    await waitFor(`document.getElementById("toast").textContent.includes("已生成标准角色包")`);

    await clickText(".creator-form", "角色 Git 仓库");
    await evalJs(`(() => {
      const inputs = document.querySelectorAll(".creator-form input");
      inputs[0].value = "mock-repo-builder";
      inputs[5].value = "tester/mock-repo-builder";
      inputs[0].dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await clickText(".creator-form", "生成");
    await waitCall("createCharacterScaffold", 2);
    const repoScaffold = (await callsOf("createCharacterScaffold")).slice(-1)[0].args[0];
    assert.equal(repoScaffold.id, "mock-repo-builder");
    assert.equal(repoScaffold.kind, "repo");
    assert.equal(repoScaffold.repo, "tester/mock-repo-builder");
    await waitFor(`document.getElementById("toast").textContent.includes("已生成角色 Git 仓库")`);
    await clickText(".creator-form", "取消");
    await waitFor(`document.querySelector(".creator-form").hidden === true`);

    await evalJs(`window.__mock.setBehavior({ importError: "模拟角色包损坏" })`);
    await evalJs(`document.querySelector(".entry-import").click()`);
    await waitFor(`document.getElementById("toast").textContent.includes("模拟角色包损坏")`);
    await evalJs(`window.__mock.setBehavior({ importError: undefined })`);
    await evalJs(`document.querySelector(".entry-import").click()`);
    await waitCall("importPack");
    await waitFor(`document.getElementById("toast").textContent.includes("已导入角色包")`);
  });

  await step("角色独立更新通道：保存地址、检查、安装、手动导入与回退", async () => {
    await clickCardButton("大肥鱼", "更新");
    await waitFor(`document.getElementById("l-char-source-dafiyu")?.closest(".character-update-panel")?.hidden === false`);
    await evalJs(`(() => {
      const input = document.getElementById("l-char-source-dafiyu");
      input.value = "https://example.invalid/custom-dafiyu.json";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await clickCardButton("大肥鱼", "保存地址");
    await waitCall("setCharacterUpdateSource");
    assert.deepEqual((await callsOf("setCharacterUpdateSource")).slice(-1)[0].args, [
      "dafiyu",
      "https://example.invalid/custom-dafiyu.json",
    ]);
    await waitFor(`document.getElementById("toast").textContent.includes("已保存这个角色的更新地址")`);

    await evalJs(`window.__mock.setBehavior({ characterUpdateError: "模拟清单 404" })`);
    await clickCardButton("大肥鱼", "检查更新");
    await waitCall("checkCharacterUpdate");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟清单 404")`);
    await evalJs(`window.__mock.setBehavior({ characterUpdateError: undefined })`);

    await clickCardButton("大肥鱼", "检查更新");
    await waitCall("checkCharacterUpdate", 2);
    await waitFor(`document.getElementById("toast").textContent.includes("发现 大肥鱼")`);

    await evalJs(`window.__mock.setBehavior({ characterApplyError: "模拟更新包校验失败" })`);
    await clickCardButton("大肥鱼", "安装");
    await waitCall("applyCharacterUpdate");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟更新包校验失败")`);
    await evalJs(`window.__mock.setBehavior({ characterApplyError: undefined })`);

    await clickCardButton("大肥鱼", "安装");
    await waitCall("applyCharacterUpdate", 2);
    await waitFor(`document.getElementById("toast").textContent.includes("角色更新已安装")`);

    await evalJs(`window.__mock.setBehavior({ characterImportError: "模拟导入包损坏" })`);
    await clickCardButton("大肥鱼", "手动导入");
    await waitCall("importCharacterUpdate");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟导入包损坏")`);
    await evalJs(`window.__mock.setBehavior({ characterImportError: undefined })`);

    await clickCardButton("大肥鱼", "手动导入");
    await waitCall("importCharacterUpdate", 2);
    await waitFor(`document.getElementById("toast").textContent.includes("已手动导入角色更新")`);

    await clickCardButton("云朵猫", "更新");
    await waitFor(`document.getElementById("l-char-source-custom-cat")?.closest(".character-update-panel")?.hidden === false`);
    await clickCardButton("云朵猫", "复制规则");
    await waitFor(
      `window.__mock.calls().some((item) => item.method === "copyCharacterSkill" && item.args[0] === "custom-cat")`,
    );
    await clickCardButton("云朵猫", "生成 Git 仓库");
    await waitFor(
      `window.__mock.calls().some((item) => item.method === "createCharacterRepoFrom" && item.args[0] === "custom-cat")`,
    );
    await waitFor(`document.getElementById("toast").textContent.includes("已生成角色 Git 仓库")`);
    await evalJs(`window.__mock.setBehavior({ characterRollbackError: "模拟没有可回退版本" })`);
    await clickCardButton("云朵猫", "回退上一版");
    await waitCall("rollbackCharacter");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟没有可回退版本")`);
    await evalJs(`window.__mock.setBehavior({ characterRollbackError: undefined })`);

    await clickCardButton("云朵猫", "回退上一版");
    await waitCall("rollbackCharacter", 2);
    assert.deepEqual((await callsOf("rollbackCharacter")).slice(-1)[0].args, ["custom-cat"]);
    await waitFor(`document.getElementById("toast").textContent.includes("已回到上一版角色")`);
  });

  await step("角色实例：在角色页新建、切换与删除", async () => {
    await evalJs(`document.querySelector('[data-primary-nav="library"]').click()`);
    await waitFor(`document.querySelector(".view-library:not([hidden])")`);
    await evalJs(`document.querySelector('[data-role-tab="personas"]').click()`);
    await waitFor(`document.getElementById("l-persona-approach") !== null`);
    const personaCopy = await evalJs(`document.querySelector(".persona-editor").textContent`);
    assert.doesNotMatch(personaCopy, /0 — 100|四轴比例/);
    assert.match(personaCopy, /越靠近一侧，倾向越明显/);
    assert.match(
      await evalJs(`document.getElementById("l-persona-approach").getAttribute("aria-valuetext")`),
      /偏|均衡/,
    );
    await evalJs(`document.querySelector('[data-role-tab="digital-humans"]').click()`);
    await waitFor(`document.querySelectorAll(".digital-human-card").length === 2`);
    await evalJs(`document.getElementById("digital-create").click()`);
    await waitCall("createRoleInstance");
    await waitFor(`document.querySelectorAll(".digital-human-card").length === 3`);
    await evalJs(`document.querySelector('.digital-human-card:not(.active) .digital-actions .button').click()`);
    await waitCall("useRoleInstance");
    await waitFor(`document.querySelectorAll(".digital-human-card.active").length === 1`);
    await evalJs(`[...document.querySelectorAll(".digital-human-card:not(.active) .digital-actions button")].at(-1).click()`);
    await waitFor(
      `[...document.querySelectorAll(".digital-human-card:not(.active) .digital-actions button")].at(-1)?.textContent.includes("再点一次确认删除")`,
    );
    await evalJs(`[...document.querySelectorAll(".digital-human-card:not(.active) .digital-actions button")].at(-1).click()`);
    await waitCall("deleteRoleInstance");
    await waitFor(`document.querySelectorAll(".digital-human-card").length === 2`);
  });

  await step("对话切换：有历史时先确认，取消保留，确认后才清空", async () => {
    await evalJs(`document.querySelector('[data-primary-nav="chat"]').click()`);
    await waitFor(`document.querySelector(".view-chat:not([hidden])")`);
    await evalJs(`(() => {
      const input = document.getElementById("chat-input");
      input.value = "切换前的话";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById("chat-send").click()`);
    await waitCall("sendChat", 2);
    await waitFor(`document.getElementById("chat-log").textContent.includes("切换前的话")`);

    const beforeSwitch = (await callsOf("useRoleInstance")).length;
    await evalJs(`(() => {
      const select = document.getElementById("chat-role-select");
      const other = [...select.options].find((option) => option.value && option.value !== select.value);
      select.value = other.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitFor(`document.getElementById("chat-role-confirm").hidden === false`);
    assert.match(
      await evalJs(`document.getElementById("chat-role-confirm-copy").textContent`),
      /当前 2 条消息将被清空/,
    );
    assert.equal((await callsOf("useRoleInstance")).length, beforeSwitch);

    await evalJs(`document.getElementById("chat-role-cancel").click()`);
    await waitFor(`document.getElementById("chat-role-confirm").hidden === true`);
    assert.match(await evalJs(`document.getElementById("chat-log").textContent`), /切换前的话/);

    await evalJs(`(() => {
      const select = document.getElementById("chat-role-select");
      const other = [...select.options].find((option) => option.value && option.value !== select.value);
      select.value = other.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitFor(`document.getElementById("chat-role-confirm").hidden === false`);
    await evalJs(`document.getElementById("chat-role-confirm-switch").click()`);
    await waitCall("useRoleInstance", beforeSwitch + 1);
    await waitFor(`!document.getElementById("chat-log").textContent.includes("切换前的话")`);
    await evalJs(`(() => {
      const select = document.getElementById("chat-role-select");
      select.value = "role-dafiyu";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitCall("useRoleInstance", beforeSwitch + 2);
    await waitFor(`window.__mock.status().roleInstances.find((item) => item.roleId === "role-dafiyu")?.active === true`);
  });

  await step("多身份与三要素：新建身份、切换绑定、生命周期观察器与 MCP 配置", async () => {
    await evalJs(`document.querySelector('[data-primary-nav="library"]').click()`);
    await waitFor(`document.querySelector(".view-library:not([hidden])")`);
    await evalJs(`document.querySelector('[data-role-tab="personas"]').click()`);
    await waitFor(`document.getElementById("l-persona-approach") !== null`);
    const originalPersonaName = await evalJs(`document.querySelector(".persona-name-input").value`);
    await evalJs(`(() => {
      const input = document.querySelector(".persona-name-input");
      input.value = "改名失败草稿";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`window.__mock.setBehavior({ renamePersonaError: "模拟改名失败" })`);
    await evalJs(`document.querySelectorAll(".persona-item")[1].click()`);
    await waitFor(`document.querySelector(".persona-save-state").textContent.includes("保存失败")`);
    assert.equal(await evalJs(`document.querySelector(".persona-item.selected")?.dataset.personaId`), "persona-1");
    assert.equal(await evalJs(`document.querySelector(".persona-name-input").value`), "改名失败草稿");
    await evalJs(`window.__mock.setBehavior({ renamePersonaError: undefined })`);
    await evalJs(`(() => {
      const input = document.querySelector(".persona-name-input");
      input.value = ${JSON.stringify(originalPersonaName)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.querySelectorAll(".persona-item")[1].click()`);
    await waitFor(`document.querySelector(".persona-item.selected")?.dataset.personaId === "persona-2"`);
    await evalJs(`document.querySelectorAll(".persona-item")[0].click()`);
    await waitFor(`document.querySelector(".persona-item.selected")?.dataset.personaId === "persona-1"`);

    await evalJs(`window.debug.navigate("identity")`);
    await waitFor(`document.querySelector(".view-library:not([hidden])")`);
    await waitFor(`document.querySelector('[data-role-tab="identity"]').getAttribute("aria-pressed") === "true"`);
    assert.match(await evalJs(`document.querySelector(".view-library .page-note")?.textContent ?? ""`), /2 份身份/);
    await waitFor(`document.querySelectorAll("#identity-profile-list .identity-profile-item").length === 2`);
    const originalIdentityName = await evalJs(`document.getElementById("identity-name").value`);
    await evalJs(`(() => {
      const input = document.getElementById("identity-name");
      input.value = "未保存草稿";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(`document.getElementById("identity-feedback").textContent.includes("未保存")`);
    await evalJs(`window.__mock.setBehavior({ identityUpdateError: "模拟身份保存失败" })`);
    await evalJs(`document.querySelectorAll("#identity-profile-list .identity-profile-item")[1].click()`);
    await waitFor(`document.getElementById("identity-feedback").textContent.includes("模拟身份保存失败")`);
    assert.equal(await evalJs(`document.getElementById("identity-name").value`), "未保存草稿");
    assert.equal(
      await evalJs(`document.querySelector("#identity-profile-list .identity-profile-item.selected")?.dataset.identityId`),
      "identity-1",
    );
    await evalJs(`(() => {
      const input = document.getElementById("identity-name");
      input.value = ${JSON.stringify(originalIdentityName)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`window.__mock.setBehavior({ identityUpdateError: undefined })`);
    await evalJs(`document.querySelectorAll("#identity-profile-list .identity-profile-item")[1].click()`);
    await waitFor(`document.querySelector("#identity-profile-list .identity-profile-item.selected")?.dataset.identityId === "identity-2"`);
    await evalJs(`document.querySelectorAll("#identity-profile-list .identity-profile-item")[0].click()`);
    await waitFor(`document.querySelector("#identity-profile-list .identity-profile-item.selected")?.dataset.identityId === "identity-1"`);
    await evalJs(`document.getElementById("identity-create-header").click()`);
    await waitCall("createIdentity");
    await waitFor(`document.querySelectorAll("#identity-profile-list .identity-profile-item").length === 3`);
    await evalJs(`(() => {
      const input = document.getElementById("identity-name");
      input.value = "预览新身份";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById("identity-save").click()`);
    await waitCall("updateIdentityProfile");
    await waitFor(`document.getElementById("identity-feedback").textContent.includes("已保存")`);
    await evalJs(`document.getElementById("identity-bind").click()`);
    await waitCall("bindRoleIdentity");
    await waitFor(`document.getElementById("identity-profile-list").textContent.includes("预览新身份")`);
    const updateCount = (await callsOf("updateIdentityProfile")).length;
    await evalJs(`(() => {
      const input = document.getElementById("identity-title");
      input.value = "关闭前自动保存";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById("win-close").click()`);
    await waitCall("updateIdentityProfile", updateCount + 1);
    await waitCall("closePanel");
    const closingCalls = await calls();
    assert.ok(
      closingCalls.findLastIndex((item) => item.method === "updateIdentityProfile") <
        closingCalls.findLastIndex((item) => item.method === "closePanel"),
      "关闭面板前应先保存草稿再关闭",
    );

    await evalJs(`document.querySelector('[data-role-tab="digital-humans"]').click()`);
    await waitFor(
      `document.querySelectorAll(".digital-human-card.active .digital-bindings .digital-binding-select").length === 3`,
    );
    await evalJs(`(() => {
      const selects = document.querySelectorAll(".digital-human-card.active .digital-binding-select");
      selects[2].value = "identity-2";
      selects[2].dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitCall("bindRoleIdentity", 2);
    await waitFor(`document.querySelector(".digital-human-card.active .digital-composition").textContent.includes("稳稳")`);
    assert.match(
      await evalJs(`document.querySelector(".digital-human-card.active .digital-composition").textContent`),
      /定调/,
    );

    await evalJs(`document.querySelector('[data-primary-nav="panel"]').click()`);
    await waitFor(`document.querySelector(".view-panel:not([hidden])")`);
    await evalJs(`if (!document.querySelector(".lifecycle-details").open) document.querySelector(".lifecycle-details-summary").click()`);
    await evalJs(`document.querySelector('.flow-node[data-stage="observe"][aria-pressed="false"]')?.click()`);
    await waitFor(`document.getElementById("p-lifecycle-observer").hidden === false`);
    await evalJs(`[...document.querySelectorAll(".observer-segment")].find((item) => item.textContent === "摘要").click()`);
    await waitFor(`window.__mock.calls().some((item) => item.method === "setLifecycleObserver" && item.args[1]?.detail === "summary")`);
    await evalJs(`document.getElementById("lifecycle-observer-enabled").click()`);
    await waitFor(`window.__mock.calls().some((item) => item.method === "setLifecycleObserver" && item.args[1]?.enabled === false)`);
    await waitFor(`document.querySelector('.flow-node[data-stage="observe"] .flow-node-observer').textContent === "已关闭"`);

    await evalJs(`document.querySelector('[data-primary-nav="capabilities"]').click()`);
    await waitFor(`document.querySelector(".view-capabilities:not([hidden])")`);
    await waitFor(`document.querySelectorAll("#cap-sources .source-card").length >= 2`);
    assert.match(await evalJs(`document.getElementById("cap-sources").textContent`), /系统时间/);
    await evalJs(`[...document.querySelectorAll(".capability-tabs .segmented-option")].find((item) => item.textContent.includes("MCP")).click()`);
    await waitFor(`document.querySelector('[data-capability-panel="mcp"]').hidden === false`);
    await evalJs(`(() => {
      document.getElementById("cap-mcp-name").value = "文档索引";
      document.getElementById("cap-mcp-endpoint").value = "https://example.com/mcp";
    })()`);
    await evalJs(`document.getElementById("cap-mcp-add").click()`);
    await waitCall("addMcpServer");
    await waitFor(`document.getElementById("cap-mcp-list").textContent.includes("文档索引")`);
    await waitFor(`document.getElementById("cap-mcp-list").textContent.includes("未连接")`);
    await evalJs(`[...document.querySelectorAll("#cap-mcp-list .mcp-server-row button")].find((item) => item.textContent.includes("编辑")).click()`);
    await evalJs(`(() => {
      document.getElementById("cap-mcp-name").value = "文档索引（已编辑）";
      document.getElementById("cap-mcp-endpoint").value = "https://example.com/mcp-v2";
      document.getElementById("cap-mcp-add").click();
    })()`);
    await waitCall("updateMcpServer");
    await waitFor(`document.getElementById("cap-mcp-list").textContent.includes("文档索引（已编辑）")`);
    assert.deepEqual((await callsOf("updateMcpServer")).slice(-1)[0].args[1], {
      name: "文档索引（已编辑）",
      transport: "http",
      endpoint: "https://example.com/mcp-v2",
    });
    await evalJs(`[...document.querySelectorAll("#cap-mcp-list .mcp-server-row button")].find((item) => item.textContent.includes("连通测试")).click()`);
    await waitCall("verifyMcpServer");
    await waitFor(`document.querySelector("#cap-mcp-list .mcp-verify-result")?.dataset.mcpResult === "ok"`);
    assert.match(await evalJs(`document.getElementById("cap-mcp-list").textContent`), /握手通过/);
    assert.match(await evalJs(`document.getElementById("cap-mcp-list").textContent`), /2 个工具/);

    await evalJs(`[...document.querySelectorAll("#cap-mcp-list .mcp-server-row button")].find((item) => item.textContent.includes("编辑")).click()`);
    await evalJs(`(() => {
      document.getElementById("cap-mcp-endpoint").value = "https://fail.example.com/mcp";
      document.getElementById("cap-mcp-add").click();
    })()`);
    await waitCall("updateMcpServer", 2);
    await waitFor(`document.querySelector("#cap-mcp-list .mcp-verify-result") === null`);
    await evalJs(`[...document.querySelectorAll("#cap-mcp-list .mcp-server-row button")].find((item) => item.textContent.includes("连通测试")).click()`);
    await waitCall("verifyMcpServer", 2);
    await waitFor(`document.querySelector("#cap-mcp-list .mcp-verify-result")?.dataset.mcpResult === "error"`);
    assert.match(await evalJs(`document.getElementById("cap-mcp-list").textContent`), /测试失败/);
    assert.match(await evalJs(`document.getElementById("cap-mcp-list").textContent`), /无法连接 MCP 服务/);

    await evalJs(`[...document.querySelectorAll("#cap-mcp-list .mcp-server-row button")].find((item) => item.textContent.includes("停用")).click()`);
    await waitCall("updateMcpServer", 3);
    await waitFor(`document.querySelector("#cap-mcp-list .mcp-server-row")?.dataset.state === "disabled"`);
    await evalJs(`[...document.querySelectorAll("#cap-mcp-list .mcp-server-row button")].find((item) => item.textContent.includes("移除")).click()`);
    await waitFor(`document.getElementById("cap-mcp-feedback").textContent.includes("再点一次确认移除")`);
    assert.match(await evalJs(`document.getElementById("cap-mcp-list").textContent`), /文档索引（已编辑）/);
    await evalJs(`[...document.querySelectorAll("#cap-mcp-list .mcp-server-row button")].find((item) => item.textContent.includes("再点一次移除")).click()`);
    await waitCall("removeMcpServer");
    await waitFor(`document.getElementById("cap-mcp-list").textContent.includes("还没有自定义 MCP 配置")`);
  });

  await step("状态树：当前状态、拥有状态、展开回落链与试播", async () => {
    await evalJs(`[...document.querySelectorAll(".character-card")].find((card) =>
      card.textContent.includes("大肥鱼")).querySelector(".character-main").click()`);
    await waitCall("openCharacterTree");
    await waitFor(`document.querySelector(".view-tree:not([hidden])")`);
    await waitFor(`document.querySelector(".tree-root")`);
    assert.equal(
      await evalJs(`document.querySelector(".primary-nav-item[aria-current='page']")?.dataset.primaryNav`),
      "library",
      "进入状态树后主导航应继续高亮角色库",
    );
    assert.equal(
      await evalJs(`document.querySelector(".view-tree .page-back")?.textContent`),
      "角色",
      "深层页应保留上下文返回",
    );

    const tree = await evalJs(`({
      root: document.querySelector(".tree-root").textContent,
      current: document.querySelectorAll(".tree-branch.current").length,
      now: document.querySelector(".tree-now")?.textContent,
      leaves: document.querySelectorAll(".tree-leaf").length,
    })`);
    assert.match(tree.root, /拥有 \d+\/8 个状态/);
    assert.ok(tree.current >= 1);
    assert.equal(tree.now, "现在");
    assert.ok(tree.leaves >= 4);

    await evalJs(`document.querySelector(".tree-branch.current .tree-branch-row").click()`);
    await waitFor(`document.querySelector(".tree-branch-detail")`);
    const detail = await evalJs(`document.querySelector(".tree-branch-detail").textContent`);
    assert.match(detail, /work/);
    assert.match(detail, /回落|命中/);
    await evalJs(`document.querySelector(".tree-action").click()`);
    await waitCall("playAction");
    assert.equal((await callsOf("playAction")).slice(-1)[0].args[0], "dafiyu-work-1");
  });

  await step("场景动作：从概览进入并试播（不再占主导航）", async () => {
    assert.equal(
      await evalJs(`document.querySelectorAll('.primary-nav [data-go="scenes"]').length`),
      0,
    );
    await evalJs(`document.querySelector('.primary-nav [data-go="panel"]').click()`);
    await waitFor(`document.querySelector(".view-panel:not([hidden])")`);
    await evalJs(`document.getElementById("p-next-action").click()`);
    await waitFor(`document.querySelector(".view-scenes:not([hidden])")`);
    const scenes = await evalJs(`({
      required: document.querySelectorAll(".scene-card:not(.custom)").length,
      custom: document.querySelectorAll(".scene-card.custom").length,
      actions: document.querySelectorAll(".scene-action").length,
      text: document.getElementById("sc-list").textContent,
    })`);
    assert.equal(scenes.required, 4);
    assert.equal(scenes.custom, 1);
    assert.ok(scenes.actions >= 5);
    assert.match(scenes.text, /打招呼/);
    await evalJs(`document.querySelector(".scene-action").click()`);
    await waitCall("playAction", 2);
    assert.equal((await callsOf("playAction")).slice(-1)[0].args[0], "dafiyu-idle-1");
    await evalJs(`document.querySelector(".view-scenes .page-back").click()`);
    await waitFor(`document.querySelector(".view-panel:not([hidden])")`);

    await evalJs(`document.querySelector('.primary-nav [data-go="library"]').click()`);
    await waitFor(`document.querySelector(".view-library:not([hidden])")`);
    await clickText(".library-foot", "场景动作");
    await waitFor(`document.querySelector(".view-scenes:not([hidden])")`);
    await evalJs(`document.querySelector(".view-scenes .page-back").click()`);
    await waitFor(`document.querySelector(".view-library:not([hidden])")`);
  });

  await step("Agent 帮我选：目录事实、约束缺项、手动复制与角色隔离", async () => {
    const original = await evalJs(`window.__mock.status()`);
    const originalAgents = original.agents;
    assert.equal(originalAgents.enabled, true);
    assert.equal(originalAgents.linkedAdapterId, "deepseek-harness");
    const actionCountsBefore = {
      setAgentLink: (await callsOf("setAgentLink")).length,
      setAgentsEnabled: (await callsOf("setAgentsEnabled")).length,
      runAgentPluginAction: (await callsOf("runAgentPluginAction")).length,
      copyAgentTaskDraft: (await callsOf("copyAgentTaskDraft")).length,
    };
    const setValue = (id, value) =>
      evalJs(`(() => {
        const control = document.getElementById(${JSON.stringify(id)});
        if (!control) throw new Error("找不到控件 " + ${JSON.stringify(id)});
        control.value = ${JSON.stringify(value)};
        control.dispatchEvent(new Event("input", { bubbles: true }));
        control.dispatchEvent(new Event("change", { bubbles: true }));
        return control.value;
      })()`);
    const submitAndWait = async (count) => {
      await evalJs(`document.getElementById("agent-recommend-submit").click()`);
      await waitCall("recommendAgents", count);
      await waitFor(`(() => {
        const feedback = document.getElementById("agent-recommend-feedback")?.textContent ?? "";
        return !feedback.includes("正在按目录声明") && (
          document.querySelectorAll(".agent-recommend-card").length > 0 ||
          document.getElementById("agent-recommend-missing") !== null
        );
      })()`);
    };

    await evalJs(`document.querySelector('.primary-nav [data-go="plugins"]').click()`);
    await waitFor(`document.querySelector(".view-plugins:not([hidden])")`);
    assert.equal(
      await evalJs(
        `document.querySelector('.agent-page-tabs .segmented-option[aria-pressed="true"]')?.textContent.trim()`,
      ),
      "接入",
      "Agent 页默认仍停留在接入分区",
    );
    await evalJs(`(() => {
      const target = [...document.querySelectorAll(".agent-page-tabs .segmented-option")].find(
        (item) => item.textContent.trim() === "帮我选",
      );
      if (!target) throw new Error("找不到帮我选标签");
      target.click();
    })()`);
    await waitFor(
      `document.querySelector('[data-agent-pane="recommend"]:not([hidden])')?.dataset.loaded === "true"`,
    );
    assert.equal(
      await evalJs(
        `document.querySelector('.agent-page-tabs .segmented-option[aria-pressed="true"]')?.textContent.trim()`,
      ),
      "帮我选",
    );

    const catalog = await evalJs(`({
      cards: [...document.querySelectorAll(".agent-catalog-card")].map((card) => ({
        id: card.dataset.catalogId,
        text: card.textContent,
      })),
      status: document.getElementById("agent-catalog-status")?.textContent ?? "",
      overflow: document.querySelector(".agent-recommend-body").scrollWidth >
        document.querySelector(".agent-recommend-body").clientWidth + 1,
    })`);
    assert.equal(catalog.cards.length, 5);
    assert.equal(catalog.overflow, false, "推荐和目录不应产生横向滚动");
    assert.match(catalog.status, /安装、链接与连接分开显示/);
    const catalogDsh = catalog.cards.find((card) => card.id === "deepseek-harness");
    assert.ok(catalogDsh, "目录应包含 DeepSeek Harness");
    assert.match(catalogDsh.text, /DeepSeek Harness 项目仓库/);
    assert.match(catalogDsh.text, /https:\/\/github\.com\/deepseek-ai\/deepseek-harness/);
    assert.match(catalogDsh.text, /核对于 \d{4}-\d{2}-\d{2}/);
    assert.match(catalogDsh.text, /费用\s*未知 · 取决于所选模型服务、套餐与用量/);
    assert.match(catalogDsh.text, /本机安装状态未知 · 已启用灵坞接入并连接/);
    assert.equal(
      catalog.cards.every((card) => /费用\s*未知/.test(card.text)),
      true,
      "未核实或无来源的费用必须明确显示未知",
    );
    assert.equal(
      catalog.cards.some((card) => card.text.includes("已核实免费")),
      false,
    );

    await evalJs(`window.__mock.setBehavior({ agentCatalogError: "模拟目录失败" })`);
    await evalJs(`(() => {
      const button = [...document.querySelectorAll(".view-plugins:not([hidden]) button")].find(
        (item) => item.textContent.trim().includes("刷新目录"),
      );
      if (!button) throw new Error("找不到刷新目录按钮");
      button.click();
    })()`);
    await waitFor(
      `document.querySelector('[data-agent-pane="recommend"]')?.dataset.loaded === "error"`,
    );
    const failedCatalog = await evalJs(`({
      cards: document.querySelectorAll(".agent-catalog-card").length,
      feedback: document.getElementById("agent-recommend-feedback")?.textContent ?? "",
      status: document.getElementById("agent-catalog-status")?.textContent ?? "",
    })`);
    assert.equal(failedCatalog.cards, 5, "目录刷新失败时应保留上次有效目录");
    assert.match(failedCatalog.feedback, /模拟目录失败/);
    assert.match(failedCatalog.status, /刷新失败/);
    await evalJs(`window.__mock.setBehavior({ agentCatalogError: undefined })`);
    await evalJs(`(() => {
      const button = [...document.querySelectorAll(".view-plugins:not([hidden]) button")].find(
        (item) => item.textContent.trim().includes("刷新目录"),
      );
      if (!button) throw new Error("找不到刷新目录按钮");
      button.click();
    })()`);
    await waitFor(
      `document.querySelector('[data-agent-pane="recommend"]')?.dataset.loaded === "true"`,
    );

    await setValue("agent-recommend-task", "只在本机分析日志，不外发");
    await setValue("agent-recommend-handoff", "manual-handoff");
    await setValue("agent-recommend-data-scope", "local-only");
    let recommendCount = (await callsOf("recommendAgents")).length;
    await submitAndWait(recommendCount + 1);
    recommendCount += 1;
    const localOnly = await evalJs(`({
      cards: document.querySelectorAll(".agent-recommend-card").length,
      copy: document.querySelectorAll("[data-agent-copy]").length,
      missing: document.getElementById("agent-recommend-missing")?.textContent ?? "",
      feedback: document.getElementById("agent-recommend-feedback")?.textContent ?? "",
    })`);
    assert.equal(localOnly.cards, 0);
    assert.equal(localOnly.copy, 0);
    assert.match(localOnly.missing, /仅本机/);
    assert.match(localOnly.feedback, /没有符合全部条件/);

    await setValue("agent-recommend-data-scope", "unspecified");
    await setValue("agent-recommend-budget", "20");
    await setValue("agent-recommend-budget-unit", "");
    await evalJs(`document.getElementById("agent-recommend-submit").click()`);
    await waitFor(
      `document.getElementById("agent-recommend-feedback")?.textContent.includes("计价单位")`,
    );
    assert.equal(
      (await callsOf("recommendAgents")).length,
      recommendCount,
      "缺少计价单位时不应发起推荐",
    );
    assert.equal(await evalJs(`document.activeElement?.id`), "agent-recommend-budget-unit");

    await setValue("agent-recommend-budget-unit", "次任务");
    await submitAndWait(recommendCount + 1);
    recommendCount += 1;
    const budgetCall = (await callsOf("recommendAgents")).at(-1);
    assert.deepEqual(budgetCall.args[0].budget, {
      max: 20,
      currency: "CNY",
      unit: "次任务",
    });
    const budgeted = await evalJs(`({
      cards: document.querySelectorAll(".agent-recommend-card").length,
      missing: document.getElementById("agent-recommend-missing")?.textContent ?? "",
    })`);
    assert.equal(budgeted.cards, 0);
    assert.match(budgeted.missing, /费用未知/);
    assert.match(budgeted.missing, /预算/);

    await setValue("agent-recommend-task", "排查当前项目的构建错误，只修改必要文件");
    await setValue("agent-recommend-budget", "");
    await setValue("agent-recommend-budget-unit", "次任务");
    await submitAndWait(recommendCount + 1);
    recommendCount += 1;
    const candidates = await evalJs(`({
      cards: [...document.querySelectorAll(".agent-recommend-card")].map((card) => ({
        id: card.dataset.candidateId,
        text: card.textContent,
        local: card.querySelector("[data-candidate-local]")?.textContent ?? "",
      })),
      copy: document.querySelectorAll("[data-agent-copy]").length,
      overflow: document.querySelector(".agent-recommend-body").scrollWidth >
        document.querySelector(".agent-recommend-body").clientWidth + 1,
    })`);
    assert.equal(candidates.cards.length, 5);
    assert.equal(candidates.cards[0].id, "deepseek-harness", "已连接 Agent 应排在候选首位");
    assert.equal(candidates.copy, 5);
    assert.equal(candidates.overflow, false);
    assert.match(candidates.cards[0].text, /可手动交接/);
    assert.match(candidates.cards[0].text, /为什么可选/);
    assert.match(candidates.cards[0].text, /当前已链接且已连接/);
    assert.match(candidates.cards[0].text, /费用\s*未知/);
    assert.match(candidates.cards[0].text, /DeepSeek Harness 项目仓库/);
    assert.match(candidates.cards[0].local, /已启用灵坞接入并连接/);

    const stamp = await evalJs(`window.__mock.status().roleStamp`);
    const editedBrief = "手动改写的交接说明\n只复制这段原文，不要执行。";
    await evalJs(`(() => {
      const brief = document.querySelector('[data-agent-brief="deepseek-harness"]');
      if (!brief) throw new Error("找不到可编辑任务说明");
      brief.value = ${JSON.stringify(editedBrief)};
      brief.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    const copyButtonState = await evalJs(`(() => {
      const button = document.querySelector('[data-agent-copy="deepseek-harness"]');
      return { disabled: button?.disabled, cards: document.querySelectorAll(".agent-recommend-card").length };
    })()`);
    assert.equal(copyButtonState.disabled, false);
    assert.equal(copyButtonState.cards, 5);
    await evalJs(`document.querySelector('[data-agent-copy="deepseek-harness"]').click()`);
    await waitCall("copyAgentTaskDraft", actionCountsBefore.copyAgentTaskDraft + 1);
    const copyCall = (await callsOf("copyAgentTaskDraft")).at(-1);
    assert.deepEqual(copyCall.args, [editedBrief, stamp]);
    await waitFor(
      `document.getElementById("agent-recommend-feedback")?.textContent.includes("未创建任务")`,
    );
    assert.match(
      await evalJs(`document.getElementById("toast").textContent`),
      /已复制任务说明；未创建任务，也未发送给 Agent/,
    );
    assert.deepEqual(
      await evalJs(`window.__mock.status().agents`),
      originalAgents,
      "推荐与复制不应改变连接或启用状态",
    );

    await evalJs(`window.__mock.setBehavior({ legacyAgentCopyMissing: true })`);
    await evalJs(`document.querySelector('[data-agent-copy="deepseek-harness"]').click()`);
    await waitFor(
      `document.getElementById("agent-recommend-feedback")?.textContent.includes("当前版本不支持复制")`,
    );
    assert.equal(
      await evalJs(`(() => {
        const button = document.querySelector('[data-agent-copy="deepseek-harness"]');
        return {
          disabled: button?.disabled,
          busy: button?.getAttribute("aria-busy"),
          readOnly: document.querySelector('[data-agent-brief="deepseek-harness"]')?.readOnly,
        };
      })()`).then((state) => state.disabled === false && state.busy === null && state.readOnly === false),
      true,
      "旧 preload 缺少复制接口时应降级提示，不锁死编辑区或按钮",
    );
    await evalJs(`window.__mock.setBehavior({ legacyAgentCopyMissing: false })`);

    await evalJs(`(() => {
      window.__mock.setBehavior({
        holdAgentCopy: true,
        agentCopyError: "模拟剪贴板失败",
      });
      document.querySelector('[data-agent-copy="deepseek-harness"]').click();
      window.__mock.pushStatus({ agents: { enabled: false } });
    })()`);
    await waitFor(
      `document.querySelector('[data-catalog-id="deepseek-harness"]')?.textContent.includes("接入插件已安装，当前未连接")`,
    );
    assert.equal(
      await evalJs(`document.querySelector('[data-agent-copy="deepseek-harness"]')?.getAttribute("aria-busy")`),
      "true",
      "在途复制应先保持锁定，等待真实回执",
    );
    await evalJs(`window.__mock.releaseAgentCopy()`);
    await waitFor(`document.getElementById("toast").textContent.includes("模拟剪贴板失败")`);
    await waitFor(`document.querySelectorAll(".agent-recommend-card").length === 0`);
    const failedCopyFeedback = await evalJs(
      `document.getElementById("agent-recommend-feedback")?.textContent ?? ""`,
    );
    assert.match(failedCopyFeedback, /本机 Agent 接入状态已变化/);
    assert.match(failedCopyFeedback, /重新推荐/);
    assert.doesNotMatch(failedCopyFeedback, /已复制/, "复制失败不得被状态变化改写成已复制");
    await evalJs(`window.__mock.setBehavior({ holdAgentCopy: false, agentCopyError: undefined })`);
    assert.doesNotMatch(
      await evalJs(`document.querySelector('[data-catalog-id="deepseek-harness"]').textContent`),
      /已启用灵坞接入并连接/,
    );
    const disabledCatalog = await evalJs(`window.debug.getAgentCatalog()`);
    const disabledDsh = disabledCatalog.items.find((item) => item.entry.id === "deepseek-harness");
    assert.equal(disabledDsh.local.linked, false, "总闸关闭时残留 plugin.linked 不应生效");
    assert.equal(disabledDsh.local.connected, false, "总闸关闭时残留 plugin.connected 不应生效");

    await evalJs(`window.__mock.pushStatus({ agents: { enabled: true } })`);
    await waitFor(
      `document.querySelector('[data-catalog-id="deepseek-harness"]')?.textContent.includes("已启用灵坞接入并连接")`,
    );
    const linkedDisconnected = {
      ...originalAgents,
      plugins: originalAgents.plugins.map((plugin) =>
        plugin.id === "deepseek-harness" ? { ...plugin, connected: false } : plugin,
      ),
    };
    await evalJs(`window.__mock.pushStatus({ agents: ${JSON.stringify(linkedDisconnected)} })`);
    await waitFor(
      `document.querySelector('[data-catalog-id="deepseek-harness"]')?.textContent.includes("已启用灵坞接入，等待连接")`,
    );
    assert.doesNotMatch(
      await evalJs(`document.querySelector('[data-catalog-id="deepseek-harness"]').textContent`),
      /已启用灵坞接入并连接/,
      "已链接但当前断连时，不应沿用旧目录的连接状态",
    );
    await evalJs(`window.__mock.pushStatus({ agents: ${JSON.stringify(originalAgents)} })`);
    await waitFor(
      `document.querySelector('[data-catalog-id="deepseek-harness"]')?.textContent.includes("已启用灵坞接入并连接")`,
    );
    const unlinkedAgents = { ...originalAgents, linkedAdapterId: null };
    await evalJs(`window.__mock.pushStatus({ agents: ${JSON.stringify(unlinkedAgents)} })`);
    await waitFor(
      `document.querySelector('[data-catalog-id="deepseek-harness"]')?.textContent.includes("接入插件已安装，当前未连接")`,
    );
    const unlinkedCatalog = await evalJs(`window.debug.getAgentCatalog()`);
    const unlinkedDsh = unlinkedCatalog.items.find((item) => item.entry.id === "deepseek-harness");
    assert.equal(unlinkedDsh.local.linked, false, "未链接时残留 plugin.linked 不应生效");
    assert.equal(unlinkedDsh.local.connected, false, "未链接时残留 plugin.connected 不应生效");
    await submitAndWait(recommendCount + 1);
    recommendCount += 1;
    const unlinkedCandidate = await evalJs(`({
      local: document.querySelector('[data-candidate-id="deepseek-harness"] [data-candidate-local]')?.textContent ?? "",
      text: document.querySelector('[data-candidate-id="deepseek-harness"]')?.textContent ?? "",
    })`);
    assert.match(unlinkedCandidate.local, /接入插件已安装，当前未连接/);
    assert.doesNotMatch(unlinkedCandidate.text, /当前已链接且已连接/);

    await evalJs(`window.__mock.pushStatus({ agents: ${JSON.stringify(originalAgents)} })`);
    await waitFor(
      `document.querySelector('[data-catalog-id="deepseek-harness"]')?.textContent.includes("已启用灵坞接入并连接")`,
    );

    await submitAndWait(recommendCount + 1);
    recommendCount += 1;
    const oldRequest = (await callsOf("recommendAgents")).at(-1).args[0];
    const oldStamp = await evalJs(`window.__mock.status().roleStamp`);
    const oldBrief = "切换角色前的任务说明，不应被新角色复制。";
    await evalJs(`(() => {
      const brief = document.querySelector('[data-agent-brief="deepseek-harness"]');
      brief.value = ${JSON.stringify(oldBrief)};
      brief.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

    const activeInstance =
      original.roleInstances.find((item) => item.active) ?? original.roleInstances[0];
    const temporaryRole = {
      ...activeInstance,
      roleId: "role-recommend-switch",
      packageName: "切换验证角色",
      identityName: "切换验证数字人",
      active: true,
    };
    const switchedRoles = {
      roleInstances: [
        ...original.roleInstances.map((item) => ({ ...item, active: false })),
        temporaryRole,
      ],
      roleStamp: {
        roleId: temporaryRole.roleId,
        activationEpoch: oldStamp.activationEpoch + 1,
        profileRevision: oldStamp.profileRevision,
        runtimeNonce: oldStamp.runtimeNonce,
      },
      identity: {
        ...original.identity,
        roleId: temporaryRole.roleId,
        packageId: temporaryRole.packageId,
        characterName: temporaryRole.packageName,
        name: temporaryRole.identityName,
      },
    };
    await evalJs(`window.__mock.pushStatus(${JSON.stringify(switchedRoles)})`);
    await waitFor(
      `document.getElementById("agent-recommend-feedback")?.textContent.includes("数字人已切换")`,
    );
    const afterSwitch = await evalJs(`({
      task: document.getElementById("agent-recommend-task").value,
      resultsHidden: document.getElementById("agent-recommend-results").hidden,
      cards: document.querySelectorAll(".agent-recommend-card").length,
      catalog: document.querySelectorAll(".agent-catalog-card").length,
    })`);
    assert.equal(afterSwitch.task, "", "切人后应清空上一角色的任务说明");
    assert.equal(afterSwitch.resultsHidden, true);
    assert.equal(afterSwitch.cards, 0);
    assert.equal(afterSwitch.catalog, 5, "切人不应清空公共目录");

    const staleCopy = await evalJs(
      `window.debug.copyAgentTaskDraft(${JSON.stringify(oldBrief)}, ${JSON.stringify(oldStamp)})`,
    );
    assert.equal(staleCopy.ok, false);
    assert.match(staleCopy.message, /切换/);
    const staleRecommend = await evalJs(`window.debug.recommendAgents(${JSON.stringify(oldRequest)})
      .then(() => ({ ok: true }), (error) => ({ ok: false, message: String(error?.message ?? error) }))`);
    assert.equal(staleRecommend.ok, false);
    assert.match(staleRecommend.message, /切换/);

    await evalJs(`window.__mock.pushStatus(${JSON.stringify({
      roleInstances: original.roleInstances,
      roleStamp: original.roleStamp,
      identity: original.identity,
    })})`);
    await waitFor(
      `window.__mock.status().roleStamp?.roleId === ${JSON.stringify(original.roleStamp.roleId)}`,
    );
    assert.deepEqual(await evalJs(`window.__mock.status().agents`), originalAgents);

    const profileCount = (await callsOf("recommendAgents")).length;
    await setValue("agent-recommend-task", "修改角色设定前生成的交接说明");
    await setValue("agent-recommend-handoff", "manual-handoff");
    await submitAndWait(profileCount + 1);
    const profileStamp = await evalJs(`window.__mock.status().roleStamp`);
    const profileBrief = "设定变更前复制的任务说明，不应继续有效。";
    await evalJs(`(() => {
      const brief = document.querySelector('[data-agent-brief="deepseek-harness"]');
      brief.value = ${JSON.stringify(profileBrief)};
      brief.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    const profileIdentityId = original.identity?.identityId ?? activeInstance.identityId;
    assert.ok(profileIdentityId, "应有当前身份用于设定修订回归");
    await evalJs(
      `window.debug.updateIdentityProfile(${JSON.stringify(profileIdentityId)}, { description: "只读推荐设定修订验证" })`,
    );
    await waitFor(
      `document.getElementById("agent-recommend-task").value === "" &&
       document.querySelectorAll(".agent-recommend-card").length === 0 &&
       window.__mock.status().roleStamp?.profileRevision === ${profileStamp.profileRevision + 1}`,
    );
    assert.match(
      await evalJs(`document.getElementById("agent-recommend-feedback")?.textContent ?? ""`),
      /设定已更新/,
    );
    const staleProfileCopy = await evalJs(
      `window.debug.copyAgentTaskDraft(${JSON.stringify(profileBrief)}, ${JSON.stringify(profileStamp)})`,
    );
    assert.equal(staleProfileCopy.ok, false, "设定修订前的 roleStamp 不得继续复制草稿");
    assert.match(staleProfileCopy.message, /切换/);
    await evalJs(`window.__mock.pushStatus(${JSON.stringify({
      identity: original.identity,
      identityProfiles: original.identityProfiles,
      roleInstances: original.roleInstances,
      roleStamp: original.roleStamp,
    })})`);
    await waitFor(
      `window.__mock.status().roleStamp?.profileRevision === ${original.roleStamp.profileRevision}`,
    );

    const runtimeStamp = await evalJs(`window.__mock.status().roleStamp`);
    const staleRuntimeBrief = "进程重启前生成的交接说明，不应继续有效。";
    await setValue("agent-recommend-task", "模拟进程重启前的任务条件");
    await evalJs(`window.__mock.pushStatus(${JSON.stringify({
      roleStamp: { ...runtimeStamp, runtimeNonce: "mock-runtime-2" },
    })})`);
    await waitFor(
      `document.getElementById("agent-recommend-task").value === "" &&
       window.__mock.status().roleStamp?.runtimeNonce === "mock-runtime-2"`,
    );
    assert.match(
      await evalJs(`document.getElementById("agent-recommend-feedback")?.textContent ?? ""`),
      /数字人已切换/,
    );
    const staleRuntimeCopy = await evalJs(
      `window.debug.copyAgentTaskDraft(${JSON.stringify(staleRuntimeBrief)}, ${JSON.stringify(runtimeStamp)})`,
    );
    assert.equal(staleRuntimeCopy.ok, false, "进程级 nonce 变化前的 roleStamp 不得继续复制草稿");
    assert.match(staleRuntimeCopy.message, /切换/);
    await evalJs(`window.__mock.pushStatus(${JSON.stringify({ roleStamp: runtimeStamp })})`);
    await waitFor(
      `window.__mock.status().roleStamp?.runtimeNonce === ${JSON.stringify(runtimeStamp.runtimeNonce)}`,
    );

    assert.equal(
      (await callsOf("setAgentLink")).length,
      actionCountsBefore.setAgentLink,
      "推荐与复制不应调用 Agent 连接",
    );
    assert.equal(
      (await callsOf("setAgentsEnabled")).length,
      actionCountsBefore.setAgentsEnabled,
      "推荐与复制不应切换 Agent 总闸",
    );
    assert.equal(
      (await callsOf("runAgentPluginAction")).length,
      actionCountsBefore.runAgentPluginAction,
      "推荐与复制不应调用插件动作",
    );

    await evalJs(`(() => {
      const target = [...document.querySelectorAll(".agent-page-tabs .segmented-option")].find(
        (item) => item.textContent.trim() === "接入",
      );
      if (!target) throw new Error("找不到接入标签");
      target.click();
    })()`);
    await waitFor(`document.querySelector('[data-agent-pane="connect"]:not([hidden])')`);
    await waitFor(`document.querySelectorAll(".agent-link-card").length === 3`);
  });

  await step("Agent 委托记录在切换角色时舍弃旧响应并兼容旧 preload", async () => {
    const original = await evalJs("window.__mock.status()");
    const stamp = original.roleStamp;
    const title = "原角色的委托标题";
    const row = { title, status: "unknown", updatedAt: Date.now(), reconcileRequired: true };
    const historyPane = '[data-agent-pane="work"]:not([hidden])';
    const stateIs = (state) => `document.querySelector('${historyPane}')?.dataset.state === ${JSON.stringify(state)}`;
    const refreshHistory = () => evalJs(`document.querySelector('[aria-label="刷新委托记录"]').click()`);
    await evalJs(`window.__mock.setBehavior(${JSON.stringify({
      workHistoryByRole: { [stamp.roleId]: [row] },
      globalActiveWorkRuns: 1,
    })})`);
    await clickText(".agent-page-tabs", "委托记录");
    await waitFor(stateIs("ready"));
    assert.deepEqual((await callsOf("getWorkHistory")).at(-1).args, [stamp]);
    assert.ok((await evalJs(`document.querySelector('[data-work-run="unknown"]')?.textContent`)).includes(title));

    await evalJs("window.__mock.setBehavior({ holdWorkHistory: true })");
    const readCount = (await callsOf("getWorkHistory")).length;
    await refreshHistory();
    await waitCall("getWorkHistory", readCount + 1);
    await waitFor(stateIs("loading"));
    assert.equal(await evalJs("document.querySelectorAll('[data-work-run]').length"), 0);

    const temporaryRoleId = "role-work-switch";
    const switchedStamp = { ...stamp, roleId: temporaryRoleId, activationEpoch: stamp.activationEpoch + 1 };
    const temporaryRole = { ...original.roleInstances.find((role) => role.active), roleId: temporaryRoleId };
    await evalJs(`window.__mock.setBehavior({ holdWorkHistory: false })`);
    await evalJs(`window.__mock.pushStatus(${JSON.stringify({
      roleStamp: switchedStamp,
      roleInstances: [...original.roleInstances.map((role) => ({ ...role, active: false })), temporaryRole],
      identity: { ...original.identity, roleId: temporaryRoleId },
    })})`);
    await waitFor(stateIs("empty"));
    assert.deepEqual((await callsOf("getWorkHistory")).at(-1).args, [switchedStamp]);
    const afterLate = await evalJs(`(async () => {
      window.__mock.releaseWorkHistory();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const pane = document.querySelector('${historyPane}');
      return { state: pane.dataset.state, text: pane.textContent, rows: pane.querySelectorAll('[data-work-run]').length };
    })()`);
    assert.equal(afterLate.state, "empty");
    assert.equal(afterLate.rows, 0);
    assert.ok(!afterLate.text.includes(title));

    await evalJs("window.__mock.setBehavior({ legacyWorkHistoryMissing: true })");
    await refreshHistory();
    await waitFor(stateIs("unavailable"));
    assert.match(await evalJs('document.getElementById("work-history-status")?.textContent ?? ""'), /当前版本/);
    await clickText(".agent-page-tabs", "接入");
    await evalJs("window.__mock.setBehavior({ legacyWorkHistoryMissing: false, workHistoryByRole: {}, globalActiveWorkRuns: 0 })");
    await evalJs(`window.__mock.pushStatus(${JSON.stringify({
      roleStamp: stamp,
      roleInstances: original.roleInstances,
      identity: original.identity,
    })})`);
  });

  await step("Agent 接入：专属图标、会话隔离、审批与插件动作", async () => {
    await evalJs(`document.querySelector('.primary-nav [data-go="plugins"]').click()`);
    await waitFor(`document.querySelector(".view-plugins:not([hidden])")`);
    assert.equal(
      await evalJs(`document.querySelector(".primary-nav-item[aria-current='page']")?.dataset.primaryNav`),
      "plugins",
    );
    await waitFor(`document.querySelectorAll(".agent-link-card").length === 3`);
    await waitFor(
      `[...document.querySelectorAll(".agent-icon-image")].length === 3 &&
       [...document.querySelectorAll(".agent-icon-image")].every((img) => img.complete && img.naturalWidth > 0)`,
    );
    const list = await evalJs(`({
      text: document.querySelector(".plugin-body").textContent,
      icons: [...document.querySelectorAll(".agent-icon-image")].map((img) => img.src),
      cards: document.querySelectorAll(".agent-link-card").length,
      clipped: [...document.querySelectorAll(".agent-link-state")].filter(
        (el) => el.scrollWidth > el.clientWidth + 1 || getComputedStyle(el).whiteSpace === "nowrap",
      ).length,
      overflow: document.querySelector(".plugin-body").scrollWidth >
        document.querySelector(".plugin-body").clientWidth + 1,
    })`);
    assert.equal(list.cards, 3);
    assert.equal(new Set(list.icons).size, 3);
    assert.equal(list.clipped, 0, "插件状态说明应自然换行，不截断关键信息");
    assert.equal(list.overflow, false, "插件列表不应产生横向滚动");
    assert.match(list.text, /观察者插件/);
    assert.match(list.text, /主动上报插件/);
    assert.match(list.text, /DeepSeek Harness/);
    assert.match(list.text, /Codex/);
    assert.match(list.text, /open-vetta/);
    assert.doesNotMatch(list.text, /最近会话/);
    assert.doesNotMatch(list.text, /niop-atsp-doc/);
    assert.doesNotMatch(list.text, /vetta-demo/);

    await clickPluginButton("DeepSeek Harness", "详情");
    await waitFor(`document.querySelector(".agent-detail-head")`);
    const dshDetail = await evalJs(`({
      text: document.querySelector(".plugin-body").textContent,
      sessions: document.querySelectorAll(".agent-session-card").length,
      facts: [...document.querySelectorAll(".agent-session-card .agent-fact dt")].map((item) => item.textContent),
      overflow: document.querySelector(".plugin-body").scrollWidth >
        document.querySelector(".plugin-body").clientWidth + 1,
      lefts: [
        ".agent-detail-back",
        ".agent-detail-head",
        ".agent-overview",
        ".agent-session-card",
        ".plugin-actions",
      ].map((selector) => Math.round(document.querySelector(selector).getBoundingClientRect().left)),
    })`);
    assert.match(dshDetail.text, /bash/);
    assert.match(dshDetail.text, /niop-atsp-doc/);
    assert.doesNotMatch(dshDetail.text, /vetta-demo/);
    assert.match(dshDetail.text, /会话解析 · 1/);
    assert.match(dshDetail.text, /解析依据/);
    assert.match(dshDetail.text, /工具 x1/);
    assert.match(dshDetail.text, /直接观测/);
    assert.match(dshDetail.text, /插件上报 · dsh-plugin/);
    assert.equal(dshDetail.sessions, 1);
    assert.deepEqual(dshDetail.facts, ["解析来源", "最近更新", "工作目录"]);
    assert.equal(dshDetail.overflow, false, "插件详情不应产生横向滚动");
    assert.equal(
      Math.max(...dshDetail.lefts) - Math.min(...dshDetail.lefts),
      0,
      "详情头部、卡片与操作区应共用同一左边基线",
    );

    await clickText(".plugin-body", "终止");
    await waitCall("runAgentPluginAction");
    const cancelCall = (await callsOf("runAgentPluginAction")).find(
      (item) => item.args[1] === "cancel-session",
    );
    assert.deepEqual(cancelCall.args, ["deepseek-harness", "cancel-session", { sessionId: "s1" }]);
    await waitFor(`document.getElementById("toast").textContent.includes("已终止会话")`);

    await evalJs(`(() => {
      const button = [...document.querySelectorAll(".plugin-body button")].find(
        (item) => item.textContent.trim() === "打开",
      );
      button.click();
    })()`);
    await waitFor(
      `window.__mock.calls().some((item) => item.method === "runAgentPluginAction" && item.args[1] === "open")`,
    );

    await clickText(".plugin-body", "去处理");
    await waitFor(
      `window.__mock.calls().filter((item) => item.method === "runAgentPluginAction" && item.args[1] === "open").length >= 2`,
    );
    await waitFor(`document.getElementById("toast").textContent.includes("已打开对应 Agent")`);

    await clickText(".plugin-body", "更新到 v0.1.1");
    await waitFor(
      `window.__mock.calls().some((item) => item.method === "runAgentPluginAction" && item.args[1] === "install")`,
    );
    await waitFor(`document.getElementById("toast").textContent.includes("插件已更新")`);
    await waitFor(`document.querySelector(".plugin-body").textContent.includes("0.1.1")`);

    await evalJs(`window.__mock.setBehavior({ pluginError: { action: "check", message: "模拟插件检查失败" } })`);
    await clickText(".plugin-body", "检查插件更新");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟插件检查失败")`);
    await evalJs(`window.__mock.setBehavior({ pluginError: undefined })`);

    await clickText(".plugin-body", "断开并卸载");
    await waitFor(
      `window.__mock.calls().some((item) => item.method === "runAgentPluginAction" && item.args[1] === "uninstall")`,
    );
    await waitFor(`document.getElementById("toast").textContent.includes("插件已卸载")`);
    await waitFor(`window.__mock.status().agents.plugins.find((item) => item.id === "deepseek-harness")?.installed === false`);

    await clickText(".plugin-body", "返回插件列表");
    await waitFor(`document.querySelectorAll(".agent-link-card").length === 3`);
    await clickPluginButton("open-vetta", "详情");
    await waitFor(`document.querySelector(".agent-detail-head")`);
    const vettaDetail = await evalJs(`({
      text: document.querySelector(".plugin-body").textContent,
      prompts: document.querySelectorAll(".plugin-prompt").length,
      sessions: document.querySelectorAll(".agent-session-card").length,
    })`);
    assert.match(vettaDetail.text, /lingwu-plugin-vetta/);
    assert.match(vettaDetail.text, /vetta-demo/);
    assert.doesNotMatch(vettaDetail.text, /niop-atsp-doc/);
    assert.match(vettaDetail.text, /会话解析 · 1/);
    assert.match(vettaDetail.text, /解析依据/);
    assert.match(vettaDetail.text, /插件上报 · open-vetta/);
    assert.equal(vettaDetail.prompts, 1);
    assert.equal(vettaDetail.sessions, 1);
    assert.equal(
      await evalJs(`document.querySelector(".plugin-body").scrollWidth >
        document.querySelector(".plugin-body").clientWidth + 1`),
      false,
      "open-vetta 详情不应产生横向滚动",
    );

    await clickText(".plugin-body", "复制安装提示词");
    await waitFor(
      `window.__mock.calls().some((item) => item.method === "runAgentPluginAction" && item.args[1] === "copy-prompt")`,
    );
    await waitFor(`document.getElementById("toast").textContent.includes("已复制安装提示词")`);
  });

  await step("Agent 连接：本地插件按需安装连接，上报插件启用并复制提示词，总闸可暂停", async () => {
    await clickText(".plugin-body", "返回插件列表");
    await waitFor(`document.querySelectorAll(".agent-link-card").length === 3`);

    await evalJs(`window.__mock.setBehavior({ agentLinkError: "模拟插件安装失败" })`);
    await clickPluginButton("Codex", "连接并安装");
    await waitCall("setAgentLink");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟插件安装失败")`);
    assert.notEqual(await evalJs(`window.__mock.status().agents.linkedAdapterId`), "codex");
    await evalJs(`window.__mock.setBehavior({ agentLinkError: undefined })`);

    await clickPluginButton("Codex", "连接并安装");
    await waitCall("setAgentLink", 2);
    await waitFor(`window.__mock.status().agents.linkedAdapterId === "codex"`);
    await waitFor(`document.getElementById("toast").textContent.includes("Codex")`);
    await waitFor(
      `[...document.querySelectorAll(".agent-link-card")].find((card) =>
        card.textContent.includes("Codex"))?.classList.contains("active")`,
    );
    await clickPluginButton("Codex", "详情");
    await waitFor(`document.querySelector(".agent-detail-head")`);
    const codexDetail = await evalJs(`({
      text: document.querySelector(".plugin-body").textContent,
      sessions: document.querySelectorAll(".agent-session-card").length,
      overflow: document.querySelector(".plugin-body").scrollWidth >
        document.querySelector(".plugin-body").clientWidth + 1,
    })`);
    assert.match(codexDetail.text, /codex-mock/);
    assert.match(codexDetail.text, /会话日志 · codex-session/);
    assert.match(codexDetail.text, /会话解析 · 1/);
    assert.doesNotMatch(codexDetail.text, /niop-atsp-doc/);
    assert.doesNotMatch(codexDetail.text, /vetta-demo/);
    assert.equal(codexDetail.sessions, 1);
    assert.equal(codexDetail.overflow, false);
    await clickText(".plugin-body", "返回插件列表");
    await waitFor(`document.querySelectorAll(".agent-link-card").length === 3`);

    await clickPluginButton("open-vetta", "启用并复制提示词");
    await waitFor(
      `window.__mock.calls().filter((item) => item.method === "setAgentLink").length >= 3`,
    );
    await waitFor(
      `window.__mock.calls().some((item) => item.method === "runAgentPluginAction" && item.args[1] === "copy-prompt")`,
    );
    await waitFor(`window.__mock.status().agents.linkedAdapterId === "open-vetta"`);
    await waitFor(`document.getElementById("toast").textContent.includes("已启用 open-vetta 接入")`);

    await evalJs(`(() => {
      const status = window.__mock.status();
      const plugins = status.agents.plugins.map((plugin) =>
        plugin.id === "open-vetta"
          ? {
              ...plugin,
              installed: true,
              connected: true,
              running: true,
              linked: true,
              version: "0.6.53",
              latestVersion: "0.6.54",
              updateAvailable: true,
              status: "已连接 · 插件 v0.6.53 · 可更新 v0.6.54",
              actions: ["unlink", "check", "copy-prompt"],
            }
          : plugin,
      );
      window.__mock.pushStatus({ agents: { ...status.agents, plugins } });
    })()`);
    await waitFor(
      `document.querySelector(".agent-link-card.active")?.textContent.includes("可更新 v0.6.54")`,
    );
    await clickPluginButton("open-vetta", "详情");
    await waitFor(`document.querySelector(".agent-detail-head")`);
    const connectedVetta = await evalJs(`({
      text: document.querySelector(".plugin-body").textContent,
      prompts: document.querySelectorAll(".plugin-prompt").length,
      overflow: document.querySelector(".plugin-body").scrollWidth >
        document.querySelector(".plugin-body").clientWidth + 1,
    })`);
    assert.match(connectedVetta.text, /插件维护/);
    assert.match(connectedVetta.text, /0\.6\.53/);
    assert.match(connectedVetta.text, /复制更新提示词/);
    assert.equal(connectedVetta.prompts, 0, "已连接的上报插件不应继续展示安装提示词");
    assert.equal(connectedVetta.overflow, false);
    const copyBefore = (
      await callsOf("runAgentPluginAction")
    ).filter((item) => item.args[1] === "copy-prompt").length;
    await clickText(".plugin-body", "复制更新提示词");
    await waitFor(
      `window.__mock.calls().filter((item) =>
        item.method === "runAgentPluginAction" && item.args[1] === "copy-prompt").length >= ${copyBefore + 1}`,
    );
    await waitFor(`document.getElementById("toast").textContent.includes("已复制更新提示词")`);
    await clickText(".plugin-body", "返回插件列表");
    await waitFor(`document.querySelectorAll(".agent-link-card").length === 3`);

    await evalJs(`document.querySelector(".agent-hero .switch").click()`);
    await waitCall("setAgentsEnabled");
    await waitFor(`window.__mock.status().agents.enabled === false`);
    await waitFor(`document.querySelector(".plugin-body").textContent.includes("总闸已关闭")`);
  });

  await step("设置更新状态：needs-install 引导打开目录、needs-restart 走应用更新", async () => {
    await evalJs(`document.querySelector('.primary-nav [data-go="settings"]').click()`);
    await waitFor(`document.querySelector(".view-settings:not([hidden])")`);
    await evalJs(`document.getElementById("settings-tab-update").click()`);
    await waitFor(`document.getElementById("settings-panel-update").hidden === false`);

    await evalJs(`window.__mock.pushStatus({ update: { phase: "applying" } })`);
    await waitFor(`document.getElementById("s-update-action-label").textContent === "更新中"`);
    assert.equal(await evalJs(`document.getElementById("s-update-action").disabled`), true);
    assert.match(await evalJs(`document.getElementById("update-text").textContent`), /正在更新/);

    await evalJs(`window.__mock.pushStatus({
      update: { phase: "error", error: "模拟写入失败" },
    })`);
    await waitFor(`document.getElementById("s-update-action-label").textContent === "重试"`);
    assert.equal(await evalJs(`document.getElementById("s-update-action").disabled`), false);
    assert.match(await evalJs(`document.getElementById("update-text").textContent`), /模拟写入失败/);

    await evalJs(`window.__mock.setBehavior({ updateCheckError: "模拟检查包失败" })`);
    const applyBeforeCheckError = (await callsOf("applyUpdate")).length;
    await evalJs(`document.getElementById("s-update-action").click()`);
    await waitCall("checkUpdate");
    await waitFor(`document.getElementById("toast").textContent.includes("模拟检查包失败")`);
    assert.equal((await callsOf("applyUpdate")).length, applyBeforeCheckError);
    assert.match(
      await evalJs(`document.getElementById("update-text").textContent`),
      /模拟检查包失败/,
    );
    await evalJs(`window.__mock.setBehavior({ updateCheckError: undefined })`);

    await evalJs(`window.__mock.pushStatus({
      update: {
        phase: "error",
        blocked: true,
        error: "上次更新事务尚未恢复，已保留现场",
      },
    })`);
    await waitFor(`document.getElementById("s-update-action-label").textContent === "已阻断"`);
    assert.equal(await evalJs(`document.getElementById("s-update-action").disabled`), true);
    assert.match(
      await evalJs(`document.getElementById("s-update-dir").textContent`),
      /尚未恢复，已保留现场/,
    );
    assert.match(await evalJs(`document.getElementById("update-text").textContent`), /更新已暂停/);
    const blockedApplyBefore = (await callsOf("applyUpdate")).length;
    await evalJs(`document.getElementById("s-update-action").click()`);
    assert.equal((await callsOf("applyUpdate")).length, blockedApplyBefore);

    await evalJs(`window.__mock.pushStatus({
      update: {
        phase: "needs-install",
        blocked: false,
        version: "0.3.7",
        current: "0.3.6",
        requiresRestart: true,
        error: undefined,
        changes: { renderer: 0, characters: 0, main: 1, preload: 0 },
      },
    })`);
    await waitFor(`document.getElementById("s-update-action-label").textContent === "打开目录"`);
    assert.equal(await evalJs(`document.getElementById("s-update-action").dataset.phase`), "needs-install");
    const openFolderBefore = (await callsOf("openUpdateFolder")).length;
    const applyUpdateBefore = (await callsOf("applyUpdate")).length;
    await evalJs(`document.getElementById("s-update-action").click()`);
    await waitCall("openUpdateFolder", openFolderBefore + 1);
    assert.equal((await callsOf("applyUpdate")).length, applyUpdateBefore);

    await evalJs(`window.__mock.pushStatus({
      update: {
        phase: "needs-restart",
        blocked: false,
        version: "0.3.7",
        current: "0.3.6",
        requiresRestart: true,
        changes: { renderer: 0, characters: 0, main: 1, preload: 0 },
      },
    })`);
    await waitFor(`document.getElementById("s-update-action-label").textContent === "重启"`);
    await evalJs(`document.getElementById("s-update-action").click()`);
    await waitCall("applyUpdate");
    await waitFor(`document.getElementById("toast").textContent.includes("已生效")`);
  });

  await step("全程无脚本异常或未处理 Promise", async () => {
    const errors = await evalJs(`window.__mock.errors()`);
    assert.deepEqual(errors, []);
  });

  console.log(`\n[verify-mock-ui] 通过：${passed.length} 组场景`);
} catch (error) {
  failed = true;
  console.error(`[verify-mock-ui] 失败：${error instanceof Error ? error.stack || error.message : error}`);
  console.error(log.slice(-4000));
  process.exitCode = 1;
} finally {
  cdp?.close();
  await stopTestProcess(child);
  if (!keepArtifacts || !failed) await removeTestDir(work);
  else console.error(`[verify-mock-ui] 临时现场保留在 ${work}`);
}
