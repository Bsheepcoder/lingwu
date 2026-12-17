/**
 * 角色视图：角色包 / 性格 / 身份 / 数字人。
 *
 * 角色包是身体与动作，性格是决策倾向，身份是自我设定；三者最终组合成一个
 * 可切换的数字人。身份归属角色实例，不再作为独立主页面存在。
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
  type IconName,
} from "./components";
import { OFFICIAL_THEMES } from "../../shared/appearance";
import type { ViewContext, ViewInstance } from "./views";

type RoleTab = "packs" | "personas" | "identity" | "digital-humans";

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

const ROLE_TABS: { value: RoleTab; label: string; note: string; icon: IconName }[] = [
  { value: "packs", label: "角色包", note: "身体与动作", icon: "paw" },
  { value: "personas", label: "性格", note: "决策与倾向", icon: "sliders" },
  { value: "identity", label: "身份", note: "自我与语气", icon: "user" },
  { value: "digital-humans", label: "数字人", note: "关联与激活", icon: "capability" },
];

const PERSONA_KEYS: PersonaTraitKey[] = [
  "approach",
  "curiosity",
  "consideration",
  "spontaneity",
];

const FOOT_COPY: Record<RoleTab, string> = {
  packs: "角色包升级只替换身体、动作与素材，不会覆盖性格档案与已关联的数字人。",
  personas: "性格是独立档案，可复用于多个数字人；修改只影响当前选中的这一份。",
  identity: "身份是可复用的自我设定；绑定到数字人后，只进入这一位的对话与主动行为。",
  "digital-humans":
    "数字人 = 身体 + 性格 + 身份。切换当前数字人后，桌宠、对话与主动链路会一起切换。",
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
      el.dataset.personaId = persona.id;
      el.classList.toggle("selected", selected);
      el.setAttribute("aria-pressed", String(selected));
      name.textContent = persona.name;
      typeBadge.textContent = persona.type;
      typeBadge.className = `badge ${selected ? "accent" : "default"}`;
      usage.textContent = usageCount ? `已用于 ${usageCount} 个数字人` : "未关联数字人";
    },
  };
}

export function createLibraryView(ctx: ViewContext, deps: LibraryViewDeps): ViewInstance {
  const el = h("section", { class: "view view-library", dataset: { view: "library" } });
  let lastStatus: DebugStatus | undefined;
  let activeTab: RoleTab = "packs";
  let selectedPersonaId: string | undefined;
  let renderedPersonaId: string | undefined;
  let selectedIdentityId: string | undefined;
  let renderedIdentityId: string | undefined;
  let identityProfileListKey = "";
  let identityDirty = false;
  let identitySaveBusy = false;
  let identityDeleteArmed = false;
  let identityDeleteTimer: number | undefined;
  let roleDeleteArmedId: string | undefined;
  let roleDeleteTimer: number | undefined;
  let lastStatusView: string | undefined;
  let digitalRoleOptionsKey = "";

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
  const newIdentityBtn = button({
    id: "identity-create-header",
    label: "新建身份",
    variant: "primary",
    icon: "plus",
    onClick: () => void createIdentityProfile(),
  });
  const headerActions = h("div", { class: "field-row library-actions" });
  headerActions.append(checkBtn, importHeaderBtn, newPersonaBtn, newIdentityBtn);
  const header = pageHeader({ title: "角色", note: "—", actions: headerActions });

  const tabNav = h("nav", { class: "role-sidebar", ariaLabel: "角色功能区" });
  const tabList = h("div", { class: "role-tab-list" });
  const tabButtons = new Map<RoleTab, HTMLButtonElement>();
  for (const option of ROLE_TABS) {
    const tab = h("button", {
      class: "role-tab-button",
      type: "button",
      ariaPressed: "false",
      dataset: { roleTab: option.value },
    });
    tab.append(icon(option.icon, 16));
    const tabCopy = h("span", { class: "role-tab-copy" });
    tabCopy.append(
      h("span", { class: "role-tab-label", text: option.label }),
      h("span", { class: "role-tab-note", text: option.note }),
    );
    tab.append(tabCopy, h("span", { class: "role-tab-glow", ariaHidden: "true" }));
    tab.addEventListener("click", () => {
      activeTab = option.value;
      if (lastStatus) render(lastStatus);
    });
    tabButtons.set(option.value, tab);
    tabList.append(tab);
  }
  const quickRoleSwitch = h("section", { class: "role-quick-switch" });
  const quickRoleLabel = h("span", { class: "role-quick-label", text: "当前数字人" });
  const quickRoleSelect = h("select", {
    class: "text-input role-quick-select",
    ariaLabel: "切换当前数字人",
  });
  const quickRoleMeta = h("span", { class: "role-quick-meta", text: "" });
  const quickRoleManage = button({
    label: "管理数字人",
    variant: "link",
    onClick: () => openSection("digital-humans"),
  });
  quickRoleManage.classList.add("role-quick-manage");
  quickRoleSwitch.append(quickRoleLabel, quickRoleSelect, quickRoleMeta, quickRoleManage);
  quickRoleSelect.addEventListener("change", () => {
    const roleId = quickRoleSelect.value;
    if (roleId) void selectActiveRole(roleId);
  });
  tabNav.append(quickRoleSwitch, tabList);

  // ── 身份：多份配置，当前数字人可切换 ─────────────────────

  const identityPanel = h("section", {
    class: "role-tab-panel identity-panel",
    dataset: { roleTab: "identity" },
  });
  const identityHead = sectionHead(
    "身份配置",
    "身份是可复用档案；只在绑定的数字人对话与主动行为中生效。",
  );
  const identityHero = h("div", { class: "identity-hero" });
  const identityHeroOrb = h("div", { class: "identity-orb", ariaHidden: "true" });
  identityHeroOrb.append(
    h("span", { class: "identity-orb-ring" }),
    h("span", { class: "identity-orb-core", text: "我" }),
  );
  const identityHeroCopy = h("div", { class: "identity-hero-copy" });
  const identityHeroTitle = h("p", { class: "identity-hero-title", text: "还没有激活的数字人" });
  const identityMeta = h("div", { class: "identity-meta" });
  identityHeroCopy.append(identityHeroTitle, identityMeta);
  identityHero.append(identityHeroOrb, identityHeroCopy);

  const identityNameInput = textField({
    id: "identity-name",
    label: "身份名",
    placeholder: "例如：小助手",
  });
  const identityTitleInput = textField({
    id: "identity-title",
    label: "一句话身份",
    placeholder: "例如：陪你写代码的桌面伙伴",
  });
  const identityDescription = h("textarea", {
    id: "identity-description",
    class: "identity-textarea",
    ariaLabel: "背景设定",
  });
  identityDescription.rows = 4;
  identityDescription.placeholder =
    "它是谁、从哪里来、在意什么。只进入当前数字人的对话，不影响其他数字人。";
  const identityStyle = h("textarea", {
    id: "identity-style",
    class: "identity-textarea",
    ariaLabel: "说话方式",
  });
  identityStyle.rows = 3;
  identityStyle.placeholder = "例如：简短、直白，偶尔用一点比喻。";
  const identitySaveBtn = button({
    id: "identity-save",
    label: "保存身份",
    variant: "primary",
    onClick: () => void saveIdentityFromRole(),
  });
  const identityFeedback = h("p", {
    id: "identity-feedback",
    class: "diagnostics-feedback",
    role: "status",
    hidden: true,
  });
  const identityBindBtn = button({
    id: "identity-bind",
    label: "关联到当前数字人",
    variant: "field",
    onClick: () => void bindSelectedIdentity(),
  });
  const identityDeleteBtn = button({
    id: "identity-delete",
    label: "删除身份",
    variant: "link",
    onClick: () => void deleteSelectedIdentity(),
  });
  const identityDeleteCancelBtn = button({
    label: "取消删除",
    variant: "link",
    onClick: () => {
      resetIdentityDeleteArm();
      identityDeleteBtn.focus();
    },
  });
  identityDeleteCancelBtn.hidden = true;
  const identityEditorActions = h(
    "div",
    { class: "identity-editor-actions" },
    identityBindBtn,
    identityDeleteCancelBtn,
    identityDeleteBtn,
  );
  const identityFieldBlock = (label: string, control: HTMLElement): HTMLElement =>
    h(
      "div",
      { class: "identity-field" },
      h("p", { class: "setting-title", text: label }),
      control,
    );
  const identityCard = card(
    "settings-group identity-card",
    h(
      "div",
      { class: "authorization-head" },
      sectionHead("身份详情", "编辑选中的身份配置"),
      identitySaveBtn,
    ),
    identityHero,
    divider(),
    identityFieldBlock("身份名", identityNameInput.el),
    identityFieldBlock("一句话身份", identityTitleInput.el),
    identityFieldBlock("背景设定", identityDescription),
    identityFieldBlock("说话方式", identityStyle),
    identityEditorActions,
    identityFeedback,
  );
  const identityProfileCount = h("span", { class: "identity-profile-count", text: "0 份" });
  const identityProfileList = h("div", {
    id: "identity-profile-list",
    class: "identity-profile-list",
  });
  const identitySidebar = h(
    "aside",
    { class: "identity-sidebar" },
    h(
      "div",
      { class: "identity-sidebar-head" },
      h("p", { class: "identity-sidebar-title", text: "身份档案" }),
      identityProfileCount,
    ),
    h("p", {
      class: "identity-sidebar-hint",
      text: "选中一份身份进行编辑，再关联给数字人。",
    }),
    identityProfileList,
  );
  const identityEmptyAction = button({
    label: "新建第一份身份",
    variant: "primary",
    icon: "plus",
    onClick: () => void createIdentityProfile(),
  });
  const identityEmpty = emptyState({
    icon: "user",
    title: "还没有身份配置",
    note: "身份是可复用的自我设定。先新建一份，再把它关联到当前数字人。",
    action: identityEmptyAction,
  });
  const identityEditorStack = h(
    "div",
    { class: "identity-editor-stack" },
    identityCard,
    identityEmpty,
  );
  const identityWorkspace = h(
    "div",
    { class: "identity-workspace" },
    identitySidebar,
    identityEditorStack,
  );
  identityPanel.append(identityHead, identityWorkspace);

  // ── 数字人：身体、性格、身份的成品关联 ────────────────────

  const digitalPanel = h("section", {
    class: "role-tab-panel digital-panel",
    dataset: { roleTab: "digital-humans" },
  });
  const digitalHead = sectionHead(
    "数字人实例",
    "实例组合一个素材包、性格与身份。切换当前实例会同步切换桌宠和对话。",
  );
  const digitalPackageSelect = h("select", {
    id: "digital-package-select",
    class: "text-input binding-select",
    ariaLabel: "选择角色包作为身体",
  });
  const digitalCreateBtn = button({
    id: "digital-create",
    label: "创造数字人",
    variant: "primary",
    icon: "plus",
    onClick: () => createDigitalHuman(),
  });
  const digitalCreator = h(
    "div",
    { class: "digital-creator" },
    h("span", { class: "digital-creator-label", text: "从角色包创造" }),
    digitalPackageSelect,
    digitalCreateBtn,
  );
  const digitalList = h("div", { id: "digital-human-list", class: "digital-human-list" });
  const digitalEmpty = emptyState({
    icon: "paw",
    title: "还没有数字人",
    note: "先导入一个角色包，再用它创造第一位数字人。",
    action: button({
      label: "去导入角色",
      variant: "primary",
      icon: "plus",
      onClick: () => void ctx.importPack(),
    }),
  });
  digitalPanel.append(digitalHead, digitalCreator, digitalList, digitalEmpty);
  let digitalListKey = "";
  let digitalPackageKey = "";

  // ── 角色包：身体、动作、更新与创作 ─────────────────────

  const packsPanel = h("section", {
    class: "role-tab-panel packs-panel",
    dataset: { roleTab: "packs" },
  });
  const packsHead = sectionHead(
    "角色包素材",
    "角色包提供身体与动作资源，可供多位数字人使用；更新不会覆盖性格或身份档案。",
  );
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

  packsPanel.append(packsHead, list, tools);
  const rows = new Map<
    string,
    ReturnType<LibraryViewDeps["createCharacterCard"]>
  >();
  let orderKey = "";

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

  const personaAura = h("div", { class: "persona-aura" });
  const personaAuraOrb = h("div", { class: "persona-aura-orb", ariaHidden: "true" });
  const personaAuraType = h("span", { class: "persona-aura-type", text: "ENFP" });
  personaAuraOrb.append(
    h("span", { class: "persona-aura-ring persona-aura-ring-a" }),
    h("span", { class: "persona-aura-ring persona-aura-ring-b" }),
    personaAuraType,
  );
  const personaAuraCopy = h("div", { class: "persona-aura-copy" });
  const personaAuraTitle = h("p", { class: "persona-aura-title", text: "性格核心" });
  const personaAuraNote = h("p", {
    class: "persona-aura-note",
    text: "四轴数值决定它如何权衡、何时靠近，以及愿意冒多少打扰成本；不会绕过授权。",
  });
  personaAuraCopy.append(personaAuraTitle, personaAuraNote);
  personaAura.append(personaAuraOrb, personaAuraCopy);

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
    h("h3", { class: "persona-axes-title", text: "四轴倾向" }),
    h("span", { class: "persona-axes-scale", text: "越靠近一侧，倾向越明显" }),
  );
  const personaAxisControls = h("div", { class: "persona-axes" });
  const traitBand = (value: number, low: string, high: string): string => {
    if (value <= 39) return `偏${low}`;
    if (value >= 61) return `偏${high}`;
    return "均衡";
  };
  const applyPersona = (traits: PersonaTraits, force = false): void => {
    if (!force && personaEditing) return;
    personaDraft = { ...traits };
    for (const key of PERSONA_KEYS) {
      const value = Math.round(traits[key] * 100);
      const row = personaAxes.get(key);
      row?.control.set(value);
      if (row) {
        const text = traitBand(value, row.low.textContent ?? "", row.high.textContent ?? "");
        row.value.textContent = text;
        row.control.el.setAttribute("aria-valuetext", text);
      }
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
    const value = h("output", { class: "persona-axis-value", text: "均衡" });
    const control = slider({
      id: `l-persona-${key}`,
      label: "性格倾向",
      value: 50,
      onInput: (value) => {
        if (personaDraft && selectedPersonaId) {
          personaEditing = true;
          editingPersonaId = selectedPersonaId;
          personaDraft[key] = value / 100;
          const row = personaAxes.get(key);
          if (row) {
            const text = traitBand(value, low.textContent ?? "", high.textContent ?? "");
            row.value.textContent = text;
            control.el.setAttribute("aria-valuetext", text);
          }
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
    personaAura,
    deleteConfirm,
    presetBlock,
    axesHead,
    personaAxisControls,
    personaNote,
  );

  const personaMain = h("div", { class: "persona-main" });
  personaMain.append(personaEmpty, editorCard);
  personasPanel.append(personaSidebar, personaMain);

  const roleContent = h("div", { class: "role-content" });
  roleContent.append(packsPanel, personasPanel, identityPanel, digitalPanel);
  const body = h("div", { class: "library-body" }, tabNav, roleContent);
  const foot = h("p", { class: "view-foot", text: FOOT_COPY.packs });
  const scenesLink = button({
    label: "场景动作",
    variant: "link",
    icon: "scene",
    onClick: () => ctx.go("scenes"),
  });
  const footRow = h("div", { class: "library-foot" }, foot, scenesLink);
  el.append(header.el, body, footRow);

  let nameSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let nameSaveBusy = 0;
  let nameSaveChain: Promise<void> = Promise.resolve();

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
    const usageCount =
      lastStatus?.roleInstances?.filter(
        (role) => role.personaId === selectedPersonaId,
      ).length ?? 0;
    deleteConfirmCopy.textContent = usageCount
      ? `删除后，关联它的 ${usageCount} 个数字人会变为未关联。`
      : "删除后无法恢复这份性格档案。";
    cancelDeleteBtn.focus();
  }

  function selectedPersona(): PersonaRecordView | undefined {
    return lastStatus?.personaStudio?.personas.find(
      (persona) => persona.id === selectedPersonaId,
    );
  }

  function personaNameDirty(): boolean {
    const persona = selectedPersona();
    if (!persona) return false;
    return personaName.el.value.trim() !== persona.name;
  }

  function savePersonaName(): Promise<boolean> {
    if (nameSaveTimer !== undefined) {
      clearTimeout(nameSaveTimer);
      nameSaveTimer = undefined;
    }
    const run = nameSaveChain.then(async (): Promise<boolean> => {
      const persona = selectedPersona();
      if (!persona) return true;
      const targetId = persona.id;
      let name = personaName.el.value.trim();
      if (!name) {
        if (selectedPersonaId === targetId) {
          setPersonaSaveState("名称不能为空", "error");
        }
        return false;
      }
      if (name === persona.name) {
        if (selectedPersonaId === targetId) setPersonaSaveState("已保存", "saved");
        return true;
      }
      nameSaveBusy += 1;
      setPersonaSaveState("保存中…", "saving");
      try {
        while (true) {
          const status = await ctx.bridge.renamePersona(targetId, name);
          applyStatus(status);
          if (selectedPersonaId !== targetId) {
            setPersonaSaveState("自动保存", "idle");
            return true;
          }
          const latest = personaName.el.value.trim();
          if (!latest) {
            setPersonaSaveState("名称不能为空", "error");
            return false;
          }
          if (latest === name) {
            setPersonaSaveState("已保存", "saved");
            return true;
          }
          name = latest;
          setPersonaSaveState("保存中…", "saving");
        }
      } catch (e) {
        if (selectedPersonaId === targetId) setPersonaSaveState("保存失败", "error");
        ctx.toast(e instanceof Error ? e.message : "改名失败", "error");
        return false;
      } finally {
        nameSaveBusy -= 1;
      }
    });
    nameSaveChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function schedulePersonaNameSave(delay = 550): void {
    if (nameSaveTimer !== undefined) clearTimeout(nameSaveTimer);
    nameSaveTimer = setTimeout(() => {
      nameSaveTimer = undefined;
      void savePersonaName();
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
      if (nameSaveBusy === 0) setPersonaSaveState("已保存", "saved");
      return;
    }
    setPersonaSaveState("编辑中…", "saving");
    schedulePersonaNameSave();
  });
  personaName.el.addEventListener("change", () => void savePersonaName());
  personaName.el.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void savePersonaName();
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

  async function selectPersona(personaId: string): Promise<void> {
    if (selectedPersonaId === personaId) return;
    if (nameSaveTimer !== undefined || personaNameDirty()) {
      const saved = await savePersonaName();
      if (!saved) return;
    }
    if (selectedPersonaId === personaId) return;
    selectedPersonaId = personaId;
    if (lastStatus) render(lastStatus);
    personaRows.get(personaId)?.el.scrollIntoView({ block: "nearest" });
  }

  const markIdentityDirty = (): void => {
    if (!selectedIdentityId) return;
    identityDirty = true;
    setIdentityFeedback("有未保存的修改");
  };
  identityNameInput.el.addEventListener("input", markIdentityDirty);
  identityTitleInput.el.addEventListener("input", markIdentityDirty);
  identityDescription.addEventListener("input", markIdentityDirty);
  identityStyle.addEventListener("input", markIdentityDirty);

  function setIdentityFeedback(text: string, tone?: "ok" | "error"): void {
    identityFeedback.textContent = text;
    identityFeedback.classList.toggle("ok", tone === "ok");
    identityFeedback.classList.toggle("error", tone === "error");
    identityFeedback.hidden = !text;
  }

  function setIdentityButtonLabel(
    control: HTMLButtonElement,
    text: string,
  ): void {
    const label = control.querySelector("span");
    if (label) label.textContent = text;
    else control.textContent = text;
  }

  function resetIdentityDeleteArm(): void {
    identityDeleteArmed = false;
    if (identityDeleteTimer !== undefined) {
      clearTimeout(identityDeleteTimer);
      identityDeleteTimer = undefined;
    }
    identityDeleteCancelBtn.hidden = true;
    setIdentityButtonLabel(identityDeleteBtn, "删除身份");
  }

  async function selectIdentityProfile(identityId: string): Promise<void> {
    if (selectedIdentityId === identityId) return;
    if (identityDirty && !(await saveIdentityFromRole())) return;
    selectedIdentityId = identityId;
    identityDirty = false;
    resetIdentityDeleteArm();
    setIdentityFeedback("");
    if (lastStatus) renderIdentity(lastStatus);
  }

  async function createIdentityProfile(): Promise<void> {
    if (newIdentityBtn.disabled) return;
    newIdentityBtn.disabled = true;
    try {
      if (identityDirty && !(await saveIdentityFromRole())) return;
      const id = await ctx.bridge.createIdentity({ name: "新身份" });
      const status = await ctx.bridge.getStatus();
      selectedIdentityId = id;
      identityDirty = false;
      resetIdentityDeleteArm();
      applyStatus(status);
      setIdentityFeedback("已新建身份配置，可以继续填写并关联到数字人。", "ok");
      identityNameInput.el.focus();
      identityNameInput.el.select();
    } catch (error) {
      ctx.toast(error instanceof Error ? error.message : "新建身份失败", "error");
    } finally {
      newIdentityBtn.disabled = false;
    }
  }

  async function saveIdentityFromRole(): Promise<boolean> {
    const identityId = selectedIdentityId;
    if (!identityId || identitySaveBusy) return false;
    const name = identityNameInput.el.value.trim();
    if (!name) {
      setIdentityFeedback("请填写身份名称后再保存", "error");
      identityNameInput.el.focus();
      return false;
    }
    identitySaveBusy = true;
    identitySaveBtn.disabled = true;
    setIdentityFeedback("");
    try {
      const status = await ctx.bridge.updateIdentityProfile(identityId, {
        name,
        title: identityTitleInput.el.value.trim(),
        description: identityDescription.value.trim(),
        style: identityStyle.value.trim(),
      });
      identityDirty = false;
      applyStatus(status);
      setIdentityFeedback("身份配置已保存；绑定到数字人后，下一句对话就会带上它。", "ok");
      return true;
    } catch (error) {
      setIdentityFeedback(
        `保存失败：${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      return false;
    } finally {
      identitySaveBusy = false;
      identitySaveBtn.disabled = false;
    }
  }

  async function bindSelectedIdentity(): Promise<void> {
    if (!selectedIdentityId || identityBindBtn.disabled) return;
    const role = lastStatus?.roleInstances?.find((item) => item.active);
    if (!role) return;
    identityBindBtn.disabled = true;
    try {
      if (identityDirty && !(await saveIdentityFromRole())) return;
      const status = await ctx.bridge.bindRoleIdentity(role.roleId, selectedIdentityId);
      applyStatus(status);
      ctx.toast("已把这份身份关联到当前数字人", "ok");
    } catch (error) {
      ctx.toast(error instanceof Error ? error.message : "关联身份失败", "error");
    } finally {
      identityBindBtn.disabled = false;
    }
  }

  async function deleteSelectedIdentity(): Promise<void> {
    const identityId = selectedIdentityId;
    if (!identityId) return;
    if (!identityDeleteArmed) {
      identityDeleteArmed = true;
      identityDeleteCancelBtn.hidden = false;
      setIdentityButtonLabel(identityDeleteBtn, "再点一次确认删除");
      identityDeleteTimer = window.setTimeout(() => {
        resetIdentityDeleteArm();
      }, 3200);
      return;
    }
    resetIdentityDeleteArm();
    identityDeleteBtn.disabled = true;
    try {
      const status = await ctx.bridge.deleteIdentityProfile(identityId);
      if (selectedIdentityId === identityId) selectedIdentityId = undefined;
      identityDirty = false;
      applyStatus(status);
      ctx.toast("已删除身份配置", "ok");
    } catch (error) {
      ctx.toast(error instanceof Error ? error.message : "删除身份失败", "error");
    } finally {
      identityDeleteBtn.disabled = false;
    }
  }

  function renderIdentity(status: DebugStatus): void {
    const identities = status.identityProfiles ?? [];
    const activeRole = status.roleInstances?.find((item) => item.active);
    identityProfileCount.textContent = `${identities.length} 份`;

    if (!selectedIdentityId || !identities.some((item) => item.id === selectedIdentityId)) {
      selectedIdentityId =
        identities.find((item) => item.id === activeRole?.identityId)?.id ?? identities[0]?.id;
    }

    const selectedIdentity = identities.find((item) => item.id === selectedIdentityId);
    identityHeroTitle.textContent = selectedIdentity?.name || "身份档案";
    const meta: HTMLElement[] = [];
    const boundRoles = (status.roleInstances ?? []).filter((role) => role.identityId === selectedIdentityId);
    if (activeRole?.identityId === selectedIdentityId) meta.push(badge("当前数字人使用中", "accent"));
    meta.push(h("span", {
      class: "setting-sub",
      text: boundRoles.length
        ? `用于 ${boundRoles.map((role) => role.identityName || role.packageName).join("、")}`
        : "尚未关联数字人，保存后可随时关联",
    }));
    identityMeta.replaceChildren(...meta);

    const usage = new Map<string, number>();
    for (const role of status.roleInstances ?? []) {
      if (role.identityId) usage.set(role.identityId, (usage.get(role.identityId) ?? 0) + 1);
    }
    const listKey = `${identities
      .map(
        (item) =>
          `${item.id}|${item.name}|${item.title ?? ""}|${usage.get(item.id) ?? 0}|${activeRole?.identityId === item.id ? 1 : 0}`,
      )
      .join("~")}|selected:${selectedIdentityId ?? ""}`;
    if (listKey !== identityProfileListKey) {
      identityProfileListKey = listKey;
      identityProfileList.replaceChildren();
      if (identities.length === 0) {
        identityProfileList.append(
          h("p", { class: "identity-sidebar-empty", text: "还没有身份配置。" }),
        );
      }
      for (const item of identities) {
        const itemBtn = h("button", {
          class: `identity-profile-item${item.id === selectedIdentityId ? " selected" : ""}`,
          type: "button",
          dataset: { identityId: item.id },
          ariaPressed: String(item.id === selectedIdentityId),
        });
        const copy = h("span", { class: "identity-profile-copy" });
        copy.append(
          h("span", { class: "identity-profile-name", text: item.name }),
          h("span", {
            class: "identity-profile-title",
            text: item.title || "未填写一句话身份",
          }),
        );
        const metaRow = h("span", { class: "identity-profile-meta" });
        if (activeRole?.identityId === item.id) metaRow.append(badge("当前关联", "accent"));
        const used = usage.get(item.id) ?? 0;
        if (used > 0) {
          metaRow.append(
            h("span", {
              class: "identity-profile-usage",
              text: `用于 ${used} 位数字人`,
            }),
          );
        }
        itemBtn.append(copy, metaRow);
        itemBtn.addEventListener("click", () => void selectIdentityProfile(item.id));
        identityProfileList.append(itemBtn);
      }
    }

    const selected = identities.find((item) => item.id === selectedIdentityId);
    identityCard.hidden = !selected;
    identityEmpty.hidden = Boolean(selected);
    identitySaveBtn.disabled = !selected || identitySaveBusy;
    if (!selected) {
      renderedIdentityId = undefined;
      identityDirty = false;
      identityBindBtn.disabled = true;
      identityDeleteBtn.disabled = true;
      identityFeedback.hidden = true;
      return;
    }
    if (renderedIdentityId !== selected.id || !identityDirty) {
      renderedIdentityId = selected.id;
      identityDirty = false;
      identityNameInput.set(selected.name);
      identityTitleInput.set(selected.title ?? "");
      identityDescription.value = selected.description ?? "";
      identityStyle.value = selected.style ?? "";
    }
    identityBindBtn.disabled = !activeRole || activeRole.identityId === selected.id;
    setIdentityButtonLabel(
      identityBindBtn,
      activeRole?.identityId === selected.id ? "已关联当前数字人" : "关联到当前数字人",
    );
    identityDeleteBtn.disabled = false;
    if (!identityDeleteArmed) setIdentityButtonLabel(identityDeleteBtn, "删除身份");
  }

  function createDigitalHuman(): void {
    const packageId = digitalPackageSelect.value || lastStatus?.character?.id;
    if (!packageId || digitalCreateBtn.disabled) return;
    const before = new Set((lastStatus?.roleInstances ?? []).map((item) => item.roleId));
    digitalCreateBtn.disabled = true;
    void ctx.bridge
      .createRoleInstance(packageId)
      .then(async (status) => {
        const fresh = status.roleInstances ?? [];
        const created =
          fresh.find((item) => !before.has(item.roleId)) ??
          [...fresh].sort((a, b) => b.createdAt - a.createdAt)[0];
        if (created && !created.active) {
          const used = await ctx.bridge.useRoleInstance(created.roleId);
          applyStatus(used);
        } else {
          applyStatus(status);
        }
        ctx.toast("已创造数字人并切换为当前角色", "ok");
      })
      .catch((e) => ctx.toast(e instanceof Error ? e.message : "创造数字人失败", "error"))
      .finally(() => {
        digitalCreateBtn.disabled = (lastStatus?.characters.length ?? 0) === 0;
      });
  }

  function syncRoleDeleteButtons(): void {
    for (const target of digitalList.querySelectorAll<HTMLButtonElement>(".digital-role-delete")) {
      const armed = target.dataset.roleId === roleDeleteArmedId;
      const label = target.querySelector<HTMLSpanElement>("span");
      if (label) label.textContent = armed ? "再点一次确认删除" : "删除";
      target.title = armed
        ? "只删除这个数字人；角色包、性格与身份会保留"
        : "删除这个数字人";
    }
  }

  function renderDigitalPanel(status: DebugStatus): void {
    const packages = status.characters;
    const packageKey = packages.map((item) => `${item.id}\u0000${item.name}`).join("|");
    if (packageKey !== digitalPackageKey) {
      digitalPackageKey = packageKey;
      const previous = digitalPackageSelect.value;
      digitalPackageSelect.replaceChildren();
      for (const summary of packages) {
        const option = h("option", { text: summary.name });
        option.value = summary.id;
        digitalPackageSelect.append(option);
      }
      if (previous && packages.some((item) => item.id === previous)) {
        digitalPackageSelect.value = previous;
      } else if (status.character && packages.some((item) => item.id === status.character?.id)) {
        digitalPackageSelect.value = status.character.id;
      }
    }
    digitalPackageSelect.disabled = packages.length === 0;
    digitalCreateBtn.disabled = packages.length === 0;

    const instances = status.roleInstances ?? [];
    const optionKey = [
      packageKey,
      ...(status.personaStudio?.personas ?? []).map((persona) => `${persona.id}|${persona.name}|${persona.type}`),
      ...(status.identityProfiles ?? []).map((identity) => `${identity.id}|${identity.name}`),
    ].join("~");
    const nextKey = `${optionKey}::${instances
      .map(
        (item) =>
          `${item.roleId}|${item.active ? 1 : 0}|${item.packageId}|${item.packageName}|${item.personaId ?? ""}|${item.personaName ?? ""}|${item.personaType ?? ""}|${item.identityId ?? ""}|${item.identityName ?? ""}`,
      )
      .join("~")}`;
    if (nextKey === digitalListKey) {
      digitalList.hidden = instances.length === 0;
      digitalEmpty.hidden = instances.length > 0;
      return;
    }
    digitalListKey = nextKey;
    digitalList.replaceChildren();

    for (const item of instances) {
      const summary = packages.find((candidate) => candidate.id === item.packageId);
      const cardEl = h("article", {
        class: `digital-human-card${item.active ? " active" : ""}`,
        dataset: { roleId: item.roleId, active: String(item.active) },
      });

      const halo = h("div", { class: "digital-halo" });
      const portrait = h("span", { class: "digital-portrait" });
      if (summary) portrait.append(deps.thumbnail(summary));
      else portrait.append(icon("paw", 24));
      halo.append(
        h("span", { class: "digital-ring digital-ring-a", ariaHidden: "true" }),
        h("span", { class: "digital-ring digital-ring-b", ariaHidden: "true" }),
        portrait,
      );

      const copy = h("div", { class: "digital-copy" });
      const titleRow = h("div", { class: "digital-title-row" });
      titleRow.append(
        h("p", {
          class: "digital-name",
          text: item.identityName || item.packageName,
        }),
      );
      if (item.active) titleRow.append(badge("正在共鸣", "accent"));
      copy.append(
        titleRow,
        h("p", {
          class: "digital-meta",
          text: `${item.packageName}${item.identityName ? ` · ${item.identityName}` : ""}`,
        }),
      );

      const composition = h("div", { class: "digital-composition" });
      const chip = (label: string, value: string): HTMLElement => {
        const el = h("span", { class: "digital-chip" });
        el.append(
          h("span", { class: "digital-chip-label", text: label }),
          h("span", { class: "digital-chip-value", text: value }),
        );
        return el;
      };
      composition.append(
        chip("身体", item.packageName),
        chip(
          "性格",
          item.personaName
            ? `${item.personaName}${item.personaType ? ` · ${item.personaType}` : ""}`
            : "未关联",
        ),
        chip("身份", item.identityName || "未定义"),
      );
      const appearanceHint = summary?.meta.appearance;
      if (appearanceHint) {
        const themeName =
          OFFICIAL_THEMES.find((theme) => theme.id === appearanceHint.themeId)?.name ??
          appearanceHint.themeId;
        const accentLabel =
          OFFICIAL_THEMES.find((theme) => theme.id === appearanceHint.themeId)?.accents.find(
            (accent) => accent.id === appearanceHint.accentId,
          )?.label ?? appearanceHint.accentId;
        composition.append(chip("定调", `${themeName} · ${accentLabel}`));
      }

      const controls = h("div", { class: "digital-controls digital-bindings" });
      const bindingField = (label: string, select: HTMLSelectElement): HTMLElement => {
        const field = h("label", { class: "digital-binding-field" });
        field.append(h("span", { class: "digital-binding-label", text: label }), select);
        return field;
      };

      const packageSelect = h("select", {
        class: "text-input digital-binding-select",
        ariaLabel: `为${item.identityName || item.packageName}切换角色包`,
      });
      for (const candidate of packages) {
        const option = h("option", { text: candidate.name });
        option.value = candidate.id;
        packageSelect.append(option);
      }
      packageSelect.value = item.packageId;
      packageSelect.disabled = packages.length <= 1;
      packageSelect.addEventListener("change", () => {
        const nextPackageId = packageSelect.value;
        packageSelect.disabled = true;
        void ctx.bridge
          .bindRolePackage(item.roleId, nextPackageId)
          .then((next) => {
            applyStatus(next);
            ctx.toast("已更换角色包；性格与身份保持不变", "ok");
          })
          .catch((e) => {
            packageSelect.value = item.packageId;
            packageSelect.disabled = packages.length <= 1;
            ctx.toast(e instanceof Error ? e.message : "切换角色包失败", "error");
          });
      });

      const personaSelect = h("select", {
        class: "text-input digital-binding-select",
        ariaLabel: `为${item.identityName || item.packageName}切换性格`,
      });
      const unboundPersona = h("option", { text: "未关联性格" });
      unboundPersona.value = "";
      personaSelect.append(unboundPersona);
      for (const persona of status.personaStudio?.personas ?? []) {
        const option = h("option", { text: `${persona.name} · ${persona.type}` });
        option.value = persona.id;
        personaSelect.append(option);
      }
      personaSelect.value =
        item.personaId &&
        (status.personaStudio?.personas ?? []).some((persona) => persona.id === item.personaId)
          ? item.personaId
          : "";
      personaSelect.disabled = (status.personaStudio?.personas.length ?? 0) === 0;
      personaSelect.addEventListener("change", () => {
        const nextPersonaId = personaSelect.value || null;
        personaSelect.disabled = true;
        void ctx.bridge
          .bindRolePersona(item.roleId, nextPersonaId)
          .then((next) => {
            applyStatus(next);
            ctx.toast(
              nextPersonaId
                ? `已为「${item.identityName || item.packageName}」切换性格`
                : "已解除这份数字人的性格关联",
              "ok",
            );
          })
          .catch((e) => {
            personaSelect.value = item.personaId ?? "";
            personaSelect.disabled = false;
            ctx.toast(e instanceof Error ? e.message : "切换性格失败", "error");
          });
      });

      const identitySelect = h("select", {
        class: "text-input digital-binding-select",
        ariaLabel: `为${item.packageName}切换身份`,
      });
      const unboundIdentity = h("option", { text: "未关联身份" });
      unboundIdentity.value = "";
      identitySelect.append(unboundIdentity);
      for (const identityProfile of status.identityProfiles ?? []) {
        const option = h("option", { text: identityProfile.name });
        option.value = identityProfile.id;
        identitySelect.append(option);
      }
      identitySelect.value =
        item.identityId &&
        (status.identityProfiles ?? []).some((profile) => profile.id === item.identityId)
          ? item.identityId
          : "";
      identitySelect.disabled = (status.identityProfiles?.length ?? 0) === 0;
      identitySelect.addEventListener("change", () => {
        const nextIdentityId = identitySelect.value || null;
        identitySelect.disabled = true;
        void ctx.bridge
          .bindRoleIdentity(item.roleId, nextIdentityId)
          .then((next) => {
            applyStatus(next);
            ctx.toast(nextIdentityId ? "已切换数字人的身份配置" : "已解除这份数字人的身份关联", "ok");
          })
          .catch((e) => {
            identitySelect.value = item.identityId ?? "";
            identitySelect.disabled = false;
            ctx.toast(e instanceof Error ? e.message : "切换身份失败", "error");
          });
      });
      controls.append(
        bindingField("角色包", packageSelect),
        bindingField("性格", personaSelect),
        bindingField("身份", identitySelect),
      );

      const actions = h("div", { class: "digital-actions" });
      if (!item.active) {
        const useBtn = button({
          label: "激活",
          variant: "field",
          onClick: () => {
            useBtn.disabled = true;
            void ctx.bridge
              .useRoleInstance(item.roleId)
              .then((next) => {
                applyStatus(next);
                ctx.toast(`已切换到「${item.identityName || item.packageName}」`, "ok");
              })
              .catch((e) => ctx.toast(e instanceof Error ? e.message : "切换失败", "error"))
              .finally(() => {
                useBtn.disabled = false;
              });
          },
        });
        actions.append(useBtn);
      }
      if (item.active) {
        actions.append(button({
          label: "开始对话",
          variant: "field",
          icon: "chat",
          onClick: () => ctx.go("chat"),
        }));
      }
      const identityBtn = button({
        label: "编辑身份",
        variant: "link",
        onClick: () => void (async () => {
          if (identityDirty && !(await saveIdentityFromRole())) return;
          if (item.identityId) selectedIdentityId = item.identityId;
          openSection("identity");
          if (!item.identityId) {
            setIdentityFeedback("这位数字人尚未关联身份，可从左侧选择档案后返回关联。", "ok");
          }
        })(),
      });
      const deleteBtn = button({
        label: roleDeleteArmedId === item.roleId ? "再点一次确认删除" : "删除",
        variant: "link",
        onClick: () => {
          if (roleDeleteArmedId !== item.roleId) {
            roleDeleteArmedId = item.roleId;
            if (roleDeleteTimer !== undefined) window.clearTimeout(roleDeleteTimer);
            ctx.toast("再点一次确认：只删除这个数字人，角色包、性格与身份会保留", "ok");
            roleDeleteTimer = window.setTimeout(() => {
              roleDeleteTimer = undefined;
              roleDeleteArmedId = undefined;
              syncRoleDeleteButtons();
            }, 3200);
            syncRoleDeleteButtons();
            deleteBtn.focus();
            return;
          }
          roleDeleteArmedId = undefined;
          if (roleDeleteTimer !== undefined) {
            window.clearTimeout(roleDeleteTimer);
            roleDeleteTimer = undefined;
          }
          syncRoleDeleteButtons();
          deleteBtn.disabled = true;
          void ctx.bridge
            .deleteRoleInstance(item.roleId)
            .then((next) => applyStatus(next))
            .catch((e) => {
              ctx.toast(e instanceof Error ? e.message : "删除失败", "error");
              deleteBtn.disabled = false;
              syncRoleDeleteButtons();
            });
        },
      });
      deleteBtn.classList.add("digital-role-delete");
      deleteBtn.dataset.roleId = item.roleId;
      deleteBtn.title =
        roleDeleteArmedId === item.roleId
          ? "只删除这个数字人；角色包、性格与身份会保留"
          : "删除这个数字人";
      actions.append(identityBtn, deleteBtn);
      controls.append(actions);
      cardEl.append(halo, copy, composition, controls);
      digitalList.append(cardEl);
    }
    digitalList.hidden = instances.length === 0;
    digitalEmpty.hidden = instances.length > 0;
  }

  function applyStatus(status: DebugStatus): void {
    lastStatus = status;
    render(status);
  }

  async function flushLocalDrafts(): Promise<boolean> {
    if (personaNameDirty() || nameSaveTimer !== undefined) {
      const saved = await savePersonaName();
      if (!saved) return false;
    }
    if (personaEditing) commitPersonaTraits();
    await traitSaveChain;
    return true;
  }

  function openSection(section: string): void {
    const next: RoleTab | undefined =
      section === "tree" || section === "packs"
        ? "packs"
        : section === "personas"
          ? "personas"
          : section === "identity"
            ? "identity"
            : section === "digital-humans" || section === "digitalHumans"
              ? "digital-humans"
              : undefined;
    if (!next) return;
    activeTab = next;
    if (lastStatus) render(lastStatus);
  }

  let roleSwitchBusy = false;
  async function selectActiveRole(roleId: string): Promise<void> {
    if (roleSwitchBusy) return;
    const next = lastStatus?.roleInstances?.find((role) => role.roleId === roleId);
    if (!next || next.active) return;
    if (identityDirty && !(await saveIdentityFromRole())) {
      quickRoleSelect.value = lastStatus?.roleInstances?.find((role) => role.active)?.roleId ?? "";
      return;
    }
    if (!(await flushLocalDrafts())) {
      quickRoleSelect.value = lastStatus?.roleInstances?.find((role) => role.active)?.roleId ?? "";
      return;
    }
    roleSwitchBusy = true;
    quickRoleSelect.disabled = true;
    try {
      const status = await ctx.bridge.useRoleInstance(roleId);
      applyStatus(status);
      ctx.toast(`已切换到「${next.identityName || next.packageName}」`, "ok");
    } catch (error) {
      quickRoleSelect.value = lastStatus?.roleInstances?.find((role) => role.active)?.roleId ?? "";
      ctx.toast(error instanceof Error ? error.message : "切换数字人失败", "error");
    } finally {
      roleSwitchBusy = false;
      quickRoleSelect.disabled = (lastStatus?.roleInstances?.length ?? 0) < 2;
    }
  }

  function renderQuickRoleSwitch(status: DebugStatus): void {
    const instances = status.roleInstances ?? [];
    const active = instances.find((role) => role.active);
    const nextKey = instances
      .map((role) => `${role.roleId}|${role.identityName ?? ""}|${role.packageName}|${role.active ? 1 : 0}`)
      .join("~");
    if (nextKey !== digitalRoleOptionsKey) {
      digitalRoleOptionsKey = nextKey;
      quickRoleSelect.replaceChildren();
      if (instances.length === 0) {
        const option = h("option", { text: "还没有数字人" });
        option.value = "";
        quickRoleSelect.append(option);
      } else {
        for (const role of instances) {
          const option = h("option", {
            text: `${role.identityName || role.packageName}${role.active ? " · 当前" : ""}`,
          });
          option.value = role.roleId;
          quickRoleSelect.append(option);
        }
      }
    }
    quickRoleSelect.value = active?.roleId ?? "";
    quickRoleSelect.disabled = instances.length < 2 || roleSwitchBusy;
    quickRoleMeta.textContent = active
      ? `${active.packageName}${active.personaName ? ` · ${active.personaName}` : " · 未关联性格"}`
      : "选择一位数字人后即可使用";
    quickRoleManage.textContent = instances.length ? "管理" : "创建数字人";
  }

  function render(status: DebugStatus): void {
    const studio = status.personaStudio;
    const personas = studio?.personas ?? [];
    const presets = studio?.presets ?? [];
    const axes = studio?.axes ?? [];
    if (status.view === "identity" && lastStatusView !== "identity") {
      activeTab = "identity";
    }
    lastStatusView = status.view;

    header.setNote(
      `${status.characters.length} 个角色包 · ${personas.length} 份性格 · ${status.identityProfiles?.length ?? 0} 份身份 · ${status.roleInstances?.length ?? 0} 位数字人`,
    );
    renderQuickRoleSwitch(status);
    for (const [tab, control] of tabButtons) {
      const selected = tab === activeTab;
      control.classList.toggle("selected", selected);
      control.setAttribute("aria-pressed", String(selected));
    }
    packsPanel.hidden = activeTab !== "packs";
    personasPanel.hidden = activeTab !== "personas";
    identityPanel.hidden = activeTab !== "identity";
    digitalPanel.hidden = activeTab !== "digital-humans";
    checkBtn.hidden = activeTab !== "packs";
    importHeaderBtn.hidden = activeTab !== "packs";
    newPersonaBtn.hidden = activeTab !== "personas";
    newIdentityBtn.hidden = activeTab !== "identity";
    foot.textContent = FOOT_COPY[activeTab];
    renderIdentity(status);
    renderDigitalPanel(status);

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

    // ── 性格 ─────────────────────────────────────────────
    if (!selectedPersonaId || !personas.some((persona) => persona.id === selectedPersonaId)) {
      const activeRole = status.roleInstances?.find((item) => item.active);
      selectedPersonaId =
        personas.find((persona) => persona.id === activeRole?.personaId)?.id ??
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
        const row = createPersonaRow(() => void selectPersona(persona.id));
        personaRows.set(persona.id, row);
        personaList.append(row.el);
      }
    }
    for (const persona of personas) {
      const usageCount =
        status.roleInstances?.filter((item) => item.personaId === persona.id).length ?? 0;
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
    personaAuraType.textContent = persona.type;
    const boundNames = (status.roleInstances ?? [])
      .filter((item) => item.personaId === persona.id)
      .map((item) => item.identityName || item.packageName);
    editorUsage.textContent = boundNames.length
      ? `已用于数字人：${boundNames.join("、")}`
      : "未关联数字人";
    editorUsage.title = boundNames.length
      ? boundNames.join("、")
      : "可在「数字人」中给某一位切换这份性格";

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
      `${currentPreset?.description ?? "按四轴倾向决定选择"}${persona.profile.presetId === "custom" ? " · 已微调倾向" : ""}`;
    for (const axis of axes) {
      const row = personaAxes.get(axis.id);
      if (!row) continue;
      row.low.textContent = axis.lowLabel;
      row.high.textContent = axis.highLabel;
      row.control.el.setAttribute("aria-label", `${axis.lowLabel}到${axis.highLabel}`);
    }
    applyPersona(persona.profile.traits, selectedChanged);
  }

  return {
    el,
    update: applyStatus,
    openSection,
    hasUnsavedDrafts: () =>
      identityDirty || personaNameDirty() || personaEditing || nameSaveTimer !== undefined,
    flushDrafts: async () => {
      if (identityDirty) {
        const saved = await saveIdentityFromRole();
        if (!saved) return false;
      }
      if (personaNameDirty() || nameSaveTimer !== undefined) {
        const saved = await savePersonaName();
        if (!saved) return false;
      }
      await traitSaveChain;
      return true;
    },
  };
}
