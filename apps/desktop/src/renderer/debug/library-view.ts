/**
 * 角色视图：关联 / 角色包 / 性格。
 *
 * 「关联」回答的是“哪个身体用哪份性格”，是主入口；「角色包」只管身体、
 * 动作、更新与创作；「性格」管理可复用的多份四轴模型。三个 Tab 分开后，
 * 换外观、换性格、分配关系不会混在同一张卡里。
 */

import type {
  CharacterSummary,
  CharacterUpdateBehavior,
  CharacterUpdateEntry,
  DebugStatus,
  PersonaRecordView,
  PersonaStudioStatus,
  PersonaTraitKey,
  PersonaTraits,
  PersonaType,
} from "../../shared/ipc";
import {
  badge,
  button,
  card,
  divider,
  dot,
  emptyState,
  h,
  icon,
  pageHeader,
  segmented,
  settingRow,
  slider,
  textField,
  toggle,
} from "./components";
import type { ViewContext, ViewInstance } from "./views";

type RoleTab = "bindings" | "packs" | "personas";

export interface LibraryViewDeps {
  createCharacterCard(ctx: ViewContext): {
    el: HTMLElement;
    update(summary: CharacterSummary, update?: CharacterUpdateEntry): void;
  };
  listFor(status: DebugStatus): CharacterSummary[];
  thumbnail(summary: CharacterSummary): HTMLElement;
  formatTime(ts: number | undefined): string;
  fieldBlock(
    title: string,
    sub: string | undefined,
    ...controls: (Node | string)[]
  ): HTMLElement;
}

const ROLE_TABS: { value: RoleTab; label: string }[] = [
  { value: "packs", label: "角色包" },
  { value: "personas", label: "性格" },
  { value: "bindings", label: "关联" },
];

const PERSONA_KEYS: PersonaTraitKey[] = [
  "approach",
  "curiosity",
  "consideration",
  "spontaneity",
];

const FOOT_COPY: Record<RoleTab, string> = {
  bindings: "关联只决定角色包使用哪份性格；同一个角色包也可以随时切换成另一份性格。",
  packs: "角色包升级只替换身体、动作与素材，不会覆盖性格档案与关联。",
  personas: "性格是独立档案，可复用于多个角色包；修改只影响当前选中的这一份。",
};

function sectionHead(title: string, sub: string): HTMLElement {
  const head = h("div", { class: "library-section-head" });
  const copy = h("div");
  copy.append(
    h("p", { class: "library-section-title", text: title }),
    h("p", { class: "library-section-sub", text: sub }),
  );
  head.append(copy);
  return head;
}

interface BindingRow {
  el: HTMLElement;
  update: (summary: CharacterSummary, studio: PersonaStudioStatus) => void;
}

function createBindingRow(
  ctx: ViewContext,
  deps: LibraryViewDeps,
  packageId: string,
): BindingRow {
  let summary: CharacterSummary | undefined;
  let currentPersonaId: string | undefined;
  let lastStudio: PersonaStudioStatus | undefined;
  let optionsKey = "";
  let portrait: string | undefined;

  const el = h("article", { class: "binding-card", dataset: { packageId } });
  const head = h("div", { class: "binding-head" });
  const thumb = h("span", { class: "binding-thumb" });
  const copy = h("div", { class: "binding-copy" });
  const titleRow = h("div", { class: "binding-title-row" });
  const name = h("span", { class: "binding-name", text: "—" });
  const live = h("span", { class: "entry-live binding-live" });
  live.append(dot("live"), h("span", { text: "使用中" }));
  const meta = h("span", { class: "binding-meta" });
  titleRow.append(name, live);
  copy.append(titleRow, meta);

  const useBtn = button({
    label: "使用",
    variant: "field",
    onClick: () => {
      if (!summary || summary.active || useBtn.disabled) return;
      useBtn.disabled = true;
      void ctx.bridge
        .useCharacter(summary.id)
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "切换角色失败", "error"))
        .finally(() => {
          useBtn.disabled = false;
        });
    },
  });
  useBtn.classList.add("binding-use");
  useBtn.title = "把这个角色包放到桌面上";
  head.append(thumb, copy, useBtn);

  const controls = h("div", { class: "binding-controls" });
  const controlLabel = h("span", { class: "binding-control-label", text: "关联性格" });
  const select = h("select", {
    class: "text-input binding-select",
    ariaLabel: "关联性格",
  });
  select.addEventListener("change", () => {
    if (!lastStudio) return;
    const nextId = select.value || null;
    const chosen = nextId
      ? lastStudio.personas.find((persona) => persona.id === nextId)
      : undefined;
    select.disabled = true;
    void ctx.bridge
      .bindPersona(packageId, nextId)
      .then(() => {
        ctx.toast(
          nextId
            ? `已为「${summary?.name ?? "角色"}」关联「${chosen?.name ?? "性格"}」`
            : `已解除「${summary?.name ?? "角色"}」的性格关联`,
          "ok",
        );
      })
      .catch((e) => {
        select.value = currentPersonaId ?? "";
        ctx.toast(e instanceof Error ? e.message : "关联失败", "error");
      })
      .finally(() => {
        select.disabled = !lastStudio || lastStudio.personas.length === 0;
      });
  });
  controls.append(controlLabel, select);
  el.append(head, controls);

  return {
    el,
    update(nextSummary, studio) {
      summary = nextSummary;
      lastStudio = studio;
      const binding = studio.bindings.find((item) => item.packageId === packageId);
      currentPersonaId = binding?.personaId;

      if (portrait !== nextSummary.portrait) {
        portrait = nextSummary.portrait;
        thumb.textContent = "";
        thumb.append(deps.thumbnail(nextSummary));
      }
      name.textContent = nextSummary.name;
      live.hidden = !nextSummary.active;
      useBtn.hidden = nextSummary.active;
      el.classList.toggle("active", nextSummary.active);
      meta.textContent = [
        nextSummary.meta.version ? `v${nextSummary.meta.version}` : "无版本",
        nextSummary.builtin ? "内置角色" : "已安装角色包",
        `${nextSummary.actions} 段动作`,
      ].join(" · ");

      const nextOptionsKey = studio.personas
        .map((persona) => `${persona.id}\u0000${persona.name}\u0000${persona.type}`)
        .join("|");
      if (nextOptionsKey !== optionsKey) {
        optionsKey = nextOptionsKey;
        select.textContent = "";
        const unbound = h("option", {
          text: studio.personas.length ? "未关联" : "还没有性格档案",
        });
        unbound.value = "";
        select.append(unbound);
        for (const persona of studio.personas) {
          const option = h("option", { text: `${persona.name} · ${persona.type}` });
          option.value = persona.id;
          select.append(option);
        }
      }
      select.value =
        currentPersonaId && studio.personas.some((persona) => persona.id === currentPersonaId)
          ? currentPersonaId
          : "";
      select.disabled = studio.personas.length === 0;
      select.title = studio.personas.length
        ? "给这个角色包选择使用的性格"
        : "先在「性格」中新建一份性格档案";
    },
  };
}

