/**
 * 当前数字人的短期生命周期记录。
 *
 * 只保留本次运行的内存事件，不写盘、不形成长期记忆；用来让概览页看清
 * “观察到了什么 → 模型怎么想 → 性格如何裁决 → 最终做了什么”，并统计
 * 模型返回的实际 token 用量。内容与长度都先清洗再进入面板。
 */

import type { ModelCallEvent, ModelUsage } from "../shared/model";
import type {
  LifecycleEventStatus,
  LifecycleEventView,
  LifecycleObserverPreferences,
  LifecycleObserverStage,
  LifecycleObserverView,
  LifecycleObservationView,
  LifecycleStage,
  LifecycleStatus,
} from "../shared/ipc";

export interface LifecycleInput {
  stage: LifecycleStage;
  status: LifecycleEventStatus;
  title: string;
  detail?: string;
  actorId?: string;
  actorName?: string;
  actionId?: string;
  target?: string;
  targetName?: string;
  reason?: string;
  model?: string;
  usage?: ModelUsage;
}

export interface LifecycleActor {
  id: string;
  name?: string;
}

export interface LifecycleScope {
  actorId?: string;
  observers?: LifecycleObserverPreferences;
}

const MAX_EVENTS = 80;
const MAX_TEXT = 240;
const OBSERVER_STAGES: readonly LifecycleObserverStage[] = [
  "observe",
  "model",
  "decide",
  "act",
];

const OBSERVER_META: Record<
  LifecycleObserverStage,
  Pick<
    LifecycleObserverView,
    "label" | "source" | "input" | "output" | "description" | "configTarget"
  >
> = {
  observe: {
    label: "观察",
    source: "系统事实 + 已授权窗口",
    input: "当前事实、有效期与授权",
    output: "短期观察摘要",
    description: "看见机会与可用的上下文，不保存成长期记忆。",
    configTarget: "capabilities",
  },
  model: {
    label: "理解",
    source: "用户配置的模型",
    input: "性格说明、有效事实与动作声明",
    output: "受限方案与 token 用量",
    description: "模型只能理解情境并提出方案，不能创造动作或改权限。",
    configTarget: "model",
  },
  decide: {
    label: "裁决",
    source: "性格规则 + 硬条件守卫",
    input: "模型方案、性格权重、授权与时机",
    output: "唯一的执行或不行动结果",
    description: "先检查硬条件，再应用一次性格阈值，不重复计分。",
    configTarget: "personas",
  },
  act: {
    label: "行动",
    source: "Lumi 表现协调器 + 能力执行器",
    input: "裁决结果与动作参数",
    output: "气泡、动作或明确的静默",
    description: "唯一协调出口负责展示，不覆盖 Agent 必达提示。",
    configTarget: "capabilities",
  },
};

const STAGE_OBSERVER: Partial<Record<LifecycleStage, LifecycleObserverStage>> = {
  observe: "observe",
  model: "model",
  decide: "decide",
  act: "act",
};

function clean(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const chars = [...text];
  return chars.length > MAX_TEXT ? `${chars.slice(0, MAX_TEXT - 1).join("")}…` : text;
}

function usageOf(value: ModelUsage | undefined): ModelUsage | undefined {
  if (!value) return undefined;
  const promptTokens = Math.max(0, Math.round(value.promptTokens));
  const completionTokens = Math.max(0, Math.round(value.completionTokens));
  const totalTokens = Math.max(0, Math.round(value.totalTokens || promptTokens + completionTokens));
  return { promptTokens, completionTokens, totalTokens };
}

const OPERATION_TITLE: Record<ModelCallEvent["operation"], string> = {
  "probe:text": "模型 · 文本探测",
  "probe:structured": "模型 · 结构化探测",
  "probe:vision": "模型 · 视觉探测",
  chat: "模型 · 角色对话",
  propose: "模型 · 主动方案",
  describe: "模型 · 观察摘要",
  feed: "模型 · 投喂整理",
  models: "模型 · 获取列表",
};

export class LifecycleStore {
  private events: LifecycleEventView[] = [];
  private nextId = 1;
  private readonly observing = new Map<string, LifecycleObservationView>();
  private readonly totals = new Map<
    string,
    { calls: number; promptTokens: number; completionTokens: number; totalTokens: number }
  >();
  private readonly updatedAt = new Map<string, number>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  record(input: LifecycleInput, actor?: LifecycleActor): LifecycleEventView {
    const at = this.now();
    const event: LifecycleEventView = {
      id: `life-${this.nextId++}`,
      at,
      stage: input.stage,
      status: input.status,
      title: clean(input.title) ?? "事件",
      ...(clean(input.detail) ? { detail: clean(input.detail) } : {}),
      ...((input.actorId ?? actor?.id)
        ? { actorId: input.actorId ?? actor?.id }
        : {}),
      ...(clean(input.actorName ?? actor?.name)
        ? { actorName: clean(input.actorName ?? actor?.name) }
        : {}),
      ...(clean(input.actionId) ? { actionId: clean(input.actionId) } : {}),
      ...(clean(input.target) ? { target: clean(input.target) } : {}),
      ...(clean(input.targetName) ? { targetName: clean(input.targetName) } : {}),
      ...(clean(input.reason) ? { reason: clean(input.reason) } : {}),
      ...(clean(input.model) ? { model: clean(input.model) } : {}),
      ...(usageOf(input.usage) ? { usage: usageOf(input.usage) } : {}),
    };
    this.events = [event, ...this.events].slice(0, MAX_EVENTS);
    const scope = input.actorId ?? actor?.id ?? "";
    this.updatedAt.set(scope, at);
    return { ...event, ...(event.usage ? { usage: { ...event.usage } } : {}) };
  }

