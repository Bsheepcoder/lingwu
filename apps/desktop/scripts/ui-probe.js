/**
 * 面板 UI 审计探针。
 *
 * 由 main.ts 的 PET_UI_AUDIT 钩子注入到面板窗口里执行，结果原样回收成 JSON。
 * 只测量可验证的东西——尺寸、溢出、字号、点击目标、对比度：
 * 这些是"看起来对不对"的下限，也比肉眼可靠。
 *
 * 写法约束：这是一段 IIFE 的函数体，最后必须 return 一个可序列化的对象。
 */

const OUT = {};

const parse = (s) => {
  const m = String(s).match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
  if (!m) return null;
  return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
};

const lum = (c) => {
  const f = (v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
};

const contrast = (a, b) => {
  const l1 = lum(a);
  const l2 = lum(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
};

/** 沿祖先链找第一个不透明背景，用于算对比度（面板大量用透明层叠）。 */
const effBg = (el) => {
  let n = el;
  while (n && n !== document.documentElement) {
    const c = parse(getComputedStyle(n).backgroundColor);
    if (c && c.a > 0.85) return c;
    n = n.parentElement;
  }
  const c = parse(getComputedStyle(document.body).backgroundColor);
  if (c && c.a > 0.85) return c;
  return { r: 19, g: 18, b: 16, a: 1 };
};

const visible = (el) => {
  const st = getComputedStyle(el);
  if (st.display === "none" || st.visibility === "hidden" || +st.opacity === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};

/** 元素是否只是"在纵向滚动区里暂时看不见"——那是可滚到的，不算溢出。 */
const belowScrollFold = (el) => {
  let n = el.parentElement;
  while (n && n !== document.body) {
    const st = getComputedStyle(n);
    if (
      (st.overflowY === "auto" || st.overflowY === "scroll") &&
      n.scrollHeight > n.clientHeight + 1
    ) {
      return true;
    }
    n = n.parentElement;
  }
  return false;
};

/** 只取"元素自己的文本"：整块容器的 textContent 会把子元素也算进去。 */
const ownText = (el) => {
  let s = "";
  for (const n of el.childNodes) {
    if (n.nodeType === 3) s += n.nodeValue || "";
  }
  return s.replace(/\s+/g, " ").trim();
};

const clickable = (el) => {
  const tag = el.tagName.toLowerCase();
  return tag === "button" || tag === "a" || tag === "input" || el.hasAttribute("data-go") || el.getAttribute("role") === "switch";
};

const label = (el) => {
  const id = el.id ? `#${el.id}` : "";
  const cls = el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/).join(".")}` : "";
  const t = ownText(el).slice(0, 24);
  return `${el.tagName.toLowerCase()}${id}${cls}${t ? `「${t}」` : ""}`;
};

// ── 1. 视口与活动视图 ─────────────────────────────────

const active = [...document.querySelectorAll(".view")].find((v) => !v.hidden);
OUT.viewport = { w: innerWidth, h: innerHeight };
OUT.activeView = active ? active.dataset.view : null;
const currentNav = [...document.querySelectorAll(".primary-nav-item[aria-current='page']")];
OUT.primaryNav = {
  count: currentNav.length,
  active: currentNav[0]?.dataset.primaryNav ?? null,
  expected:
    OUT.activeView === "tree"
      ? "library"
      : OUT.activeView === "scenes"
        ? null
        : OUT.activeView,
};

// ── 2. 活动视图是否溢出 / 是否被裁 ──────────────────────

if (active) {
  const r = active.getBoundingClientRect();
  const st = getComputedStyle(active);
  OUT.viewBox = {
    top: Math.round(r.top),
    bottom: Math.round(r.bottom),
    height: Math.round(r.height),
    scrollHeight: active.scrollHeight,
    clientHeight: active.clientHeight,
    overflowY: st.overflowY,
    overflows: active.scrollHeight > active.clientHeight + 1,
  };
}

// ── 3. 元素扫查 ────────────────────────────────────────

const tinyText = [];
const smallTargets = [];
const lowContrast = [];
const clipped = [];
const outOfView = [];
const nestedSurfaces = [];

const roundedValue = (value) => parseFloat(String(value).split(" ")[0]) || 0;

const layoutSurface = (el) => {
  const tag = el.tagName.toLowerCase();
  if (el.matches(".workbench, .view-scroll, .panel-body") || el.closest('[aria-hidden="true"]')) {
    return false;
  }
  if (
    tag === "button" ||
    tag === "a" ||
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    el.closest("button, a, [role='button'], .segmented")
  ) {
    return false;
  }
  if (!["article", "aside", "div", "form", "section"].includes(tag)) return false;
  const st = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  if (r.width < 220 || r.height < 44) return false;
  const radius = roundedValue(st.borderTopLeftRadius);
  if (radius < 5) return false;
  const bg = parse(st.backgroundColor);
  const hasBackground = !!bg && bg.a > 0.03;
  const hasBorder =
    parseFloat(st.borderTopWidth) > 0 &&
    ["solid", "dashed", "double"].includes(st.borderTopStyle) &&
    parseFloat(st.borderRightWidth) > 0 &&
    parseFloat(st.borderBottomWidth) > 0 &&
    parseFloat(st.borderLeftWidth) > 0;
  return (hasBackground && (hasBorder || (st.boxShadow && st.boxShadow !== "none"))) || hasBorder;
};

const all = [...document.body.querySelectorAll("*")];
for (const el of all) {
  if (!visible(el)) continue;
  const st = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const text = ownText(el);

  if (layoutSurface(el)) {
    const ancestor = el.parentElement?.closest(".card, .settings-group, article, aside, div, section");
    let container = ancestor;
    while (container && container !== document.body && !layoutSurface(container)) {
      container = container.parentElement?.closest("article, aside, div, form, section");
    }
    if (container && container !== document.body) {
      nestedSurfaces.push({
        el: label(el),
        parent: label(container),
      });
    }
  }

  if (text) {
    const fs = parseFloat(st.fontSize);
    if (fs < 11) tinyText.push({ el: label(el), fontSize: fs });

    // 分段控件的文字压在选中块上（滑块是兄弟节点，不是祖先），
    // 不特判就会算出“深色字配深色底”的假警报。
    // `aria-pressed` 在按钮上，被量的是里面的 span，所以往上找最近的宿主。
    const seg = el.closest(".segmented, .seg");
    const host = el.closest("[aria-pressed]");
    const thumb = seg ? seg.querySelector(".segmented-thumb, .seg-thumb") : null;
    const overThumb =
      thumb && host?.getAttribute("aria-pressed") === "true"
        ? parse(getComputedStyle(thumb).backgroundColor)
        : null;

    const fg = parse(st.color);
    if (fg && fg.a > 0.3) {
      // 半透明文字按混合后的颜色算，否则会把 .quiet 判得过灰
      const bg = overThumb && overThumb.a > 0.85 ? overThumb : effBg(el);
      const mixed = {
        r: fg.r * fg.a + bg.r * (1 - fg.a),
        g: fg.g * fg.a + bg.g * (1 - fg.a),
        b: fg.b * fg.a + bg.b * (1 - fg.a),
      };
      const c = contrast(mixed, bg);
      if (c < 4.5) {
        lowContrast.push({
          el: label(el),
          ratio: Math.round(c * 100) / 100,
          fontSize: fs,
          weight: st.fontWeight,
        });
      }
    }
  }

  if (text && (st.textOverflow === "ellipsis" || st.overflow === "hidden")) {
    if (el.scrollWidth > el.clientWidth + 1) {
      clipped.push({ el: label(el), need: el.scrollWidth, has: el.clientWidth });
    }
  }

  if (clickable(el)) {
    // 点击目标按布局尺寸量：按钮按压动画的临时 transform 不应把合法尺寸报小。
    const w = Math.round(el.offsetWidth || r.width);
    const h = Math.round(el.offsetHeight || r.height);
    if (w < 32 || h < 32) {
      smallTargets.push({ el: label(el), w, h });
    }
  }

  if (r.width > 0 && (r.right > innerWidth + 1 || r.bottom > innerHeight + 1 || r.left < -1 || r.top < -1)) {
    // 横向溢出仍然要报；纵向在滚动区里的元素是可达的，跳过
    const onlyBelow = r.right <= innerWidth + 1 && r.left >= -1 && r.top >= -1;
    if (!(onlyBelow && belowScrollFold(el))) {
      outOfView.push({ el: label(el), right: Math.round(r.right), bottom: Math.round(r.bottom) });
    }
  }
}

OUT.tinyText = tinyText;
OUT.smallTargets = smallTargets;
OUT.lowContrast = lowContrast;
OUT.clipped = clipped;
OUT.outOfView = outOfView;
OUT.nestedSurfaces = nestedSurfaces;
OUT.genericCards = [...document.querySelectorAll(".card")].filter(visible)
  .map((el) => label(el));

// ── 4. 常驻元素（切页也不该消失的东西）─────────────────

const bar = document.getElementById("update-bar");
if (bar) {
  const r = bar.getBoundingClientRect();
  OUT.updateBar = {
    hidden: bar.hidden,
    phase: bar.dataset.phase || "",
    height: Math.round(r.height),
    text: (document.getElementById("update-text") || {}).textContent || "",
  };
}

const stage = document.querySelector(".stage");
if (stage) {
  const r = stage.getBoundingClientRect();
  OUT.stage = { w: Math.round(r.width), h: Math.round(r.height) };
}

const portrait = document.getElementById("portrait");
if (portrait) {
  const r = portrait.getBoundingClientRect();
  OUT.portrait = { w: Math.round(r.width), h: Math.round(r.height), hidden: portrait.hidden };
}

const video = document.getElementById("stage-video");
const stageEmpty = document.getElementById("stage-empty");
if (video) {
  OUT.stageVideo = {
    // 空态本来就没有视频；有角色时视频必须在播，否则就是退回了静态图。
    expected: !!stageEmpty && stageEmpty.hidden,
    hidden: video.hidden,
    src: video.getAttribute("src") || "",
    readyState: video.readyState,
    paused: video.paused,
    time: Math.round(video.currentTime * 100) / 100,
    error: video.error ? video.error.code : null,
  };
}

const titleUpdate = document.getElementById("tb-update");
const titleMeta = document.querySelector(".titlebar-meta");
const windowControls = document.querySelector(".window-controls");
if (titleUpdate && titleMeta && windowControls) {
  const updateRect = titleUpdate.getBoundingClientRect();
  const metaRect = titleMeta.getBoundingClientRect();
  const controlsRect = windowControls.getBoundingClientRect();
  OUT.titlebar = {
    update: {
      hidden: titleUpdate.hidden,
      disabled: titleUpdate.disabled,
      appRegion: getComputedStyle(titleUpdate).getPropertyValue("-webkit-app-region").trim(),
      left: Math.round(updateRect.left),
      right: Math.round(updateRect.right),
      width: Math.round(updateRect.width),
      height: Math.round(updateRect.height),
    },
    meta: {
      appRegion: getComputedStyle(titleMeta).getPropertyValue("-webkit-app-region").trim(),
      left: Math.round(metaRect.left),
      right: Math.round(metaRect.right),
    },
    controls: { left: Math.round(controlsRect.left) },
  };
}

// ── 5. 页面级健康 ──────────────────────────────────────

OUT.docScroll = {
  scrollW: document.documentElement.scrollWidth,
  scrollH: document.documentElement.scrollHeight,
  overflowX: document.documentElement.scrollWidth > innerWidth + 1,
  overflowY: document.documentElement.scrollHeight > innerHeight + 1,
};

// ── 6. 重点元素的具体取值（给"可疑项"一个可判定的证据）─────

const details = {};
const FOCUS = [
  "#s-theme",
  "#s-theme .segmented",
  "#s-theme .segmented-option[aria-pressed='true']",
  "#s-theme button",
  "#s-theme button[aria-pressed='true']",
  "#s-update-dir",
  "#s-update-open",
  "#win-close",
  "#s-scale",
  ".slider-track",
  ".toggle",
  ".back",
  "#update-bar",
  "#update-text",
  "#update-apply",
  "#update-toggle",
];
for (const sel of FOCUS) {
  const el = document.querySelector(sel);
  if (!el || !visible(el)) continue;
  const st = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  details[sel] = {
    rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    rects: el.getClientRects().length,
    color: st.color,
    bg: st.backgroundColor,
    font: `${st.fontSize}/${st.fontWeight}`,
    text: ownText(el).slice(0, 40),
    pad: `${st.paddingTop}/${st.paddingBottom}`,
    lh: st.lineHeight,
    minH: st.minHeight,
  };
}
OUT.focus = details;

// ── 7. 键盘焦点与可访问名（只看有没有，不评价好坏）──────

const focusable = [...document.querySelectorAll("button, a, input, [role='switch']")].filter(visible);
const noName = focusable.filter((el) => {
  // 用 textContent 而不是 ownText：按钮的文字常在子 span 里（rung、tile 都是）
  const name = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("title") || "").trim();
  return !name;
});

const probeFocus = (el) => {
  el.focus();
  const st = getComputedStyle(el);
  const result = {
    el: label(el),
    outline: `${st.outlineStyle} ${st.outlineWidth} ${st.outlineColor}`,
    boxShadow: st.boxShadow,
  };
  el.blur();
  return result;
};

const prevActive = document.activeElement;
OUT.a11y = {
  focusable: focusable.length,
  withoutName: noName.map(label),
  focus: focusable.slice(0, 3).map(probeFocus),
};
if (prevActive && prevActive.blur) prevActive.blur();

return OUT;
