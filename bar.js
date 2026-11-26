// Eye's bar: the one thing Eye draws on a page (after inchipala.com's "Ask anything" bar).
//
// It lives in bar.html, an extension page that content.js puts in an iframe at the bottom
// centre of every page, inside a closed shadow root: the site can neither read it nor hear
// its keys. content.js hands this page a MessageChannel port (with the nonce from this
// page's URL hash) and from then on they talk only over that port; every other window
// message is ignored. If a site won't load the iframe, there's no bar there: content.js shows
// a quiet note that points to the side panel instead (nothing is ever typed into the page
// itself). Linking your agents never happens here (Settings only).
//
// Port, content → bar: {t:"open", focus} · {t:"close", why?} · {t:"chip", chip} · {t:"rec", on}
//                      · {t:"area", rect} (the box dragged for /shot area, in CSS pixels)
//                      · {t:"deliver", lines, chips} (what the page says: a note, a chip from before the bar was up)
//                      · {t:"resume"} (Eye mode or the code picker ended: a kept-open bar opens again)
// Port, bar → content: {t:"ready"} · {t:"size", w, h, open} · {t:"collapse"} · {t:"blur"}
//                      · {t:"pick", on} · {t:"local", cmd, arg} · {t:"theme", theme} · {t:"focus"}
// From the worker only (a runtime message with no tab): chat:line · agents:changed · target:changed
// · bar:deliver (a line's late result: a full-page shot, a recording) · bar:veil (out of the picture
// while the worker captures this tab: the page can't keep the bar in a screenshot).
// bar.html imports what it needs besides this (lib/theme.js, lib/route.js, lib/agents-ui.js) when it starts.

const SETTINGS = "eye.settings";
const HISTORY = "eye.history";
const TARGET = "eye.target";
const TARGET_IDLE = 30 * 60 * 1000; // as the worker counts it: after this, a plain line starts fresh
const HISTORY_MAX = 50;
const REST_LINES = 3; // shown above the bar while it isn't focused (each fades)
const FOCUS_LINES = 12; // shown, scrollable, while it is
const FADE_TAIL = 1000; // a faded line leaves the page this long after it went clear
const BLUR_MS = 1200; // an empty bar folds away this long after it lost focus
const PING_MS = 20000;
const MAX_FILE = 25 * 1024 * 1024;
const DEFAULTS = { chatFadeMs: 8000, keepBarOpen: false };
// Eye's own slash commands (spec "What you can type"), then daimon's.
const EYE_SLASH = ["new", "shot", "record", "animate", "save", "bin", "edit", "code", "map", "theme", "help"];
// Done on the page itself (content.js): Eye mode, the code picker, and dragging an area shot's box.
const LOCAL = (cmd, arg) => cmd === "edit" || cmd === "code" || (cmd === "shot" && arg.toLowerCase() === "area");
// Where ↗ sends what's attached (the same lines as typing them).
const SEND_TO = [
  { label: "Storyboardmore", line: "/save sbm" },
  { label: "BRN", line: "/save brn" },
  { label: "Animate", line: "/animate" },
  { label: "Bin", line: "/bin" },
  { label: "new board…", fill: "/save sbm " },
];
const EYE_GLYPH = { running: "●", starting: "●", error: "!", done: "○", stopped: "○" };
const KIND_GLYPH = { image: "▢", video: "▷", text: "“", element: "‹›", shot: "▢", recording: "▷", file: "▤" };
const NEW_AGENT = "new agent";

/** chrome.runtime.sendMessage that never throws (once Eye is reloaded under a page it throws at once). */
function ask(msg) {
  try {
    return chrome.runtime.sendMessage(msg).catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}
/** chrome.storage.local, the same way: get(key) → value or undefined; set(key, value). */
const store = {
  get: async (key) => {
    try {
      return (await chrome.storage.local.get(key))[key];
    } catch {
      return undefined;
    }
  },
  set: async (key, value) => {
    try {
      await chrome.storage.local.set({ [key]: value });
    } catch {
      /* Eye is gone */
    }
  },
};

let seq = 0;
const localId = () => `b${Date.now().toString(36)}${(seq++).toString(36)}`;

function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid);
  return n;
}
// Buttons in the bar keep the caret where it is (a click must not blur the input).
const keepFocus = (e) => e.preventDefault();

/**
 * Builds the bar into `mount` and runs it. `io`:
 *   post(msg)   to content.js
 *   send(msg)   to the worker → Promise of its answer
 *   history     {load() → string[], save(list)} (left out: kept in memory only)
 *   settings    the starting {chatFadeMs, keepBarOpen}
 *   target      whom it talks to at the start (null: a new Eye agent)
 *   readTarget  () → the target now (read again each time the bar opens)
 * → {receive(msg), idle(), settings(patch), line(l), changed(), target(name), destroy()}
 */
