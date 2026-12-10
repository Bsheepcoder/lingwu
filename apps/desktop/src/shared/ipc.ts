/**
 * 主进程 ↔ 渲染进程的契约。
 *
 * 只有这一份类型，两端都从这里 import —— 任何一侧改字段，另一侧编译期就报错。
 */

import type { UnifiedState } from "@desktop-pet/core";

export type { UnifiedState };

export type Rect = { x: number; y: number; width: number; height: number };
export type Size = { width: number; height: number };

/** 主 → 桌宠页：唯一的状态入口。 */
export type PetCommand =
  | { type: "set-character"; character: CharacterView | undefined }
  | {
      type: "set-state";
      state: UnifiedState;
      group: string | undefined;
      actionFile: string | undefined;
      /** 动作唯一 id；同名不同组/同组同名时用它区分。 */
      actionId?: string;
    }
  | { type: "set-playback"; playing: boolean }
  /** 悬停菜单的开关；窗口隐藏时主进程会强制收起。 */
  | { type: "set-ring"; open: boolean }
  /** 主进程按真实光标位置判定的“鼠标是否在角色/菜单上”。 */
  | { type: "set-hover"; inside: boolean }
  /** 缩放：最长边的像素上限。比例 0–100 → 160–480px，50 = 320（本来的大小）。 */
  | { type: "set-scale"; maxEdge: number }
  /** 外观明暗跟随面板设置；`auto` 时渲染层再按系统偏好解析。 */
  | { type: "set-theme"; theme: ThemePref }
  | { type: "set-debug-frame"; enabled: boolean };

/** 桌宠页 → 主：布局与交互回执。 */
export interface PetBridge {
  reportContentSize(size: Size): void;
  reportVideoHitbox(hitbox: Rect | undefined): void;
  beginWindowMove(anchor: { x: number; y: number }): void;
  moveWindow(): void;
  endWindowMove(): void;
  openMenu(): void;
  openDebugPanel(): void;
  /** 悬停菜单：打开某个面板视图。 */
  openPanel(view: PanelView): void;
  /** 悬停菜单：隐藏桌面角色（仍可从设置重新打开）。 */
  hidePet(): void;
  onCommand(cb: (cmd: PetCommand) => void): void;
  /** 当前已导入角色的动作清单（页面初始化时拉一次）。 */
  getCharacter(): Promise<CharacterView | undefined>;
}

export interface ActionView {
  /** 动作唯一 id（组 + 显示名 + 序号），用于跨组同名与热更新后的身份判断。 */
  id: string;
  /** 动作显示名，来自包清单里的 `name` / `scene`。 */
  name: string;
  /** 动作组，决定它在哪个状态下被选中。 */
  group: string;
  /** 可直接喂给 `<video src>` 的地址（自定义协议）。 */
  url: string;
  loop: boolean;
}

/**
 * 一个场景：包里的一个状态目录，下面挂 0..N 段动作。
 * 与 `groups` 的分别：`groups` 只有有动作的场景；`scenes` 保留包里声明过的空场景。
 */
export interface SceneView {
  /** 包里的场景 key：idle / working / resting / feedback（或自定义）。 */
  key: string;
  /** 中文名，来自 label_zh；没有就用 key。 */
  label: string;
  /**
   * 场景动作的归类键：基础场景是翻译后的 core 组名（idle/work/rest/alert），
   * 自定义场景就是它的 key。状态机只认前者，自定义场景不会被选中。
   */
  group: string;
  /** 该场景下的动作；允许为空。 */
  actions: ActionView[];
  /** 是否四个基础场景之一。 */
  required: boolean;
  /**
   * 空场景的回落链展示文案（如 "work → think → idle"），由数据层用 core 映射推导。
   * 非空场景为 undefined——UI 不手写回落链。
   */
  fallback?: string;
}

