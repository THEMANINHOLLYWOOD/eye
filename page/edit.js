// Eye — Eye mode (/edit, ⌥⇧E) and the code picker with its inspector (/code, ⌥⇧C), loaded by
// content.js the first time one is asked for: import(chrome.runtime.getURL("page/edit.js")).
//
// Eye mode makes the whole page editable: type over it, ⌥-drag a piece to move it, click one and
// ⇧⌫ to remove it. Meanwhile Eye's bar is this mode's bar, in its place at the bottom centre:
// Undo · Done (Esc lets go of what's picked, then ends it; what you typed stays until the page
// reloads). The picker outlines what's under the pointer (its hint sits where the bar does) and
// a click opens it in the inspector, at the top right: its HTML to edit, Apply · Copy · Ask (Ask
// hands the piece to Eye's bar as a chip). Everything is drawn in Eye's closed shadow root
// (`layer`), in theme tokens.
// Only real presses and keys count: a page's synthetic events can't pick, move or remove anything.
//
// No imports: loaded from Eye's per-session address, a relative import would resolve to the fixed
// one, which pages may not load. What it needs from content.js comes in as `d`:
//   root, layer                   the closed shadow root, and the element to draw in (it has the theme)
//   ours(e)                       the event is on Eye's own host
//   cssPath(n) · labelOf(n) · keyStyles(n) · pageMeta()
//   pushUndo(label, revert) · undoLast()   the page's undo list (the agent's edits are on it too)
//   chip(chip)                    → the bar, opened (Ask)
//   note(text)                    → a line over the bar
//   changed()                     a mode began or ended (content.js stops ⌥-click attaching meanwhile)
export function makeEdit(d) {
  const css = document.createElement("style");
  css.textContent = `
    .ed{--f:var(--eye-font,"DM Sans",system-ui,sans-serif);--m:ui-monospace,"SF Mono",Menlo,monospace;--dur:var(--eye-dur,180ms);--ease:var(--eye-ease,cubic-bezier(.2,.7,.2,1));font:400 13px/1.4 var(--f);color:var(--eye-fg);-webkit-font-smoothing:antialiased}
    .ed *,.ed *::before,.ed *::after{box-sizing:border-box}
    .ed button{font:inherit;color:var(--eye-muted);background:none;border:0;margin:0;padding:5px 7px;border-radius:999px;cursor:pointer;-webkit-tap-highlight-color:transparent}
    .ed button:hover{color:var(--eye-fg)}
    .ed button:focus-visible{outline:1px solid var(--eye-fg);outline-offset:-1px}
    .ed-sep{color:var(--eye-muted)}
    .ed-bar,.ed-hint{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);display:flex;align-items:center;max-width:calc(100vw - 32px);white-space:nowrap;background:var(--eye-bg);border:1px solid var(--eye-hairline);border-radius:var(--eye-radius-bar,29px);animation:ed-in var(--dur) var(--ease)}
    .ed-bar{height:46px;padding:0 10px 0 20px;gap:1px;pointer-events:auto}
    .ed-bar .ed-note{color:var(--eye-muted);margin-right:8px;overflow:hidden;text-overflow:ellipsis}
    .ed-hint{height:34px;padding:0 16px;color:var(--eye-muted);font-size:12px;letter-spacing:.01em;pointer-events:none}
    .ed-box{position:fixed;display:none;pointer-events:none;border:1px solid var(--eye-fg);box-shadow:0 0 0 1px var(--eye-bg);border-radius:2px}
    .ed-tag{position:fixed;display:none;pointer-events:none;max-width:60vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px 7px;border-radius:6px;background:var(--eye-bg);border:1px solid var(--eye-hairline);color:var(--eye-fg);font:500 11px/1.2 var(--m)}
    .ed-card{position:fixed;right:16px;top:16px;width:min(420px,calc(100vw - 32px));max-height:calc(100vh - 110px);display:flex;flex-direction:column;gap:8px;padding:10px 10px 8px 14px;background:var(--eye-bg);border:1px solid var(--eye-hairline);border-radius:var(--eye-radius-card,16px);pointer-events:auto;animation:ed-in var(--dur) var(--ease)}
    .ed-head{display:flex;align-items:center;gap:6px;min-width:0}
    .ed-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:500 12px/1.3 var(--m);color:var(--eye-fg)}
    .ed-crumbs{display:flex;flex-wrap:wrap;gap:2px}
    .ed .ed-crumbs button{padding:3px 6px;border-radius:6px;font:500 11px/1.2 var(--m)}
    .ed .ed-crumbs button[aria-current="true"]{color:var(--eye-fg);background:var(--eye-raise)}
    .ed-code{display:block;width:100%;min-height:180px;max-height:46vh;resize:vertical;margin:0;padding:9px 10px;font:12px/1.45 var(--m);color:var(--eye-fg);caret-color:var(--eye-fg);background:var(--eye-raise);border:1px solid var(--eye-hairline);border-radius:10px;outline:none}
    .ed-code:focus{border-color:var(--eye-muted)}
    .ed-code::selection{color:var(--eye-bg);background:var(--eye-fg)}
    .ed-msg{min-height:16px;font-size:12px;color:var(--eye-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ed-acts{display:flex;align-items:center;gap:1px;margin-left:-7px}
    @keyframes ed-in{from{opacity:0}to{opacity:1}}
    @media (prefers-reduced-motion:reduce){.ed-bar,.ed-hint,.ed-card{animation:none}}
  `;
  d.root.append(css);
  const box = document.createElement("div");
  box.className = "ed";
  d.layer.append(box);

  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid);
    return n;
  };
  // A button that keeps the page's caret and selection where they are (Eye mode types there).
  const btn = (text, act, run) =>
    el("button", {
      type: "button",
      "data-act": act,
      text,
      onmousedown: (e) => e.preventDefault(),
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        run();
      },
    });
  const sep = () => el("span", { class: "ed-sep", "aria-hidden": "true", text: "·" });
  const outline = () => el("div", { class: "ed-box" });
  const place = (n, target, pad = 2) => {
    if (!target?.isConnected) return void (n.style.display = "none");
    const r = target.getBoundingClientRect();
    Object.assign(n.style, { display: r.width || r.height ? "block" : "none", left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
  };
  // Follows `target()` with `n` every frame until stop() (or the target goes).
  const follow = (n, target, pad) => {
    let raf = 0;
    const tick = () => {
      place(n, target(), pad);
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  };
  const trusted = (e) => e.isTrusted && !d.ours(e);

  let mode = null; // null | "eye" | "pick"
  let cleanup = null;
  function exit() {
    const was = mode;
    cleanup?.();
    cleanup = null;
    mode = null;
    if (was) d.changed();
  }
  function begin(m, undo) {
    exit();
    mode = m;
    cleanup = undo;
    d.changed();
  }

  // ---------- Eye mode ----------
  function startEye() {
    if (mode === "eye") return stopEye(true);
    closeInspector();
    const prevDesign = document.designMode;
    document.designMode = "on";
    const sbox = outline();
    let selected = null;
    const select = (n) => (selected = n && n !== document.body && n !== document.documentElement ? n : null);
    const stopBox = follow(sbox, () => selected, 2);
    const bar = el("div", { class: "ed-bar", role: "toolbar", "aria-label": "Eye mode" }, el("span", { class: "ed-note", text: "Type anywhere · ⌥-drag moves · ⇧⌫ removes" }), btn("Undo", "undo", () => d.undoLast()), sep(), btn("Done", "done", () => stopEye(true)));
    box.append(sbox, bar);
    // A press puts the caret there (designMode) and picks the piece under it; ⌥-press drags it.
    let drag = null;
    const onDown = (e) => {
      if (!trusted(e) || e.button !== 0) return;
      const n = document.elementFromPoint(e.clientX, e.clientY);
      if (!n) return;
      if (e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        const prev = n.style.translate;
        const [px = 0, py = 0] = (prev || "0 0").split(" ").map((v) => parseFloat(v) || 0);
        drag = { n, x: e.clientX, y: e.clientY, px, py, prev };
      }
      select(n);
    };
    const onDrag = (e) => {
      if (!drag || !e.isTrusted) return;
      e.preventDefault();
      drag.n.style.translate = `${drag.px + e.clientX - drag.x}px ${drag.py + e.clientY - drag.y}px`;
    };
    const onUp = (e) => {
      if (!drag || !e.isTrusted) return;
      const { n, prev } = drag;
      drag = null;
      d.pushUndo("Move", () => (n.style.translate = prev));
    };
    const onClickLink = (e) => {
      if (d.ours(e)) return;
      if (e.target?.closest?.("a[href]")) e.preventDefault(); // (a click edits the link's text, it doesn't follow it)
    };
    const onKey = (e) => {
      if (!e.isTrusted) return;
      if (e.key === "Escape") {
        // Esc lets go of what's picked, and with nothing picked ends Eye mode (what you typed stays).
        if (!selected) return stopEye(false);
        select(null);
        return;
      }
      if ((e.key === "Backspace" || e.key === "Delete") && e.shiftKey && selected?.isConnected) {
        e.preventDefault();
        e.stopPropagation();
        const n = selected, parent = n.parentNode, next = n.nextSibling;
        n.remove();
        d.pushUndo("Remove", () => parent.insertBefore(n, next));
        select(null);
      }
    };
    addEventListener("mousedown", onDown, true);
    addEventListener("mousemove", onDrag, true);
    addEventListener("mouseup", onUp, true);
    addEventListener("click", onClickLink, true);
    addEventListener("keydown", onKey, true);
    begin("eye", () => {
      document.designMode = prevDesign === "on" ? "on" : "off";
      stopBox();
      removeEventListener("mousedown", onDown, true);
      removeEventListener("mousemove", onDrag, true);
      removeEventListener("mouseup", onUp, true);
      removeEventListener("click", onClickLink, true);
      removeEventListener("keydown", onKey, true);
      sbox.remove();
      bar.remove();
    });
  }
  function stopEye(say) {
    if (mode !== "eye") return;
    exit();
    if (say) d.note("edits stay until you reload the page");
  }

  // ---------- the code picker ----------
  function startPick() {
    if (mode === "pick") return exit();
    const wasEye = mode === "eye";
    closeInspector();
    const pbox = outline();
    const tag = el("div", { class: "ed-tag" });
    const hint = el("div", { class: "ed-hint", role: "status", text: "click a piece of the page · Esc stops" });
    box.append(pbox, tag, hint);
    let current = null;
    const show = (n) => {
      current = n;
      place(pbox, n, 2);
      const r = n.getBoundingClientRect();
      tag.textContent = `${d.labelOf(n)}  ${Math.round(r.width)}×${Math.round(r.height)}`;
      tag.style.display = "block";
      tag.style.left = `${Math.max(4, Math.min(innerWidth - tag.offsetWidth - 4, r.left))}px`;
      tag.style.top = `${r.top > 26 ? r.top - 24 : Math.min(innerHeight - 24, r.bottom + 4)}px`;
    };
    const onMove = (e) => {
      if (!trusted(e)) return;
      const n = document.elementFromPoint(e.clientX, e.clientY);
      if (n && n !== current) show(n);
    };
    const onScroll = () => current && show(current);
    // The page gets none of the presses meant for picking (right-click menus stay the page's).
    const TYPES = ["pointerdown", "mousedown", "mouseup", "pointerup", "click", "dblclick", "auxclick"];
    const swallow = (e) => {
      if (d.ours(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type !== "click" || !e.isTrusted) return;
      const n = document.elementFromPoint(e.clientX, e.clientY);
      if (!n) return;
      exit();
      openInspector(n);
    };
    const onKey = (e) => {
      if (!e.isTrusted || e.key !== "Escape") return;
      e.stopPropagation();
      exit();
      if (wasEye) startEye();
    };
    addEventListener("mousemove", onMove, { capture: true, passive: true });
    addEventListener("scroll", onScroll, { capture: true, passive: true });
    for (const t of TYPES) addEventListener(t, swallow, true);
    addEventListener("keydown", onKey, true);
    begin("pick", () => {
      removeEventListener("mousemove", onMove, { capture: true, passive: true });
      removeEventListener("scroll", onScroll, { capture: true, passive: true });
      for (const t of TYPES) removeEventListener(t, swallow, true);
      removeEventListener("keydown", onKey, true);
      pbox.remove();
      tag.remove();
      hint.remove();
    });
  }

  // ---------- the inspector ----------
  let inspected = null;
  let card = null;
  let unfollow = null;
  function closeInspector() {
    unfollow?.();
    unfollow = null;
    card?.remove();
    card = null;
    inspected = null;
  }
  function openInspector(node) {
    closeInspector();
    inspected = node;
    const ibox = outline();
    const label = el("b", { class: "ed-label" });
    const crumbs = el("div", { class: "ed-crumbs" });
    const code = el("textarea", { class: "ed-code", spellcheck: "false", "aria-label": "this piece's HTML" });
    const msg = el("div", { class: "ed-msg", role: "status" });
    const say = (t) => (msg.textContent = t);
    const fill = () => {
      const r = inspected.getBoundingClientRect();
      label.textContent = `${d.labelOf(inspected)}  ${Math.round(r.width)}×${Math.round(r.height)}`;
      const chain = [];
      for (let n = inspected; n && n.nodeType === 1 && chain.length < 7; n = n.parentElement) chain.unshift(n);
      crumbs.replaceChildren(...chain.map((n) => el("button", { type: "button", "aria-current": String(n === inspected), text: d.labelOf(n), onclick: () => ((inspected = n), fill()) })));
      const html = inspected.outerHTML;
      code.value = html.length > 60000 ? `${html.slice(0, 60000)}\n<!-- … cut at 60k characters -->` : html;
      say(d.cssPath(inspected) || "");
    };
    const apply = () => {
      const target = inspected;
      if (!target?.isConnected) return say("that piece isn't on the page any more");
      const before = target.outerHTML;
      const parent = target.parentNode;
      const next = target.nextSibling;
      try {
        const tpl = document.createElement("template");
        tpl.innerHTML = code.value;
        const nodes = [...tpl.content.childNodes];
        target.replaceWith(...nodes);
        d.pushUndo("Edit HTML", () => {
          nodes.forEach((n) => n.remove());
          const back = document.createElement("template");
          back.innerHTML = before;
          parent.insertBefore(back.content, next);
        });
        const first = nodes.find((n) => n.nodeType === 1);
        if (first) {
          inspected = first;
          fill();
        }
        say("applied · it lasts until the page reloads");
      } catch (e) {
        say(String(e?.message || e));
      }
    };
    const copy = () => navigator.clipboard.writeText(code.value).then(() => say("copied"), () => say("couldn't copy · select it instead"));
    const askAbout = () => {
      const n = inspected;
      if (!n?.isConnected) return say("that piece isn't on the page any more");
      const title = d.labelOf(n);
      // (the HTML is the clip's text: the bin keeps it as code, an agent gets it as the picked element)
      const clip = { kind: "code", text: n.outerHTML.slice(0, 40000), selector: d.cssPath(n), styles: d.keyStyles(n), ...d.pageMeta(), title };
      closeInspector();
      d.chip({ kind: "element", title, clip });
    };
    card = el(
      "div",
      { class: "ed-card", role: "dialog", "aria-label": "a piece of the page" },
      el("div", { class: "ed-head" }, label, btn("×", "close", closeInspector)),
      crumbs,
      code,
      msg,
      el("div", { class: "ed-acts" }, btn("Apply", "apply", apply), sep(), btn("Copy", "copy", copy), sep(), btn("Ask", "ask", askAbout)),
    );
    // Keys typed here stay out of the site's own shortcuts; Esc closes.
    card.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape" && e.isTrusted) closeInspector();
    });
    for (const t of ["keyup", "keypress"]) card.addEventListener(t, (e) => e.stopPropagation());
    box.append(ibox, card);
    const stop = follow(ibox, () => inspected, 3);
    unfollow = () => {
      stop();
      ibox.remove();
    };
    fill();
  }

  return {
    startEye,
    stopEye,
    startPick,
    /** "eye" | "pick" | null */
    active: () => mode,
    /** The piece the inspector shows, if it's open (the agent's page_read "element" falls back to it). */
    inspected: () => (card ? inspected : null),
    /** Everything off and gone (Eye is leaving the page). */
    destroy() {
      exit();
      closeInspector();
      box.remove();
      css.remove();
    },
  };
}
