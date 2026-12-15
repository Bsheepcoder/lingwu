/**
 * 桌面面板的 UI 组件层。
 *
 * 只做三件事：统一 DOM 结构、统一可访问性、统一交互入口。
 * 不碰业务状态，也不认识 DebugStatus——视图层把数据翻译成属性再传进来。
 */

export type Child = Node | string | null | undefined | false;

export interface ElAttrs {
  id?: string;
  class?: string;
  text?: string;
  title?: string;
  role?: string;
  type?: string;
  ariaLabel?: string;
  ariaChecked?: string;
  ariaPressed?: string;
  hidden?: boolean;
  disabled?: boolean;
  dataset?: Record<string, string>;
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: ElAttrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs.id) el.id = attrs.id;
  if (attrs.class) el.className = attrs.class;
  if (attrs.text !== undefined) el.textContent = attrs.text;
  if (attrs.title) el.title = attrs.title;
  if (attrs.role) el.setAttribute("role", attrs.role);
  if (attrs.type) el.setAttribute("type", attrs.type);
  if (attrs.ariaLabel) el.setAttribute("aria-label", attrs.ariaLabel);
  if (attrs.ariaChecked !== undefined) el.setAttribute("aria-checked", attrs.ariaChecked);
  if (attrs.ariaPressed !== undefined) el.setAttribute("aria-pressed", attrs.ariaPressed);
  if (attrs.hidden) el.hidden = true;
  if (attrs.disabled) (el as HTMLButtonElement).disabled = true;
  for (const [key, value] of Object.entries(attrs.dataset ?? {})) el.dataset[key] = value;
  append(el, children);
  return el;
}

export function append(parent: Element, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
}

export type IconName =
  | "paw"
  | "library"
  | "puzzle"
  | "sliders"
  | "right"
  | "left"
  | "archive"
  | "monitor"
  | "sun"
  | "moon"
  | "repeat"
  | "scene"
  | "plus"
  | "x"
  | "download"
  | "copy"
  | "chevron-down"
  | "play";

export function icon(name: IconName, size: 12 | 14 | 16 | 24 | 28 = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `i i-${size}`);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

export function iconButton(opts: {
  id?: string;
  icon: IconName;
  label: string;
  onClick: () => void;
  class?: string;
  size?: 12 | 14 | 16 | 24 | 28;
  /** `ghost`（默认）无底无框，`field` 带一层 muted 底。 */
  variant?: "ghost" | "field";
}): HTMLButtonElement {
  const btn = h("button", {
    id: opts.id,
    class: `icon-button${opts.variant === "field" ? " field" : ""}${
      opts.class ? ` ${opts.class}` : ""
    }`,
    type: "button",
    ariaLabel: opts.label,
    title: opts.label,
  });
  btn.append(icon(opts.icon, opts.size ?? 14));
  btn.addEventListener("click", opts.onClick);
  return btn;
}

export function button(opts: {
  id?: string;
  label: string;
  onClick: () => void;
  variant?: "primary" | "field" | "ghost" | "link";
  icon?: IconName;
  disabled?: boolean;
  /** 额外子节点：用于“标签后面还要跟一个小点/计数”的情形。 */
  extra?: Child;
}): HTMLButtonElement {
  const btn = h("button", {
    id: opts.id,
    class: `button ${opts.variant ?? "ghost"}`,
    type: "button",
    disabled: opts.disabled,
  });
  if (opts.icon) btn.append(icon(opts.icon, 14));
  if (opts.label) btn.append(h("span", { text: opts.label }));
  if (opts.extra) btn.append(opts.extra);
  btn.addEventListener("click", opts.onClick);
  return btn;
}

export function divider(className = ""): HTMLElement {
  return h("div", { class: `divider${className ? ` ${className}` : ""}`, role: "separator" });
}

/**
 * 行式按钮：整行可点、语义是按钮、长相是列表行。
 *
 * 角色库的条目、导入行、调试梯子的每一格都是这个形状。
 * 它们不该长成 `.button`（那是一条按钮，不是一行），也不该在视图里
 * 各自拼一遍 `<button class=...>`——那样两边会慢慢分叉。
 */
export function rowButton(opts: {
  class: string;
  label: string;
  onClick?: () => void;
  dataset?: Record<string, string>;
}): HTMLButtonElement {
  const btn = h("button", {
    class: opts.class,
    type: "button",
    ariaLabel: opts.label,
    dataset: opts.dataset,
  });
  if (opts.onClick) btn.addEventListener("click", opts.onClick);
  return btn;
}

