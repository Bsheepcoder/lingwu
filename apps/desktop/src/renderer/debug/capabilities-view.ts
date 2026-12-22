/**
 * 能力视图：Lumi 的对话上下文、主动性与可调用能力。
 *
 * 权限统一在「设置 → 权限」维护；这里只展示真实能力、阻断原因与操作入口。
 */

import type {
  CapabilityOverview,
  ChatContextActionView,
  ChatContextOverview,
  ChatContextSourceMode,
  ChatContextSourceState,
  ChatContextSourceView,
  DebugStatus,
  McpServerConfigView,
  McpServerTransport,
  McpVerificationResult,
  ProactiveStatus,
} from "../../shared/ipc";
import {
  badge,
  button,
  divider,
  h,
  pageHeader,
  segmented,
  sectionBlock,
} from "./components";
import type { ViewContext, ViewInstance } from "./views";

type CapabilityTab = "capability" | "mcp";

const contextStateCopy: Readonly<
  Record<ChatContextSourceState, { text: string; tone: "accent" | "muted" | "warning" }>
> = {
  included: { text: "已带入", tone: "accent" },
  ready: { text: "可用", tone: "accent" },
  empty: { text: "当前为空", tone: "muted" },
  blocked: { text: "不可用", tone: "warning" },
};

const contextModeCopy: Readonly<Record<ChatContextSourceMode, string>> = {
  automatic: "自动",
  "on-demand": "按轮",
  triggered: "触发",
};

const contextAgentStateCopy: Readonly<Record<string, string>> = {
  disabled: "接入总闸关闭",
  unlinked: "未接入",
  stopped: "已配置但组件未就绪",
  empty: "已连接 · 暂无活跃会话",
  active: "已连接 · 有活跃会话",
};

const sectionLabel = (text: string): HTMLElement =>
  h("p", { class: "section-label", text });

const help = (text: string): HTMLElement => h("p", { class: "model-help", text });

const pad2 = (value: number): string => String(value).padStart(2, "0");