export function mountBar(mount, io) {
  const GLYPH = io.glyphs || {}; // daimon status → glyph (lib/agents-ui.js's HUB_GLYPH)
  const COMMANDS = [...EYE_SLASH, ...(io.hubSlash || [])];
  let open = false;
  let focused = false;
  let rec = false;
  let sending = 0;
  let settings = { ...DEFAULTS, ...(io.settings || {}) };
  let target = io.target || null;
  let chips = [];
  let agents = []; // daimon agents {id, name, status, task}
  let eyeAgents = []; // Eye's own {name, status}
  let pending = new Set(); // approval ids still waiting
  const lines = []; // {line, at}: at = when it arrived here (0 for lines from before this page)
  const lineEls = new Map();
  let history = [];
  let hIdx = -1;
  let draft = "";
  let pop = null; // {kind: "who"|"send"|"complete", rows, sel}
  let blurTimer = 0;
  let lastSize = "";
  let picking = false;

  const root = h("div", { class: "eb" });
  const linesEl = h("div", { class: "lines", role: "log", "aria-live": "polite" });
  const popEl = h("div", { class: "pop", role: "listbox", hidden: true });
  const whoBtn = h("button", { type: "button", class: "who", title: "who you're talking to", "aria-haspopup": "listbox", "aria-expanded": "false", onmousedown: keepFocus, onclick: () => togglePop("who") });
  const chipsEl = h("div", { class: "chips" });
  const input = h("input", { class: "in", type: "text", placeholder: "ask anything…", autocomplete: "off", spellcheck: "false", "aria-label": "ask anything", maxlength: "4000" });
  const goBtn = h("button", { type: "button", class: "go", title: "send what's attached", "aria-haspopup": "menu", "aria-expanded": "false", text: "↗", onmousedown: keepFocus, onclick: () => togglePop("send") });
  const bar = h("div", { class: "bar" }, whoBtn, chipsEl, input, goBtn);
  root.append(linesEl, popEl, bar);
  mount.append(root);

  // ---------- size: the iframe gives the bar exactly the room it shows ----------
  const freshLines = () => {
    const now = Date.now();
    return lines.some((x) => x.at && now - x.at < settings.chatFadeMs + FADE_TAIL);
  };
  // While it folds, the frame keeps its size so the fade and slide can finish (it already lets
  // the pointer through: content.js takes the pointer only while the bar is open).
  let foldingUntil = 0;
  let foldTimer = 0;
  let lastH = 0;
  function report() {
    const showing = open || (!rec && freshLines());
    let hgt = showing ? Math.ceil(root.getBoundingClientRect().height) : 0;
    const wait = foldingUntil - Date.now();
    if (wait > 0 && hgt < lastH) {
      hgt = lastH;
      clearTimeout(foldTimer);
      foldTimer = setTimeout(report, wait + 10);
    }
    lastH = hgt;
    const key = `${hgt}|${open}`;
    if (key === lastSize) return;
    lastSize = key;
    io.post({ t: "size", w: Math.ceil(root.getBoundingClientRect().width), h: hgt, open });
  }
  // The bar's own transition time (0 when motion is off).
  const foldMs = () => Math.max(0, ...getComputedStyle(bar).transitionDuration.split(",").map((d) => parseFloat(d) * (/ms/.test(d) ? 1 : 1000) || 0));
  const ro = new ResizeObserver(() => report());
  ro.observe(root);

  // ---------- lines ----------
  // held: an agent's line that came while Eye records; it shows (and starts to fade) when the recording ends.
  function addLine(l, { fresh = true, held = false } = {}) {
    if (!l || typeof l !== "object" || !l.id || lines.some((x) => x.line.id === l.id)) return;
    lines.push({ line: l, at: fresh ? Date.now() : 0, held: fresh && held });
    if (lines.length > 200) lines.splice(0, lines.length - 200);
    if (fresh) {
      setTimeout(renderLines, settings.chatFadeMs);
      setTimeout(renderLines, settings.chatFadeMs + FADE_TAIL + 20);
    }
    renderLines();
  }
  const systemLine = (text) => addLine({ id: localId(), at: Date.now(), who: "", text: String(text), kind: "system" });

  // A question's yes · no counts only while its line has been fully on screen, unobscured and
  // unfaded, for a moment: a page can't make the bar see-through (opacity or a filter on <eye-ui>)
  // and get a click on it. Without IntersectionObserver v2, only while the bar is open and focused.
  const SEEN_MS = 600;
  const SETTLE_MS = 800; // shown at least this long and still not visible: something covers it
  const seenSince = new WeakMap(); // .ans element → when it last became visible
  const shownSince = new WeakMap(); // .ans element → when it came on screen (visible or not)
  const v2 = typeof IntersectionObserverEntry !== "undefined" && "isVisible" in IntersectionObserverEntry.prototype;
  const watch = v2
    ? new IntersectionObserver(
        (entries) => {
          const now = performance.now();
          for (const e of entries) {
            if (!e.isIntersecting) shownSince.delete(e.target);
            else if (!shownSince.get(e.target)) shownSince.set(e.target, now);
            if (e.isVisible) {
              if (!seenSince.get(e.target)) seenSince.set(e.target, now);
            } else seenSince.delete(e.target);
          }
        },
        { trackVisibility: true, delay: 100 },
      )
    : null;
  // → null (the answer counts), or why it doesn't yet.
  const notYet = (ans) => {
    if (!v2) return open && focused ? null : "open the bar to answer";
    const now = performance.now();
    const seen = seenSince.get(ans);
    if (seen && now - seen >= SEEN_MS) return null;
    const shown = shownSince.get(ans);
    // On screen for a while and still not seen whole: the page is drawing over the bar.
    if (!seen && shown && now - shown >= SETTLE_MS) return "the page is covering the bar · answer in Eye's panel, or try again";
    return "one moment · try again"; // (it has only just appeared)
  };

  function lineEl(l) {
    const el = h("div", { class: "line enter", "data-kind": l.kind || "say", "data-id": l.id });
    el.addEventListener("animationend", () => el.classList.remove("enter"), { once: true });
    if (l.who) el.append(h("span", { class: "nm", text: l.who }));
    el.append(h("span", { class: "tx", text: l.text || "" }));
    if (l.kind === "ask" && l.approvalId) {
      const answer = (allow) => async () => {
        const why = notYet(ans);
        if (why) return systemLine(why);
        pending.delete(l.approvalId);
        el.removeAttribute("data-pending");
        const res = await io.send({ type: "agents:answer", approvalId: l.approvalId, allow, answer: "" }).catch((e) => ({ lines: [e?.message || String(e)] }));
        for (const t of res?.lines || []) systemLine(t);
        if (res?.refused) systemLine(res.error);
        refreshAgents();
      };
      const ans = h("span", { class: "ans" }, h("button", { type: "button", text: "yes", onmousedown: keepFocus, onclick: answer(true) }), document.createTextNode("·"), h("button", { type: "button", text: "no", onmousedown: keepFocus, onclick: answer(false) }));
      // (folded, the bar lets the pointer through to the page: no buttons then, just how to answer)
      el.append(ans, h("span", { class: "hint", text: "` to answer" }));
      watch?.observe(ans);
    }
    return el;
  }
  function renderLines() {
    const now = Date.now();
    const fade = settings.chatFadeMs;
    let shown;
    if (focused) shown = lines.slice(-FOCUS_LINES);
    else if (rec) shown = [];
    else shown = lines.filter((x) => x.at && now - x.at < fade + FADE_TAIL).slice(-REST_LINES);
    const keep = new Set(shown.map((x) => x.line.id));
    for (const [id, el] of lineEls)
      if (!keep.has(id)) {
        const ans = el.querySelector(".ans");
        if (ans) watch?.unobserve(ans);
        el.remove();
        lineEls.delete(id);
      }
    shown.forEach((x, i) => {
      let el = lineEls.get(x.line.id);
      if (!el) {
        el = lineEl(x.line);
        lineEls.set(x.line.id, el);
      }
      el.classList.toggle("faded", !focused && now - x.at >= fade - 5);
      el.toggleAttribute("data-pending", x.line.kind === "ask" && pending.has(x.line.approvalId));
      if (linesEl.children[i] !== el) linesEl.insertBefore(el, linesEl.children[i] || null);
    });
    if (focused) linesEl.scrollTop = linesEl.scrollHeight;
    report();
  }

  // ---------- agents (who's there, what's waiting) ----------
  let refreshing = null;
  let seeded = false;
  function refreshAgents() {
    return (refreshing ||= (async () => {
      const st = await io.send({ type: "agents:state" }).catch(() => null);
      if (st && !st.refused && !st.error) {
        agents = Array.isArray(st.agents) ? st.agents : [];
        pending = new Set((st.approvals || []).map((a) => a.id));
        if (!seeded) {
          seeded = true;
          // What was said before this page opened: there when you focus the bar, never flashed.
          const have = new Set(lines.map((x) => x.line.id));
          const old = (st.lines || []).filter((l) => l && l.id && !have.has(l.id)).map((l) => ({ line: l, at: 0 }));
          lines.unshift(...old);
          if (lines.length > 200) lines.splice(0, lines.length - 200);
        }
      }
      renderLines();
      renderWho();
    })().finally(() => (refreshing = null)));
  }
  let soon = 0;
  let glyphSoon = 0;
  const refreshSoon = () => {
    clearTimeout(soon);
    soon = setTimeout(refreshAgents, 80);
  };
  async function refreshEyeAgents() {
    // Only each run's name and state are used here (runs also carry what was typed, from every tab).
    const runs = await io.send({ type: "agent:runs" }).catch(() => null);
    if (!Array.isArray(runs)) return;
    const seen = new Set();
    eyeAgents = [];
    for (const r of runs)
      if (r?.name && !seen.has(r.name)) {
        seen.add(r.name);
        eyeAgents.push({ name: r.name, status: r.pending ? "starting" : r.status });
      }
  }

  // ---------- who you're talking to ----------
  function glyphOf(name) {
    if (!name) return "◌";
    const a = agents.find((x) => x.name === name);
    if (a) return GLYPH[a.status] || "○";
    const e = eyeAgents.find((x) => x.name === name);
    return e ? EYE_GLYPH[e.status] || "○" : "○";
  }
  function renderWho() {
    whoBtn.replaceChildren();
    if (!target) {
      whoBtn.append(document.createTextNode("◌"));
      whoBtn.title = "talking to a new Eye agent · click to choose";
    } else {
      whoBtn.append(h("span", { class: "gl", text: glyphOf(target) }), h("span", { class: "nm", text: target }));
      whoBtn.title = `talking to ${target} · click to choose`;
    }
  }
  function setTarget(name) {
    target = typeof name === "string" && name ? name : null;
    renderWho();
  }

  // ---------- the list above the bar ----------
  function agentRows(filter = "") {
    const f = filter.toLowerCase().replace(/[\s·.\-_]/g, "");
    const norm = (n) => n.toLowerCase().replace(/[\s·.\-_]/g, "");
    const rows = [];
    for (const a of agents) rows.push({ gl: GLYPH[a.status] || "○", nm: a.name, ds: a.task || a.status || "", name: a.name });
    for (const e of eyeAgents) if (!agents.some((a) => a.name === e.name)) rows.push({ gl: EYE_GLYPH[e.status] || "○", nm: e.name, ds: "Eye agent", name: e.name });
    const hits = f ? rows.filter((r) => norm(r.name).startsWith(f)) : rows;
    if (!f || norm(NEW_AGENT).startsWith(f)) hits.push({ gl: "◌", label: NEW_AGENT, ds: "", fresh: true });
    return hits;
  }
  function commandRows(filter) {
    const f = filter.toLowerCase();
    return COMMANDS.filter((c) => c.startsWith(f)).map((c) => ({ gl: "/", nm: c, ds: "", cmd: c }));
  }
  function showPop(kind, rows) {
    if (!rows.length) return closePop();
    pop = { kind, rows, sel: kind === "send" ? -1 : 0 };
    paintPop();
  }
  function paintPop() {
    popEl.hidden = !pop;
    whoBtn.setAttribute("aria-expanded", String(pop?.kind === "who"));
    goBtn.setAttribute("aria-expanded", String(pop?.kind === "send"));
    if (!pop) return popEl.replaceChildren(), report();
    popEl.setAttribute("role", pop.kind === "send" ? "menu" : "listbox");
    popEl.replaceChildren(
      ...pop.rows.map((r, i) =>
        h(
          "button",
          { type: "button", class: "row", role: pop.kind === "send" ? "menuitem" : "option", "aria-selected": String(i === pop.sel), onmousedown: keepFocus, onclick: () => choose(i) },
          r.gl ? h("span", { class: "gl", text: r.gl }) : null,
          h("span", { class: r.label ? "lb" : "nm", text: r.label || r.nm }),
          r.ds ? h("span", { class: "ds", text: r.ds }) : null,
        ),
      ),
    );
    report();
  }
  function closePop() {
    if (!pop) return;
    pop = null;
    paintPop();
  }
  async function togglePop(kind) {
    if (pop?.kind === kind) return closePop();
    if (kind === "send") return showPop("send", SEND_TO.map((s) => ({ ...s })));
    await Promise.all([refreshEyeAgents(), refreshAgents()]);
    showPop("who", agentRows());
  }
  async function choose(i) {
    const r = pop?.rows[i];
    if (!r) return;
    const kind = pop.kind;
    closePop();
    if (kind === "send") {
      if (r.fill) return setInput(r.fill), input.focus();
      return submit(r.line);
    }
    if (kind === "who") return submit(r.fresh ? "/new" : `@${r.name}`, { quiet: true });
    // completion
    if (r.cmd) setInput(`/${r.cmd} `);
    else if (r.fresh) {
      setInput("");
      submit("/new", { quiet: true });
    } else setInput(`@${r.name} `);
    input.focus();
  }
  // What's typed so far is "@na" or "/co" (no space yet): offer what it could be.
  function updateCompletion() {
    const v = input.value;
    const m = /^([@/])(\S*)$/.exec(v);
    if (!m) {
      if (pop?.kind === "complete") closePop();
      return;
    }
    if (m[1] === "@") {
      showPop("complete", agentRows(m[2]));
      if (!eyeAgents.length) refreshEyeAgents().then(() => /^@\S*$/.test(input.value) && showPop("complete", agentRows(input.value.slice(1))));
    } else showPop("complete", commandRows(m[2]));
  }
  function complete() {
    if (pop?.kind !== "complete" || !pop.rows.length) return false;
    choose(Math.max(0, pop.sel));
    return true;
  }
  function popKey(e) {
    if (!pop) return false;
    const n = pop.rows.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      pop.sel = (pop.sel + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
      paintPop();
      return true;
    }
    if (e.key === "Enter" && pop.kind !== "complete" && pop.sel >= 0) {
      choose(pop.sel);
      return true;
    }
    return false;
  }

  // ---------- chips ----------
  const sameClip = (a, b) => {
    const k = (c) => c?.clip && `${c.kind}|${c.clip.itemId || c.clip.src || c.clip.dataUrl?.slice(0, 200) || c.clip.text || c.clip.url || ""}`;
    return k(a) === k(b);
  };
  function addChip(c) {
    if (!c || typeof c !== "object" || !c.clip || !c.kind) return;
    if (chips.some((x) => x.id === c.id || sameClip(x, c))) return;
    chips.push({ ...c, id: c.id || localId() });
    renderChips();
  }
  function removeChip(id) {
    chips = chips.filter((c) => c.id !== id);
    renderChips();
  }
  function chipLabel(c) {
    if (c.kind === "text") return `“${String(c.clip?.text || c.title || "").trim().slice(0, 40)}”`;
    if (c.kind === "file") return c.title || c.clip?.fileName || "file";
    if (c.kind === "element") return c.title || "element";
    return { image: "image", video: "video", shot: "shot", recording: "recording" }[c.kind] || c.kind;
  }
  function renderChips() {
    const one = (c) =>
      h(
        "button",
        { type: "button", class: "chip", "data-kind": c.kind, title: `${c.title || chipLabel(c)} · click to remove`, onmousedown: keepFocus, onclick: () => removeChip(c.id) },
        c.thumb && /^(https?:|data:image\/)/.test(c.thumb) ? h("img", { src: c.thumb, alt: "", referrerpolicy: "no-referrer" }) : h("span", { class: "k", text: KIND_GLYPH[c.kind] || "▢" }),
        h("span", { class: "lb", text: chipLabel(c) }),
      );
    if (chips.length <= 2) chipsEl.replaceChildren(...chips.map(one));
    else {
      const last = chips[chips.length - 1];
      chipsEl.replaceChildren(
        h(
          "button",
          { type: "button", class: "chip", "data-kind": "many", title: `${chips.length} attached · ⌫ removes the last`, onmousedown: keepFocus, onclick: () => removeChip(last.id) },
          last.thumb && /^(https?:|data:image\/)/.test(last.thumb) ? h("img", { src: last.thumb, alt: "", referrerpolicy: "no-referrer" }) : h("span", { class: "k", text: KIND_GLYPH[last.kind] || "▢" }),
          h("span", { class: "lb", text: `${chips.length} items` }),
        ),
      );
    }
    report();
  }

  // ---------- typing ----------
  function setInput(v, { complete = true } = {}) {
    input.value = v;
    input.setSelectionRange(v.length, v.length);
    if (complete) updateCompletion();
    else closePop();
  }
  function remember(line) {
    if (!line) return;
    if (history[history.length - 1] !== line) history.push(line);
    if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
    hIdx = -1;
    io.history?.save(history.slice());
  }
  function historyStep(d) {
    if (!history.length) return false;
    const browsing = hIdx !== -1 && input.value === history[hIdx];
    if (!browsing) {
      if (d > 0 || (input.value && input.selectionStart !== 0)) return false;
      draft = input.value;
      hIdx = history.length;
    }
    const next = hIdx + d;
    if (next < 0) return true;
    // (a line from history doesn't open the @ or / list: ↑ and ↓ keep walking the history)
    if (next >= history.length) {
      hIdx = -1;
      setInput(draft, { complete: false });
      return true;
    }
    hIdx = next;
    setInput(history[hIdx], { complete: false });
    return true;
  }

  // `area`: the box content.js had you drag for this line (/shot area), sent with it.
  async function submit(text = input.value, { quiet = false, area = null } = {}) {
    const line = String(text || "").trim();
    if (!line && !chips.length) return;
    closePop();
    if (text === input.value) setInput("");
    const m = /^\/(\S+)\s*([\s\S]*)$/.exec(line);
    if (!area && m && LOCAL(m[1].toLowerCase(), m[2].trim())) {
      // Eye mode, the code picker and the area shot work on the page itself.
      remember(line);
      io.post({ t: "local", cmd: m[1].toLowerCase(), arg: m[2].trim().toLowerCase() });
      collapse();
      return;
    }
    if (!quiet && !area) remember(line);
    // (picking whom to talk to sends no chips: they stay for the line that follows)
    const sent = quiet ? [] : chips.slice();
    sending++;
    root.setAttribute("data-sending", "");
    let res;
    try {
      res = await io.send({ type: "bar:send", line, chips: sent, ...(area ? { area } : {}) });
    } catch (e) {
      res = { error: e?.message || String(e) };
    }
    if (--sending === 0) root.removeAttribute("data-sending");
    if (!res || res.error || res.refused) {
      systemLine(res?.error || "Eye didn't answer · try again");
      return;
    }
    // Your line, as the worker took it (none for a line that went nowhere, e.g. a bare @).
    if (res.you && !quiet) addLine(res.you);
    if ("target" in res) setTarget(res.target);
    if (target && !agents.some((a) => a.name === target)) refreshEyeAgents().then(renderWho);
    for (const t of res.lines || []) systemLine(t);
    // The chips that went are gone; a slash command hands back what the bar should hold.
    const back = Array.isArray(res.chips) ? res.chips : [];
    chips = [...back, ...chips.filter((c) => !sent.some((s) => s.id === c.id) && !back.some((b) => b.id === c.id))];
    renderChips();
    // An area shot was taken with the bar folded away: it opens to show it.
    if (area && back.some((c) => c.kind === "shot")) io.post({ t: "focus" });
  }

  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (popKey(e)) return e.preventDefault();
    switch (e.key) {
      case "Enter":
        e.preventDefault();
        submit();
        break;
      case "Escape":
        e.preventDefault();
        if (pop) closePop();
        else escape();
        break;
      case "Tab":
        if (!e.shiftKey && complete()) e.preventDefault();
        break;
      case "ArrowUp":
        if (historyStep(-1)) e.preventDefault();
        break;
      case "ArrowDown":
        if (historyStep(1)) e.preventDefault();
        break;
      case "Backspace":
        if (!input.value && chips.length) {
          e.preventDefault();
          removeChip(chips[chips.length - 1].id);
        }
        break;
    }
  });
  input.addEventListener("input", () => {
    if (hIdx !== -1 && input.value !== history[hIdx]) hIdx = -1;
    updateCompletion();
  });
  input.addEventListener("focus", () => {
    focused = true;
    clearTimeout(blurTimer);
    root.setAttribute("data-focus", "");
    if (!open) setOpen(true);
    syncPick();
    refreshAgents();
    renderLines();
  });
  input.addEventListener("blur", () => {
    focused = false;
    root.removeAttribute("data-focus");
    closePop();
    syncPick();
    renderLines();
    clearTimeout(blurTimer);
    blurTimer = setTimeout(foldIfIdle, BLUR_MS);
  });

  // ---------- dropping files onto the bar ----------
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  const dropZone = document;
  dropZone.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    root.setAttribute("data-drop", "");
  });
  dropZone.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget || !root.contains(e.relatedTarget)) root.removeAttribute("data-drop");
  });
  dropZone.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    root.removeAttribute("data-drop");
    for (const f of e.dataTransfer.files) fileChip(f);
  });
  function fileChip(f) {
    if (f.size > MAX_FILE) return systemLine(`${f.name} is too big to attach (25 MB at most)`);
    const r = new FileReader();
    r.onload = () => {
      const mime = f.type || "application/octet-stream";
      const kind = /^image\//.test(mime) ? "image" : /^video\//.test(mime) ? "video" : "file";
      const dataUrl = String(r.result);
      addChip({ id: localId(), kind, title: f.name, thumb: kind === "image" ? dataUrl : null, clip: { kind, dataUrl, mime, fileName: f.name, title: f.name } });
      if (!open) setOpen(true);
    };
    r.onerror = () => systemLine(`couldn't read ${f.name}`);
    r.readAsDataURL(f);
  }

  // ---------- open · fold ----------
  // Hover outlines and click-to-attach on the page: while the bar is open, or (kept open) while it's in use.
  function syncPick() {
    const on = open && (!settings.keepBarOpen || focused);
    if (on === picking) return;
    picking = on;
    io.post({ t: "pick", on });
  }
  function setOpen(on, { focus = false } = {}) {
    if (on && rec) return;
    if (on !== open) {
      open = on;
      root.toggleAttribute("data-open", on);
      foldingUntil = on ? 0 : Date.now() + foldMs();
      if (!on) {
        closePop();
        if (focused) input.blur();
      } else if (io.readTarget) {
        // (the worker resets the target after 30 idle minutes without saying so)
        Promise.resolve(io.readTarget()).then((t) => t !== undefined && setTarget(t), () => {});
      }
    }
    if (on && focus) input.focus({ preventScroll: true });
    syncPick();
    renderLines();
  }
  const isEmpty = () => !input.value.trim() && !chips.length && !pop && !sending;
  function collapse() {
    if (settings.keepBarOpen && !rec) {
      if (focused) input.blur();
      io.post({ t: "blur" });
      return;
    }
    setOpen(false);
    io.post({ t: "collapse" });
  }
  function escape() {
    collapse();
  }
  function foldIfIdle() {
    if (!open || focused || !isEmpty() || settings.keepBarOpen) return;
    if (document.hasFocus() && document.activeElement && document.activeElement !== document.body) return;
    setOpen(false);
    io.post({ t: "collapse" });
  }

  // The lines agents said while Eye recorded: on screen from now, fading as if they had just come.
  function showHeld() {
    const now = Date.now();
    let any = false;
    for (const x of lines)
      if (x.held) {
        x.held = false;
        x.at = now;
        any = true;
      }
    if (!any) return;
    setTimeout(renderLines, settings.chatFadeMs);
    setTimeout(renderLines, settings.chatFadeMs + FADE_TAIL + 20);
  }

  // What a line brought later, after its answer (a full-page shot, a recording): its lines, and chips to hold.
  function deliver(m) {
    for (const t of Array.isArray(m?.lines) ? m.lines : []) systemLine(t);
    for (const c of Array.isArray(m?.chips) ? m.chips : []) addChip(c);
  }

  // ---------- from content.js ----------
  function receive(m) {
    if (!m || typeof m !== "object") return;
    switch (m.t) {
      case "open":
        setOpen(true, { focus: !!m.focus });
        break;
      case "close":
        // "leave": the pointer moved away from a bar it had opened; Esc in the page; fullscreen.
        if (m.why === "leave" && (focused || !isEmpty() || settings.keepBarOpen)) break;
        if (m.why === "esc" && settings.keepBarOpen) break;
        setOpen(false);
        io.post({ t: "collapse" });
        break;
      case "chip":
        addChip(m.chip);
        break;
      case "area":
        if (m.rect && typeof m.rect === "object") submit("/shot area", { area: m.rect });
        break;
      case "deliver":
        deliver(m);
        break;
      case "resume":
        // (Eye mode or the code picker ended: a bar that's kept open opens again)
        if (settings.keepBarOpen && !rec) setOpen(true);
        break;
      case "rec":
        // Eye is recording: the bar folds and shows nothing; agents' lines wait for the end.
        if (!!m.on === rec) break;
        rec = !!m.on;
        root.toggleAttribute("data-rec", rec);
        if (rec) setOpen(false);
        else showHeld();
        renderLines();
        break;
    }
  }

  renderWho();
  renderChips();
  Promise.resolve(io.history?.load())
    .then((list) => {
      if (Array.isArray(list)) history = list.filter((x) => typeof x === "string").slice(-HISTORY_MAX);
    })
    .catch(() => {});
  refreshAgents();
  if (settings.keepBarOpen) setOpen(true);
  report();

  return {
    root,
    receive,
    /** Nothing in it and folded away: safe to take down. */
    idle: () => !open && isEmpty(),
    settings(patch) {
      const was = settings.keepBarOpen;
      settings = { ...settings, ...patch };
      if (settings.keepBarOpen && !was) setOpen(true);
      syncPick();
      renderLines();
    },
    line: (l) => {
      addLine(l, { held: rec });
      // (an Eye agent talking: its glyph may have changed)
      if (l?.who && l.who === target && !agents.some((a) => a.name === target)) {
        clearTimeout(glyphSoon);
        glyphSoon = setTimeout(() => refreshEyeAgents().then(renderWho), 300);
      }
    },
    changed: refreshSoon,
    target: setTarget,
    deliver,
    destroy() {
      ro.disconnect();
      root.remove();
    },
  };
}