interface PersonaRow {
  el: HTMLButtonElement;
  update: (persona: PersonaRecordView, selected: boolean, usageCount: number) => void;
}

function createPersonaRow(onSelect: () => void): PersonaRow {
  const el = h("button", {
    class: "persona-item",
    type: "button",
    ariaPressed: "false",
  });
  const copy = h("span", { class: "persona-item-copy" });
  const titleRow = h("span", { class: "persona-item-title-row" });
  const name = h("span", { class: "persona-item-name", text: "—" });
  const typeBadge = h("span", { class: "badge default", text: "ENFP" });
  const usage = h("span", { class: "persona-item-usage" });
  titleRow.append(name, typeBadge);
  copy.append(titleRow, usage);
  el.append(copy);
  el.addEventListener("click", onSelect);

  return {
    el,
    update(persona, selected, usageCount) {
      el.classList.toggle("selected", selected);
      el.setAttribute("aria-pressed", String(selected));
      name.textContent = persona.name;
      typeBadge.textContent = persona.type;
      typeBadge.className = `badge ${selected ? "accent" : "default"}`;
      usage.textContent = usageCount ? `已用于 ${usageCount} 个角色包` : "未关联角色包";
    },
  };
}

export function createLibraryView(ctx: ViewContext, deps: LibraryViewDeps): ViewInstance {
  const el = h("section", { class: "view view-library", dataset: { view: "library" } });
  let lastStatus: DebugStatus | undefined;
  let activeTab: RoleTab = "packs";
  let selectedPersonaId: string | undefined;
  let renderedPersonaId: string | undefined;

  // ── 页头与 Tab ─────────────────────────────────────────

  const checkBtn = button({
    label: "全部检查",
    variant: "field",
    icon: "repeat",
    onClick: () => {
      const capable = lastStatus?.characters.filter((c) => Boolean(c.meta.packId)) ?? [];
      if (capable.length === 0) {
        ctx.toast("没有可远程检查的角色；内置或旧格式角色只能手动导入新版本", "error");
        return;
      }
      checkBtn.disabled = true;
      void ctx.bridge
        .checkCharacterUpdates()
        .then((s) => {
          const updatable = s.entries.filter(
            (e) => e.phase === "available" || e.phase === "ready",
          );
          const errors = s.entries.filter((e) => e.phase === "error");
          if (errors.length) {
            const first = errors[0]?.error ?? "未知原因";
            ctx.toast(
              `检查失败：${first}${errors.length > 1 ? `（共 ${errors.length} 个）` : ""}`,
              "error",
            );
          } else if (updatable.length) {
            ctx.toast(`发现 ${updatable.length} 个角色更新`, "ok");
          } else {
            ctx.toast("角色已是最新", "ok");
          }
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "检查失败", "error"))
        .finally(() => {
          checkBtn.disabled = false;
        });
    },
  });
  const importHeaderBtn = button({
    label: "导入角色",
    variant: "primary",
    icon: "plus",
    onClick: () => void ctx.importPack(),
  });
  const newPersonaBtn = button({
    label: "新建性格",
    variant: "primary",
    icon: "plus",
    onClick: () => {
      if (newPersonaBtn.disabled) return;
      newPersonaBtn.disabled = true;
      void ctx.bridge
        .createPersona({ preset: "ENFP" })
        .then(async (id) => {
          const fresh = await ctx.bridge.getStatus();
          selectedPersonaId = id;
          applyStatus(fresh);
          focusPersonaName();
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "新建性格失败", "error"))
        .finally(() => {
          newPersonaBtn.disabled = false;
        });
    },
  });
  const headerActions = h("div", { class: "field-row library-actions" });
  headerActions.append(checkBtn, importHeaderBtn, newPersonaBtn);
  const header = pageHeader({ title: "角色", note: "—", actions: headerActions });

  const tabs = segmented<RoleTab>({
    value: activeTab,
    ariaLabel: "角色页面",
    options: ROLE_TABS,
    onChange: (value) => {
      activeTab = value;
      if (lastStatus) render(lastStatus);
    },
  });
  const tabBar = h("div", { class: "role-tabs" });
  tabBar.append(tabs.el);

  // ── 关联：角色包 → 性格 ────────────────────────────────

  const bindingsPanel = h("section", {
    class: "role-tab-panel bindings-panel",
    dataset: { roleTab: "bindings" },
  });
  const bindingsHead = sectionHead(
    "角色包 → 性格",
    "为每个角色包选择使用的性格；更换角色或性格都不会改动另一边的设置。",
  );
  const bindingList = h("div", { class: "binding-list" });
  const bindingEmpty = emptyState({
    icon: "paw",
    title: "还没有角色包",
    note: "先导入一个角色包作为身体，再回来给它关联性格。",
    action: button({
      label: "去导入角色",
      variant: "primary",
      icon: "plus",
      onClick: () => {
        activeTab = "packs";
        if (lastStatus) render(lastStatus);
      },
    }),
  });
  bindingsPanel.append(bindingsHead, bindingList, bindingEmpty);
  const bindingRows = new Map<string, BindingRow>();
  let bindingOrderKey = "";

  // ── 角色包：身体、动作、更新与创作 ─────────────────────

  const packsPanel = h("section", {
    class: "role-tab-panel packs-panel",
    dataset: { roleTab: "packs" },
  });
  const packsHead = sectionHead(
    "已安装角色包",
    "角色包提供身体、动作与素材；升级只替换这些内容，不会覆盖性格与关联。",
  );
  const instanceList = h("div", { id: "l-instances", class: "instance-list" });
  const instanceNewBtn = button({
    id: "l-instance-new",
    label: "新建角色",
    variant: "field",
    icon: "plus",
    onClick: () => {
      const packageId = lastStatus?.character?.id;
      if (!packageId || instanceNewBtn.disabled) return;
      instanceNewBtn.disabled = true;
      void ctx.bridge
        .createRoleInstance(packageId)
        .then((status) => applyStatus(status))
        .then(() => ctx.toast("已创建新角色，可在「角色实例」里切换", "ok"))
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "新建角色失败", "error"))
        .finally(() => {
          instanceNewBtn.disabled = false;
        });
    },
  });
  const instanceHead = sectionHead(
    "角色实例",
    "同一个角色包可以拥有多个角色；每个角色有自己的性格与身份，包升级不会覆盖。",
  );
  instanceHead.append(instanceNewBtn);
  const instanceSection = h("section", { class: "instance-section" }, instanceHead, instanceList);
  const list = h("div", { id: "l-list", class: "library-list" });

  const charCheck = toggle({
    id: "l-char-check",
    label: "自动检查角色更新",
    onChange: (on) => void ctx.bridge.setUpdatePrefs({ updateCheck: on }),
  });
  const charBehavior = segmented<CharacterUpdateBehavior>({
    value: "download",
    ariaLabel: "发现更新后",
    options: [
      { value: "notify", label: "仅提醒" },
      { value: "download", label: "自动下载" },
      { value: "auto", label: "自动安装" },
    ],
    onChange: (value) => void ctx.bridge.setUpdatePrefs({ updateBehavior: value }),
  });
  charBehavior.el.classList.add("segmented-fit");
  const autoRow = settingRow({
    title: "自动检查",
    sub: "启动时与定时检查各角色自己配置的通道",
    control: charCheck.el,
  });
  const autoStatus = autoRow.querySelector(".setting-sub")!;
  const prefsCard = card(
    "settings-group library-prefs-card",
    autoRow,
    divider(),
    settingRow({
      title: "发现更新后",
      sub: "只作用于已经配置更新通道的角色",
      control: charBehavior.el,
    }),
  );

  // 角色创作台：复制完整 Skill 规则 / 从模板新建标准包或 Git 仓库
  const copySkillBtn = button({
    label: "复制完整 Skill 规则",
    variant: "field",
    onClick: () => {
      copySkillBtn.disabled = true;
      void ctx.bridge
        .copyCharacterSkill()
        .then((r) => ctx.toast(r.message, r.ok ? "ok" : "error"))
        .catch(() => ctx.toast("复制规则失败", "error"))
        .finally(() => {
          copySkillBtn.disabled = false;
        });
    },
  });
  const creatorForm = h("div", { class: "creator-form", hidden: true });
  const idField = textField({ label: "角色 id", placeholder: "my-character" });
  const nameField = textField({ label: "角色名", placeholder: "我的角色" });
  const versionField = textField({ label: "版本", value: "1.0.0", placeholder: "1.0.0" });
  const authorField = textField({ label: "作者", placeholder: "可选" });
  const licenseField = textField({ label: "许可", placeholder: "如 CC-BY-4.0" });
  const repoField = textField({ label: "GitHub 仓库", placeholder: "owner/repo（可选）" });
  let scaffoldKind: "pack" | "repo" = "pack";
  const kindSeg = segmented<"pack" | "repo">({
    value: "pack",
    ariaLabel: "生成类型",
    options: [
      { value: "pack", label: "标准角色包" },
      { value: "repo", label: "角色 Git 仓库" },
    ],
    onChange: (value) => {
      scaffoldKind = value;
    },
  });
  kindSeg.el.classList.add("segmented-fit");
  const createBtn = button({
    label: "生成",
    variant: "primary",
    icon: "plus",
    onClick: () => {
      if (createBtn.disabled) return;
      createBtn.disabled = true;
      void ctx.bridge
        .createCharacterScaffold({
          id: idField.el.value.trim(),
          name: nameField.el.value.trim() || undefined,
          version: versionField.el.value.trim() || "1.0.0",
          author: authorField.el.value.trim() || undefined,
          license: licenseField.el.value.trim() || undefined,
          repo: repoField.el.value.trim() || undefined,
          kind: scaffoldKind,
        })
        .then((r) => {
          if (r.ok && r.dir) {
            creatorResult.textContent = `已生成：${r.dir}${r.packPath ? ` · ${r.packPath}` : ""}${r.warnings[0] ? ` · ${r.warnings[0]}` : ""}`;
            creatorResult.hidden = false;
            ctx.toast(r.message, "ok");
          } else if (!/已取消/.test(r.message)) {
            ctx.toast(r.message, "error");
          }
        })
        .catch((e) => ctx.toast(e instanceof Error ? e.message : "生成失败", "error"))
        .finally(() => {
          createBtn.disabled = false;
        });
    },
  });
  const cancelCreateBtn = button({
    label: "取消",
    variant: "ghost",
    onClick: () => {
      creatorForm.hidden = true;
    },
  });
  const createRow = h("div", { class: "field-row creator-actions" });
  createRow.append(kindSeg.el, createBtn, cancelCreateBtn);
  const creatorGrid = h(
    "div",
    { class: "creator-grid" },
    deps.fieldBlock("角色 id", "必填；只能字母数字与 . _ -", idField.el),
    deps.fieldBlock("角色名", "显示名", nameField.el),
    deps.fieldBlock("初始版本", "semver；后续按版本维护", versionField.el),
    deps.fieldBlock("作者", "署名", authorField.el),
    deps.fieldBlock("许可", "素材发布前必须填写", licenseField.el),
    deps.fieldBlock("GitHub 仓库", "填写后预置 update.url", repoField.el),
  );
  const creatorResult = h("p", { class: "creator-result", hidden: true });
  creatorForm.append(creatorGrid, createRow, creatorResult);
  const openCreateBtn = button({
    label: "新建角色",
    variant: "primary",
    icon: "plus",
    onClick: () => {
      creatorForm.hidden = !creatorForm.hidden;
      if (!creatorForm.hidden) idField.el.focus();
    },
  });
  const creatorTools = h("div", { class: "field-row creator-tools" });
  creatorTools.append(copySkillBtn, openCreateBtn);
  const creatorCard = card(
    "settings-group library-creator-card",
    settingRow({
      title: "角色创作台",
      sub: "复制规则给编码 Agent，或生成标准角色包 / Git 仓库",
      control: creatorTools,
    }),
    creatorForm,
  );

  const tools = h("details", { class: "library-tools" });
  const toolsSummary = h("summary", { class: "library-tools-summary" });
  const toolsSummaryCopy = h("span", { class: "library-tools-copy" });
  toolsSummaryCopy.append(
    h("span", { class: "library-tools-title", text: "角色包工具" }),
    h("span", { class: "library-tools-sub", text: "自动更新、创作与同步设置" }),
  );
  const toolsChevron = icon("chevron-down", 14);
  toolsChevron.classList.add("library-tools-chevron");
  toolsSummary.append(icon("sliders", 16), toolsSummaryCopy, toolsChevron);
  const toolsBody = h("div", { class: "library-tools-body" });
  toolsBody.append(prefsCard, creatorCard);
  tools.append(toolsSummary, toolsBody);

  const importRow = h("button", {
    class: "entry entry-import",
    type: "button",
    ariaLabel: "导入角色包",
  });
  importRow.addEventListener("click", () => void ctx.importPack());
  const plus = h("span", { class: "entry-thumb entry-thumb-empty" });
  plus.append(icon("plus", 24));
  importRow.append(plus);
  const importCopy = h("span", { class: "entry-copy" });
  importCopy.append(
    h("span", { class: "entry-name", text: "导入角色包" }),
    h("span", { class: "entry-note", text: "选一个 zip 或 petpkg，立刻换成本人" }),
  );
  importRow.append(importCopy, h("span", { class: "entry-tail", text: "zip / petpkg" }));

  packsPanel.append(instanceSection, packsHead, list, tools);
  const rows = new Map<
    string,
    ReturnType<LibraryViewDeps["createCharacterCard"]>
  >();
  let orderKey = "";
  let instanceOrderKey = "";

  // ── 性格：多份档案与四轴编辑 ────────────────────────────

  const personasPanel = h("section", {
    class: "role-tab-panel personas-panel",
    dataset: { roleTab: "personas" },
  });
  const personaSidebar = h("aside", {
    class: "persona-sidebar",
    ariaLabel: "性格档案列表",
  });
  const sidebarHead = h("div", { class: "persona-sidebar-head" });
  const personaCount = h("span", { class: "persona-count", text: "0" });
  sidebarHead.append(
    h("h2", { class: "persona-sidebar-title", text: "性格档案" }),
    personaCount,
  );
  const sidebarHint = h("p", {
    class: "persona-sidebar-hint",
    text: "选择一份调整，修改会自动保存",
  });
  const personaList = h("div", { class: "persona-list" });
  const personaEmpty = emptyState({
    icon: "sliders",
    title: "还没有性格档案",
    note: "点击右上角「新建性格」，从一份 16 型基调开始。",
  });
  const personaRows = new Map<string, PersonaRow>();
  let personaListKey = "";
  personaSidebar.append(sidebarHead, sidebarHint, personaList);

  const editorHead = h("div", { class: "persona-editor-head" });
  const personaName = textField({
    id: "l-persona-name",
    label: "性格名称",
    placeholder: "例如：好奇搭子",
  });
  personaName.el.maxLength = 40;
  personaName.el.classList.add("persona-name-input");
  const editorTypeBadge = h("span", { class: "badge accent", text: "ENFP" });

  const deleteBtn = button({
    label: "删除",
    variant: "ghost",
    onClick: () => setDeleteConfirm(true),
  });
  deleteBtn.classList.add("persona-delete");
  deleteBtn.setAttribute("aria-label", "删除这份性格");
  deleteBtn.setAttribute("aria-expanded", "false");
  editorHead.append(personaName.el, editorTypeBadge, deleteBtn);

  const editorMeta = h("div", { class: "persona-editor-meta" });
  const editorUsage = h("p", { class: "persona-editor-usage", text: "" });
  const personaSaveState = h("span", { class: "persona-save-state", text: "自动保存" });
  personaSaveState.setAttribute("role", "status");
  personaSaveState.setAttribute("aria-live", "polite");
  editorMeta.append(editorUsage, personaSaveState);

  const personaSelect = h("select", {
    class: "text-input persona-type-select",
    ariaLabel: "16 型基调",
  });
  let personaOptionsKey = "";
  let personaCustomOption: HTMLOptionElement | undefined;
  const personaSub = h("p", { class: "persona-preset-desc", text: "" });
  const presetRow = h("div", { class: "persona-preset-row" });
  presetRow.append(
    h("span", { class: "persona-field-label", text: "16 型基调" }),
    personaSelect,
  );
  const presetBlock = h("div", { class: "persona-preset-block" });
  presetBlock.append(presetRow, personaSub);

  let personaDraft: PersonaTraits | undefined;
  let personaEditing = false;
  let editingPersonaId: string | undefined;
  let selectedAtRender: string | undefined;
  const personaAxes = new Map<
    PersonaTraitKey,
    {
      low: HTMLElement;
      high: HTMLElement;
      value: HTMLOutputElement;
      control: ReturnType<typeof slider>;
    }
  >();
  const axesHead = h("div", { class: "persona-axes-head" });
  axesHead.append(
    h("h3", { class: "persona-axes-title", text: "四轴比例" }),
    h("span", { class: "persona-axes-scale", text: "0 — 100" }),
  );
  const personaAxisControls = h("div", { class: "persona-axes" });
  const applyPersona = (traits: PersonaTraits, force = false): void => {
    if (!force && personaEditing) return;
    personaDraft = { ...traits };
    for (const key of PERSONA_KEYS) {
      const value = Math.round(traits[key] * 100);
      const row = personaAxes.get(key);
      row?.control.set(value);
      if (row) row.value.textContent = String(value);
    }
  };
  let traitSaveChain: Promise<void> = Promise.resolve();
  const commitPersonaTraits = (): void => {
    if (!personaDraft || !editingPersonaId) return;
    const targetId = editingPersonaId;
    const draft = { ...personaDraft };
    editingPersonaId = undefined;
    personaEditing = false;
    setPersonaSaveState("保存中…", "saving");
    traitSaveChain = traitSaveChain
      .catch(() => undefined)
      .then(async () => {
        try {
          const status = await ctx.bridge.setPersona({ personaId: targetId, traits: draft });
          applyStatus(status);
          if (targetId === selectedPersonaId && !personaEditing) {
            const latest = selectedPersona();
            if (latest && personaName.el.value.trim() === "") {
              setPersonaSaveState("名称不能为空", "error");
            } else {
              setPersonaSaveState("已保存", "saved");
            }
          }
        } catch (e) {
          const current = lastStatus?.personaStudio?.personas.find(
            (persona) => persona.id === targetId,
          );
          if (current && targetId === selectedPersonaId) {
            applyPersona(current.profile.traits, true);
            setPersonaSaveState("保存失败", "error");
          }
          ctx.toast(e instanceof Error ? e.message : "保存性格失败", "error");
        }
      });
  };
  for (const key of PERSONA_KEYS) {
    const low = h("span", { class: "persona-axis-label", text: "—" });
    const high = h("span", { class: "persona-axis-label", text: "—" });
    const value = h("output", { class: "persona-axis-value", text: "50" });
    const control = slider({
      id: `l-persona-${key}`,
      label: "性格数值",
      value: 50,
      onInput: (value) => {
        if (personaDraft && selectedPersonaId) {
          personaEditing = true;
          editingPersonaId = selectedPersonaId;
          personaDraft[key] = value / 100;
          const row = personaAxes.get(key);
          if (row) row.value.textContent = String(Math.round(value));
          control.el.setAttribute(
            "aria-valuetext",
            `${Math.round(value)}，${low.textContent ?? ""}到${high.textContent ?? ""}`,
          );
          setPersonaSaveState("松开即保存", "saving");
        }
      },
      onCommit: commitPersonaTraits,
    });
    value.setAttribute("for", `l-persona-${key}`);
    value.setAttribute("aria-hidden", "true");
    const row = h("div", { class: "persona-axis" });
    row.append(low, control.el, high, value);
    personaAxes.set(key, { low, high, value, control });
    personaAxisControls.append(row);
  }
  const personaNote = h(
    "p",
    {
      class: "persona-note",
      text: "只影响表达与主动倾向，不会授予权限。",
    },
  );

  const deleteConfirmCopy = h("p", { class: "persona-delete-message", text: "" });
  const cancelDeleteBtn = button({
    label: "取消",
    variant: "field",
    onClick: () => {
      setDeleteConfirm(false);
      deleteBtn.focus();
    },
  });
  const confirmDeleteBtn = button({
    label: "确认删除",
    variant: "field",
    onClick: () => deleteSelectedPersona(),
  });
  confirmDeleteBtn.classList.add("persona-delete-confirm");
  const deleteActions = h("div", { class: "persona-delete-actions" });
  deleteActions.append(cancelDeleteBtn, confirmDeleteBtn);
  const deleteConfirm = h("div", {
    class: "persona-delete-bar",
    role: "alert",
    ariaLabel: "确认删除性格",
  });
  deleteConfirm.append(deleteConfirmCopy, deleteActions);
  deleteConfirm.hidden = true;
  deleteConfirm.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setDeleteConfirm(false);
      deleteBtn.focus();
    }
  });

  const editorCard = card(
    "settings-group persona-editor",
    editorHead,
    editorMeta,
    deleteConfirm,
    presetBlock,
    axesHead,
    personaAxisControls,
    personaNote,
  );

  const personaMain = h("div", { class: "persona-main" });
  personaMain.append(personaEmpty, editorCard);
  personasPanel.append(personaSidebar, personaMain);

  const body = h("div", { class: "view-scroll library-body" });
  body.append(packsPanel, personasPanel, bindingsPanel);
  const foot = h("p", { class: "view-foot", text: FOOT_COPY.packs });
  const scenesLink = button({
    label: "场景动作",
    variant: "link",
    icon: "scene",
    onClick: () => ctx.go("scenes"),
  });
  const footRow = h("div", { class: "library-foot" }, foot, scenesLink);
  el.append(header.el, tabBar, body, footRow);

  let nameSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let nameSaving = false;
  let nameSaveDeferred = false;

  function setPersonaSaveState(text: string, state: "idle" | "saving" | "saved" | "error"): void {
    personaSaveState.textContent = text;
    personaSaveState.dataset.state = state;
  }

  function focusPersonaName(): void {
    requestAnimationFrame(() => {
      if (!selectedPersonaId || editorCard.hidden) return;
      personaName.el.focus();
      personaName.el.select();
      setPersonaSaveState("输入名称即可保存", "idle");
    });
  }

  function setDeleteConfirm(open: boolean): void {
    deleteConfirm.hidden = !open;
    deleteBtn.setAttribute("aria-expanded", String(open));
    if (!open) {
      confirmDeleteBtn.disabled = false;
      cancelDeleteBtn.disabled = false;
      return;
    }
    const usageCount = lastStatus?.personaStudio?.bindings.filter(
      (binding) => binding.personaId === selectedPersonaId,
    ).length ?? 0;
    deleteConfirmCopy.textContent = usageCount
      ? `删除后，关联它的 ${usageCount} 个角色包会变为未关联。`
      : "删除后无法恢复这份性格档案。";
    cancelDeleteBtn.focus();
  }

  function selectedPersona(): PersonaRecordView | undefined {
    return lastStatus?.personaStudio?.personas.find(
      (persona) => persona.id === selectedPersonaId,
    );
  }

  function savePersonaName(): void {
    if (nameSaveTimer !== undefined) {
      clearTimeout(nameSaveTimer);
      nameSaveTimer = undefined;
    }
    if (nameSaving) {
      nameSaveDeferred = true;
      return;
    }
    const persona = selectedPersona();
    const name = personaName.el.value.trim();
    if (!persona) return;
    if (!name) {
      setPersonaSaveState("名称不能为空", "error");
      return;
    }
    if (name === persona.name) {
      setPersonaSaveState("已保存", "saved");
      return;
    }
    nameSaving = true;
    setPersonaSaveState("保存中…", "saving");
    const targetId = persona.id;
    void ctx.bridge
      .renamePersona(targetId, name)
      .then((status) => {
        applyStatus(status);
        if (selectedPersonaId !== targetId) {
          setPersonaSaveState("自动保存", "idle");
          return;
        }
        const latest = personaName.el.value.trim();
        if (latest && latest !== name) {
          schedulePersonaNameSave(150);
        } else {
          setPersonaSaveState("已保存", "saved");
        }
      })
      .catch((e) => {
        if (selectedPersonaId === targetId) setPersonaSaveState("保存失败", "error");
        ctx.toast(e instanceof Error ? e.message : "改名失败", "error");
      })
      .finally(() => {
        nameSaving = false;
        if (nameSaveDeferred) {
          nameSaveDeferred = false;
          savePersonaName();
        }
      });
  }

  function schedulePersonaNameSave(delay = 550): void {
    if (nameSaveTimer !== undefined) clearTimeout(nameSaveTimer);
    nameSaveTimer = setTimeout(() => {
      nameSaveTimer = undefined;
      savePersonaName();
    }, delay);
  }

  function deleteSelectedPersona(): void {
    if (!selectedPersonaId || confirmDeleteBtn.disabled) return;
    const targetId = selectedPersonaId;
    const personas = lastStatus?.personaStudio?.personas ?? [];
    const removedIndex = personas.findIndex((persona) => persona.id === targetId);
    confirmDeleteBtn.disabled = true;
    cancelDeleteBtn.disabled = true;
    void ctx.bridge
      .deletePersona(targetId)
      .then((status) => {
        const remaining = status.personaStudio?.personas ?? [];
        const next = remaining[Math.min(removedIndex, remaining.length - 1)];
        setDeleteConfirm(false);
        selectedPersonaId = next?.id;
        applyStatus(status);
        ctx.toast("已删除性格档案", "ok");
      })
      .catch((e) => {
        setDeleteConfirm(false);
        deleteBtn.focus();
        ctx.toast(e instanceof Error ? e.message : "删除性格失败", "error");
      });
  }

  personaName.el.addEventListener("input", () => {
    const persona = selectedPersona();
    if (!persona) return;
    const name = personaName.el.value.trim();
    if (!name) {
      setPersonaSaveState("名称不能为空", "error");
      return;
    }
    if (name === persona.name) {
      if (!nameSaving) setPersonaSaveState("已保存", "saved");
      return;
    }
    setPersonaSaveState("编辑中…", "saving");
    schedulePersonaNameSave();
  });
  personaName.el.addEventListener("change", () => savePersonaName());
  personaName.el.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      savePersonaName();
    }
  });

  personaSelect.addEventListener("change", () => {
    const targetId = selectedPersonaId;
    const type = personaSelect.value as PersonaType;
    if (!targetId || !/^[EI][SN][TF][JP]$/.test(type)) return;
    personaSelect.disabled = true;
    void ctx.bridge
      .setPersona({ personaId: targetId, preset: type })
      .then((status) => applyStatus(status))
      .catch((e) => {
        const current = lastStatus?.personaStudio?.personas.find(
          (persona) => persona.id === targetId,
        );
        if (current) {
          personaSelect.value =
            current.profile.presetId === "custom" ? "custom" : current.type;
        }
        ctx.toast(e instanceof Error ? e.message : "切换性格预设失败", "error");
      })
      .finally(() => {
        personaSelect.disabled = false;
      });
  });

  function selectPersona(personaId: string): void {
    if (selectedPersonaId === personaId) return;
    if (nameSaveTimer !== undefined) savePersonaName();
    selectedPersonaId = personaId;
    if (lastStatus) render(lastStatus);
    personaRows.get(personaId)?.el.scrollIntoView({ block: "nearest" });
  }

  function applyStatus(status: DebugStatus): void {
    lastStatus = status;
    render(status);
  }

  function render(status: DebugStatus): void {
    const studio = status.personaStudio;
    const personas = studio?.personas ?? [];
    const presets = studio?.presets ?? [];
    const axes = studio?.axes ?? [];

    header.setNote(`${status.characters.length} 个角色包 · ${personas.length} 份性格`);
    tabs.set(activeTab);
    bindingsPanel.hidden = activeTab !== "bindings";
    packsPanel.hidden = activeTab !== "packs";
    personasPanel.hidden = activeTab !== "personas";
    body.classList.toggle("is-personas", activeTab === "personas");
    checkBtn.hidden = activeTab !== "packs";
    importHeaderBtn.hidden = activeTab !== "packs";
    newPersonaBtn.hidden = activeTab !== "personas";
    foot.textContent = FOOT_COPY[activeTab];

    // ── 关联 ─────────────────────────────────────────────
    const bindingSummaries = [...status.characters].sort(
      (a, b) => Number(b.active) - Number(a.active) || Number(b.builtin) - Number(a.builtin),
    );
    const nextBindingOrder = bindingSummaries.map((summary) => summary.id).join("|");
    if (nextBindingOrder !== bindingOrderKey) {
      bindingOrderKey = nextBindingOrder;
      bindingList.textContent = "";
      bindingRows.clear();
      for (const summary of bindingSummaries) {
        const row = createBindingRow(ctx, deps, summary.id);
        bindingRows.set(summary.id, row);
        bindingList.append(row.el);
      }
    }
    if (studio) {
      for (const summary of bindingSummaries) {
        bindingRows.get(summary.id)?.update(summary, studio);
      }
    }
    bindingList.hidden = bindingSummaries.length === 0;
    bindingEmpty.hidden = bindingSummaries.length > 0;

    // ── 角色包 ───────────────────────────────────────────
    charCheck.set(status.settings.updateCheck);
    charBehavior.set(status.settings.updateBehavior);
    autoStatus.textContent = status.characterUpdates.enabled
      ? status.characterUpdates.lastCheckAt
        ? `上次检查 ${deps.formatTime(status.characterUpdates.lastCheckAt)}`
        : "启动时与定时检查各角色自己配置的通道"
      : "自动检查已关闭，仍可手动检查";
    const updates = status.characterUpdates.entries;
    const updateById = new Map(updates.map((entry) => [entry.id, entry]));
    const summaries = deps.listFor(status);
    const nextOrder = summaries.map((summary) => summary.id).join("|");
    if (nextOrder !== orderKey) {
      orderKey = nextOrder;
      list.textContent = "";
      rows.clear();
      for (const summary of summaries) {
        const row = deps.createCharacterCard(ctx);
        rows.set(summary.id, row);
        list.append(row.el);
      }
      list.append(importRow);
    }
    for (const summary of summaries) {
      rows.get(summary.id)?.update(summary, updateById.get(summary.id));
    }

    // ── 角色实例 ──────────────────────────────────────────
    const instances = status.roleInstances ?? [];
    const instanceKey = instances
      .map(
        (item) =>
          `${item.roleId}|${item.active ? 1 : 0}|${item.personaName ?? ""}|${item.identityName ?? ""}`,
      )
      .join("~");
    if (instanceKey !== instanceOrderKey) {
      instanceOrderKey = instanceKey;
      instanceList.replaceChildren();
      if (instances.length === 0) {
        instanceList.append(h("p", { class: "model-help", text: "还没有角色实例。" }));
      }
      for (const item of instances) {
        const copy = h("div", { class: "instance-copy" });
        copy.append(
          h("p", {
            class: "setting-title",
            text: `${item.packageName}${item.identityName ? ` · ${item.identityName}` : ""}`,
          }),
          h("p", {
            class: "setting-sub",
            text: `角色包 ${item.packageId}${item.personaName ? ` · ${item.personaName}${item.personaType ? ` (${item.personaType})` : ""}` : " · 未关联性格"}`,
          }),
        );
        const actions = h("div", { class: "instance-actions" });
        if (item.active) {
          actions.append(badge("使用中", "accent"));
        } else {
          const use = button({
            label: "使用",
            variant: "field",
            onClick: () => {
              use.disabled = true;
              void ctx.bridge
                .useRoleInstance(item.roleId)
                .then((next) => applyStatus(next))
                .catch((e) => ctx.toast(e instanceof Error ? e.message : "切换失败", "error"))
                .finally(() => {
                  use.disabled = false;
                });
            },
          });
          actions.append(use);
        }
        const del = button({
          label: "删除",
          variant: "link",
          onClick: () => {
            del.disabled = true;
            void ctx.bridge
              .deleteRoleInstance(item.roleId)
              .then((next) => applyStatus(next))
              .catch((e) => ctx.toast(e instanceof Error ? e.message : "删除失败", "error"))
              .finally(() => {
                del.disabled = false;
              });
          },
        });
        actions.append(del);
        const row = h("div", { class: "instance-row", dataset: { active: String(item.active) } });
        row.append(copy, actions);
        instanceList.append(row);
      }
    }
    instanceNewBtn.disabled = !status.character;

    // ── 性格 ─────────────────────────────────────────────
    if (!selectedPersonaId || !personas.some((persona) => persona.id === selectedPersonaId)) {
      const activeCharacter = status.characters.find((character) => character.active);
      const activeBinding = studio?.bindings.find(
        (binding) => binding.packageId === activeCharacter?.id,
      );
      selectedPersonaId =
        personas.find((persona) => persona.id === activeBinding?.personaId)?.id ??
        personas[0]?.id;
    }
    if (selectedPersonaId !== renderedPersonaId) {
      renderedPersonaId = selectedPersonaId;
      if (nameSaveTimer !== undefined) {
        clearTimeout(nameSaveTimer);
        nameSaveTimer = undefined;
      }
      personaEditing = false;
      editingPersonaId = undefined;
      personaDraft = undefined;
      setDeleteConfirm(false);
      deleteBtn.disabled = false;
    }

    const nextPersonaListKey = personas.map((persona) => persona.id).join("|");
    if (nextPersonaListKey !== personaListKey) {
      personaListKey = nextPersonaListKey;
      personaList.textContent = "";
      personaRows.clear();
      for (const persona of personas) {
        const row = createPersonaRow(() => selectPersona(persona.id));
        personaRows.set(persona.id, row);
        personaList.append(row.el);
      }
    }
    for (const persona of personas) {
      const usageCount =
        studio?.bindings.filter((binding) => binding.personaId === persona.id).length ?? 0;
      personaRows
        .get(persona.id)
        ?.update(persona, persona.id === selectedPersonaId, usageCount);
    }
    personaList.hidden = personas.length === 0;
    personaEmpty.hidden = personas.length > 0;
    personaSidebar.hidden = personas.length === 0;
    personasPanel.classList.toggle("is-empty", personas.length === 0);
    personaCount.textContent = String(personas.length);

    const persona = personas.find((item) => item.id === selectedPersonaId);
    editorCard.hidden = !persona;
    if (!persona) return;

    const selectedChanged = selectedAtRender !== persona.id;
    selectedAtRender = persona.id;
    if (selectedChanged) {
      if (nameSaveTimer !== undefined) {
        clearTimeout(nameSaveTimer);
        nameSaveTimer = undefined;
      }
      setPersonaSaveState("自动保存", "idle");
    }

    editorTypeBadge.textContent = persona.type;
    const boundNames = status.characters
      .filter((character) =>
        studio?.bindings.some(
          (binding) =>
            binding.packageId === character.id && binding.personaId === persona.id,
        ),
      )
      .map((character) => character.name);
    editorUsage.textContent = boundNames.length
      ? `已关联：${boundNames.join("、")}`
      : "未关联角色包";
    editorUsage.title = boundNames.length
      ? boundNames.join("、")
      : "可在「关联」中给角色包分配这份性格";

    if (selectedChanged) personaName.el.value = persona.name;
    else personaName.set(persona.name);

    const optionsKey = presets.map((preset) => preset.id).join("|");
    if (personaOptionsKey !== optionsKey) {
      personaOptionsKey = optionsKey;
      personaSelect.textContent = "";
      personaCustomOption = h("option");
      personaCustomOption.value = "custom";
      personaCustomOption.disabled = true;
      personaSelect.append(personaCustomOption);
      for (const preset of presets) {
        const option = h("option", { text: `${preset.id} · ${preset.name}` });
        option.value = preset.id;
        personaSelect.append(option);
      }
    }
    if (personaCustomOption) {
      personaCustomOption.textContent = `自定义 · ${persona.type}`;
    }
    personaSelect.value =
      persona.profile.presetId === "custom" ? "custom" : persona.type;
    const currentPreset = presets.find((preset) => preset.id === persona.type);
    personaSub.textContent =
      `${currentPreset?.description ?? "按四轴比例决定倾向"}${persona.profile.presetId === "custom" ? " · 已微调比例" : ""}`;
    for (const axis of axes) {
      const row = personaAxes.get(axis.id);
      if (!row) continue;
      row.low.textContent = axis.lowLabel;
      row.high.textContent = axis.highLabel;
      row.control.el.setAttribute("aria-label", `${axis.lowLabel}到${axis.highLabel}`);
    }
    applyPersona(persona.profile.traits, selectedChanged);
  }

  return { el, update: applyStatus };
}
