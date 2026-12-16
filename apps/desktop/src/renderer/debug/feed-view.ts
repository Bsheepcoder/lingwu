/**
 * 投喂视图：把网页标签 / 链接 / 文件 / 文字 / 图片交给当前数字人，
 * 由主进程先用 AI 整理，再收进它自己的「小记事本」或「藏宝箱」。
 *
 * 渲染层不直接读文件系统或剪贴板：文件字节、剪贴板与模型整理都走主进程 IPC；
 * 列表从 DebugStatus.feed 派生，详情按需向主进程取正文/原图。
 */

import type {
  DebugStatus,
  FeedAddInput,
  FeedItemDetail,
  FeedItemView,
  FeedStatus,
} from "../../shared/ipc";
import {
  FEED_IMAGE_MIME_TYPES,
  FEED_MAX_FILE_BYTES,
  FEED_MAX_IMAGE_BYTES,
  FEED_MAX_TEXT_CHARS,
} from "../../shared/feed";
import {
  badge,
  button,
  card,
  divider,
  emptyState,
  h,
  icon,
  pageHeader,
  segmented,
} from "./components";
import type { ViewContext, ViewInstance } from "./views";

type FeedTab = "notebook" | "treasure";

const NOTEBOOK_ORDER = ["灵感", "待办", "摘录", "知识", "其他"];
const TREASURE_ORDER = ["网页", "工具", "图片", "文件", "其他"];
const KIND_LABEL: Record<FeedItemView["kind"], string> = {
  text: "文字",
  link: "链接",
  file: "文件",
  image: "图片",
};

const sectionLabel = (text: string): HTMLElement =>
  h("p", { class: "section-label", text });

const help = (text: string): HTMLElement => h("p", { class: "model-help", text });