// ---------- out of the picture while the worker captures this tab ----------
// A runtime message from the worker (never from a page's content script, which has a tab): every
// bar.html in that tab hides, a started one or not, and says so once a frame without it is drawn.
// The worker captures only then: what the page's own script does can't keep the bar in a screenshot.
let myTabId = null; // (asked once: the tab this frame is in)
function watchVeil() {
  chrome.runtime.onMessage.addListener((m, sender) => {
    if (sender?.tab || m?.type !== "bar:veil" || typeof m.id !== "string") return;
    (myTabId ??= chrome.tabs.getCurrent().then((t) => t?.id ?? null, () => null)).then((tab) => {
      if (tab == null || m.tabId !== tab) return;
      document.documentElement.toggleAttribute("data-veil", !!m.on);
      if (!m.on) return;
      let said = false;
      const say = () => !said && ((said = true), ask({ type: "bar:veiled", id: m.id }));
      requestAnimationFrame(() => requestAnimationFrame(say));
      setTimeout(say, 150); // (a frame that isn't being drawn shows nothing anyway)
    });
  });
}

// ---------- bar.html: wait for content.js's port, then run ----------
function bootFrame() {
  const want = new URLSearchParams(location.hash.slice(1)).get("n") || "";
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(want)) return;
  addEventListener("message", function take(e) {
    if (e.source !== window.parent || e.data?.t !== "port" || e.data.n !== want || !e.ports?.[0]) return;
    removeEventListener("message", take); // the one port, then no window message is heard again
    start(e.ports[0], want).catch(() => e.ports[0].close());
  });
}

