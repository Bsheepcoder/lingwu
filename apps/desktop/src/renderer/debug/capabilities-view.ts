/**
 * 能力视图：数字人靠什么看世界、如何决策、允许做什么。
 *
 * 四个分区保持同一套信息层级：信息源 → 能力清单与组件 → 观察授权 → MCP。
 * 渲染层只展示声明与状态，不直接执行系统能力或 MCP 命令。
 */

import type {
  AuthorizationView,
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
  ObservationView,
  ProactiveStatus,
  WindowSourceView,
} from "../../shared/ipc";
import {
  badge,
  button,
  card,
  divider,
  h,
  pageHeader,
  segmented,
  toggle,
} from "./components";
import type { ViewContext, ViewInstance } from "./views";

type CapabilityTab = "info" | "capability" | "authorization" | "mcp";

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

/**
 * 跨天时补上日期：授权到期是 24 小时后，只显示 HH:MM 会像已经过期。
 * 今天仍只显示时间，保持卡片紧凑。
 */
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
    note: "对话上下文 · 信息源 · 观察授权 · MCP",
  });
  const body = h("div", { class: "view-scroll capability-body capability-v2" });
  const roleBar = h("section", {
    id: "cap-current-role",
    class: "capability-role-bar",
    ariaLabel: "当前数字人",
  });
  const roleMark = h("span", { class: "capability-role-mark", ariaHidden: "true" });
  const roleCopy = h("div", { class: "capability-role-copy" });
  const roleTitle = h("p", {
    id: "cap-current-role-title",
    class: "capability-role-title",
    text: "尚未激活数字人",
  });
  const roleMeta = h("p", {
    id: "cap-current-role-meta",
    class: "capability-role-meta",
    text: "先到「角色 → 数字人」选择一位；这里的信息与授权会随当前数字人切换。",
  });
  roleCopy.append(roleTitle, roleMeta);
  roleBar.append(roleMark, roleCopy, badge("随数字人切换", "default"));

  const applyRoleContext = (status: DebugStatus): void => {
    const active = status.roleInstances?.find((item) => item.active);
    roleBar.classList.toggle("active", Boolean(active));
    if (!active) {
      roleTitle.textContent = "尚未激活数字人";
      roleMeta.textContent =
        "先到「角色 → 数字人」选择一位；这里的信息与授权会随当前数字人切换。";
      roleBar.removeAttribute("data-role-id");
      return;
    }
    const name = active.identityName || active.packageName || "未命名数字人";
    roleBar.dataset.roleId = active.roleId;
    roleTitle.textContent = `当前数字人 · ${name}`;
    roleMeta.textContent = `${active.packageName} · ${
      active.personaName
        ? `${active.personaName}${active.personaType ? ` · ${active.personaType}` : ""}`
        : "未关联性格"
    } · ${active.identityName ? `身份 ${active.identityName}` : "未定义身份"}`;
  };

  // ── 当前 Agent 的对话上下文 ───────────────────────────

  let contextActionTarget: ChatContextActionView | undefined;
  const contextBadge = badge("尚未同步", "muted");
  const contextRole = h("p", {
    id: "cap-context-role",
    class: "capability-context-meta",
    text: "上下文主体：尚未同步",
  });
  const contextModel = h("p", {
    id: "cap-context-model",
    class: "capability-context-meta",
    text: "模型：尚未同步",
  });
  const contextAgent = h("p", {
    id: "cap-context-agent-meta",
    class: "capability-context-meta",
    text: "当前 Agent：尚未同步",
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
    class: "capability-context-excluded",
  });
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
    h("p", {
      class: "capability-context-section-title",
      text: "明确不会进入这段对话的内容",
    }),
    contextExcluded,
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
  const chatContextCard = card(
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
          text: "当前 Agent 的对话上下文",
        }),
        help("这里直接对应当前角色下一轮实际发给模型的内容；每项都标明来源、带入方式，以及现在为什么不能用。"),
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
      contextRole.textContent = "上下文主体：尚未同步";
      contextModel.textContent = "模型：尚未同步";
      contextAgent.textContent = "当前 Agent：尚未同步";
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
    const profile = overview.sources.find((source) => source.id === "profile");
    const coreReady = profile?.state === "included";
    const hasBlocked = overview.sources.some((source) => source.state === "blocked");
    const hasEmpty = overview.sources.some((source) => source.state === "empty");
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
    contextRole.textContent = `上下文主体：${overview.roleName ?? "未激活数字人"}`;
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
    contextAgent.textContent = `当前 Agent：${agentLabel} · ${agentStateText}${sessionCount}`;
    if (overview.agentState) chatContextCard.dataset.agentState = overview.agentState;
    else delete chatContextCard.dataset.agentState;

    const sources = overview.sources.map(renderContextSource);
    if (sources.length === 0) {
      sources.push(
        h("div", { class: "capability-empty" }, help("主进程没有返回任何上下文字段。")),
      );
    }
    contextSources.replaceChildren(...sources);
    contextExcluded.replaceChildren(...overview.excluded.map(renderContextExclusion));

    contextActionTarget = overview.nextAction;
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
    const enabled = proactiveToggle.el.getAttribute("aria-checked") === "true";
    proactiveToggle.el.disabled = proactiveBusy;
    proactivePause.disabled = proactiveBusy || !enabled;
    proactiveIgnore.disabled = proactiveBusy || !enabled;
    proactiveInterval.disabled = proactiveBusy || !enabled;
    readinessAction.disabled = proactiveBusy;
  };
  const restoreProactiveControls = (): void => {
    if (latestStatus?.proactive) {
      proactiveToggle.set(latestStatus.proactive.enabled);
    }
    syncProactiveControls();
  };
  const proactiveToggle = toggle({
    id: "cap-proactive",
    label: "允许角色主动行动",
    onChange: (on) => {
      if (proactiveBusy) return;
      proactiveBusy = true;
      syncProactiveControls();
      void ctx.bridge
        .setProactive(on)
        .then((status) => {
          if (status.proactive) applyProactive(status.proactive);
        })
        .catch((error) => {
          restoreProactiveControls();
          ctx.toast(
            `切换主动性失败：${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        })
        .finally(() => {
          proactiveBusy = false;
          syncProactiveControls();
        });
    },
  });
  const proactiveStateBadge = badge("已关闭", "muted");
  const proactiveNote = h("p", {
    id: "cap-proactive-note",
    class: "model-help",
    text: "默认关闭。开启后，数字人只会在确定性机会里尝试行动；硬条件、性格与授权仍会逐层裁决。",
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
    label: "前往观察授权",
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
        restoreProactiveControls();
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
  const proactiveCard = card(
    "settings-group capability-proactive-card",
    h(
      "div",
      { class: "authorization-head" },
      h(
        "div",
        {},
        sectionLabel("主动性"),
        help("数字人何时可以主动靠近、观察或开口。"),
      ),
      h("div", { class: "capability-proactive-control" }, proactiveStateBadge, proactiveToggle.el),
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
    unauthorized: "没有可用的窗口授权",
    unavailable: "能力暂时不可用",
    stale: "这次机会已经过期",
    vision_unavailable: "视觉能力未通过检查",
    observe_not_connected: "观察链路未接通",
    target_invalid: "授权窗口已关闭",
    target_unknown: "暂时无法确认窗口",
    provider_failed: "窗口画面获取失败",
    observe_empty: "没有取得可用的画面摘要",
    model_mismatch: "现有授权绑定的是旧模型",
    multiple_authorizations: "存在多个可用授权目标",
    proactive_not_allowed: "当前授权未允许主动观察",
    no_role: "没有当前数字人",
    no_authorization: "没有可用的观察授权",
    screen_permission: "系统屏幕录制权限未开启",
    observation_unavailable: "观察网关暂时不可用",
    ignored_by_user: "你刚刚忽略了这次",
    timeout: "模型响应超时",
    unavailable_model: "模型不可用",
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
    const windowAvailable = status.capabilities?.window.available ?? 0;
    const proactiveReady = status.capabilities?.window.proactiveReady ?? (windowAvailable > 0);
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
        label: "授权观察目标",
        detail: proactiveReady ? "已指定主动观察目标" : "请为当前模型授权一个主动观察目标",
        ready: proactiveReady,
      },
      {
        label: "开启主动性",
        detail: !status.proactive?.enabled
          ? "主动行动当前关闭"
          : status.proactive.paused
            ? "本次会话已暂停"
            : "主动行动已开启",
        ready: Boolean(status.proactive?.enabled && !status.proactive.paused),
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
        remainingSteps === 0 ? "准备完成" : `还需完成 ${remainingSteps} 项`,
        remainingSteps === 0 ? "accent" : "warning",
      ),
      badge(interval > 0 ? `每 ${interval} 分钟观察` : "只在回来时观察", "default"),
    );
    readinessNext.textContent = nextStep
      ? `下一步：${nextStep.label}。`
      : "准备完成；角色会按已授权范围和主动性设置参与互动。";
    readinessAction.hidden = !nextStep || nextStep.label === "开启主动性";
    if (nextStep?.label === "激活数字人") {
      readinessAction.querySelector("span")!.textContent = "前往数字人设置";
      readinessActionHandler = () => ctx.go("library", "digital-humans");
    } else if (nextStep?.label === "配置模型" || nextStep?.label === "完成看图测试") {
      readinessAction.querySelector("span")!.textContent = "打开模型设置";
      readinessActionHandler = () => ctx.go("settings", "model");
    } else {
      readinessAction.querySelector("span")!.textContent = "前往观察授权";
      readinessActionHandler = () => selectPanel("authorization");
    }
  };

  const applyProactive = (proactive: ProactiveStatus): void => {
    proactivePaused = proactive.paused;
    proactiveToggle.set(proactive.enabled);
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
    if (!proactive.enabled) {
      proactiveNote.textContent = "已关闭：数字人不会主动观察或开口。";
      return;
    }
    if (proactive.paused) {
      proactiveNote.textContent = "本次会话已暂停：不会再主动；重启或恢复后重新开始。";
      return;
    }
    if (!proactive.last) {
      proactiveNote.textContent = "已开启：等待下一次“刚回来”或定时观察的机会。";
      return;
    }
    const at = dateTimeOf(proactive.last.at);
    const reason = proactiveReasonText[proactive.last.reason] ?? proactive.last.reason;
    proactiveNote.textContent = proactive.last.ok
      ? `已开启 · 上次 ${at} 主动执行了 ${proactive.last.actionId ?? "一个动作"}${proactive.last.summary ? `：${proactive.last.summary}` : "。"}`
      : `已开启 · 上次 ${at} 没有行动：${reason}。`;
  };

  // ── 信息源 ─────────────────────────────────────────────

  let capabilityState: CapabilityOverview | undefined;
  let observationBusy = false;
  let observationRoleId: string | undefined;
  let observationReset = 0;
  const observationImage = h("img", {
    class: "observation-image",
    id: "cap-observation-image",
  });
  observationImage.alt = "生命周期观察到的已授权窗口";
  observationImage.hidden = true;
  const observationSummary = h("p", {
    class: "setting-title",
    id: "cap-observation-summary",
  });
  const observationMeta = h("p", {
    class: "setting-sub",
    id: "cap-observation-meta",
  });
  const observationEmpty = h("p", {
    class: "model-help",
    id: "cap-observation-empty",
    text: "还没有观察记录。数字人主动选择观察并成功取得画面后，会在这里短暂显示。",
  });
  const observationFeedback = h("p", {
    class: "diagnostics-feedback",
    id: "cap-observation-feedback",
    role: "status",
    hidden: true,
  });
  const observationCapture = button({
    id: "cap-observation-capture",
    label: "模拟观察节点",
    variant: "field",
    onClick: () => void captureObservation(),
  });
  observationCapture.hidden = !ctx.preview;
  observationCapture.title = "仅浏览器 Demo 可见；正式应用由生命周期观察节点触发";
  const observationCard = card(
    "settings-group capability-observation-card",
    h(
      "div",
      { class: "authorization-head" },
      h(
        "div",
        {},
        sectionLabel("最近一次观察"),
        help("只在内存里保留到本次观察失效，不落盘、不进入日志或长期记忆。"),
      ),
      observationCapture,
    ),
    observationImage,
    observationSummary,
    observationMeta,
    observationEmpty,
    observationFeedback,
  );

  const sourceList = h("div", { id: "cap-sources", class: "source-list" });
  const factsList = h("div", { class: "capability-list", id: "cap-facts" });
  const infoPanel = h(
    "div",
    { class: "capability-panel", dataset: { capabilityPanel: "info" } },
    card(
      "settings-group",
      h(
        "div",
        { class: "authorization-head" },
        h(
          "div",
          {},
          sectionLabel("信息源"),
          help("这里列出系统与扩展能力目录；当前对话实际带入哪些来源、为什么不能用，以顶部「当前 Agent 的对话上下文」为准。"),
        ),
      ),
      sourceList,
    ),
    card(
      "settings-group",
      h(
        "div",
        { class: "authorization-head" },
        h(
          "div",
          {},
          sectionLabel("此刻有效的事实"),
          help("每份事实都带来源与有效期；过期内容不会进入下一次模型判断。"),
        ),
      ),
      divider(),
      factsList,
    ),
    observationCard,
  );

  // ── 能力与 Lumi 内置组件 ───────────────────────────────

  const componentList = h("div", { id: "cap-components", class: "component-grid" });
  const actionsList = h("div", { class: "capability-list", id: "cap-actions" });
  const windowNote = h("p", {
    class: "model-help",
    id: "cap-window-note",
  });
  const componentCount = h("span", {
    id: "cap-components-count",
    class: "capability-components-count",
    text: "0 个",
  });
  const componentSummary = h("summary", {
    class: "capability-components-summary",
  });
  const componentSummaryCopy = h("span", { class: "capability-components-copy" });
  componentSummaryCopy.append(
    h("span", { class: "capability-components-title", text: "Lumi 内置组件" }),
    h("span", {
      class: "capability-components-hint",
      text: "决定一次行动如何被理解、裁决、执行与记录",
    }),
  );
  componentSummary.append(componentSummaryCopy, componentCount);
  const componentDetails = h(
    "details",
    { id: "cap-components-details", class: "capability-components-details" },
    componentSummary,
    componentList,
  );
  const capabilityPanel = h(
    "div",
    { class: "capability-panel", dataset: { capabilityPanel: "capability" } },
    card(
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
    card(
      "settings-group capability-components-card",
      componentDetails,
    ),
  );

  // ── 生命周期授权 ───────────────────────────────────────

  let windowItems: WindowSourceView[] = [];
  let authorizationItems: AuthorizationView[] = [];
  let selectedWindow: string | undefined;
  let windowsLoaded = false;
  let authBusy = false;
  let currentCapabilityTab: CapabilityTab = "info";
  let authorizationsRoleId: string | undefined;
  let authorizationLoad = 0;
  let authorizationRefreshPending = false;
  /** 授权范围：指定窗口，或整屏（可截图整个屏幕）。 */
  let grantScope: "window" | "screen" = "window";
  const capScopeSegmented = segmented<"window" | "screen">({
    value: "window",
    ariaLabel: "授权范围",
    options: [
      { value: "window", label: "指定窗口" },
      { value: "screen", label: "整屏" },
    ],
    onChange: (value) => {
      grantScope = value;
      renderCapWindows();
    },
  });
  const capWindowSelect = h("select", {
    id: "cap-window-target",
    class: "text-input binding-select",
    ariaLabel: "可观察窗口",
  });
  const capWindowRefresh = button({
    id: "cap-window-refresh",
    label: "刷新窗口",
    variant: "field",
    onClick: () => void refreshWindows(),
  });
  const capWindowGrant = button({
    id: "cap-window-grant",
    label: "开启持续授权",
    variant: "primary",
    disabled: true,
    onClick: () => void grantSelectedWindow(),
  });
  const allowProactive = toggle({
    id: "cap-grant-proactive",
    label: "允许该目标用于主动观察",
    onChange: () => setAuthFeedback("选择目标并重新授权后生效。", "ok"),
  });
  const grantDestination = h("p", { class: "setting-sub" });
  const capAuthFeedback = h("p", {
    id: "cap-authorization-feedback",
    class: "diagnostics-feedback",
    role: "status",
    hidden: true,
  });
  const capAuthList = h("div", {
    class: "authorization-list",
    id: "cap-authorization-list",
  });
  const capPermissionList = h("div", {
    class: "capability-list capability-permission",
    hidden: true,
  });
  const capPermissionBadge = badge("", "muted");
  const capPermissionSub = h("p", { class: "setting-sub" });
  const capOpenSettings = button({
    id: "cap-open-screen-settings",
    label: "打开系统设置",
    variant: "field",
    onClick: () => ctx.bridge.openScreenSettings(),
  });
  const capPermissionRow = h(
    "div",
    { id: "cap-screen-permission", class: "capability-row" },
    h(
      "div",
      { class: "capability-copy" },
      h("p", { class: "setting-title", text: "系统屏幕录制权限" }),
      capPermissionSub,
    ),
    h("div", { class: "capability-tags" }, capPermissionBadge, capOpenSettings),
  );
  capPermissionList.append(capPermissionRow);

  const capWindowEmptyCopy = h("p", { class: "capability-notice-copy" });
  const capSwitchScreen = button({
    id: "cap-switch-screen",
    label: "改用整屏授权",
    variant: "field",
    onClick: () => {
      capScopeSegmented.set("screen");
      grantScope = "screen";
      renderCapWindows();
      setAuthFeedback("已切换到整屏授权；选择显示器后开启持续授权。", "ok");
    },
  });
  const capWindowEmptyNotice = h(
    "div",
    { id: "cap-window-empty", class: "capability-notice", hidden: true },
    capWindowEmptyCopy,
    capSwitchScreen,
  );

  const authPanel = h(
    "div",
    { class: "capability-panel", dataset: { capabilityPanel: "authorization" } },
    card(
      "settings-group capability-auth-card",
      h(
        "div",
        { class: "authorization-head" },
        h(
          "div",
          {},
          sectionLabel("当前数字人的观察授权"),
          badge("随数字人切换", "default"),
        ),
      ),
      h("div", { class: "capability-boundary-note" },
        h("p", { class: "capability-boundary-title", text: "授权会绑定到当前数字人" }),
        help("指定窗口时只观察该窗口；整屏授权才会截取整个屏幕。"),
        h("details", { class: "capability-boundary-details" },
          h("summary", { text: "持续授权如何生效" }),
          help("授权只对当前数字人生效。窗口关闭或重启 Lumi 后需重新选择窗口。更换模型后，发送画面也需要重新授权。"),
        ),
      ),
      capPermissionList,
      h("div", { class: "capability-row" },
        h("div", { class: "capability-copy" },
          h("p", { class: "setting-title", text: "允许该目标用于主动观察" }), grantDestination),
        allowProactive.el,
      ),
      divider(),
      h("div", { class: "window-picker" }, capScopeSegmented.el),
      h(
        "div",
        { class: "window-picker" },
        capWindowSelect,
        capWindowRefresh,
        capWindowGrant,
      ),
      capWindowEmptyNotice,
      capAuthFeedback,
      divider(),
      capAuthList,
    ),
  );

  const authStatusText: Record<AuthorizationView["status"], string> = {
    available: "已配置",
    consumed: "已使用",
    revoked: "已撤销",
    expired: "已失效",
  };
  const authStatusTone: Record<
    AuthorizationView["status"],
    "accent" | "muted" | "warning"
  > = {
    available: "accent",
    consumed: "muted",
    revoked: "warning",
    expired: "muted",
  };
  const setAuthFeedback = (text: string, tone?: "ok" | "error"): void => {
    capAuthFeedback.textContent = text;
    capAuthFeedback.classList.toggle("ok", tone === "ok");
    capAuthFeedback.classList.toggle("error", tone === "error");
    capAuthFeedback.hidden = !text;
  };
  const setGrantLabel = (text: string): void => {
    const label = capWindowGrant.querySelector<HTMLSpanElement>("span");
    if (label) label.textContent = text;
  };
  const renderCapWindows = (): void => {
    capWindowSelect.replaceChildren();
    capWindowEmptyNotice.hidden = true;
    if (grantScope === "screen") {
      // 整屏不依赖窗口列表：主屏一张，另给“所有屏幕”的合并选项。
      setGrantLabel("开启整屏授权");
      capWindowSelect.disabled = false;
      capWindowRefresh.disabled = true;
      const primary = h("option", { text: "整屏（主显示器）" });
      primary.value = "screen:primary";
      const all = h("option", { text: "整屏（自动取首块可捕获屏幕）" });
      all.value = "screen:all";
      if (!selectedWindow || !selectedWindow.startsWith("screen:")) {
        selectedWindow = "screen:primary";
      }
      if (selectedWindow === "screen:all") all.selected = true;
      else primary.selected = true;
      capWindowSelect.append(primary, all);
      capWindowGrant.disabled = authBusy;
      return;
    }
    setGrantLabel("开启窗口授权");
    capWindowRefresh.disabled = authBusy;
    if (windowItems.length === 0) {
      const empty = h("option", { text: "还没有可观察窗口" });
      empty.value = "";
      empty.disabled = true;
      capWindowSelect.append(empty);
      capWindowSelect.disabled = true;
      selectedWindow = undefined;
      capWindowGrant.disabled = true;
      if (windowsLoaded) {
        capWindowEmptyCopy.textContent =
          "没有读到可观察窗口：可能尚未授予系统屏幕录制权限，或当前没有可见窗口。也可以先改用整屏授权。";
        capWindowEmptyNotice.hidden = false;
      }
      return;
    }
    capWindowSelect.disabled = false;
    if (!selectedWindow || !windowItems.some((item) => item.id === selectedWindow)) {
      selectedWindow = windowItems[0]!.id;
    }
    for (const item of windowItems) {
      const option = h("option", { text: item.name });
      option.value = item.id;
      if (item.id === selectedWindow) option.selected = true;
      capWindowSelect.append(option);
    }
    capWindowGrant.disabled = authBusy || !selectedWindow;
  };
  const renderCapAuthorizations = (): void => {
    capAuthList.replaceChildren();
    if (authorizationItems.length === 0) {
      capAuthList.append(
        h("div", { class: "capability-empty" },
          h("p", { class: "setting-title", text: "当前数字人还没有授权" }),
          help("选一个窗口或整屏，开启持续授权。撤销前角色可以反复观察。"),
        ),
      );
      return;
    }
    for (const item of authorizationItems) {
      const standing = (item.usage ?? "once") === "standing";
      const targetLabel =
        item.scope === "screen"
          ? item.target === "screen:all"
            ? "整屏（自动取首块可捕获屏幕）"
            : "整屏（主显示器）"
          : (item.targetName ?? "目标窗口（当前不可见）");
      const title = item.scope === "screen" ? targetLabel : `窗口 · ${targetLabel}`;
      const copy = h("div", { class: "authorization-copy" });
      copy.append(
        h("p", { class: "setting-title", text: title }),
        h("p", {
          class: "setting-sub",
          text:
            item.status === "available"
              ? standing
                ? `${item.modelAllowed === false ? "仅本机预览，发图需重新授权" : item.allowProactive ? "允许对话和主动观察" : "仅手动观察"} · ${item.lastUsedAt ? `${dateTimeOf(item.lastUsedAt)} 最近查看 · ` : ""}${dateTimeOf(item.expiresAt)} 失效`
                : `一次性授权 · ${dateTimeOf(item.expiresAt)} 失效`
              : item.status === "consumed"
                ? "一次性授权已被使用"
                : item.status === "revoked"
                  ? "已由你撤销"
                  : "窗口关闭或授权已过期",
        }),
      );
      const actions = h("div", { class: "authorization-actions" });
      actions.append(badge(authStatusText[item.status], authStatusTone[item.status]));
      if (item.status === "available") {
        actions.append(
          button({
            label: "撤销",
            variant: "link",
            onClick: () => void revokeCapAuthorization(item),
          }),
        );
      }
      const row = h("div", {
        class: "authorization-row",
        dataset: { status: item.status },
      });
      row.append(copy, actions);
      capAuthList.append(row);
    }
  };
  const showAuthorizationLoading = (): void => {
    capAuthList.replaceChildren(
      h("div", { class: "capability-empty" }, help("正在读取当前数字人的授权记录…")),
    );
  };
  const refreshCapAuthorizations = async (): Promise<void> => {
    const requestedRoleId = latestStatus?.roleInstances?.find((item) => item.active)?.roleId;
    const loadId = ++authorizationLoad;
    showAuthorizationLoading();
    try {
      const items = await ctx.bridge.listAuthorizations();
      const activeRoleId = latestStatus?.roleInstances?.find((item) => item.active)?.roleId;
      if (loadId !== authorizationLoad || requestedRoleId !== activeRoleId) return;
      authorizationItems = items;
      authorizationsRoleId = requestedRoleId;
      renderCapAuthorizations();
    } catch (error) {
      if (loadId !== authorizationLoad) return;
      authorizationItems = [];
      authorizationsRoleId = requestedRoleId;
      renderCapAuthorizations();
      setAuthFeedback(
        `无法读取授权记录：${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  };
  const refreshQueuedAuthorizations = (): void => {
    if (!authorizationRefreshPending || authBusy || currentCapabilityTab !== "authorization") return;
    authorizationRefreshPending = false;
    void refreshCapAuthorizations();
  };
  const refreshWindows = async (): Promise<void> => {
    authBusy = true;
    capWindowRefresh.disabled = true;
    setAuthFeedback("");
    try {
      windowItems = await ctx.bridge.listWindows();
      windowsLoaded = true;
      renderCapWindows();
      await refreshCapAuthorizations();
      if (windowItems.length === 0) {
        setAuthFeedback("没有读到可观察窗口；可检查系统屏幕录制权限，或改用整屏授权。", "error");
      }
    } catch (error) {
      setAuthFeedback(
        `无法读取窗口列表：${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } finally {
      authBusy = false;
      capWindowRefresh.disabled = false;
      renderCapWindows();
      refreshQueuedAuthorizations();
    }
  };
  const grantSelectedWindow = async (): Promise<void> => {
    if (!selectedWindow) return;
    authBusy = true;
    capWindowGrant.disabled = true;
    setAuthFeedback("");
    try {
      const granted = await ctx.bridge.grantWindowAuthorization(selectedWindow, {
        scope: grantScope,
        usage: "standing",
        expectedRoleStamp: latestStatus?.roleStamp,
        modelTarget: latestStatus?.modelTarget,
        allowProactive: allowProactive.el.getAttribute("aria-checked") === "true",
      });
      const activeRole = latestStatus?.roleInstances?.find((item) => item.active);
      const roleName = activeRole?.identityName || activeRole?.packageName;
      setAuthFeedback(
        `已为${roleName ? `「${roleName}」` : "当前数字人"}开启${grantScope === "screen" ? "整屏" : `「${granted.targetName ?? granted.target}」`}的持续观察授权，${dateTimeOf(granted.expiresAt)} 失效；撤销立即生效。`,
        "ok",
      );
      await refreshCapAuthorizations();
    } catch (error) {
      setAuthFeedback(`授予失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      authBusy = false;
      renderCapWindows();
      refreshQueuedAuthorizations();
    }
  };
  const revokeCapAuthorization = async (item: AuthorizationView): Promise<void> => {
    authBusy = true;
    try {
      await ctx.bridge.revokeAuthorization(item.id);
      setAuthFeedback("已撤销这次观察授权。", "ok");
      await refreshCapAuthorizations();
    } catch (error) {
      setAuthFeedback(`撤销失败：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      authBusy = false;
      refreshQueuedAuthorizations();
    }
  };
  capWindowSelect.addEventListener("change", () => {
    selectedWindow = capWindowSelect.value || undefined;
    capWindowGrant.disabled = authBusy || !selectedWindow;
  });
  renderCapWindows();
  renderCapAuthorizations();
  void refreshCapAuthorizations();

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
    card(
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
    card(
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
    info: infoPanel,
    capability: capabilityPanel,
    authorization: authPanel,
    mcp: mcpPanel,
  };
  const showPanel = (key: CapabilityTab): void => {
    currentCapabilityTab = key;
    for (const [name, panel] of Object.entries(panels)) panel.hidden = name !== key;
    if (key === "authorization" && !authBusy) {
      const roleId = latestStatus?.roleInstances?.find((item) => item.active)?.roleId;
      if (!windowsLoaded) void refreshWindows();
      else if (authorizationsRoleId !== roleId) void refreshCapAuthorizations();
    }
  };
  const tabs = segmented<CapabilityTab>({
    value: "info",
    ariaLabel: "能力分层",
    options: [
      { value: "info", label: "信息源" },
      { value: "capability", label: "能力清单" },
      { value: "authorization", label: "授权" },
      { value: "mcp", label: "MCP" },
    ],
    onChange: showPanel,
  });
  showPanel("info");
  const selectPanel = (key: CapabilityTab): void => {
    tabs.set(key);
    showPanel(key);
  };

  body.append(
    roleBar,
    chatContextCard,
    proactiveCard,
    h("div", { class: "capability-tabs" }, tabs.el),
    infoPanel,
    capabilityPanel,
    authPanel,
    mcpPanel,
  );
  el.append(header.el, body);

  const kindLabel: Record<string, string> = {
    time: "时间",
    idle: "空闲",
    returned: "刚回来",
    window: "窗口",
    application: "应用",
    web: "网页",
    agent: "Agent",
  };
  const layerLabel: Record<string, string> = {
    system: "系统数据",
    lumi: "Lumi 内置",
    mcp: "MCP 网关",
    extension: "扩展接口",
  };
  const sourceStatus: Record<string, { text: string; tone: "accent" | "default" | "muted" | "warning" }> = {
    active: { text: "默认提供", tone: "accent" },
    ready: { text: "已接入", tone: "accent" },
    extensible: { text: "开放接口", tone: "default" },
  };

  const renderSources = (cap: CapabilityOverview): void => {
    sourceList.replaceChildren();
    for (const category of ["default", "extension"] as const) {
      const items = (cap.sources ?? []).filter((source) => source.category === category);
      if (items.length === 0) continue;
      const group = h("section", { class: "source-group" });
      const groupHead = h("div", { class: "source-group-head" });
      groupHead.append(
        h("p", {
          class: "source-group-title",
          text: category === "default" ? "系统默认" : "可扩展来源",
        }),
        h("span", {
          class: "source-group-count",
          text: category === "default" ? "无需配置，始终只读" : "统一协议，按需接入",
        }),
      );
      const grid = h("div", { class: "source-grid" });
      for (const source of items) {
        const status = sourceStatus[source.status] ?? { text: source.status, tone: "muted" };
        const item = h("article", {
          class: `source-card${source.category === "extension" ? " is-extension" : ""}`,
          dataset: { sourceId: source.id, category: source.category, status: source.status },
        });
        const head = h("div", { class: "source-card-head" });
        head.append(
          h("p", { class: "source-card-name", text: source.name }),
          badge(status.text, status.tone),
        );
        const provider = h("p", { class: "source-card-provider" });
        provider.append(
          h("span", { text: source.provider }),
          h("span", { class: "source-dot", text: "·" }),
          h("span", { text: layerLabel[source.layer] ?? source.layer }),
        );
        item.append(head, provider, h("p", { class: "source-card-desc", text: source.description }));
        if (source.interfaceName) {
          const iface = h("p", { class: "source-card-interface" });
          iface.append(
            h("span", { text: "扩展接口" }),
            h("code", { text: source.interfaceName }),
          );
          item.append(iface);
        }
        item.append(
          h("p", {
            class: "source-card-detail",
            text: `${source.detail}${source.requiresAuthorization ? " · 需要观察授权" : " · 只读"}`,
          }),
        );
        grid.append(item);
      }
      group.append(groupHead, grid);
      sourceList.append(group);
    }
  };

  const renderFacts = (cap: CapabilityOverview): void => {
    factsList.replaceChildren();
    if (cap.facts.length === 0) {
      factsList.append(
        h("div", { class: "capability-empty" },
          h("p", { class: "setting-title", text: "此刻没有有效事实" }),
          help("等待下一次观察器取得带来源与有效期的系统事实。"),
        ),
      );
      return;
    }
    for (const fact of cap.facts) {
      const row = h("div", { class: "capability-row" });
      const copy = h("div", { class: "capability-copy" });
      copy.append(
        h("p", { class: "setting-title", text: fact.summary }),
        h("p", {
          class: "setting-sub",
          text: `${fact.sourceName} · ${kindLabel[fact.kind] ?? fact.kind} · ${dateTimeOf(fact.observedAt)} 取得 · ${dateTimeOf(fact.expiresAt)} 失效`,
        }),
      );
      row.append(copy, badge("有效", "accent"));
      factsList.append(row);
    }
  };

  const renderComponents = (cap: CapabilityOverview): void => {
    componentList.replaceChildren();
    componentCount.textContent = `${cap.components?.length ?? 0} 个`;
    const stateText = { ready: "就绪", partial: "部分就绪", off: "关闭" };
    const stateTone = { ready: "accent", partial: "warning", off: "muted" } as const;
    for (const component of cap.components ?? []) {
      const item = h("article", { class: "component-card", dataset: { component: component.id } });
      const head = h("div", { class: "component-card-head" });
      head.append(
        h("span", { class: "component-card-index", text: component.id.slice(0, 2).toUpperCase() }),
        badge(stateText[component.state], stateTone[component.state]),
      );
      item.append(
        head,
        h("p", { class: "component-card-name", text: component.name }),
        h("p", { class: "component-card-role", text: component.role }),
        h("p", { class: "component-card-desc", text: component.description }),
        h("p", { class: "component-card-source", text: component.source }),
      );
      componentList.append(item);
    }
  };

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
        const visionStatus = latestStatus?.model?.capabilities.vision.status;
        if (visionStatus !== "verified") {
          tags.append(
            badge(visionStatus === "failed" ? "看图未通过" : "需完成看图测试", "warning"),
          );
        } else if (!(cap.window.proactiveReady ?? (cap.window.available > 0))) {
          tags.append(badge("待授权", "warning"));
        } else {
          tags.append(badge("可观察", "accent"));
        }
      } else {
        tags.append(
          badge(action.available ? "可用" : "关闭", action.available ? "accent" : "muted"),
        );
      }
      if (action.requiresAuthorization) tags.append(badge("观察授权", "warning"));
      row.append(copy, tags);
      actionsList.append(row);
    }
    const standing = cap.window.standing ?? 0;
    const once = cap.window.once ?? Math.max(0, cap.window.available - standing);
    windowNote.textContent = `当前数字人可用观察授权 ${cap.window.available} 份（持续 ${standing} · 一次性 ${once}），已消耗一次性授权 ${cap.window.consumed} 份。对话看图与主动观察都要求目标匹配当前模型且只保留一个；主动观察还需单独允许。`;
  };

  let observationTimer: number | undefined;
  let observationRevision = 0;
  const renderObservation = (observation: ObservationView | undefined): void => {
    observationRevision += 1;
    if (observationTimer !== undefined) window.clearTimeout(observationTimer);
    observationTimer = undefined;
    observationImage.removeAttribute("src");
    if (!observation || observation.expiresAt <= Date.now()) {
      observationImage.hidden = true;
      observationSummary.textContent = "";
      observationMeta.textContent = "";
      observationEmpty.hidden = false;
      return;
    }
    observationTimer = window.setTimeout(() => renderObservation(undefined), observation.expiresAt - Date.now());
    observationEmpty.hidden = true;
    observationSummary.textContent = observation.targetName ?? "已授权窗口";
    observationMeta.textContent = `${observation.summary} · ${dateTimeOf(observation.observedAt)} 取得 · ${
      observation.expiresAt <= Date.now() ? "已过期" : `${dateTimeOf(observation.expiresAt)} 失效`
    }`;
    if (observation.imageDataUrl) {
      observationImage.src = observation.imageDataUrl;
      observationImage.hidden = false;
    } else {
      observationImage.hidden = true;
    }
  };

  async function loadObservation(): Promise<void> {
    const revision = observationRevision;
    try {
      const observation = await ctx.bridge.getLatestObservation();
      if (revision === observationRevision) renderObservation(observation);
    } catch {
      if (revision === observationRevision) renderObservation(undefined);
    }
  }

  async function captureObservation(): Promise<void> {
    const requestedRoleId = latestStatus?.roleInstances?.find((item) => item.active)?.roleId;
    if (observationBusy || !requestedRoleId) return;
    observationBusy = true;
    observationRoleId = requestedRoleId;
    observationCapture.disabled = true;
    observationFeedback.hidden = true;
    try {
      const result = await ctx.bridge.captureWindowObservation(latestStatus?.roleStamp);
      const activeRoleId = latestStatus?.roleInstances?.find((item) => item.active)?.roleId;
      if (requestedRoleId !== observationRoleId || activeRoleId !== requestedRoleId) return;
      if (result.ok && result.observation) {
        renderObservation(result.observation);
        observationFeedback.textContent =
          "已按生命周期观察节点模拟一次；画面只保留在本次运行内存里。";
        observationFeedback.className = "diagnostics-feedback ok";
        observationFeedback.hidden = false;
        const fresh = await ctx.bridge.getStatus();
        if (fresh.capabilities) {
          capabilityState = fresh.capabilities;
          renderCapability(fresh.capabilities);
        }
      } else {
        const failureReason = result.message ?? "这次没有观察到窗口";
        observationFeedback.textContent =
          result.code === "provider_failed" && /权限|permission|denied|unauthori[sz]ed/i.test(failureReason)
            ? `${failureReason}。授权只代表允许查看，不代表系统已允许捕获；请到系统隐私设置允许屏幕录制并重启应用。`
            : result.code === "target_invalid" || result.code === "target_unknown"
              ? `${failureReason}。请刷新授权页窗口列表，重新选择仍然打开的目标。`
              : failureReason;
        observationFeedback.className = "diagnostics-feedback error";
        observationFeedback.hidden = false;
      }
    } catch (error) {
      const activeRoleId = latestStatus?.roleInstances?.find((item) => item.active)?.roleId;
      if (requestedRoleId !== observationRoleId || activeRoleId !== requestedRoleId) return;
      observationFeedback.textContent = `观察失败：${error instanceof Error ? error.message : String(error)}`;
      observationFeedback.className = "diagnostics-feedback error";
      observationFeedback.hidden = false;
    } finally {
      if (requestedRoleId === observationRoleId) {
        observationBusy = false;
        observationRoleId = `done:${requestedRoleId}:${++observationReset}`;
        observationCapture.disabled = (capabilityState?.window.available ?? 0) <= 0;
      }
    }
  }

  const screenPermissionCopy: Record<
    string,
    { text: string; tone: "accent" | "warning" | "muted" }
  > = {
    granted: { text: "已允许", tone: "accent" },
    denied: { text: "未允许", tone: "warning" },
    "not-determined": { text: "尚未允许", tone: "warning" },
    restricted: { text: "受系统限制", tone: "warning" },
    unknown: { text: "未知", tone: "muted" },
  };
  const renderScreenPermission = (cap: CapabilityOverview): void => {
    const state = cap.window.screenPermission;
    if (!state || state === "not-required") {
      capPermissionList.hidden = false;
      capPermissionBadge.textContent = "按系统策略";
      capPermissionBadge.className = "badge muted";
      capPermissionSub.textContent =
        "当前平台不通过接口预先声明权限。若窗口列表为空、缩略图为空或捕获失败，请检查系统的屏幕录制/显示捕获隐私权限，并在授权后重新启动应用。";
      capOpenSettings.hidden = true;
      return;
    }
    const copy = screenPermissionCopy[state] ?? screenPermissionCopy.unknown!;
    capPermissionList.hidden = false;
    capPermissionBadge.textContent = copy.text;
    capPermissionBadge.className = `badge ${copy.tone}`;
    capPermissionSub.textContent =
      state === "granted"
        ? "已允许 Lumi 录制屏幕；若刚在系统设置中修改过，可能需要重新检测或重启应用。"
        : "在系统设置 → 隐私与安全性 → 屏幕录制中允许 Lumi；开启后若仍无效，请退出并重新打开 Lumi。";
    capOpenSettings.hidden = state === "granted";
  };

  const renderCapability = (cap: CapabilityOverview): void => {
    renderSources(cap);
    renderComponents(cap);
    renderFacts(cap);
    renderActions(cap);
    renderScreenPermission(cap);
    renderMcp(cap);
  };

  let lastObservationAt: number | undefined;

  return {
    el,
    openSection(section) {
      const target =
        section === "authorization" || section === "mcp" || section === "capability" || section === "info"
          ? section
          : section === "actions" || section === "sources"
            ? section === "actions"
              ? "capability"
              : "info"
            : undefined;
      if (target) selectPanel(target);
    },
    update(status: DebugStatus) {
      const previousRoleId = latestStatus?.roleInstances?.find((item) => item.active)?.roleId;
      const targetChanged = latestStatus?.modelTarget !== status.modelTarget ||
        latestStatus?.roleStamp?.activationEpoch !== status.roleStamp?.activationEpoch ||
        latestStatus?.roleStamp?.profileRevision !== status.roleStamp?.profileRevision ||
        latestStatus?.roleStamp?.runtimeNonce !== status.roleStamp?.runtimeNonce;
      latestStatus = status;
      const activeRoleId = status.roleInstances?.find((item) => item.active)?.roleId;
      allowProactive.el.disabled = !status.modelTarget;
      grantDestination.textContent = status.modelTarget && status.model?.config
        ? `对话看图时发送给 ${status.model.config.model}（${new URL(status.model.config.baseUrl).host}）。开启后也可主动发送。`
        : "尚未配置模型。此时授权仅供本机预览，配置模型后请重新授权。";
      if (previousRoleId !== activeRoleId || targetChanged) {
        allowProactive.set(false);
        lastObservationAt = undefined;
        authorizationLoad += 1;
        authorizationItems = [];
        authorizationsRoleId = undefined;
        observationRoleId = undefined;
        observationBusy = false;
        observationCapture.disabled = true;
        observationFeedback.hidden = true;
        renderObservation(undefined);
        if (!activeRoleId) {
          renderCapAuthorizations();
          windowsLoaded = false;
          windowItems = [];
          selectedWindow = undefined;
          renderCapWindows();
        } else if (currentCapabilityTab === "authorization") {
          if (authBusy) authorizationRefreshPending = true;
          else if (!windowsLoaded) void refreshWindows();
          else void refreshCapAuthorizations();
        } else {
          showAuthorizationLoading();
        }
      }
      const observedAt = status.lifecycle?.observing?.observedAt;
      if (observedAt !== lastObservationAt) {
        lastObservationAt = observedAt;
        if (observedAt) void loadObservation();
        else renderObservation(undefined);
      }
      applyRoleContext(status);
      renderChatContext(status.capabilities?.chatContext);
      if (status.proactive) applyProactive(status.proactive);
      renderProactiveReadiness(status);
      const cap = status.capabilities;
      if (!cap) return;
      capabilityState = cap;
      renderCapability(cap);
      observationCapture.disabled =
        !activeRoleId || cap.window.available <= 0 || observationBusy;
    },
  };
}