export function badge(
  text: string,
  tone: "default" | "accent" | "muted" | "warning" = "default",
): HTMLSpanElement {
  return h("span", { class: `badge ${tone}`, text });
}

export function dot(className = ""): HTMLSpanElement {
  return h("span", { class: `dot${className ? ` ${className}` : ""}` });
}

export function card(className = "", ...children: Child[]): HTMLElement {
  const el = h("section", { class: `card${className ? ` ${className}` : ""}` });
  append(el, children);
  return el;
}

export function settingRow(opts: {
  id?: string;
  title: string;
  sub?: string;
  control?: Child;
  class?: string;
}): HTMLElement {
  const root = h("div", { id: opts.id, class: `setting-row${opts.class ? ` ${opts.class}` : ""}` });
  const copy = h("div", { class: "setting-copy" });
  copy.append(h("p", { class: "setting-title", text: opts.title }));
  if (opts.sub !== undefined) copy.append(h("p", { class: "setting-sub", text: opts.sub }));
  root.append(copy);
  if (opts.control) root.append(opts.control);
  return root;
}

export function linkRow(opts: {
  id?: string;
  title: string;
  sub?: string;
  action?: string;
  onClick: () => void;
}): HTMLButtonElement {
  const btn = h("button", { id: opts.id, class: "setting-row setting-button", type: "button" });
  const copy = h("div", { class: "setting-copy" });
  copy.append(h("p", { class: "setting-title", text: opts.title }));
  if (opts.sub !== undefined) copy.append(h("p", { class: "setting-sub", text: opts.sub }));
  btn.append(copy);
  if (opts.action) btn.append(h("span", { class: "setting-action", text: opts.action }));
  btn.append(icon("right", 14));
  btn.addEventListener("click", opts.onClick);
  return btn;
}

export function toggle(opts: {
  id?: string;
  label: string;
  onChange: (on: boolean) => void;
}): { el: HTMLButtonElement; set: (on: boolean) => void } {
  const el = h("button", {
    id: opts.id,
    class: "switch",
    type: "button",
    role: "switch",
    ariaLabel: opts.label,
    ariaChecked: "false",
  });
  el.append(h("span", { class: "switch-thumb" }));
  const set = (on: boolean): void => {
    el.setAttribute("aria-checked", String(on));
  };
  el.addEventListener("click", () => {
    const on = el.getAttribute("aria-checked") === "true";
    set(!on);
    opts.onChange(!on);
  });
  return { el, set };
}

/**
 * 滑条。
 *
 * `onInput` 每一格都调（本地预览），`onCommit` 只在松手 / 键盘结束时调（写设置、
 * 走 IPC）。不拆的话拖一次会发几十次 IPC，靠 debounce 兜——能用，但语义不对。
 */
export function slider(opts: {
  id?: string;
  label: string;
  value: number;
  onInput: (value: number) => void;
  onCommit?: (value: number) => void;
}): { el: HTMLInputElement; set: (value: number) => void } {
  const input = h("input", {
    id: opts.id,
    class: "range",
    type: "range",
    ariaLabel: opts.label,
  });
  input.min = "0";
  input.max = "100";
  input.step = "1";
  let value = opts.value;
  const paint = (): void => input.style.setProperty("--p", `${value}%`);
  const set = (next: number): void => {
    value = Math.max(0, Math.min(100, Math.round(next)));
    if (document.activeElement !== input) input.value = String(value);
    paint();
  };
  input.addEventListener("input", () => {
    value = Number(input.value);
    paint();
    opts.onInput(value);
  });
  input.addEventListener("change", () => opts.onCommit?.(Number(input.value)));
  set(opts.value);
  input.value = String(value);
  return { el: input, set };
}

/** 一段文本/密码输入。`change` 时才提交，避免每敲一个字就发 IPC。 */
export function textField(opts: {
  id?: string;
  label: string;
  placeholder?: string;
  value?: string;
  type?: "text" | "password";
  onCommit?: (value: string) => void;
}): { el: HTMLInputElement; set: (value: string) => void } {
  const input = h("input", {
    id: opts.id,
    class: "text-input",
    type: opts.type ?? "text",
    ariaLabel: opts.label,
  });
  input.placeholder = opts.placeholder ?? "";
  input.value = opts.value ?? "";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.addEventListener("change", () => opts.onCommit?.(input.value.trim()));
  return {
    el: input,
    set(value: string): void {
      if (document.activeElement !== input) input.value = value;
    },
  };
}