const dateTimeOf = (ts: number): string => {
  const date = new Date(ts);
  const now = new Date();
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const dayStart = (value: Date): number =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((dayStart(date) - dayStart(now)) / 86_400_000);
  if (days === 0) return hm;
  if (days === 1) return `明天 ${hm}`;
  if (days === -1) return `昨天 ${hm}`;
  return `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
};

export function createCapabilitiesViewV2(ctx: ViewContext): ViewInstance {
  let latestStatus: DebugStatus | undefined;
  const el = h("section", {
    class: "view view-capabilities",
    dataset: { view: "capabilities" },
  });
  const header = pageHeader({
    title: "能力",
    note: "Lumi 对话上下文 · 主动能力 · 可用动作与 MCP",
  });
  const body = h("div", { class: "view-scroll capability-body capability-v2" });

  // ── Lumi 的对话上下文 ─────────────────────────────────

  let contextActionTarget: ChatContextActionView | undefined;
  const contextBadge = badge("尚未同步", "muted");
  const contextRole = h("p", {
    id: "cap-context-role",
    class: "capability-context-meta",
    text: "对话主体：尚未同步",
  });
  const contextModel = h("p", {
    id: "cap-context-model",
    class: "capability-context-meta",
    text: "模型：尚未同步",
  });
  const contextAgent = h("p", {
    id: "cap-context-agent-meta",
    class: "capability-context-meta",
    text: "Agent 观察来源：尚未同步",
  });
  const contextFallback = h(
    "div",
    { id: "cap-context-fallback", class: "capability-notice", hidden: true },
    h("p", {
      class: "capability-notice-copy",
      text: "当前主进程尚未提供对话上下文投影，请完成更新并重启 Lumi 后再查看；这里不会根据旧字段猜测对话实际拿到了什么。",
    }),
  );
  const contextSources = h("div", {
    id: "cap-context-sources",
    class: "capability-context-sources",
  });
  const contextExcluded = h("div", {
    id: "cap-context-excluded",
    class: "capability-context-excluded capability-empty",
  });
  const contextExcludedDetails = h(
    "details",
    { class: "capability-boundary-details" },
    h("summary", { text: "明确不会进入这段对话的内容" }),
    contextExcluded,
  );
  const contextSourcesSection = h(
    "section",
    { class: "capability-context-section" },
    h("p", {
      class: "capability-context-section-title",
      text: "会带入或可按轮取得的来源",
    }),
    contextSources,
  );
  const contextExcludedSection = h(
    "section",
    { class: "capability-context-section" },
    contextExcludedDetails,
  );
  const contextNextCopy = h("p", {
    class: "capability-context-next-copy",
    text: "按当前阻断原因，建议先处理：",
  });
  const contextAction = button({
    id: "cap-context-action",
    label: "查看建议",
    variant: "primary",
    onClick: () => {
      if (!contextActionTarget) return;
      ctx.go(contextActionTarget.view, contextActionTarget.section);
    },
  });
  const contextNext = h(
    "div",
    { id: "cap-context-next", class: "capability-context-next", hidden: true },
    contextNextCopy,
    contextAction,
  );
  const chatContextCard = sectionBlock(
    "settings-group capability-context-card",
    h(
      "div",
      { class: "authorization-head capability-context-head" },
      h(
        "div",
        {},
        h("h2", {
          id: "cap-context-title",
          class: "capability-context-title",
          text: "对话上下文",
        }),
        help("下一轮实际提供给模型的上下文。这里只显示来源、取得方式和阻断原因，不展示原始内容。"),
      ),
      h("div", { class: "capability-context-status" }, contextBadge),
    ),
    h(
      "div",
      { id: "cap-context-meta", class: "capability-context-meta-grid" },
      contextRole,
      contextModel,
      contextAgent,
    ),
    contextFallback,
    contextSourcesSection,
    divider("capability-context-divider"),
    contextExcludedSection,
    contextNext,
  );
  chatContextCard.id = "cap-chat-context";
  chatContextCard.dataset.state = "unavailable";

  const renderContextSource = (source: ChatContextSourceView): HTMLElement => {
    const state = contextStateCopy[source.state] ?? {
      text: source.state,
      tone: "muted" as const,
    };
    const row = h("article", {
      id: `cap-context-${source.id}`,
      class: "capability-context-source",
      dataset: {
        sourceId: source.id,
        state: source.state,
        mode: source.mode,
      },
    });
    const head = h("div", { class: "capability-context-source-head" });
    head.append(
      h("p", {
        class: "capability-context-source-label",
        text: source.label,
      }),
      h(
        "div",
        { class: "capability-context-source-tags" },
        badge(state.text, state.tone),
        badge(contextModeCopy[source.mode] ?? source.mode, "default"),
      ),
    );
    row.append(
      head,
      h("p", {
        class: "capability-context-source-origin",
        text: `来源：${source.source}`,
      }),
      h("p", {
        class: "capability-context-source-detail",
        text: source.detail,
      }),
    );
    if (source.reason) {
      row.append(
        h("p", {
          class: "capability-context-reason",
          dataset: { contextReason: "true" },
          text: `原因：${source.reason}`,
        }),
      );
    }
    return row;
  };

  const renderContextExclusion = (
    item: ChatContextOverview["excluded"][number],
  ): HTMLElement => {
    const row = h("article", {
      class: "capability-context-exclusion",
      dataset: { exclusionId: item.id },
    });
    row.append(
      h(
        "div",
        { class: "capability-context-exclusion-head" },
        h("p", {
          class: "capability-context-exclusion-label",
          text: item.label,
        }),
        badge("不会带入", "muted"),
      ),
      h("p", {
        class: "capability-context-exclusion-reason",
        text: item.reason,
      }),
    );
    return row;
  };

  const renderChatContext = (overview: ChatContextOverview | undefined): void => {
    contextActionTarget = undefined;
    if (!overview) {
      chatContextCard.dataset.state = "unavailable";
      contextBadge.textContent = "尚未同步";
      contextBadge.className = "badge muted";
      contextRole.textContent = "对话主体：尚未同步";
      contextModel.textContent = "模型：尚未同步";
      contextAgent.textContent = "Agent 观察来源：尚未同步";
      contextFallback.hidden = false;
      contextSourcesSection.hidden = true;
      contextExcludedSection.hidden = true;
      contextNext.hidden = true;
      contextSources.replaceChildren();
      contextExcluded.replaceChildren();
      delete chatContextCard.dataset.agentState;
      return;
    }
    contextFallback.hidden = true;
    contextSourcesSection.hidden = false;
    contextExcludedSection.hidden = false;
    const sources = overview.sources.filter((source) => source.id !== "proactive-screen");
    const profile = sources.find((source) => source.id === "profile");
    const coreReady = profile?.state === "included";
    const hasBlocked = sources.some((source) => source.state === "blocked");
    const hasEmpty = sources.some((source) => source.state === "empty");
    const state = !coreReady ? "unavailable" : hasBlocked ? "partial" : "ready";
    chatContextCard.dataset.state = state;
    if (state === "ready") {
      contextBadge.textContent = hasEmpty ? "已就绪 · 部分为空" : "已就绪";
      contextBadge.className = hasEmpty ? "badge muted" : "badge accent";
    } else if (state === "partial") {
      contextBadge.textContent = "部分不可用";
      contextBadge.className = "badge default";
    } else {
      contextBadge.textContent = "不可用";
      contextBadge.className = "badge warning";
    }
    contextRole.textContent = `对话主体：Lumi · ${overview.roleName ?? "尚未激活数字人"}`;
    contextModel.textContent = overview.modelName
      ? `模型：${overview.modelName}${overview.modelBaseUrl ? ` · ${overview.modelBaseUrl}` : ""}`
      : "模型：未配置";
    const agentLabel = overview.agentName ?? "未接入 Agent";
    const agentStateText = overview.agentState
      ? contextAgentStateCopy[overview.agentState] ?? overview.agentState
      : "状态未知";
    const sessionCount =
      overview.agentState === "active" && overview.activeSessionCount !== undefined
        ? ` · ${overview.activeSessionCount} 个活跃会话`
        : "";
    contextAgent.textContent = `Agent 观察来源：${agentLabel} · ${agentStateText}${sessionCount}`;
    if (overview.agentState) chatContextCard.dataset.agentState = overview.agentState;
    else delete chatContextCard.dataset.agentState;

    const sourceRows = sources.map(renderContextSource);
    if (sourceRows.length === 0) {
      sourceRows.push(
        h("div", { class: "capability-empty" }, help("主进程没有返回任何上下文字段。")),
      );
    }
    contextSources.replaceChildren(...sourceRows);
    contextExcluded.replaceChildren(...overview.excluded.map(renderContextExclusion));

    contextActionTarget = hasBlocked ? overview.nextAction : undefined;
    contextNext.hidden = !contextActionTarget;
    if (contextActionTarget) {
      contextNextCopy.textContent = `按当前阻断原因，建议先处理：${contextActionTarget.label}`;
      const label = contextAction.querySelector<HTMLSpanElement>("span");
      if (label) label.textContent = contextActionTarget.label;
      else contextAction.textContent = contextActionTarget.label;
    }
  };

  // ── 主动性总控 ────────────────────────────────────────

  let proactivePaused = false;
  let proactiveBusy = false;
  const syncProactiveControls = (): void => {
    const enabled = latestStatus?.proactive?.enabled === true;
    proactivePause.disabled = proactiveBusy || !enabled;
    proactiveIgnore.disabled = proactiveBusy || !enabled;
    proactiveInterval.disabled = proactiveBusy || !enabled;
    readinessAction.disabled = proactiveBusy;
  };
  const proactiveStateBadge = badge("已关闭", "muted");
  const proactiveSettings = button({
    id: "cap-proactive-settings",
    label: "权限设置",
    variant: "field",
    onClick: () => ctx.go("settings", "permissions"),
  });
  const proactiveNote = h("p", {
    id: "cap-proactive-note",
    class: "model-help",
    text: "权限与主动性统一在「设置 → 权限」维护；数字人只会在确定性机会里尝试行动，硬条件与性格仍会逐层裁决。",
  });
  const proactiveReadiness = h("div", {
    id: "cap-proactive-readiness",
    class: "capability-readiness",
    ariaLabel: "主动能力准备情况",
  });
  const readinessSteps = h("ol", {
    id: "cap-readiness-steps",
    class: "capability-readiness-steps",
    ariaLabel: "主动观察准备步骤",
  });
  const readinessNext = h("p", {
    id: "cap-readiness-next",
    class: "capability-readiness-next",
    role: "status",
  });
  let readinessActionHandler: () => void = () => undefined;
  const readinessAction = button({
    id: "cap-readiness-action",
    label: "权限设置",
    variant: "field",
    onClick: () => readinessActionHandler(),
  });
  const proactiveFeedback = h("p", {
    id: "cap-proactive-feedback",
    class: "diagnostics-feedback",
    role: "status",
    hidden: true,
  });
  const proactivePause = button({
    id: "cap-proactive-pause",
    label: "暂停本次主动",
    variant: "field",
    onClick: () => {
      if (proactiveBusy) return;
      proactiveBusy = true;
      syncProactiveControls();
      void ctx.bridge
        .setProactivePaused(!proactivePaused, latestStatus?.roleStamp)
        .then((status) => {
          if (status.proactive) applyProactive(status.proactive);
        })
        .catch((error) => {
          proactiveFeedback.textContent = `切换暂停失败：${error instanceof Error ? error.message : String(error)}`;
          proactiveFeedback.className = "diagnostics-feedback error";
          proactiveFeedback.hidden = false;
        })
        .finally(() => {
          proactiveBusy = false;
          syncProactiveControls();
        });
    },
  });
  const proactiveIgnore = button({
    id: "cap-proactive-ignore",
    label: "忽略这次",
    variant: "field",
    onClick: () => {
      if (proactiveBusy) return;
      proactiveBusy = true;
      syncProactiveControls();
      void ctx.bridge
        .ignoreProactive(latestStatus?.roleStamp)
        .then((status) => {
          if (status.proactive) applyProactive(status.proactive);
          proactiveFeedback.textContent = "已忽略这次机会，稍后再试。";
          proactiveFeedback.className = "diagnostics-feedback ok";
          proactiveFeedback.hidden = false;
        })
        .catch((error) => {
          proactiveFeedback.textContent = `忽略失败：${error instanceof Error ? error.message : String(error)}`;
          proactiveFeedback.className = "diagnostics-feedback error";
          proactiveFeedback.hidden = false;
        })
        .finally(() => {
          proactiveBusy = false;
          syncProactiveControls();
        });
    },
  });
  // 定时主动观察间隔：0 = 只靠“刚回来”等生命周期机会。
  const proactiveInterval = h("select", {
    id: "cap-proactive-interval",
    class: "text-input",
    ariaLabel: "定时主动观察间隔",
  });
  for (const [value, label] of [
    ["0", "只在回来时（不定时）"],
    ["5", "每 5 分钟"],
    ["15", "每 15 分钟"],
    ["30", "每 30 分钟"],
    ["60", "每 60 分钟"],
  ] as const) {
    const option = h("option", { text: label });
    option.value = value;
    proactiveInterval.append(option);
  }
  proactiveInterval.addEventListener("change", () => {
    const minutes = Number(proactiveInterval.value) || 0;
    if (proactiveBusy) return;
    proactiveBusy = true;
    syncProactiveControls();
    void ctx.bridge
      .setProactiveInterval(minutes)
      .then((status) => {
        if (status.proactive) applyProactive(status.proactive);
      })
      .catch((error) => {
        if (latestStatus?.proactive) applyProactive(latestStatus.proactive);
        ctx.toast(
          `设置定时观察失败：${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      })
      .finally(() => {
        proactiveBusy = false;
        syncProactiveControls();
      });
  });
  const proactiveControls = h(
    "div",
    { class: "proactive-actions" },
    h("span", { class: "setting-sub", text: "定时主动观察" }),
    proactiveInterval,
    proactivePause,
    proactiveIgnore,
  );
  const proactiveCard = sectionBlock(
    "settings-group capability-proactive-card",
    h(
      "div",
      { class: "authorization-head" },
      h(
        "div",
        {},
        sectionLabel("主动陪伴"),
        help("数字人何时可以主动观察、靠近或开口；权限开关已统一到设置页。"),
      ),
      h(
        "div",
        { class: "capability-proactive-control" },
        proactiveStateBadge,
        proactiveSettings,
      ),
    ),
    proactiveNote,
    proactiveReadiness,
    h(
      "div",
      { class: "capability-readiness-guide" },
      readinessSteps,
      readinessNext,
      readinessAction,
    ),
    proactiveControls,
    proactiveFeedback,
  );
  const proactiveReasonText: Record<string, string> = {
    accepted: "已通过",
    below_threshold: "性格阈值没有通过",
    proposal_declined: "模型这次选择不行动",
    no_action: "模型这次选择不行动",
    paused: "本次会话已暂停",
    silent: "正在安静",
    interacting: "你正在交互",
    ignored: "刚被忽略",
    cooldown: "还在冷却",
    unauthorized: "屏幕观察权限不可用",
    unavailable: "能力暂时不可用",
    stale: "这次机会已经过期",
    vision_unavailable: "视觉能力未通过检查",
    observe_not_connected: "观察链路未接通",
    target_invalid: "当前主显示器不可用",
    target_unknown: "暂时无法确认当前屏幕",
    provider_failed: "屏幕画面获取失败",
    observe_empty: "没有取得可用的画面摘要",
    model_mismatch: "屏幕观察绑定已失效，请重新开关权限",
    multiple_authorizations: "屏幕观察状态异常，请重新开关权限",
    proactive_not_allowed: "当前屏幕观察权限未允许主动观察",
    proactive_disabled: "主动陪伴权限已关闭",
    no_role: "没有当前数字人",
    no_authorization: "屏幕观察尚未就绪",
    permission_disabled: "设置中的屏幕观察已关闭",
    screen_permission: "系统屏幕录制权限未开启",
    observation_unavailable: "观察网关暂时不可用",
    ignored_by_user: "你刚刚忽略了这次",
    timeout: "模型响应超时",
    unavailable_model: "模型不可用",
    too_large: "画面或模型响应超过大小限制",
    busy: "模型调用正忙",
    blocked_by_agent: "已接入 Agent 正在处理",
    redirect: "模型服务返回了重定向，已拒绝",
    http_error: "模型服务返回错误",
    invalid_response: "模型响应格式无效",
    invalid_proposal: "模型方案未通过结构校验",
    budget: "已达本轮调用上限，稍后再试",
    no_opportunity: "暂时没有适合主动交流的情境",
    cancelled: "这次主动行动已取消",
  };

  const renderProactiveReadiness = (status: DebugStatus): void => {
    const model = status.model;
    const modelCap = (key: "text" | "structured" | "vision") => model?.capabilities[key].status;
    const modelReady =
      Boolean(model?.configured) &&
      modelCap("text") === "verified" &&
      modelCap("structured") === "verified";
    const visionStatus = modelCap("vision");
    const visionReady = visionStatus === "verified";
    const interval = status.proactive?.intervalMin ?? 0;
    const activeRole = status.roleInstances?.find((item) => item.active);
    const screenObservationAllowed =
      status.settings.permissions?.screenObservation !== false;
    const screenPermission = status.capabilities?.window.screenPermission;
    const captureReady = status.capabilities?.window.captureReady === true;
    const systemScreenReady =
      (screenPermission === "granted" || screenPermission === "not-required") &&
      captureReady;
    const proactiveEnabled = status.proactive?.enabled === true;
    const proactivePaused = proactiveEnabled && status.proactive?.paused === true;
    const steps = [
      {
        label: "激活数字人",
        detail: activeRole ? `${activeRole.identityName || activeRole.packageName} 正在使用` : "先选择一位数字人",
        ready: Boolean(activeRole),
      },
      {
        label: "配置模型",
        detail: !model?.configured
          ? "先完成模型连接"
          : modelReady
            ? "文本与结构化能力已验证"
            : "验证文本与结构化能力",
        ready: modelReady,
      },
      {
        label: "完成看图测试",
        detail:
          visionStatus === "verified"
            ? "视觉能力已验证"
            : visionStatus === "failed"
              ? "模型未通过图片理解测试"
              : "还未验证图片理解能力",
        ready: visionReady,
      },
      {
        label: "屏幕观察权限",
        detail: screenObservationAllowed
          ? "设置中已允许读取当前屏幕"
          : "请到「设置 → 权限」开启屏幕观察",
        ready: screenObservationAllowed,
      },
      {
        label: "系统录屏权限",
        detail: systemScreenReady
          ? "系统屏幕录制与捕获层已就绪"
          : screenPermission === "denied" ||
              screenPermission === "not-determined" ||
              screenPermission === "restricted"
            ? "请在系统设置中允许 Lumi 录制屏幕"
            : "系统捕获层尚未就绪，请检查屏幕录制权限",
        ready: systemScreenReady,
      },
      {
        label: "主动陪伴权限",
        detail: proactiveEnabled
          ? proactivePaused
            ? "权限已开启 · 本次会话已暂停"
            : "主动陪伴权限已开启"
          : "请到「设置 → 权限」开启主动陪伴",
        ready: proactiveEnabled,
      },
    ];
    readinessSteps.replaceChildren(
      ...steps.map((step, index) => {
        const row = h("li", {
          class: `capability-readiness-step${step.ready ? " ready" : ""}`,
          dataset: { ready: String(step.ready) },
        });
        row.append(
          h("span", { class: "capability-readiness-index", text: String(index + 1) }),
          h("span", { class: "capability-readiness-label", text: step.label }),
          h("span", { class: "capability-readiness-detail", text: step.detail }),
          badge(step.ready ? "就绪" : "待完成", step.ready ? "accent" : "warning"),
        );
        return row;
      }),
    );
    const nextStep = steps.find((step) => !step.ready);
    const remainingSteps = steps.filter((step) => !step.ready).length;
    proactiveReadiness.replaceChildren(
      badge(
        remainingSteps === 0
          ? proactivePaused
            ? "准备完成 · 本次已暂停"
            : "准备完成"
          : `还需完成 ${remainingSteps} 项`,
        remainingSteps === 0 && !proactivePaused ? "accent" : "warning",
      ),
      badge(interval > 0 ? `每 ${interval} 分钟观察` : "只在回来时观察", "default"),
    );
    readinessNext.textContent = nextStep
      ? `下一步：${nextStep.label}。`
      : proactivePaused
        ? "准备完成；本次会话已暂停，可从下方恢复主动。"
        : "准备完成；Lumi 会按当前权限和主动性设置参与互动。";
    readinessAction.hidden = !nextStep;
    if (nextStep?.label === "激活数字人") {
      readinessAction.querySelector("span")!.textContent = "前往数字人设置";
      readinessActionHandler = () => ctx.go("library", "digital-humans");
    } else if (nextStep?.label === "配置模型" || nextStep?.label === "完成看图测试") {
      readinessAction.querySelector("span")!.textContent = "打开模型设置";
      readinessActionHandler = () => ctx.go("settings", "model");
    } else {
      readinessAction.querySelector("span")!.textContent = "权限设置";
      readinessActionHandler = () => ctx.go("settings", "permissions");
    }
  };

  const applyProactive = (proactive: ProactiveStatus): void => {
    proactivePaused = proactive.paused;
    syncProactiveControls();
    proactiveStateBadge.textContent = !proactive.enabled
      ? "已关闭"
      : proactive.paused
        ? "已暂停"
        : "已开启";
    proactiveStateBadge.className = `badge ${
      !proactive.enabled ? "muted" : proactive.paused ? "warning" : "accent"
    }`;
    proactivePause.querySelector("span")!.textContent = proactive.paused
      ? "恢复主动"
      : "暂停本次主动";
    proactiveInterval.value = String(proactive.intervalMin ?? 0);
    const last = proactive.last;
    const lastAt = last ? dateTimeOf(last.at) : "";
    const lastReason = last
      ? proactiveReasonText[last.reason] ?? "这次主动行动未完成"
      : "";
    const lastSummary = last?.summary
      ? last.ok
        ? ` 上次 ${lastAt} 画面摘要：${last.summary}`
        : ` 上次 ${lastAt} 已分析画面但未开口：${lastReason}。画面摘要：${last.summary}`
      : "";
    if (!proactive.enabled) {
      proactiveNote.textContent = `权限设置中已关闭「主动陪伴」：数字人不会主动观察或开口。${lastSummary}`;
      return;
    }
    if (proactive.paused) {
      proactiveNote.textContent = `本次会话已暂停：不会再主动；重启或恢复后重新开始。${lastSummary}`;
      return;
    }
    if (!proactive.last) {
      proactiveNote.textContent = "已开启：等待下一次“刚回来”或定时观察的机会。";
      return;
    }
    if (proactive.last.ok) {
      proactiveNote.textContent = `已开启 · 上次 ${lastAt} 主动执行了 ${proactive.last.actionId ?? "一个动作"}${proactive.last.summary ? `：${proactive.last.summary}` : "。"}`;
    } else if (proactive.last.summary) {
      proactiveNote.textContent = `已开启 · 上次 ${lastAt} 已分析画面但未开口：${lastReason}。画面摘要：${proactive.last.summary}`;
    } else {
      proactiveNote.textContent = `已开启 · 上次 ${lastAt} 没有行动：${lastReason}。`;
    }
  };

  // ── 可用动作 ───────────────────────────────────────────

  let capabilityState: CapabilityOverview | undefined;
  const actionsList = h("div", { class: "capability-list", id: "cap-actions" });
  const windowNote = h("p", {
    class: "model-help",
    id: "cap-window-note",
  });
  const capabilityPanel = h(
    "div",
    { class: "capability-panel", dataset: { capabilityPanel: "capability" } },
    sectionBlock(
      "settings-group",
      h(
        "div",
        { class: "authorization-head" },
        h(
          "div",
          {},
          sectionLabel("可用动作"),
          help("模型只能从已登记动作里提出方案，不能发明动作名或指定任意窗口。"),
        ),
      ),
      divider(),
      actionsList,
      windowNote,
    ),
  );

  // ── MCP 配置 ───────────────────────────────────────────

  let mcpServers: McpServerConfigView[] = [];
  let mcpListKey = "";
  let editingMcpId: string | undefined;
  let armedMcpId: string | undefined;
  let armedMcpTimer: number | undefined;
  const mcpRemoveButtons = new Map<string, HTMLButtonElement>();
  const mcpVerifications = new Map<
    string,
    { endpoint: string; transport: McpServerTransport; result: McpVerificationResult }
  >();
  const mcpVerifying = new Set<string>();
  let officialState: { name: string; status: "ready" | "unavailable" } = {
    name: "lingwu-window",
    status: "ready",
  };
  const officialMcpRow = h("div", { class: "capability-row" });
  const mcpNameInput = h("input", {
    id: "cap-mcp-name",
    class: "text-input",
    type: "text",
    ariaLabel: "MCP 配置名称",
  });
  mcpNameInput.placeholder = "例如：本地文件索引";
  const mcpTransportSelect = h("select", {
    id: "cap-mcp-transport",
    class: "text-input",
    ariaLabel: "MCP 传输方式",
  });
  for (const transport of ["http", "stdio"] as McpServerTransport[]) {
    const option = h("option", { text: transport === "http" ? "HTTP / HTTPS" : "stdio（仅登记）" });
    option.value = transport;
    mcpTransportSelect.append(option);
  }
  const mcpEndpointInput = h("input", {
    id: "cap-mcp-endpoint",
    class: "text-input",
    type: "text",
    ariaLabel: "MCP 地址或启动命令",
  });
  mcpEndpointInput.placeholder = "https://example.com/mcp";
  const syncMcpEndpointHint = (): void => {
    const stdio = mcpTransportSelect.value === "stdio";
    mcpEndpointInput.placeholder = stdio
      ? "node ./my-mcp-server.js"
      : "https://example.com/mcp";
  };
  mcpTransportSelect.addEventListener("change", syncMcpEndpointHint);
  syncMcpEndpointHint();
  const mcpFeedback = h("p", {
    class: "diagnostics-feedback",
    id: "cap-mcp-feedback",
    role: "status",
    hidden: true,
  });
  const mcpAddBtn = button({
    id: "cap-mcp-add",
    label: "添加配置",
    variant: "primary",
    onClick: () => void submitMcpConfiguration(),
  });
  const mcpAddLabel = mcpAddBtn.querySelector<HTMLSpanElement>("span");
  if (!mcpAddLabel) throw new Error("缺 MCP 提交按钮文案");
  const mcpCancelBtn = button({
    id: "cap-mcp-cancel",
    label: "取消编辑",
    variant: "ghost",
    onClick: () => resetMcpForm(),
  });
  mcpCancelBtn.hidden = true;
  const mcpFormActions = h("div", { class: "mcp-form-actions" });
  mcpFormActions.append(mcpAddBtn, mcpCancelBtn);
  const mcpList = h("div", { id: "cap-mcp-list", class: "mcp-list" });

  const setMcpFeedback = (text: string, tone?: "ok" | "error"): void => {
    mcpFeedback.textContent = text;
    mcpFeedback.classList.toggle("ok", tone === "ok");
    mcpFeedback.classList.toggle("error", tone === "error");
    mcpFeedback.hidden = !text;
  };

  function resetMcpForm(): void {
    editingMcpId = undefined;
    mcpNameInput.value = "";
    mcpTransportSelect.value = "http";
    mcpEndpointInput.value = "";
    syncMcpEndpointHint();
    mcpAddLabel!.textContent = "添加配置";
    mcpCancelBtn.hidden = true;
    mcpFormActions.classList.remove("editing");
  }

  function startEditingMcp(server: McpServerConfigView): void {
    editingMcpId = server.id;
    mcpNameInput.value = server.name;
    mcpTransportSelect.value = server.transport;
    mcpEndpointInput.value = server.endpoint;
    syncMcpEndpointHint();
    mcpAddLabel!.textContent = "保存修改";
    mcpCancelBtn.hidden = false;
    mcpFormActions.classList.add("editing");
    setMcpFeedback(`正在编辑「${server.name}」；保存后需重新测试连通性。`);
    mcpNameInput.focus();
  }

  async function submitMcpConfiguration(): Promise<void> {
    if (mcpAddBtn.disabled) return;
    const name = mcpNameInput.value.trim();
    const transport = mcpTransportSelect.value as McpServerTransport;
    const endpoint = mcpEndpointInput.value.trim();
    if (!name || !endpoint) {
      setMcpFeedback("请填写名称和地址或启动命令。", "error");
      return;
    }
    mcpAddBtn.disabled = true;
    setMcpFeedback("");
    try {
      const editingId = editingMcpId;
      const next = editingId
        ? await ctx.bridge.updateMcpServer(editingId, { name, transport, endpoint })
        : await ctx.bridge.addMcpServer({ name, transport, endpoint });
      if (editingId) mcpVerifications.delete(editingId);
      if (next.capabilities) {
        capabilityState = next.capabilities;
        mcpListKey = "";
        renderMcp(next.capabilities);
      }
      resetMcpForm();
      setMcpFeedback(
        transport === "stdio"
          ? "配置已保存。stdio 当前仅登记，不启动命令，也不支持连通测试。"
          : `${editingId ? "修改" : "配置"}已保存。可点击「连通测试」验证握手与只读能力发现；测试不会注册工具或执行动作。`,
        "ok",
      );
    } catch (error) {
      setMcpFeedback(
        `${editingMcpId ? "保存修改" : "添加"}失败：${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } finally {
      mcpAddBtn.disabled = false;
    }
  }

  const applyMcpPatch = async (
    server: McpServerConfigView,
    patch: { enabled?: boolean },
  ): Promise<void> => {
    try {
      const next = await ctx.bridge.updateMcpServer(server.id, patch);
      if (patch.enabled === false) mcpVerifications.delete(server.id);
      if (next.capabilities) {
        capabilityState = next.capabilities;
        mcpListKey = "";
        renderMcp(next.capabilities);
      }
      setMcpFeedback(
        patch.enabled
          ? "已启用这份配置；可点击「连通测试」验证握手，测试通过也不会自动执行。"
          : "已停用这份配置；它不会参与后续 MCP 连接。",
        "ok",
      );
    } catch (error) {
      setMcpFeedback(
        `更新失败：${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  };
  const setMcpRemoveLabel = (serverId: string, text: string): void => {
    const control = mcpRemoveButtons.get(serverId);
    if (!control) return;
    const label = control.querySelector<HTMLSpanElement>("span");
    if (label) label.textContent = text;
    else control.textContent = text;
  };
  const resetMcpRemoveArm = (): void => {
    if (armedMcpTimer !== undefined) {
      window.clearTimeout(armedMcpTimer);
      armedMcpTimer = undefined;
    }
    if (armedMcpId) setMcpRemoveLabel(armedMcpId, "移除");
    armedMcpId = undefined;
  };
  const removeMcpConfiguration = async (server: McpServerConfigView): Promise<void> => {
    if (armedMcpId !== server.id) {
      resetMcpRemoveArm();
      armedMcpId = server.id;
      setMcpRemoveLabel(server.id, "再点一次移除");
      armedMcpTimer = window.setTimeout(() => {
        resetMcpRemoveArm();
      }, 3200);
      setMcpFeedback(`再点一次确认移除「${server.name}」；只删除本机登记。`);
      return;
    }
    resetMcpRemoveArm();
    try {
      const next = await ctx.bridge.removeMcpServer(server.id);
      mcpVerifications.delete(server.id);
      if (next.capabilities) {
        capabilityState = next.capabilities;
        mcpListKey = "";
        renderMcp(next.capabilities);
      }
      if (editingMcpId === server.id) resetMcpForm();
      setMcpFeedback("已移除这份 MCP 配置。", "ok");
    } catch (error) {
      setMcpFeedback(
        `移除失败：${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  };
  const verifyMcpConfiguration = async (server: McpServerConfigView): Promise<void> => {
    if (mcpVerifying.has(server.id)) return;
    mcpVerifying.add(server.id);
    mcpListKey = "";
    if (capabilityState) renderMcp(capabilityState);
    setMcpFeedback(`正在由主进程测试「${server.name}」的连通与协议握手…`);
    try {
      const result = await ctx.bridge.verifyMcpServer(server.id);
      const current = mcpServers.find((item) => item.id === server.id);
      if (
        !current ||
        current.endpoint !== server.endpoint ||
        current.transport !== server.transport
      ) {
        return;
      }
      mcpVerifications.set(server.id, {
        endpoint: server.endpoint,
        transport: server.transport,
        result,
      });
      setMcpFeedback(`「${server.name}」${result.message}`, result.ok ? "ok" : "error");
    } catch (error) {
      const current = mcpServers.find((item) => item.id === server.id);
      if (
        !current ||
        current.endpoint !== server.endpoint ||
        current.transport !== server.transport
      ) {
        return;
      }
      const failed: McpVerificationResult = {
        ok: false,
        code: "network",
        message: `连通测试失败：${error instanceof Error ? error.message : String(error)}`,
        checkedAt: Date.now(),
      };
      mcpVerifications.set(server.id, {
        endpoint: server.endpoint,
        transport: server.transport,
        result: failed,
      });
      setMcpFeedback(`「${server.name}」${failed.message}`, "error");
    } finally {
      mcpVerifying.delete(server.id);
      mcpListKey = "";
      if (capabilityState) renderMcp(capabilityState);
    }
  };
  const renderMcp = (cap: CapabilityOverview): void => {
    officialState = cap.mcp.official;
    mcpServers = cap.mcp.servers ?? [];
    if (editingMcpId && !mcpServers.some((item) => item.id === editingMcpId)) resetMcpForm();
    for (const [id, entry] of mcpVerifications) {
      const current = mcpServers.find((item) => item.id === id);
      if (
        !current ||
        current.endpoint !== entry.endpoint ||
        current.transport !== entry.transport
      ) {
        mcpVerifications.delete(id);
      }
    }
    officialMcpRow.replaceChildren(
      h(
        "div",
        { class: "capability-copy" },
        h("p", { class: "setting-title", text: "官方 · 本机窗口观察网关" }),
        h(
          "p",
          {
            class: "setting-sub",
            text: `只暴露受限能力 window.observe，不向模型提供截图原工具。当前状态：${officialState.name}。`,
          },
        ),
      ),
      badge(officialState.status === "ready" ? "已接入" : "不可用", officialState.status === "ready" ? "accent" : "muted"),
    );
    const verifyKey = mcpServers
      .map((item) => {
        if (mcpVerifying.has(item.id)) return `${item.id}:run`;
        const result = mcpVerifications.get(item.id)?.result;
        return result
          ? `${item.id}:${result.ok ? "ok" : "fail"}:${result.checkedAt}:${result.message}`
          : `${item.id}:none`;
      })
      .join("|");
    const nextKey = `${mcpServers
      .map(
        (item) =>
          `${item.id}|${item.name}|${item.transport}|${item.endpoint}|${item.enabled ? 1 : 0}|${item.state}`,
      )
      .join("~")}~${verifyKey}`;
    if (nextKey === mcpListKey) return;
    resetMcpRemoveArm();
    mcpListKey = nextKey;
    mcpRemoveButtons.clear();
    mcpList.replaceChildren();
    if (mcpServers.length === 0) {
      mcpList.append(
        h(
          "div",
          { class: "capability-empty" },
          h("p", { class: "setting-title", text: "还没有自定义 MCP 配置" }),
          help("添加 HTTP(S) MCP 地址后可做连通测试与只读能力发现；stdio 仅登记，不执行命令。"),
        ),
      );
      return;
    }
    for (const server of mcpServers) {
      const row = h("article", {
        class: `mcp-server-row${server.enabled ? "" : " disabled"}`,
        dataset: { mcpId: server.id, state: server.state },
      });
      const copy = h("div", { class: "capability-copy" });
      copy.append(
        h("p", { class: "setting-title", text: server.name }),
        h("p", {
          class: "setting-sub",
          text: `${server.transport.toUpperCase()} · ${server.endpoint}`,
        }),
      );
      const verification = mcpVerifications.get(server.id)?.result;
      if (mcpVerifying.has(server.id)) {
        copy.append(
          h("p", {
            class: "mcp-verify-result pending",
            dataset: { mcpResult: "pending" },
            text: "正在由主进程测试握手与只读能力发现…",
          }),
        );
      } else if (verification) {
        copy.append(
          h("p", {
            class: `mcp-verify-result ${verification.ok ? "ok" : "error"}`,
            dataset: { mcpResult: verification.ok ? "ok" : "error" },
            text: verification.message,
          }),
        );
      } else if (server.transport === "stdio") {
        copy.append(
          h("p", {
            class: "mcp-verify-result muted",
            dataset: { mcpResult: "stdio" },
            text: "stdio 配置仅登记，不启动本机命令；当前只验证 HTTP(S) MCP。",
          }),
        );
      }
      const actions = h("div", { class: "mcp-server-actions" });
      const removeBtn = button({
        label: "移除",
        variant: "link",
        onClick: () => void removeMcpConfiguration(server),
      });
      mcpRemoveButtons.set(server.id, removeBtn);
      const statusBadge = !server.enabled
        ? badge("已停用", "muted")
        : mcpVerifying.has(server.id)
          ? badge("测试中", "default")
          : verification?.ok
            ? badge("握手通过", "accent")
            : verification
              ? badge("测试失败", "warning")
              : badge("未连接", "warning");
      actions.append(statusBadge);
      if (server.transport === "http") {
        const verifyBtn = button({
          label: mcpVerifying.has(server.id) ? "测试中…" : "连通测试",
          variant: "field",
          onClick: () => void verifyMcpConfiguration(server),
        });
        verifyBtn.disabled = mcpVerifying.has(server.id) || !server.enabled;
        if (!server.enabled) verifyBtn.title = "先启用配置再测试";
        actions.append(verifyBtn);
      }
      actions.append(
        button({
          label: "编辑",
          variant: "link",
          onClick: () => startEditingMcp(server),
        }),
        button({
          label: server.enabled ? "停用配置" : "启用配置",
          variant: "field",
          onClick: () => void applyMcpPatch(server, { enabled: !server.enabled }),
        }),
        removeBtn,
      );
      row.append(copy, actions);
      mcpList.append(row);
    }
  };
  const mcpPanel = h(
    "div",
    { class: "capability-panel", dataset: { capabilityPanel: "mcp" } },
    sectionBlock(
      "settings-group",
      h(
        "div",
        { class: "authorization-head" },
        h(
          "div",
          {},
          sectionLabel("官方 MCP 网关"),
          help("内置能力也经由统一 MCP 层登记；客户端只能拿抽象后的受限能力。"),
        ),
      ),
      h("div", { class: "capability-list" }, officialMcpRow),
    ),
    sectionBlock(
      "settings-group",
      h(
        "div",
        { class: "authorization-head" },
        h(
          "div",
          {},
          sectionLabel("自定义 MCP 配置"),
          help("HTTP(S) 配置支持连通测试、协议握手与只读能力发现；stdio 仅登记，不执行启动命令。发现结果不会自动注册为动作。"),
        ),
      ),
      h(
        "div",
        { class: "mcp-form" },
        h(
          "label",
          { class: "mcp-field" },
          h("span", { class: "observer-control-label", text: "名称" }),
          mcpNameInput,
        ),
        h(
          "label",
          { class: "mcp-field" },
          h("span", { class: "observer-control-label", text: "传输" }),
          mcpTransportSelect,
        ),
        h(
          "label",
          { class: "mcp-field mcp-field-wide" },
          h("span", { class: "observer-control-label", text: "地址 / 启动命令" }),
          mcpEndpointInput,
        ),
        mcpFormActions,
      ),
      mcpFeedback,
      divider(),
      mcpList,
      h("div", { class: "capability-boundary-note" },
        h("details", { class: "capability-boundary-details" },
          h("summary", { text: "安全与连接边界" }),
          help("连通测试只执行一次性握手和只读能力发现；不调用工具、不读取资源正文、不注册模型动作、不保存密钥。远程地址必须使用 HTTPS（本机 localhost 除外）；stdio 只登记、不执行命令；第三方外部写操作仍关闭。"),
        ),
      ),
    ),
  );

  // ── 分区切换与刷新 ─────────────────────────────────────

  const panels: Record<CapabilityTab, HTMLElement> = {
    capability: capabilityPanel,
    mcp: mcpPanel,
  };
  const showPanel = (key: CapabilityTab): void => {
    for (const [name, panel] of Object.entries(panels)) panel.hidden = name !== key;
  };
  const tabs = segmented<CapabilityTab>({
    value: "capability",
    ariaLabel: "能力分区",
    options: [
      { value: "capability", label: "能力清单" },
      { value: "mcp", label: "MCP" },
    ],
    onChange: showPanel,
  });
  showPanel("capability");
  const selectPanel = (key: CapabilityTab): void => {
    tabs.set(key);
    showPanel(key);
  };

  body.append(
    chatContextCard,
    proactiveCard,
    h("div", { class: "capability-tabs" }, tabs.el),
    capabilityPanel,
    mcpPanel,
  );
  el.append(header.el, body);

  const actionKindLabel: Record<string, string> = {
    observe: "观察",
    connect: "连接",
    play: "表达",
  };
  const renderActions = (cap: CapabilityOverview): void => {
    actionsList.replaceChildren();
    for (const action of cap.actions) {
      const row = h("div", { class: "capability-row" });
      const copy = h("div", { class: "capability-copy" });
      copy.append(
        h("p", { class: "setting-title", text: action.label }),
        h("p", { class: "setting-sub", text: action.description }),
        h("p", {
          class: "capability-meta-line",
          text: `${action.id} · ${action.component} · ${actionKindLabel[action.kind] ?? action.kind}`,
        }),
      );
      const tags = h("div", { class: "capability-tags" });
      tags.append(badge(action.origin === "lumi" ? "Lumi 内置" : "MCP", "default"));
      if (action.id === "window.observe") {
        const screenObservationAllowed =
          latestStatus?.settings.permissions?.screenObservation !== false;
        const screenPermission = cap.window.screenPermission;
        const screenReady =
          (screenPermission === "granted" || screenPermission === "not-required") &&
          cap.window.captureReady;
        const visionStatus = latestStatus?.model?.capabilities.vision.status;
        if (!screenObservationAllowed) {
          tags.append(badge("屏幕权限关闭", "warning"));
        }
        if (!screenReady) {
          tags.append(badge("系统录屏未允许", "warning"));
        }
        if (visionStatus !== "verified") {
          tags.append(
            badge(visionStatus === "failed" ? "看图未通过" : "需完成看图测试", "warning"),
          );
        }
        if (screenObservationAllowed && screenReady && visionStatus === "verified") {
          tags.append(
            badge(action.available ? "可观察" : "观察链路未就绪", action.available ? "accent" : "warning"),
          );
        }
      } else {
        tags.append(
          badge(action.available ? "可用" : "关闭", action.available ? "accent" : "muted"),
        );
      }
      row.append(copy, tags);
      actionsList.append(row);
    }
    windowNote.textContent =
      "屏幕观察统一由「设置 → 权限」控制：关闭权限或系统录屏后不会捕获；对话按轮查看，主动观察只在触发机会中运行。画面只进入当轮模型请求并留在内存，不落盘、不进历史。";
  };

  const renderCapability = (cap: CapabilityOverview): void => {
    renderActions(cap);
    renderMcp(cap);
  };

  return {
    el,
    openSection(section) {
      const target =
        section === "mcp"
          ? "mcp"
          : section === "capability" ||
              section === "actions" ||
              section === "authorization" ||
              section === "info" ||
              section === "sources"
            ? "capability"
            : undefined;
      if (target) selectPanel(target);
    },
    update(status: DebugStatus) {
      latestStatus = status;
      renderChatContext(status.capabilities?.chatContext);
      if (status.proactive) {
        applyProactive(status.proactive);
      } else {
        proactiveStateBadge.textContent = "状态未知";
        proactiveStateBadge.className = "badge muted";
        syncProactiveControls();
      }
      renderProactiveReadiness(status);
      const cap = status.capabilities;
      if (!cap) return;
      capabilityState = cap;
      renderCapability(cap);
    },
  };
}
