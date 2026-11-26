// Eye — screenshots on the page (/shot, /shot area, /shot full), loaded by content.js the first time
// a shot needs the page: import(chrome.runtime.getURL("page/shots.js")).
// The worker captures, crops and stitches; this part of the page only keeps Eye out of the
// picture, lets you drag the box for an area shot, and scrolls the page a step at a time for
// a full one, putting everything back after (a watchdog does it if the worker never says).
// `hosts()` are Eye's own <eye-ui> elements, `root` and `layer` the closed shadow root and the
// element to draw in. The box only takes real presses and keys: a page's synthetic events can't
// draw it or end it.
// No imports: loaded from Eye's per-session address, a relative import would resolve to the fixed
// one, which pages may not load. What it needs comes in as arguments.
export function makeShots({ hosts, root, layer }) {
  const css = document.createElement("style");
  css.textContent = `
    .shot-area{position:fixed;inset:0;pointer-events:auto;cursor:crosshair;touch-action:none;user-select:none}
    .shot-box{position:fixed;display:none;border:1px solid var(--eye-fg);box-shadow:0 0 0 1px var(--eye-bg),0 0 0 100vmax var(--eye-scrim)}
    .shot-tip{position:fixed;left:50%;top:16px;transform:translateX(-50%);padding:4px 11px 5px;border-radius:999px;background:var(--eye-bg);border:1px solid var(--eye-hairline);color:var(--eye-muted);font:500 11px/1.3 var(--eye-font,system-ui,sans-serif);letter-spacing:.02em;white-space:nowrap;pointer-events:none}
  `;
  root.append(css);
  // Two frames, so what changed is painted (at most 250 ms: a tab in the background gets no frames).
  const settle = () =>
    new Promise((r) => {
      let done = false;
      const go = () => !done && ((done = true), r());
      requestAnimationFrame(() => requestAnimationFrame(go));
      setTimeout(go, 250);
    });
  const keep = (node, prop) => [node.style.getPropertyValue(prop), node.style.getPropertyPriority(prop)];
  const put = (node, prop, [value, priority]) => (value ? node.style.setProperty(prop, value, priority) : node.style.removeProperty(prop));

  // Eye's hosts see-through while a capture runs (opacity: the bar keeps its focus and size).
  // The worker hides them for just the moment of one capture, so the watchdog can be short.
  let hidden = null; // [{node, was}]
  let watchdog = 0;
  const arm = (ms) => {
    clearTimeout(watchdog);
    watchdog = setTimeout(restore, ms);
  };
  function hideEye() {
    if (hidden) return;
    hidden = hosts().filter(Boolean).map((node) => ({ node, was: keep(node, "opacity") }));
    for (const h of hidden) h.node.style.setProperty("opacity", "0", "important");
  }
  function showEye() {
    for (const h of hidden || []) put(h.node, "opacity", h.was);
    hidden = null;
  }
  async function hide(on) {
    if (!on) {
      if (!full) {
        clearTimeout(watchdog);
        showEye();
      }
      return { ok: true };
    }
    hideEye();
    arm(5000);
    await settle();
    return { ok: true };
  }

  // The box: drag it on the page → {x, y, w, h, vw, vh, dpr} in CSS pixels, or null (Esc, too
  // small, taken down). One at a time: asked for while one is up, the answer is null at once.
  let cancelPick = null;
  function area() {
    if (cancelPick) return Promise.resolve(null);
    return new Promise((resolve) => {
      const shade = document.createElement("div");
      shade.className = "shot-area";
      const box = document.createElement("div");
      box.className = "shot-box";
      const tip = document.createElement("div");
      tip.className = "shot-tip";
      tip.textContent = "drag a box · Esc stops";
      shade.append(box, tip);
      layer.append(shade);
      let from = null;
      let rect = null;
      const stop = (e) => {
        e.preventDefault();
        e.stopPropagation();
      };
      const draw = (e) => {
        const x = Math.max(0, Math.min(from.x, e.clientX));
        const y = Math.max(0, Math.min(from.y, e.clientY));
        rect = { x, y, w: Math.min(innerWidth, Math.max(from.x, e.clientX)) - x, h: Math.min(innerHeight, Math.max(from.y, e.clientY)) - y };
        Object.assign(box.style, { display: "block", left: `${x}px`, top: `${y}px`, width: `${rect.w}px`, height: `${rect.h}px` });
        tip.textContent = `${Math.round(rect.w)} × ${Math.round(rect.h)}`;
      };
      const on = {
        pointerdown: (e) => {
          if (!e.isTrusted || e.button !== 0) return;
          stop(e);
          from = { x: e.clientX, y: e.clientY };
          shade.setPointerCapture?.(e.pointerId);
          draw(e);
        },
        pointermove: (e) => {
          if (!e.isTrusted || !from) return;
          stop(e);
          draw(e);
        },
        pointerup: (e) => {
          if (!e.isTrusted || !from) return;
          stop(e);
          draw(e);
          finish(rect.w >= 4 && rect.h >= 4 ? rect : null);
        },
        pointercancel: (e) => e.isTrusted && finish(null),
        click: stop, // (the click that ends a drag is Eye's, not the page's)
      };
      const onKey = (e) => {
        if (!e.isTrusted || e.key !== "Escape") return;
        stop(e);
        e.stopImmediatePropagation();
        finish(null);
      };
      function finish(r) {
        if (cancelPick !== finish) return;
        cancelPick = null;
        for (const [t, fn] of Object.entries(on)) if (t !== "click") shade.removeEventListener(t, fn);
        removeEventListener("keydown", onKey, true);
        shade.style.visibility = "hidden";
        setTimeout(() => shade.remove(), 0); // (after the click the drag ends with)
        resolve(r ? { ...r, vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio } : null);
      }
      cancelPick = finish;
      for (const [t, fn] of Object.entries(on)) shade.addEventListener(t, fn);
      addEventListener("keydown", onKey, true);
    });
  }

  // The whole page: start (Eye hidden, at the top) → step × n → end (all of it back, scroll
  // included). From the second step on, fixed and sticky things are hidden so a header shows once:
  // those there before each scroll, and those that became so with it (a header a scroll listener
  // fixes, a widget put in later).
  let full = null; // {x, y, fixed: [{node, vis, tr}], seen: Set}
  const jump = (x, y) => scrollTo({ left: x, top: y, behavior: "instant" });
  // A page whose document doesn't scroll but a big box in it does: only what's showing can be taken.
  function scrollsInside() {
    if (document.documentElement.scrollHeight > innerHeight + 1) return false;
    for (const n of document.querySelectorAll("body *")) {
      if (n.scrollHeight <= n.clientHeight + 1 || n.clientHeight < innerHeight / 2 || n.clientWidth < innerWidth / 2) continue;
      if (/^(auto|scroll|overlay)$/.test(getComputedStyle(n).overflowY)) return true;
    }
    return false;
  }
  function metrics() {
    const de = document.documentElement;
    return { sh: Math.max(de.scrollHeight, document.body?.scrollHeight || 0), vw: innerWidth, vh: innerHeight, cw: de.clientWidth, ch: de.clientHeight, dpr: devicePixelRatio, y: scrollY, inner: scrollsInside() };
  }
  async function fullStart() {
    if (full) fullEnd();
    full = { x: scrollX, y: scrollY, fixed: [], seen: new Set(hosts()) };
    hideEye();
    arm(15000);
    jump(0, 0);
    await settle();
    return metrics();
  }
  /** Hides what's fixed or sticky now and wasn't hidden yet → how many. */
  function hideFixed() {
    let n = 0;
    for (const node of document.querySelectorAll("body *")) {
      if (full.seen.has(node)) continue;
      const p = getComputedStyle(node).position;
      if (p !== "fixed" && p !== "sticky") continue;
      full.seen.add(node);
      full.fixed.push({ node, vis: keep(node, "visibility"), tr: keep(node, "transition") });
      node.style.setProperty("transition", "none", "important"); // (hidden at once, not after a fade)
      node.style.setProperty("visibility", "hidden", "important");
      n++;
    }
    return n;
  }
  async function fullStep(i, y) {
    if (!full) throw new Error("the full-page shot was stopped");
    arm(15000);
    if (i >= 1) hideFixed();
    jump(0, y);
    await settle();
    if (i >= 1 && hideFixed()) await settle();
    return { y: scrollY };
  }
  function fullEnd() {
    const f = full;
    full = null;
    if (f) {
      for (const x of f.fixed) {
        put(x.node, "visibility", x.vis);
        put(x.node, "transition", x.tr);
      }
      jump(f.x, f.y);
    }
    clearTimeout(watchdog);
    showEye();
    return { ok: true };
  }
  // Everything back as it was (the worker went quiet, or Eye is leaving the page), a box that was up included.
  function restore() {
    fullEnd();
    cancelPick?.(null);
  }
  return { hide, area, fullStart, fullStep, fullEnd, restore };
}