export function segmented<T extends string>(opts: {
  value: T;
  ariaLabel: string;
  options: { value: T; label: string; icon?: IconName }[];
  onChange: (value: T) => void;
}): { el: HTMLElement; set: (value: T) => void } {
  const el = h("div", { class: "segmented", role: "group", ariaLabel: opts.ariaLabel });
  // 两个 CSS 变量：--n 决定滑块宽度，--i 决定它停在第几格
  el.style.setProperty("--n", String(opts.options.length));
  el.append(h("span", { class: "segmented-thumb" }));

  const buttons: { value: T; el: HTMLButtonElement }[] = [];
  for (const option of opts.options) {
    const btn = h("button", {
      class: "segmented-option",
      type: "button",
      ariaPressed: "false",
    });
    if (option.icon) btn.append(icon(option.icon, 14));
    btn.append(h("span", { text: option.label }));
    btn.addEventListener("click", () => {
      set(option.value);
      opts.onChange(option.value);
    });
    el.append(btn);
    buttons.push({ value: option.value, el: btn });
  }

  const set = (value: T): void => {
    let index = 0;
    for (const [i, button] of buttons.entries()) {
      const on = button.value === value;
      if (on) index = i;
      button.el.setAttribute("aria-pressed", String(on));
      button.el.classList.toggle("active", on);
    }
    el.style.setProperty("--i", String(index));
  };
  set(opts.value);
  return { el, set };
}

export function navTile(opts: {
  view: string;
  icon: IconName;
  label: string;
  note: string;
  noteId?: string;
  dotId?: string;
  onClick: () => void;
}): { el: HTMLButtonElement; setNote: (text: string) => void; setDot: (show: boolean) => void } {
  const el = h("button", {
    class: "nav-tile",
    type: "button",
    dataset: { go: opts.view },
  });
  const iconWrap = h("span", { class: "nav-icon" });
  iconWrap.append(icon(opts.icon, 16));
  const copy = h("span", { class: "nav-copy" });
  copy.append(h("span", { class: "nav-label", text: opts.label }));
  const note = h("span", { id: opts.noteId, class: "nav-note", text: opts.note });
  copy.append(note);
  const state = h("span", { id: opts.dotId, class: "nav-dot", hidden: true });
  const chevron = h("span", { class: "nav-chevron" });
  chevron.append(icon("right", 14));
  el.append(iconWrap, copy, state, chevron);
  el.addEventListener("click", opts.onClick);
  return {
    el,
    setNote: (text: string) => {
      note.textContent = text;
    },
    setDot: (show: boolean) => {
      state.hidden = !show;
    },
  };
}

export function pageHeader(opts: {
  title: string;
  note: string;
  backLabel?: string;
  onBack?: () => void;
  actions?: Child;
}): { el: HTMLElement; setNote: (note: string) => void } {
  const el = h("header", { class: "page-header" });
  const main = h("div", { class: "page-heading" });
  const top = h("div", { class: "page-title-row" });
  top.append(h("h1", { class: "page-title", text: opts.title }));
  const note = h("span", { class: "page-note", text: opts.note });
  top.append(note);
  main.append(top);
  el.append(main);
  const tools = h("div", { class: "page-tools" });
  if (opts.actions) tools.append(opts.actions);
  if (opts.backLabel && opts.onBack) {
    const back = button({ label: opts.backLabel, variant: "link", icon: "left", onClick: opts.onBack });
    back.classList.add("back-button");
    tools.append(back);
  }
  el.append(tools);
  return {
    el,
    setNote: (text: string) => {
      note.textContent = text;
    },
  };
}

export function sectionLabel(text: string): HTMLParagraphElement {
  return h("p", { class: "section-label", text });
}

export function emptyState(opts: {
  icon: IconName;
  title: string;
  note: string;
  action?: Child;
}): HTMLElement {
  const wrap = h("div", { class: "empty-state" });
  const iconWrap = h("span", { class: "empty-icon" });
  iconWrap.append(icon(opts.icon, 28));
  wrap.append(iconWrap);
  wrap.append(h("h2", { class: "empty-title", text: opts.title }));
  wrap.append(h("p", { class: "empty-note", text: opts.note }));
  if (opts.action) wrap.append(opts.action);
  return wrap;
}