export interface CharacterView {
  id: string;
  name: string;
  description: string;
  actions: ActionView[];
  /** 有动作的场景集合，状态回落链读它。 */
  groups: string[];
  /** 包里声明过的完整场景列表（含空场景），场景页读它。 */
  scenes: SceneView[];
}

/** 面板的视图。左栏的角色不随它变。 */
export type PanelView =
  | "panel"
  | "library"
  | "plugins"
  | "scenes"
  | "settings"
  | "debug";

/** 外观偏好。`auto` 跟随系统深浅。 */
export type ThemePref = "auto" | "light" | "dark";

/**
 * 存在 userData/settings.json 里的东西。
 *
 * `scale` 是滑条位置 0–100，**不是**给用户看的数字：50 = 它本来的大小。
 * 内部存位置而不是百分比，是因为"能不给用户看数就不看"——
 * 这个值只在换算成像素时才有意义。
 */
export interface PanelSettings {
  theme: ThemePref;
  scale: number;
  autostart: boolean;
  /** 是否在桌面上显示角色。关闭后只保留面板里的预览。 */
  showPet: boolean;
  position?: { x: number; y: number };
  /** 上次在用哪个角色；没有就按"导入的优先、内置兜底"的顺序找。 */
  characterId?: string;
}

/** 角色库里的一行。 */
export interface CharacterSummary {
  id: string;
  name: string;
  /** 已有组，例如 alert / idle / rest。 */
  groups: string[];
  /** 场景数（含空场景），角色库列表用。 */
  sceneCount: number;
  actions: number;
  builtin: boolean;
  active: boolean;
  /** 面板母图（`pet-media://`），没有就是 undefined。 */
  portrait: string | undefined;
}

export interface CharacterRef {
  id: string;
  name: string;
  description: string;
  groups: string[];
  /** 面板场景页用；桌宠页不用。 */
  scenes: SceneView[];
  portrait: string | undefined;
  /** 面板左栏要播和桌面上同一段动画，所以动作表也得带过来。 */
  actions: ActionView[];
  /** 当前在播的动作名；面板据此切视频。 */
  actionFile: string | undefined;
  /** 当前在播的动作 id；同名动作靠它区分。 */
  actionId: string | undefined;
}

/**
 * 本地热更新。
 *
 * 设计成"能热的部分就热"：
 *  - 只换渲染层（面板 + 桌宠页）与角色资源 → 窗口 reload 就行，进程不退出；
 *  - 改了主进程 → 打包态只能换安装包（`needs-install`），开发态重启一次。
 * 不假装主进程能热替换，那是 Electron 做不到的事。
 *
 * 一个显式的阶段，代替原来的 available/applied 两个布尔：
 * 面板要能区分"正在写""已生效""需换安装包""失败已回滚"，布尔组合表达不了。
 */
export type UpdatePhase =
  /** 没有可用的包。 */
  | "idle"
  /** 有更新，等用户点。 */
  | "available"
  /** 正在解压/替换。 */
  | "applying"
  /** 已热更生效。 */
  | "applied"
  /** 开发态：改了主进程，重启一次。 */
  | "needs-restart"
  /** 打包态：改了主进程，必须换新的安装包。 */
  | "needs-install"
  /** 失败；若发生过回滚，current 已是回滚后的版本。 */
  | "error";

/** 更新包里换了什么。面板用它解释"为什么不用重启"。 */
export interface UpdateChanges {
  renderer: number;
  characters: number;
  main: number;
  preload: number;
}

/** 一次应用要跨过的四步。卡住时阶段名就是唯一的排障信息。 */
export type ApplyStage = "extract" | "characters" | "swap" | "state";

