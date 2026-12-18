/**
 * Agent 页的「帮我选」分区。
 *
 * 这里只提交硬条件并展示有来源的目录与筛选结果；任务说明只能由用户复制，
 * 不提供连接、派单或自动执行入口。
 */

import type {
  AgentCatalogItem,
  AgentCatalogSnapshot,
  AgentDataPolicy,
  AgentLocalFact,
  AgentPlatform,
  AgentRecommendationCandidate,
  AgentRecommendationInput,
  AgentRecommendationResult,
  AgentCost,
  DebugStatus,
  RoleStamp,
} from "../../shared/ipc";
import { badge, button, card, emptyState, h, sectionLabel } from "./components";
import type { ViewContext, ViewInstance } from "./views";

type RequiredCapability = "" | "coding" | "terminal" | "file-edit" | "plugins";
type AgentDataScope = AgentRecommendationInput["dataScope"];
type AgentHandoffMode = AgentRecommendationInput["handoff"];

const CAPABILITY_LABELS: Record<Exclude<RequiredCapability, "">, string> = {
  coding: "开发与代码",
  terminal: "终端与命令",
  "file-edit": "文件修改",
  plugins: "插件扩展",
};

const PLATFORM_LABELS: Record<AgentPlatform, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

const TASK_MAX_CHARS = 2000;
const BRIEF_MAX_CHARS = 12000;
const BUDGET_UNIT_MAX_CHARS = 48;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatDateTime(value: number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

function formatDate(value: number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function errorText(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "")
    .replace(/^Error:\s*/, "")
    .trim();
  return cleaned || fallback;
}

function dataPolicyText(policy: AgentDataPolicy, stale: boolean): string {
  const effective: AgentDataPolicy = stale
    ? { kind: "unknown", note: "目录声明已过期" }
    : policy;
  if (effective.kind === "local-only") {
    return effective.note ? `仅本机处理 · ${effective.note}` : "仅本机处理";
  }
  if (effective.kind === "provider-dependent") {
    return effective.note ? `取决于 Agent 配置 · ${effective.note}` : "取决于 Agent 配置";
  }
  return effective.note ? `未知 · ${effective.note}` : "未知";
}

function costText(cost: AgentCost, stale: boolean): string {
  const effective: AgentCost = stale ? { kind: "unknown", note: "费用声明已过期" } : cost;
  if (effective.kind === "unknown") {
    return effective.note ? `未知 · ${effective.note}` : "未知";
  }
  if (effective.model === "free") {
    return effective.note ? `已核实免费 · ${effective.note}` : "已核实免费";
  }
  const amount =
    effective.amount === undefined ? "金额未知" : `${effective.amount} ${effective.currency}`;
  const base = `${amount} / ${effective.unit ?? "单位未知"}`;
  return effective.note ? `${base} · ${effective.note}` : base;
}

function localConnectionText(local: AgentLocalFact): string {
  if (local.linked && local.connected) return "已启用灵坞接入并连接";
  if (local.connected) return "数据通道已连接";
  if (local.linked) return "已启用灵坞接入，等待连接";
  if (local.connectorInstalled) return "接入插件已安装，当前未连接";
  if (local.connectorSupported) return "支持灵坞接入，当前未连接";
  return "当前没有灵坞接入通道";
}

function productInstalledText(local: AgentLocalFact): string {
  if (local.productInstalled === "yes") return "本机已安装";
  if (local.productInstalled === "no") return "本机未安装";
  return "本机安装状态未知";
}

function localStatusText(local: AgentLocalFact): string {
  return `${productInstalledText(local)} · ${localConnectionText(local)}`;
}

function sourceText(item: AgentCatalogItem): string {
  const url = item.entry.source.url ? ` · ${item.entry.source.url}` : "";
  return `${item.entry.source.label}${url} · 核对于 ${formatDate(item.entry.checkedAt)}`;
}

function candidateLevelBadge(candidate: AgentRecommendationCandidate): HTMLSpanElement {
  return candidate.level === "manual-handoff"
    ? badge("可手动交接", "accent")
    : badge("仅了解", "muted");
}

function fact(label: string, value: string): HTMLElement {
  return h(
    "div",
    { class: "agent-fact" },
    h("dt", { text: label }),
    h("dd", { text: value }),
  );
}

function fieldWrap(
  labelText: string,
  control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLDivElement,
  opts: { wide?: boolean; help?: string; labelForId?: string } = {},
): HTMLElement {
  const wrap = h("div", {
    class: `agent-recommend-field${opts.wide ? " wide" : ""}`,
  });
  const label = h("label", { class: "agent-recommend-label", text: labelText });
  label.htmlFor = opts.labelForId ?? control.id;
  wrap.append(label, control);
  if (opts.help) wrap.append(h("p", { class: "agent-recommend-help", text: opts.help }));
  return wrap;
}

function selectWithOptions(
  id: string,
  options: readonly { value: string; label: string }[],
  value: string,
): HTMLSelectElement {
  const select = h("select", {
    id,
    class: "text-input agent-recommend-control",
  });
  for (const option of options) {
    const node = h("option", { text: option.label });
    node.value = option.value;
    select.append(node);
  }
  select.value = value;
  return select;
}

function roleKeyOf(status: DebugStatus | undefined): {
  stamp?: RoleStamp;
  identityKey: string;
  key: string;
} {
  const stamp = status?.roleStamp;
  if (stamp) {
    const identityKey = `${stamp.roleId}:${stamp.runtimeNonce}:${stamp.activationEpoch}`;
    return {
      stamp,
      identityKey,
      key: `${identityKey}:${stamp.profileRevision}`,
    };
  }
  const active = status?.roleInstances?.find((item) => item.active);
  const identityKey = active ? `role:${active.roleId}` : "";
  return { identityKey, key: identityKey };
}

function localFactsSignature(status: DebugStatus | undefined): string {
  const agents = status?.agents;
  if (!agents) return JSON.stringify({ agentsPresent: false });
  return JSON.stringify({
    agentsPresent: true,
    enabled: agents.enabled,
    linked: agents.linkedAdapterId ?? null,
    adapters: agents.adapters.map((adapter) => [adapter.id, adapter.running]),
    plugins: agents.plugins.map((plugin) => [
      plugin.id,
      plugin.installed,
      plugin.connected,
    ]),
  });
}

export interface AgentRecommendViewInstance extends ViewInstance {
  refresh: () => Promise<void>;
  setActive: (active: boolean) => void;
}

export function createAgentRecommendView(ctx: ViewContext): AgentRecommendViewInstance {
  const el = h("div", {
    class: "agent-recommend-pane",
    dataset: { agentPane: "recommend", loaded: "false" },
  });
  const feedback = h("p", {
    id: "agent-recommend-feedback",
    class: "agent-feedback",
    role: "status",
    hidden: true,
  });
  const body = h("div", { class: "view-scroll agent-recommend-body" });
  el.append(feedback, body);

  const setFeedback = (text: string, error = false): void => {
    feedback.textContent = text;
    feedback.hidden = !text;
    feedback.classList.toggle("error", error);
  };

  const taskInput = h("textarea", {
    id: "agent-recommend-task",
    class: "agent-recommend-textarea",
    ariaLabel: "任务说明",
  });
  taskInput.rows = 3;
  taskInput.maxLength = TASK_MAX_CHARS;
  taskInput.placeholder = "例如：排查当前项目的构建错误，只修改必要文件并说明原因";

  const capabilitySelect = selectWithOptions(
    "agent-recommend-capability",
    [
      { value: "coding", label: CAPABILITY_LABELS.coding },
      { value: "terminal", label: CAPABILITY_LABELS.terminal },
      { value: "file-edit", label: CAPABILITY_LABELS["file-edit"] },
      { value: "plugins", label: CAPABILITY_LABELS.plugins },
      { value: "", label: "不限能力" },
    ],
    "coding",
  );
  capabilitySelect.classList.add("agent-recommend-control");

  const dataScopeSelect = selectWithOptions(
    "agent-recommend-data-scope",
    [
      { value: "unspecified", label: "未限定（提交前核对）" },
      { value: "local-only", label: "仅本机处理" },
      { value: "external-allowed", label: "允许交给线上 Agent" },
    ],
    "unspecified",
  );

  const handoffSelect = selectWithOptions(
    "agent-recommend-handoff",
    [
      { value: "learn-only", label: "仅了解" },
      { value: "manual-handoff", label: "手动交接（可复制说明）" },
    ],
    "learn-only",
  );

  const budgetInput = h("input", {
    id: "agent-recommend-budget",
    class: "text-input agent-recommend-control",
    type: "number",
    ariaLabel: "预算上限",
  });
  budgetInput.min = "0";
  budgetInput.step = "0.01";
  budgetInput.inputMode = "decimal";
  budgetInput.placeholder = "留空不限制";

  const currencySelect = selectWithOptions(
    "agent-recommend-currency",
    [
      { value: "CNY", label: "CNY" },
      { value: "USD", label: "USD" },
      { value: "EUR", label: "EUR" },
    ],
    "CNY",
  );
  currencySelect.setAttribute("aria-label", "预算币种");
  const budgetUnitInput = h("input", {
    id: "agent-recommend-budget-unit",
    class: "text-input agent-recommend-control agent-budget-unit",
    type: "text",
    ariaLabel: "计价单位",
  });
  budgetUnitInput.maxLength = BUDGET_UNIT_MAX_CHARS;
  budgetUnitInput.placeholder = "如：次任务";
  budgetUnitInput.value = "次任务";
  budgetUnitInput.autocomplete = "off";
  budgetUnitInput.spellcheck = false;
  const budgetControl = h("div", { class: "agent-budget-control" });
  budgetControl.append(budgetInput, currencySelect, budgetUnitInput);

  const roleGuard = h("p", {
    id: "agent-recommend-role-guard",
    class: "agent-recommend-role-guard",
    role: "status",
    hidden: true,
  });

  const submit = button({
    id: "agent-recommend-submit",
    label: "请 Lumi 帮我选",
    variant: "primary",
    icon: "puzzle",
    onClick: () => undefined,
  });
  submit.type = "submit";

  const formHead = h("div", { class: "agent-recommend-head" });
  formHead.append(
    h(
      "div",
      { class: "agent-recommend-head-copy" },
      h("h2", { class: "agent-recommend-section-title", text: "告诉我任务和边界" }),
      h("p", {
        class: "agent-recommend-help",
        text: "按硬条件筛目录并给出理由；费用未知不会被当作免费，也不会连接或派发任务。",
      }),
    ),
    badge("只读选型", "muted"),
  );
  const formGrid = h("div", { class: "agent-recommend-form-grid" });
  const taskField = fieldWrap("任务说明", taskInput, {
    wide: true,
    help: `${TASK_MAX_CHARS} 字以内；只使用你愿意交给目标 Agent 的内容。`,
  });
  const capabilityField = fieldWrap("所需能力", capabilitySelect, {
    help: "单选；目录声明缺少该能力就不会进入候选。",
  });
  const dataScopeField = fieldWrap("数据范围", dataScopeSelect, {
    help: "“仅本机”只接受已核实的本机处理声明。",
  });
  const handoffField = fieldWrap("交接方式", handoffSelect, {
    help: "本阶段只支持了解或手动复制，不提供自动执行。",
  });
  const budgetField = fieldWrap("预算（可选）", budgetControl, {
    wide: true,
    help: "计价单位与目录费用单位精确比对（忽略大小写），例如“次任务”或“每百万 token”；单位不同或费用未核实时无法确认预算。",
    labelForId: budgetInput.id,
  });
  formGrid.append(taskField, capabilityField, dataScopeField, handoffField, budgetField);

  const formActions = h("div", { class: "agent-recommend-actions" });
  formActions.append(
    h("p", {
      class: "agent-recommend-help",
      text: "推荐只读取目录与本机接入状态；不会写入任务账本。",
    }),
    submit,
  );

  const form = h("form", {
    id: "agent-recommend-form",
    class: "card agent-recommend-form",
    ariaLabel: "Agent 推荐条件",
  });
  form.append(formHead, roleGuard, formGrid, formActions);
  body.append(form);

  const results = h("section", {
    id: "agent-recommend-results",
    class: "agent-recommend-section",
    hidden: true,
  });
  body.append(results);

  const catalogSection = h("section", {
    id: "agent-catalog",
    class: "agent-recommend-section",
  });
  const catalogHead = h("div", { class: "agent-recommend-head" });
  catalogHead.append(
    h(
      "div",
      { class: "agent-recommend-head-copy" },
      h("h2", { class: "agent-recommend-section-title", text: "有来源的 Agent 目录" }),
      h("p", {
        id: "agent-catalog-status",
        class: "agent-recommend-help",
        role: "status",
        text: "尚未读取目录。",
      }),
    ),
  );
  const catalogCount = badge("0 条", "muted");
  catalogHead.append(catalogCount);
  const catalogList = h("div", {
    id: "agent-catalog-list",
    class: "agent-catalog-list",
  });
  catalogSection.append(catalogHead, catalogList);
  body.append(catalogSection);

  let active = false;
  let currentStamp: RoleStamp | undefined;
  let lastRoleKey: string | undefined;
  let lastRoleIdentityKey: string | undefined;
  let currentAgents: DebugStatus["agents"];
  let currentLocalSignature = "";
  let catalogLoadedSignature = "";
  let catalog: AgentCatalogSnapshot | undefined;
  let catalogRequestSeq = 0;
  let catalogRefreshing = false;
  let inputSequence = 0;
  let result: AgentRecommendationResult | undefined;
  let submitting = false;
  let copyPending = false;
  let copyOperationSeq = 0;
  let localStateChangedDuringCopy = false;

  const syncSubmitAvailability = (): void => {
    submit.disabled = submitting || !currentStamp;
    submit.setAttribute("aria-busy", submitting ? "true" : "false");
    roleGuard.hidden = Boolean(currentStamp);
    roleGuard.textContent = currentStamp
      ? ""
      : "当前没有绑定数字人，推荐与复制暂不可用；请先激活一位数字人。";
  };

  const setSubmitting = (value: boolean): void => {
    submitting = value;
    syncSubmitAvailability();
  };

  const invalidateResult = (
    announce: boolean,
    message = "任务条件已修改，请重新推荐后再复制任务说明。",
  ): void => {
    inputSequence += 1;
    const hadResult = Boolean(result) || submitting;
    result = undefined;
    if (submitting) {
      submitting = false;
      syncSubmitAvailability();
    }
    if (hadResult) {
      renderResults();
      if (announce) setFeedback(message);
    }
  };

  const resetForRoleChange = (): void => {
    inputSequence += 1;
    result = undefined;
    submitting = false;
    copyOperationSeq += 1;
    copyPending = false;
    localStateChangedDuringCopy = false;
    taskInput.value = "";
    capabilitySelect.value = "coding";
    dataScopeSelect.value = "unspecified";
    handoffSelect.value = "learn-only";
    budgetInput.value = "";
    currencySelect.value = "CNY";
    budgetUnitInput.value = "次任务";
    renderResults();
    syncSubmitAvailability();
  };

  const latestLocalFor = (catalogId: string): AgentLocalFact | undefined =>
    catalog?.items.find((item) => item.entry.id === catalogId)?.local;

  const effectiveLocalFact = (local: AgentLocalFact): AgentLocalFact => {
    const agents = currentAgents;
    if (!agents) {
      return {
        ...local,
        connectorSupported: false,
        connectorInstalled: false,
        linked: false,
        connected: false,
      };
    }
    const plugin = agents.plugins.find((item) => item.id === local.catalogId);
    const adapter = agents.adapters.find((item) => item.id === local.catalogId);
    const linked =
      agents.enabled === true && agents.linkedAdapterId === local.catalogId;
    return {
      ...local,
      connectorSupported: Boolean(plugin || adapter),
      connectorInstalled: plugin?.installed === true,
      linked,
      connected:
        linked && (plugin ? plugin.connected === true : adapter?.running === true),
    };
  };

  const copyCandidate = (
    candidate: AgentRecommendationCandidate,
    textarea: HTMLTextAreaElement,
    copyButton: HTMLButtonElement,
  ): void => {
    if (candidate.level !== "manual-handoff" || copyPending) return;
    const stamp = currentStamp;
    if (!stamp) {
      setFeedback("当前数字人或设定已更新，请重新推荐后再复制。", true);
      return;
    }
    const text = textarea.value;
    if (!text.trim()) {
      setFeedback("任务说明为空，请填写后再复制。", true);
      return;
    }
    if (typeof ctx.bridge.copyAgentTaskDraft !== "function") {
      setFeedback("当前版本不支持复制任务说明，请重启应用更新后重试。", true);
      return;
    }
    const sequence = inputSequence;
    const operation = ++copyOperationSeq;
    let copied = false;
    copyPending = true;
    localStateChangedDuringCopy = false;
    copyButton.disabled = true;
    copyButton.setAttribute("aria-busy", "true");
    textarea.readOnly = true;
    void ctx.bridge
      .copyAgentTaskDraft(text, stamp)
      .then((response) => {
        copied = response.ok === true;
        if (sequence !== inputSequence) return;
        setFeedback(response.message, !response.ok);
        ctx.toast(response.message, response.ok ? "ok" : "error");
      })
      .catch((error) => {
        if (sequence !== inputSequence) return;
        const message = errorText(error, "复制任务说明失败");
        setFeedback(message, true);
        ctx.toast(message, "error");
      })
      .finally(() => {
        if (operation !== copyOperationSeq) return;
        const stateChanged = localStateChangedDuringCopy;
        copyPending = false;
        localStateChangedDuringCopy = false;
        if (copyButton.isConnected) {
          copyButton.removeAttribute("aria-busy");
          copyButton.disabled = !currentStamp || !textarea.value.trim();
          textarea.readOnly = false;
        }
        if (stateChanged) {
          if (result || submitting) {
            invalidateResult(
              true,
              copied
                ? "本机 Agent 接入状态已变化，已复制的任务说明基于旧状态；请重新推荐并核对。"
                : "本机 Agent 接入状态已变化，请重新推荐后再复制任务说明。",
            );
          }
        }
      });
  };

  const renderDraft = (candidate: AgentRecommendationCandidate): HTMLElement => {
    const draft = h("div", { class: "agent-recommend-draft" });
    const label = h("label", {
      class: "agent-recommend-label",
      text: "可编辑任务说明",
    });
    const textarea = h("textarea", {
      class: "agent-recommend-textarea agent-recommend-brief",
      ariaLabel: `${candidate.item.entry.name} 的可编辑任务说明`,
      dataset: { agentBrief: candidate.item.entry.id },
    });
    textarea.rows = 8;
    textarea.maxLength = BRIEF_MAX_CHARS;
    textarea.value = candidate.taskBrief;
    const textareaId = `agent-task-brief-${candidate.item.entry.id}`;
    textarea.id = textareaId;
    label.htmlFor = textareaId;
    const copyButton = button({
      label: "复制任务说明",
      variant: "field",
      icon: "copy",
      onClick: () => copyCandidate(candidate, textarea, copyButton),
    });
    copyButton.dataset.agentCopy = candidate.item.entry.id;
    copyButton.setAttribute("aria-label", `复制 ${candidate.item.entry.name} 的任务说明`);
    copyButton.disabled = !currentStamp || !textarea.value.trim();
    textarea.addEventListener("input", () => {
      copyButton.disabled = copyPending || !currentStamp || !textarea.value.trim();
    });
    const row = h("div", { class: "agent-recommend-copy-row" });
    row.append(
      h("p", {
        class: "agent-recommend-help",
        text: "复制只写入剪贴板，不发送给 Agent，也不会创建任务。",
      }),
      copyButton,
    );
    draft.append(label, textarea, row);
    return draft;
  };

  const bulletList = (
    className: string,
    items: readonly string[],
  ): HTMLElement => {
    const list = h("ul", { class: className });
    for (const item of items) list.append(h("li", { text: item }));
    return list;
  };

  const renderCandidate = (candidate: AgentRecommendationCandidate): HTMLElement => {
    const item = candidate.item;
    const local = effectiveLocalFact(latestLocalFor(item.entry.id) ?? item.local);
    const cardEl = h("article", {
      class: "agent-recommend-card",
      dataset: { candidateId: item.entry.id },
    });
    const head = h("div", { class: "agent-recommend-card-head" });
    const titleWrap = h("div", { class: "agent-recommend-title-wrap" });
    const titleRow = h("div", { class: "agent-recommend-name-row" });
    titleRow.append(
      h("h3", { class: "agent-recommend-title", text: item.entry.name }),
      candidateLevelBadge(candidate),
      ...(item.stale ? [badge("声明已过期", "warning")] : []),
    );
    titleWrap.append(
      titleRow,
      h("p", { class: "agent-recommend-summary", text: item.entry.summary }),
    );
    head.append(titleWrap);
    cardEl.append(head);

    const localLine = h("p", {
      class: "agent-recommend-local",
      text: `本机状态：${localStatusText(local)}`,
      dataset: { candidateLocal: item.entry.id },
    });
    cardEl.append(localLine);

    const facts = h("dl", { class: "agent-fact-grid agent-recommend-facts" });
    facts.append(
      fact("费用", costText(item.entry.cost, item.stale)),
      fact("数据去向", dataPolicyText(item.entry.dataPolicy, item.stale)),
      fact("来源与核对", sourceText(item)),
    );
    cardEl.append(facts);

    const reasonsBlock = h("div", { class: "agent-recommend-points-block" });
    reasonsBlock.append(
      sectionLabel("为什么可选"),
      bulletList("agent-recommend-points", candidate.reasons),
    );
    cardEl.append(reasonsBlock);

    const sourceLine = item.entry.source.url ? `来源：${item.entry.source.url}` : undefined;
    const limitations = candidate.limitations.filter((line) => line !== sourceLine);
    if (limitations.length > 0) {
      const limitsBlock = h("div", { class: "agent-recommend-points-block" });
      limitsBlock.append(
        sectionLabel("限制"),
        bulletList("agent-recommend-points", limitations),
      );
      cardEl.append(limitsBlock);
    }

    if (candidate.level === "manual-handoff") {
      cardEl.append(renderDraft(candidate));
    } else {
      cardEl.append(
        h("p", {
          class: "agent-recommend-learn-note",
          text: "仅了解档不生成可复制交接说明；如需手动交给 Agent，请选择“手动交接”后重新推荐。",
        }),
      );
    }
    return cardEl;
  };

  function renderResults(): void {
    results.replaceChildren();
    if (!result) {
      results.hidden = true;
      return;
    }
    results.hidden = false;
    const head = h("div", { class: "agent-recommend-head" });
    head.append(
      h(
        "div",
        { class: "agent-recommend-head-copy" },
        h("h2", { class: "agent-recommend-section-title", text: "推荐结果" }),
        h("p", {
          class: "agent-recommend-help",
          text: `按 ${formatDateTime(result.generatedAt)} 的目录与本机状态筛选 · ${
            PLATFORM_LABELS[result.platform] ?? result.platform
          }`,
        }),
      ),
      badge(`${result.candidates.length} 个候选`, result.candidates.length ? "accent" : "muted"),
    );
    results.append(head);

    if (result.candidates.length === 0) {
      const missing = h("div", {
        id: "agent-recommend-missing",
        class: "agent-recommend-empty",
      });
      missing.append(
        h("h3", { class: "agent-recommend-title", text: "没有符合全部条件的候选" }),
        h("p", {
          class: "agent-recommend-help",
          text: "请查看下面尚未满足的条件；系统不会放宽硬约束或静默改用其他 Agent。",
        }),
      );
      if (result.missingRequirements.length > 0) {
        missing.append(
          bulletList("agent-recommend-missing-list", result.missingRequirements),
        );
      }
      results.append(missing);
      return;
    }

    const list = h("div", { class: "agent-recommend-list" });
    for (const candidate of result.candidates) list.append(renderCandidate(candidate));
    results.append(list);
  }

  const renderCatalog = (): void => {
    catalogList.replaceChildren();
    const statusLine = catalogSection.querySelector<HTMLElement>("#agent-catalog-status");
    if (!catalog) {
      catalogCount.textContent = "0 条";
      if (statusLine) statusLine.textContent = "目录尚未读取。";
      catalogList.append(
        emptyState({
          icon: "puzzle",
          title: "还没有目录数据",
          note: "点击右上角「刷新目录」读取有来源的产品声明与当前本机接入状态。",
        }),
      );
      return;
    }
    catalogCount.textContent = `${catalog.items.length} 条`;
    if (statusLine) {
      const observedAt = catalog.items[0]?.local.observedAt ?? catalog.generatedAt;
      statusLine.textContent = `当前平台：${PLATFORM_LABELS[catalog.platform] ?? catalog.platform} · 目录与本机状态读取于 ${formatDateTime(
        observedAt,
      )} · 安装、链接与连接分开显示`;
    }
    if (catalog.items.length === 0) {
      catalogList.append(
        emptyState({
          icon: "puzzle",
          title: "目录暂时为空",
          note: "当前没有可核对的 Agent 产品声明；请稍后刷新。",
        }),
      );
      return;
    }
    for (const item of catalog.items) catalogList.append(renderCatalogItem(item, catalog));
  };

  const renderCatalogItem = (
    item: AgentCatalogItem,
    snapshot: AgentCatalogSnapshot,
  ): HTMLElement => {
    const entry = item.entry;
    const local = effectiveLocalFact(item.local);
    const cardEl = h("article", {
      class: "agent-catalog-card",
      dataset: { catalogId: entry.id },
    });
    const head = h("div", { class: "agent-catalog-head" });
    const titleWrap = h("div", { class: "agent-recommend-title-wrap" });
    const titleRow = h("div", { class: "agent-recommend-name-row" });
    titleRow.append(
      h("h3", { class: "agent-recommend-title", text: entry.name }),
      entry.platforms.includes(snapshot.platform)
        ? badge(`支持 ${PLATFORM_LABELS[snapshot.platform]}`, "default")
        : badge("当前平台不支持", "warning"),
      ...(item.stale ? [badge("声明已过期", "warning")] : []),
    );
    titleWrap.append(
      titleRow,
      h("p", { class: "agent-recommend-summary", text: entry.summary }),
    );
    head.append(titleWrap);
    cardEl.append(head);

    const tags = h("div", { class: "agent-catalog-tags", ariaLabel: "目录能力" });
    for (const capability of entry.capabilities) {
      tags.append(badge(capability.label, "muted"));
    }
    cardEl.append(tags);

    const facts = h("dl", { class: "agent-fact-grid agent-catalog-facts" });
    facts.append(
      fact("支持平台", entry.platforms.map((platform) => PLATFORM_LABELS[platform]).join("、")),
      fact("本机状态", localStatusText(local)),
      fact("数据去向", dataPolicyText(entry.dataPolicy, item.stale)),
      fact("费用", costText(entry.cost, item.stale)),
      fact("来源与核对", sourceText(item)),
    );
    cardEl.append(facts);

    if (entry.limitations.length > 0) {
      const limitationLine = h("p", {
        class: "agent-catalog-limitations",
        text: `已登记限制：${entry.limitations.join("；")}`,
      });
      cardEl.append(limitationLine);
    }
    return cardEl;
  };

  const loadCatalogOnce = async (): Promise<boolean> => {
    const sequence = ++catalogRequestSeq;
    const requestedSignature = currentLocalSignature;
    el.dataset.loaded = "false";
    catalogSection.setAttribute("aria-busy", "true");
    const statusLine = catalogSection.querySelector<HTMLElement>("#agent-catalog-status");
    if (statusLine) statusLine.textContent = "正在读取目录与当前本机接入状态…";
    try {
      const snapshot = await ctx.bridge.getAgentCatalog();
      if (sequence !== catalogRequestSeq) return false;
      catalog = snapshot;
      catalogLoadedSignature = requestedSignature;
      if (feedback.textContent?.startsWith("未能刷新目录")) setFeedback("");
      renderCatalog();
      return true;
    } catch (error) {
      if (sequence !== catalogRequestSeq) return false;
      const message = errorText(error, "未能读取 Agent 目录");
      if (!catalog) {
        catalogList.replaceChildren(
          emptyState({
            icon: "puzzle",
            title: "目录读取失败",
            note: `${message}。请检查应用状态后重试。`,
          }),
        );
      }
      const currentStatusLine = catalogSection.querySelector<HTMLElement>("#agent-catalog-status");
      if (currentStatusLine) currentStatusLine.textContent = `目录刷新失败：${message}`;
      setFeedback(`未能刷新目录：${message}`, true);
      return false;
    }
  };

  const refresh = async (): Promise<void> => {
    if (catalogRefreshing) return;
    catalogRefreshing = true;
    let loaded = false;
    try {
      do {
        loaded = await loadCatalogOnce();
      } while (loaded && catalogLoadedSignature !== currentLocalSignature);
    } finally {
      catalogRefreshing = false;
      el.dataset.loaded = loaded ? "true" : "error";
      catalogSection.setAttribute("aria-busy", "false");
    }
  };

  const currentRequest = (): AgentRecommendationInput | undefined => {
    const stamp = currentStamp;
    if (!stamp) {
      setFeedback("当前没有绑定数字人，请先激活一位数字人后再推荐。", true);
      return undefined;
    }
    const task = taskInput.value.trim();
    if (!task) {
      setFeedback("请先填写任务说明。", true);
      taskInput.focus();
      return undefined;
    }
    const rawBudget = budgetInput.value.trim();
    let budget: AgentRecommendationInput["budget"];
    if (rawBudget) {
      const max = Number(rawBudget);
      if (!Number.isFinite(max) || max < 0) {
        setFeedback("预算上限必须是非负数字，或者留空表示不限制。", true);
        budgetInput.focus();
        return undefined;
      }
      const unit = budgetUnitInput.value.replace(/\s+/g, " ").trim();
      if (!unit || [...unit].length > BUDGET_UNIT_MAX_CHARS) {
        setFeedback("预算必须填写计价单位（最多 48 字），例如“次任务”或“每百万 token”。", true);
        budgetUnitInput.focus();
        return undefined;
      }
      budget = { max, currency: currencySelect.value, unit };
    }
    const capability = capabilitySelect.value as RequiredCapability;
    return {
      task,
      requiredCapabilities: capability ? [capability] : [],
      dataScope: dataScopeSelect.value as AgentDataScope,
      handoff: handoffSelect.value as AgentHandoffMode,
      ...(budget ? { budget } : {}),
      expectedRoleStamp: stamp,
    };
  };

  const runRecommendation = async (): Promise<void> => {
    if (submitting) return;
    const request = currentRequest();
    if (!request) return;
    const sequence = ++inputSequence;
    result = undefined;
    renderResults();
    setSubmitting(true);
    setFeedback("正在按目录声明与本机状态筛选…");
    try {
      const response = await ctx.bridge.recommendAgents(request);
      if (sequence !== inputSequence) return;
      result = response;
      renderResults();
      setFeedback(
        response.candidates.length > 0
          ? `找到 ${response.candidates.length} 个候选；请核对来源、费用与限制后自行决定。`
          : "没有符合全部条件的候选，请查看缺少的条件。",
        response.candidates.length === 0,
      );
    } catch (error) {
      if (sequence !== inputSequence) return;
      const message = errorText(error, "推荐失败，请检查条件后重试");
      setFeedback(message, true);
      ctx.toast(message, "error");
    } finally {
      if (sequence === inputSequence) setSubmitting(false);
    }
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void runRecommendation();
  });
  for (const control of [
    taskInput,
    capabilitySelect,
    dataScopeSelect,
    handoffSelect,
    budgetInput,
    currencySelect,
    budgetUnitInput,
  ]) {
    control.addEventListener("input", () => invalidateResult(true));
  }

  return {
    el,
    refresh,
    setActive(value: boolean): void {
      active = value;
    },
    update(status: DebugStatus): void {
      const nextLocalSignature = localFactsSignature(status);
      const localChanged =
        currentLocalSignature.length > 0 && currentLocalSignature !== nextLocalSignature;
      currentLocalSignature = nextLocalSignature;
      currentAgents = status.agents;
      const nextRole = roleKeyOf(status);
      currentStamp = nextRole.stamp;
      const previousRoleKey = lastRoleKey;
      const previousRoleIdentityKey = lastRoleIdentityKey;
      lastRoleKey = nextRole.key;
      lastRoleIdentityKey = nextRole.identityKey;
      if (previousRoleKey !== undefined && previousRoleKey !== nextRole.key) {
        const hadContent = taskInput.value.length > 0 || Boolean(result) || submitting;
        resetForRoleChange();
        if (previousRoleKey || hadContent) {
          setFeedback(
            previousRoleIdentityKey === nextRole.identityKey
              ? "当前数字人的设定已更新，已清空任务条件与推荐结果，请重新填写。"
              : "数字人已切换，已清空上一角色的任务条件与推荐结果。",
          );
        }
      } else {
        if (localChanged && (result || submitting)) {
          if (copyPending) {
            localStateChangedDuringCopy = true;
          } else {
            invalidateResult(
              true,
              "本机 Agent 接入状态已变化，请重新推荐后再复制任务说明。",
            );
          }
        }
        syncSubmitAvailability();
      }
      if (localChanged && catalog) renderCatalog();
      if (
        active &&
        catalog &&
        catalogLoadedSignature !== currentLocalSignature &&
        !catalogRefreshing
      ) {
        void refresh();
      }
    },
  };
}