  recordModelCall(
    call: ModelCallEvent,
    actor?: LifecycleActor,
    model?: string,
  ): LifecycleEventView {
    const scope = actor?.id ?? "";
    const usage = usageOf(call.usage);
    if (usage) {
      const totals = this.totals.get(scope) ?? {
        calls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      };
      totals.calls += 1;
      totals.promptTokens += usage.promptTokens;
      totals.completionTokens += usage.completionTokens;
      totals.totalTokens += usage.totalTokens;
      this.totals.set(scope, totals);
    }
    const detail = call.ok
      ? usage
        ? `输入 ${usage.promptTokens} · 输出 ${usage.completionTokens} · 合计 ${usage.totalTokens} token`
        : "服务已返回"
      : call.error ?? "模型请求未通过";
    return this.record(
      {
        stage: "model",
        status: call.ok ? "success" : "failed",
        title: OPERATION_TITLE[call.operation],
        detail,
        ...(model ? { model } : {}),
        ...(usage ? { usage } : {}),
        ...(!call.ok && call.error ? { reason: call.error } : {}),
      },
      actor,
    );
  }

  observe(observation: LifecycleObservationView, actorId = ""): void {
    this.observing.set(actorId, {
      ...observation,
      ...(clean(observation.targetName) ? { targetName: clean(observation.targetName) } : {}),
      summary: clean(observation.summary) ?? "已取得窗口画面",
    });
    this.updatedAt.set(actorId, this.now());
  }

  clearObservation(): void {
    this.observing.clear();
  }

  status(
    prefs: LifecycleObserverPreferences = {},
    scope?: LifecycleScope,
  ): LifecycleStatus {
    const now = this.now();
    const scoped = scope?.actorId !== undefined;
    const scopedKey = scope?.actorId ?? "";
    const observerPrefs = prefs;
    for (const [key, observation] of this.observing) {
      if (observation.expiresAt <= now) this.observing.delete(key);
    }
    const visibleEvents = this.events
      .filter((event) => {
        if (scope?.actorId !== undefined && event.actorId !== scope.actorId) return false;
        const stage = STAGE_OBSERVER[event.stage];
        return !stage || observerPrefs[stage]?.enabled !== false;
      })
      .map((event) => {
        const stage = STAGE_OBSERVER[event.stage];
        const copy: LifecycleEventView = {
          ...event,
          ...(event.usage ? { usage: { ...event.usage } } : {}),
        };
        if (stage && observerPrefs[stage]?.detail === "summary") {
          delete copy.detail;
          delete copy.reason;
        }
        return copy;
      });
    const observers: LifecycleObserverView[] = OBSERVER_STAGES.map((stage) => {
      const events = this.events.filter(
        (event) =>
          (scope?.actorId === undefined || event.actorId === scope.actorId) &&
          STAGE_OBSERVER[event.stage] === stage,
      );
      const latest = events[0];
      const pref = observerPrefs[stage];
      return {
        stage,
        ...OBSERVER_META[stage],
        enabled: pref?.enabled !== false,
        detail: pref?.detail === "summary" ? "summary" : "full",
        eventCount: events.length,
        ...(latest
          ? {
              lastAt: latest.at,
              lastStatus: latest.status,
            }
          : {}),
      };
    });
    const activeObservation = scoped
      ? this.observing.get(scopedKey)
      : [...this.observing.values()].sort((a, b) => b.observedAt - a.observedAt)[0];
    const totals = scoped
      ? (this.totals.get(scopedKey) ?? {
          calls: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        })
      : [...this.totals.values()].reduce(
          (sum, item) => ({
            calls: sum.calls + item.calls,
            promptTokens: sum.promptTokens + item.promptTokens,
            completionTokens: sum.completionTokens + item.completionTokens,
            totalTokens: sum.totalTokens + item.totalTokens,
          }),
          { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        );
    return {
      events: visibleEvents,
      observers,
      totals,
      ...(activeObservation
        ? {
            observing: {
              ...activeObservation,
              ...(activeObservation.targetName
                ? { targetName: activeObservation.targetName }
                : {}),
            },
          }
        : {}),
      updatedAt: scoped
        ? (this.updatedAt.get(scopedKey) ?? 0)
        : Math.max(0, ...this.updatedAt.values()),
    };
  }
}