export interface UpdateState {
  phase: UpdatePhase;
  /** 包里的版本；没有可用包时等于 current。 */
  version: string;
  /** 当前实际生效的版本（可能是上次热更新上去的）。 */
  current: string;
  releasedAt: string | undefined;
  notes: string[];
  /** 按包内容判定的结果，不是 update.json 的自述。 */
  requiresRestart: boolean;
  changes: UpdateChanges;
  /** 回滚目标（上一版），没有就 undefined。 */
  previous: { version: string; appliedAt: number } | undefined;
  appliedAt: number | undefined;
  error: string | undefined;
  /** 投递目录。面板要显示它、要能一键打开——这是本地通道的说明书。 */
  inboxDir: string;
  /** 仅在 applying 时有值：当前在做什么。 */
  stage: ApplyStage | undefined;
  /** 本阶段的开始时间（epoch ms）；界面用它算“已用时”。 */
  stageStartedAt: number | undefined;
  /** 当前阶段超过 90 秒。不中断，只如实告知。 */
  stuck: boolean;
}

/** 回执的两种语气：成功用陈述，失败用告警色并停久一点。 */
export type ToastKind = "ok" | "error";

/** 应用一次更新的结果。`restarted` 为真时进程正在退出，调用方不要再碰 DOM。 */
export interface ApplyResult {
  ok: boolean;
  phase: UpdatePhase;
  message: string;
  restarted: boolean;
}

/** 状态宿主吐出来的那部分（面板负责再补 view 与 characters）。 */
export interface HostStatus {
  state: UnifiedState;
  pending: UnifiedState | undefined;
  group: string | undefined;
  actionFile: string | undefined;
  actionId: string | undefined;
  /** 本态实际按顺序试过的组；命中的那个是最后一个（全没命中则空）。 */
  tried: string[];
  character: CharacterRef | undefined;
  settings: PanelSettings;
  /** 开机自启在开发态（未打包）写不进开机项，面板要如实标注。 */
  autostartEffective: boolean;
  update: UpdateState;
  /** 最近 30 条"收到什么 → 判成什么"。 */
  log: { at: number; from: string; to: UnifiedState; reason: string }[];
}

export interface DebugStatus extends HostStatus {
  view: PanelView;
  characters: CharacterSummary[];
  /** 编译进主进程的版本；设置页兜底用。 */
  appVersion?: string;
  /** 当前实际生效的版本（可能被本地热更新抬高）。 */
  effectiveVersion?: string;
}

/** 面板 → 主。白名单，渲染层拿不到 ipcRenderer 本身。 */
export interface DebugBridge {
  setState(state: UnifiedState): void;
  /** 手动试播某段动作：面板预览与桌面角色一起换，直到下一次状态变化。 */
  playAction(actionId: string): Promise<DebugStatus>;
  flood(count: number): void;
  getStatus(): Promise<DebugStatus>;
  onStatus(cb: (s: DebugStatus) => void): void;
  navigate(view: PanelView): Promise<DebugStatus>;
  setTheme(theme: ThemePref): Promise<DebugStatus>;
  setScale(pos: number): Promise<DebugStatus>;
  setAutostart(on: boolean): Promise<DebugStatus>;
  setShowPet(on: boolean): Promise<DebugStatus>;
  useCharacter(id: string): Promise<DebugStatus>;
  importPack(): Promise<{ ok: boolean; message: string }>;
  /** 重新扫一次更新目录。 */
  checkUpdate(): Promise<DebugStatus>;
  /** 应用已发现的更新；返回是否需要重启。 */
  applyUpdate(): Promise<ApplyResult>;
  /** 打开投递目录，让用户知道包该放哪儿。 */
  openUpdateFolder(): void;
  /**
   * 回到上一版。
   *
   * 这是整个面板里**唯一必须重启**的操作：渲染层路径变了，已加载的页面不会自己换。
   * 返回 `restarted` 为真时进程正在退出，调用方不要再碰 DOM。
   */
  rollbackUpdate(): Promise<ApplyResult>;
  /** 主进程发来的一句回执（双击坏包、切换失败之类，界面上必须有解释）。 */
  onToast(cb: (t: { text: string; kind: ToastKind }) => void): void;
  minimizePanel(): void;
  closePanel(): void;
  quit(): void;
}