function stampOf(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const hm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return `今天 ${hm}`;
  }
  return `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
}

function formatSize(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function hostOf(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    out += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(out);
}

function imageMimeFor(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return undefined;
}

function singleUrl(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function firstHttpUrl(text: string): string | undefined {
  const match = /https?:\/\/[^\s"'<>]+/i.exec(text);
  if (!match) return undefined;
  const cleaned = match[0].replace(/[),.;!?]+$/, "");
  return singleUrl(cleaned);
}

function linkFromHtml(html: string): { url?: string; title?: string } {
  if (!html) return {};
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const anchor = doc.querySelector("a[href]");
    const href = anchor?.getAttribute("href") ?? undefined;
    const title = anchor?.textContent?.replace(/\s+/g, " ").trim();
    return {
      ...(href ? { url: href } : {}),
      ...(title ? { title: title.slice(0, 160) } : {}),
    };
  } catch {
    return {};
  }
}

function titleHintFromPlain(plain: string, url: string): string | undefined {
  const lines = plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const candidate = lines.find(
    (line) => !/^https?:\/\//i.test(line) && line !== url && line.length <= 120,
  );
  return candidate;
}

export function createFeedView(ctx: ViewContext): ViewInstance {
  let latestStatus: DebugStatus | undefined;
  let feedData: FeedStatus | undefined;
  let activeTab: FeedTab = "notebook";
  let activeCategory = "全部";
  let busy = false;
  let deleting = false;
  let detailOpenId: string | undefined;
  let detailLoading = false;
  let detail: FeedItemDetail | undefined;
  let armedDeleteId: string | undefined;
  let deleteTimer: number | undefined;

  const el = h("section", {
    class: "view view-feed",
    dataset: { view: "feed" },
  });
  const header = pageHeader({
    title: "投喂",
    note: "网页 · 文件 · 文字 · 图片 → 小记事本 / 藏宝箱",
  });
  const body = h("div", { class: "view-scroll capability-body feed-body" });

  // ── 当前数字人 ─────────────────────────────────────────
  const roleMark = h("span", { class: "capability-role-mark", ariaHidden: "true" });
  const roleTitle = h("p", {
    id: "feed-role-title",
    class: "capability-role-title",
    text: "尚未激活数字人",
  });
  const roleMeta = h("p", {
    id: "feed-role-meta",
    class: "capability-role-meta",
    text: "先到「角色 → 数字人」选择一位；投喂的内容会记在它自己的小记事本与藏宝箱里。",
  });
  const roleCopy = h("div", { class: "capability-role-copy" }, roleTitle, roleMeta);
  const roleBar = h(
    "section",
    { id: "feed-role-bar", class: "capability-role-bar", ariaLabel: "当前数字人" },
    roleMark,
    roleCopy,
    badge("随数字人切换", "default"),
  );

  // ── 投喂区 ─────────────────────────────────────────────
  const aiBadge = badge("AI 整理未就绪", "warning");
  const composerHead = h(
    "div",
    { class: "authorization-head feed-composer-head" },
    h(
      "div",
      {},
      sectionLabel("投喂给角色"),
      help("网页标签、链接、文件、文字或图片都可以；角色会先理解内容，再收进小记事本或藏宝箱。"),
    ),
    aiBadge,
  );

  const dropzone = h("div", { id: "feed-dropzone", class: "feed-dropzone" });
  dropzone.append(
    icon("inbox", 24),
    h("p", {
      class: "feed-dropzone-title",
      text: "拖到这里：网页标签、链接、文件或图片",
    }),
    h("p", {
      class: "feed-dropzone-note",
      text: "也可以粘贴文字，或用下面的按钮从文件与剪贴板投喂",
    }),
  );

  const feedInput = h("textarea", {
    id: "feed-text",
    class: "text-input feed-textarea",
    ariaLabel: "投喂文字或链接",
  });
  feedInput.rows = 3;
  feedInput.maxLength = FEED_MAX_TEXT_CHARS;
  feedInput.placeholder = "输入一段文字，或粘贴网页链接（⌘/Ctrl + Enter 投喂）";

  const feedback = h("p", {
    id: "feed-feedback",
    class: "diagnostics-feedback feed-feedback",
    role: "status",
    hidden: true,
  });

  const submitBtn = button({
    id: "feed-submit",
    label: "投喂",
    variant: "primary",
    onClick: () => void submitComposer(),
  });
  const pickBtn = button({
    id: "feed-pick",
    label: "选择文件…",
    variant: "field",
    onClick: () => void pickFiles(),
  });
  const clipboardBtn = button({
    id: "feed-clipboard",
    label: "粘贴剪贴板",
    variant: "field",
    onClick: () => void pasteClipboard(),
  });
  const actions = h(
    "div",
    { class: "feed-actions" },
    submitBtn,
    pickBtn,
    clipboardBtn,
    h("span", {
      class: "feed-hint",
      text: `支持 PNG/JPEG/WebP/GIF · 图片≤${Math.round(FEED_MAX_IMAGE_BYTES / (1024 * 1024))}MB · 文件≤${Math.round(FEED_MAX_FILE_BYTES / (1024 * 1024))}MB`,
    }),
  );

  const composerCard = card(
    "settings-group feed-composer-card",
    composerHead,
    h("div", { class: "feed-composer-body" }, dropzone, feedInput, actions, feedback),
  );

  // ── 小记事本 / 藏宝箱 ──────────────────────────────────
  let counts: HTMLElement;
  const tabs = segmented<FeedTab>({
    value: activeTab,
    ariaLabel: "收藏分区",
    options: [
      { value: "notebook", label: "小记事本", icon: "library" },
      { value: "treasure", label: "藏宝箱", icon: "archive" },
    ],
    onChange: (value) => {
      activeTab = value;
      activeCategory = "全部";
      renderCollections();
    },
  });
  counts = h("span", { class: "feed-counts", text: "小记事本 0 · 藏宝箱 0" });
  const categoryRow = h("div", { id: "feed-categories", class: "feed-categories" });
  const listEl = h("div", { id: "feed-list", class: "feed-list" });
  const collectionCard = card(
    "settings-group feed-collection-card",
    h(
      "div",
      { class: "feed-collection-head" },
      h(
        "div",
        { class: "feed-collection-tabs" },
        tabs.el,
        counts,
      ),
    ),
    divider(),
    categoryRow,
    listEl,
  );

  body.append(roleBar, composerCard, collectionCard);
  el.append(header.el, body);

  // ── 投喂流程 ───────────────────────────────────────────
  function setFeedback(text: string, tone?: "ok" | "error"): void {
    feedback.textContent = text;
    feedback.className = `diagnostics-feedback feed-feedback${tone ? ` ${tone}` : ""}`;
    feedback.hidden = !text;
  }

  function setBusy(on: boolean): void {
    busy = on;
    submitBtn.disabled = on;
    pickBtn.disabled = on;
    clipboardBtn.disabled = on;
  }

  async function addOne(input: FeedAddInput): Promise<boolean> {
    setFeedback("正在整理…", undefined);
    try {
      const result = await ctx.bridge.addFeed(input);
      if (result.ok) {
        setFeedback(
          `${result.message}${result.item ? ` · ${result.item.title}` : ""}`,
          "ok",
        );
        return true;
      }
      setFeedback(result.message, "error");
      return false;
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "投喂失败", "error");
      return false;
    }
  }

  async function submitComposer(): Promise<void> {
    if (busy) return;
    const raw = feedInput.value.trim();
    if (!raw) {
      ctx.toast("先输入或粘贴要投喂的内容", "error");
      feedInput.focus();
      return;
    }
    const url = singleUrl(raw);
    setBusy(true);
    try {
      const ok = await addOne(url ? { kind: "link", url } : { kind: "text", text: raw });
      if (ok && feedInput.value.trim() === raw) feedInput.value = "";
    } finally {
      setBusy(false);
    }
  }

  async function feedFileList(files: File[]): Promise<void> {
    if (busy) {
      ctx.toast("正在整理上一条，稍等一下", "error");
      return;
    }
    setBusy(true);
    let okCount = 0;
    const errors: string[] = [];
    try {
      for (const file of files) {
        const name = file.name || "未命名文件";
        const imageMime =
          (FEED_IMAGE_MIME_TYPES as readonly string[]).includes(file.type) && file.type
            ? file.type
            : imageMimeFor(name);
        const isImage = Boolean(imageMime);
        const limit = isImage ? FEED_MAX_IMAGE_BYTES : FEED_MAX_FILE_BYTES;
        if (file.size <= 0) {
          errors.push(`${name}：文件是空的`);
          continue;
        }
        if (file.size > limit) {
          errors.push(`${name}：太大了，最多 ${Math.round(limit / (1024 * 1024))} MB`);
          continue;
        }
        setFeedback(`正在整理 ${name}…`, undefined);
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const input: FeedAddInput = isImage
            ? {
                kind: "image",
                name,
                mime: imageMime!,
                dataBase64: bytesToBase64(bytes),
              }
            : {
                kind: "file",
                name,
                mime: file.type || "",
                dataBase64: bytesToBase64(bytes),
              };
          const result = await ctx.bridge.addFeed(input);
          if (result.ok) {
            okCount += 1;
            setFeedback(`${result.message} · ${name}`, "ok");
          } else {
            errors.push(`${name}：${result.message}`);
          }
        } catch {
          errors.push(`${name}：读取失败`);
        }
      }
      if (errors.length > 0) {
        const prefix = okCount > 0 ? `已投喂 ${okCount} 个；` : "";
        setFeedback(`${prefix}${errors.join("；")}`.slice(0, 320), okCount > 0 ? "ok" : "error");
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleDrop(dt: DataTransfer): Promise<void> {
    const files = Array.from(dt.files ?? []);
    if (files.length > 0) {
      await feedFileList(files);
      return;
    }
    const uriList = dt.getData("text/uri-list") || "";
    const plain = dt.getData("text/plain") || "";
    const html = dt.getData("text/html") || "";
    const anchor = linkFromHtml(html);
    const url =
      firstHttpUrl(uriList) ??
      firstHttpUrl(plain) ??
      (anchor.url && /^https?:\/\//i.test(anchor.url) ? anchor.url : undefined);
    if (url) {
      if (busy) {
        ctx.toast("正在整理上一条，稍等一下", "error");
        return;
      }
      const titleHint = anchor.title ?? titleHintFromPlain(plain, url);
      setBusy(true);
      try {
        await addOne({ kind: "link", url, ...(titleHint ? { titleHint } : {}) });
      } finally {
        setBusy(false);
      }
      return;
    }
    if (plain.trim()) {
      if (busy) {
        ctx.toast("正在整理上一条，稍等一下", "error");
        return;
      }
      setBusy(true);
      try {
        await addOne({ kind: "text", text: plain });
      } finally {
        setBusy(false);
      }
      return;
    }
    setFeedback("没有识别到可投喂的内容", "error");
  }

  async function pickFiles(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const result = await ctx.bridge.pickFeedFiles();
      if (result.cancelled) return;
      if (result.failed.length > 0) {
        const prefix = result.added.length > 0 ? `已投喂 ${result.added.length} 个；` : "";
        const failText = result.failed.map((item) => `${item.name}：${item.message}`).join("；");
        setFeedback(`${prefix}${failText}`.slice(0, 320), result.added.length > 0 ? "ok" : "error");
      } else if (result.added.length > 0) {
        const titles = result.added
          .slice(0, 3)
          .map((item) => item.title)
          .join("、");
        setFeedback(
          `已投喂 ${result.added.length} 个：${titles}${result.added.length > 3 ? " 等" : ""}`,
          "ok",
        );
      } else if (result.message) {
        setFeedback(result.message, "error");
      }
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "选择文件失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function pasteClipboard(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const result = await ctx.bridge.readFeedClipboard();
      if (!result.ok) {
        setFeedback(result.message ?? "剪贴板里没有文字或图片", "error");
        return;
      }
      if (result.kind === "image" && result.dataBase64 && result.mime) {
        await addOne({
          kind: "image",
          name: result.name ?? "剪贴板图片",
          mime: result.mime,
          dataBase64: result.dataBase64,
        });
        return;
      }
      if (result.kind === "text" && result.text) {
        feedInput.value = result.text;
        feedInput.focus();
        setFeedback("已从剪贴板填入文字；确认后点「投喂」", undefined);
      }
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "读取剪贴板失败", "error");
    } finally {
      setBusy(false);
    }
  }

  // ── 列表与详情 ─────────────────────────────────────────
  async function toggleDetail(id: string): Promise<void> {
    if (detailOpenId === id) {
      detailOpenId = undefined;
      detail = undefined;
      renderCollections();
      return;
    }
    detailOpenId = id;
    detail = undefined;
    detailLoading = true;
    renderCollections();
    try {
      detail = await ctx.bridge.getFeedDetail(id);
    } catch {
      detail = undefined;
    }
    if (detailOpenId !== id) return;
    detailLoading = false;
    renderCollections();
  }

  function armOrDelete(id: string): void {
    if (deleting) return;
    if (armedDeleteId !== id) {
      armedDeleteId = id;
      if (deleteTimer !== undefined) window.clearTimeout(deleteTimer);
      deleteTimer = window.setTimeout(() => {
        if (armedDeleteId === id) {
          armedDeleteId = undefined;
          renderCollections();
        }
      }, 4_000);
      renderCollections();
      return;
    }
    armedDeleteId = undefined;
    deleting = true;
    void ctx.bridge
      .removeFeedItem(id)
      .then((status) => {
        if (detailOpenId === id) {
          detailOpenId = undefined;
          detail = undefined;
        }
        if (status) update(status);
        else renderCollections();
      })
      .catch((error: unknown) => {
        ctx.toast(error instanceof Error ? error.message : "删除失败", "error");
      })
      .finally(() => {
        deleting = false;
      });
  }

  function sourceLabel(item: FeedItemView): string {
    if (item.kind === "link") return hostOf(item.source.url) || item.source.url || "网页";
    if (item.kind === "text") return "文字";
    return item.source.name || (item.kind === "image" ? "图片" : "文件");
  }

  function renderItem(item: FeedItemView): HTMLElement {
    const head = h("div", { class: "feed-item-head" });
    const badges = h("div", { class: "feed-item-badges" });
    badges.append(badge(KIND_LABEL[item.kind], "default"), badge(item.category, "accent"));
    badges.append(
      item.analyzedBy === "ai"
        ? badge("AI 整理", "default")
        : badge("按来源整理", "warning"),
    );
    head.append(badges, h("span", { class: "feed-item-time", text: stampOf(item.createdAt) }));

    const wrap = h("article", {
      class: "feed-item",
      dataset: { id: item.id, kind: item.kind, destination: item.destination },
    });

    const top = h("div", { class: "feed-item-top" });
    if (item.thumbnailDataUrl) {
      const img = h("img", { class: "feed-item-thumb" });
      img.alt = "";
      img.src = item.thumbnailDataUrl;
      top.append(img);
    }
    const copy = h("div", { class: "feed-item-copy" });
    copy.append(head, h("p", { class: "feed-item-title", text: item.title }));
    if (item.summary) copy.append(h("p", { class: "feed-item-summary", text: item.summary }));
    top.append(copy);

    const meta = h("div", { class: "feed-item-meta" });
    meta.append(h("span", { class: "feed-item-source", text: sourceLabel(item) }));
    for (const tag of item.tags) meta.append(badge(tag, "muted"));
    if (item.source.size) {
      const sizeText = formatSize(item.source.size);
      if (sizeText) meta.append(h("span", { class: "feed-item-source", text: sizeText }));
    }
    meta.append(
      item.analyzedBy === "local" && item.analysisNote
        ? h("span", {
            class: "feed-item-note",
            text: `未走 AI：${item.analysisNote}`,
            title: item.analysisNote,
          })
        : h("span", {
            class: "feed-item-note",
            text: item.analyzedBy === "ai" && item.analysisModel ? item.analysisModel : "",
          }),
    );

    const itemActions = h("div", { class: "feed-item-actions" });
    if (item.kind === "link") {
      itemActions.append(
        button({
          label: "打开链接",
          variant: "ghost",
          onClick: () => {
            void ctx.bridge.openFeedLink(item.id).then((opened) => {
              if (!opened) ctx.toast("打不开这条链接", "error");
            });
          },
        }),
      );
    }
    itemActions.append(
      button({
        label: detailOpenId === item.id ? "收起" : "查看",
        variant: "ghost",
        onClick: () => void toggleDetail(item.id),
      }),
      button({
        label: armedDeleteId === item.id ? "确认删除" : "删除",
        variant: "ghost",
        onClick: () => armOrDelete(item.id),
      }),
    );

    wrap.append(top, meta, itemActions);

    if (detailOpenId === item.id) {
      const detailBox = h("div", { class: "feed-item-detail" });
      if (detailLoading) {
        detailBox.append(help("正在读取…"));
      } else if (!detail) {
        detailBox.append(help("这条内容打不开了"));
      } else {
        if (detail.kind === "image" && detail.assetDataUrl) {
          const img = h("img", { class: "feed-detail-image" });
          img.alt = detail.title;
          img.src = detail.assetDataUrl;
          detailBox.append(img);
        }
        if (detail.content) {
          detailBox.append(h("pre", { class: "feed-detail-content", text: detail.content }));
        }
        if (detail.source.url && detail.kind !== "link") {
          detailBox.append(h("p", { class: "feed-detail-url", text: detail.source.url }));
        }
        if (detail.kind === "file" && !detail.content) {
          const sizeText = formatSize(detail.source.size);
          detailBox.append(
            help(
              `文件已收进藏宝箱：${detail.source.name ?? "未命名文件"}${sizeText ? ` · ${sizeText}` : ""}（只保存了文件本身与来源信息）`,
            ),
          );
        }
        if (detail.analyzedBy === "local" && detail.analysisNote) {
          detailBox.append(help(`AI 暂未整理：${detail.analysisNote}`));
        }
        if (detailBox.childElementCount === 0) {
          detailBox.append(help("这条记录没有可预览的内容。"));
        }
      }
      wrap.append(detailBox);
    }
    return wrap;
  }

  function renderCategories(items: FeedItemView[]): void {
    const order = activeTab === "notebook" ? NOTEBOOK_ORDER : TREASURE_ORDER;
    const present = [...new Set(items.map((item) => item.category))];
    const categories = [
      "全部",
      ...order.filter((category) => present.includes(category)),
      ...present.filter((category) => !order.includes(category)),
    ];
    if (!categories.includes(activeCategory)) activeCategory = "全部";
    categoryRow.replaceChildren();
    if (items.length === 0) {
      categoryRow.hidden = true;
      return;
    }
    categoryRow.hidden = false;
    for (const category of categories) {
      const count =
        category === "全部"
          ? items.length
          : items.filter((item) => item.category === category).length;
      const chip = h("button", {
        class: `feed-category${category === activeCategory ? " active" : ""}`,
        type: "button",
        ariaPressed: String(category === activeCategory),
      });
      chip.append(h("span", { text: category }), h("span", { class: "feed-category-count", text: String(count) }));
      chip.addEventListener("click", () => {
        activeCategory = category;
        renderCollections();
      });
      categoryRow.append(chip);
    }
  }

  function renderCollections(): void {
    const data = feedData;
    const items = data ? data[activeTab] : [];
    if (detailOpenId && data && ![...data.notebook, ...data.treasure].some((item) => item.id === detailOpenId)) {
      detailOpenId = undefined;
      detail = undefined;
    }
    renderCategories(items);
    listEl.replaceChildren();
    if (!data || !data.roleId) {
      listEl.append(
        emptyState({
          icon: "inbox",
          title: "先选择一位数字人",
          note: "投喂的内容会记在当前数字人自己的小记事本或藏宝箱里。",
        }),
      );
      return;
    }
    if (items.length === 0) {
      listEl.append(
        emptyState({
          icon: activeTab === "notebook" ? "library" : "archive",
          title: activeTab === "notebook" ? "小记事本还是空的" : "藏宝箱还是空的",
          note:
            activeTab === "notebook"
              ? "把想法、待办或一段文字投喂给角色，它会整理到这里。"
              : "把网页标签、链接、文件或图片投喂给角色，值得收藏的会放进这里。",
        }),
      );
      return;
    }
    const filtered =
      activeCategory === "全部"
        ? items
        : items.filter((item) => item.category === activeCategory);
    if (filtered.length === 0) {
      listEl.append(help("这个分类下还没有内容。"));
      return;
    }
    for (const item of filtered) listEl.append(renderItem(item));
  }

  function update(status: DebugStatus): void {
    latestStatus = status;
    const feed: FeedStatus =
      status.feed ?? { notebook: [], treasure: [], aiReady: false, visionReady: false };
    feedData = feed;
    const active = status.roleInstances?.find((role) => role.active);
    if (active) {
      const name = active.identityName || active.packageName || "数字人";
      roleBar.classList.add("active");
      roleTitle.textContent = `当前数字人 · ${name}`;
      roleMeta.textContent = `投喂的内容只记在「${name}」自己的小记事本与藏宝箱里；切换数字人会看到它自己的记录。`;
    } else {
      roleBar.classList.remove("active");
      roleTitle.textContent = "尚未激活数字人";
      roleMeta.textContent =
        "先到「角色 → 数字人」选择一位；投喂的内容会记在它自己的小记事本与藏宝箱里。";
    }

    aiBadge.textContent = feed.aiReady
      ? `AI 整理已就绪${feed.modelName ? ` · ${feed.modelName}` : ""}`
      : "AI 未就绪 · 按来源整理";
    aiBadge.className = `badge ${feed.aiReady ? "accent" : "warning"}`;

    counts.textContent = `小记事本 ${feed.notebook.length} · 藏宝箱 ${feed.treasure.length}`;
    renderCollections();
    void latestStatus;
  }

  // ── 事件绑定 ───────────────────────────────────────────
  feedInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submitComposer();
    }
  });
  feedInput.addEventListener("paste", (event) => {
    const items = [...(event.clipboardData?.items ?? [])];
    const imageItem = items.find(
      (item) => item.kind === "file" && item.type.startsWith("image/"),
    );
    if (!imageItem) return;
    const file = imageItem.getAsFile();
    if (!file) return;
    event.preventDefault();
    void feedFileList([file]);
  });

  const hasFeedDrag = (event: DragEvent): boolean => {
    const types = Array.from(event.dataTransfer?.types ?? []);
    return (
      types.includes("Files") ||
      types.includes("text/uri-list") ||
      types.includes("text/plain") ||
      types.includes("text/html")
    );
  };
  el.addEventListener("dragenter", (event) => {
    if (!hasFeedDrag(event)) return;
    event.preventDefault();
    dropzone.classList.add("is-over");
  });
  el.addEventListener("dragover", (event) => {
    if (!hasFeedDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    dropzone.classList.add("is-over");
  });
  el.addEventListener("dragleave", (event) => {
    const related = event.relatedTarget as Node | null;
    if (!related || !el.contains(related)) dropzone.classList.remove("is-over");
  });
  el.addEventListener("drop", (event) => {
    if (!hasFeedDrag(event)) return;
    event.preventDefault();
    dropzone.classList.remove("is-over");
    if (event.dataTransfer) void handleDrop(event.dataTransfer);
  });

  renderCollections();

  return {
    el,
    update,
  };
}