async function start(port, nonce) {
  // Only a bar Eye itself put on this tab runs: a site that frames bar.html gets an empty page.
  const hello = await ask({ type: "bar:hello", n: nonce });
  if (!hello?.ok) return port.close();
  const myTab = hello.tabId; // (bar:deliver names the tab it's for: every bar hears it)
  const [{ watchTheme }, { HUB_SLASH }, { HUB_GLYPH }] = await Promise.all([import("./lib/theme.js"), import("./lib/route.js"), import("./lib/agents-ui.js")]);
  const html = document.documentElement;
  const light = matchMedia("(prefers-color-scheme: light)");
  const [got] = await Promise.all([
    ask({ type: "settings" }),
    watchTheme(html), // the saved theme is on before anything shows (no flash of the other one)
    Promise.race([document.fonts?.load('400 14.4px "DM Sans"').catch(() => {}), new Promise((r) => setTimeout(r, 400))]),
  ]);
  const settingsOf = (s) => ({ chatFadeMs: Number(s?.chatFadeMs) > 0 ? Number(s.chatFadeMs) : DEFAULTS.chatFadeMs, keepBarOpen: s?.keepBarOpen === true });
  // The target as the worker keeps it (a plain line after 30 idle minutes starts fresh).
  const readTarget = async () => {
    const t = await store.get(TARGET);
    return t?.name && Date.now() - (Number(t.at) || 0) < TARGET_IDLE ? t.name : null;
  };
  const post = (m) => port.postMessage(m);
  const ctl = mountBar(document.body, {
    post,
    send: ask,
    glyphs: HUB_GLYPH,
    hubSlash: HUB_SLASH,
    settings: settingsOf(got?.refused ? null : got),
    target: await readTarget(),
    readTarget,
    history: {
      load: async () => (await store.get(HISTORY)) || [],
      save: (list) => store.set(HISTORY, list),
    },
  });
  port.onmessage = (e) => ctl.receive(e.data);
  chrome.runtime.onMessage.addListener((m, sender) => {
    // All of these come from Eye's worker, which has no tab. A content script can send runtime
    // messages too, and it shares its page's process: what has a tab is never taken as the worker's.
    if (sender?.tab) return;
    // Only chat lines are shown here: run:changed carries what was typed, from every tab.
    if (m?.type === "chat:line") ctl.line(m.line);
    else if (m?.type === "agents:changed") ctl.changed();
    else if (m?.type === "target:changed") ctl.target(m.target);
    else if (m?.type === "bar:deliver" && myTab != null && m.tabId === myTab) ctl.deliver(m);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[SETTINGS]) ctl.settings(settingsOf(changes[SETTINGS].newValue));
  });
  const theme = () => post({ t: "theme", theme: html.getAttribute("data-theme") || (light.matches ? "light" : "dark") });
  new MutationObserver(theme).observe(html, { attributes: true, attributeFilter: ["data-theme"] });
  light.addEventListener("change", theme);
  theme();
  // Keeps the worker's hub connection up while this tab shows the bar.
  const visible = () => ask({ type: "bar:visible", visible: document.visibilityState === "visible" });
  visible();
  document.addEventListener("visibilitychange", visible);
  setInterval(() => document.visibilityState === "visible" && ask({ type: "agents:ping" }), PING_MS);
  post({ t: "ready" });
}

if (location.protocol === "chrome-extension:" && document.documentElement.hasAttribute("data-eye-bar")) {
  watchVeil();
  bootFrame();
}
