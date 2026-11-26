// Eye — side panel: Bin, Agents, Settings, and the site map as a view.
import { watchTheme } from "./lib/theme.js";
import { HUB_GLYPH } from "./lib/agents-ui.js";
import { initSettings } from "./settings.js";

watchTheme(document.documentElement);
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

async function ask(msg) {
  const r = await chrome.runtime.sendMessage(msg);
  if (r?.error) throw new Error(r.error);
  return r;
}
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
const ago = (t) => {
  const s = Math.max(1, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
const host = (u) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

// ---------- tabs (Bin · Agents · Settings) and views (the map) ----------
let settings = null; // settings.js, wired in below
const VIEWS = ["map"];
let current = "bin";
let lastTab = "bin"; // where a view's back link goes
function showTab(name) {
  if (!$(`#tab-${name}`)) name = "bin";
  current = name;
  if (!VIEWS.includes(name)) lastTab = name;
  $$(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  $$(".tab").forEach((t) => t.classList.toggle("on", t.id === `tab-${name}`));
  updateActions();
  if (name === "agents") refreshHelper(), loadAgents();
  if (name === "map") refreshMapSite();
  if (name === "settings") settings?.openSettings();
}
$$(".tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
$$("[data-view]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.view)));
$("#mapBack").addEventListener("click", () => showTab(lastTab));
async function takePanelTab() {
  const got = await chrome.storage.session.get("eye.panelTab").catch(() => ({}));
  if (got["eye.panelTab"]) {
    showTab(got["eye.panelTab"]);
    chrome.storage.session.remove("eye.panelTab").catch(() => {});
  }
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes["eye.panelTab"]?.newValue) takePanelTab();
});

$$(".quick button[data-start]").forEach((b) =>
  b.addEventListener("click", async () => {
    try {
      await ask({ type: "startOnTab", action: b.dataset.start });
    } catch (e) {
      flash(e.message);
    }
  }),
);
function flash(text) {
  let t = $("#panelToast");
  if (!t) {
    t = el("div", { id: "panelToast", class: "toast", role: "status" });
    document.body.append(t);
  }
  t.textContent = text;
  t.hidden = false;
  clearTimeout(flash.timer);
  flash.timer = setTimeout(() => (t.hidden = true), 4500);
}

// ---------- bin ----------
let bin = [];
let filter = "all";
const selected = new Set();
const FILTERS = [["all", "All"], ["image", "Images"], ["frame", "Frames"], ["screenshot", "Shots"], ["video", "Video"], ["text", "Text"], ["code", "Code"], ["link", "Links"], ["page", "Pages"]];

function renderFilters() {
  const present = new Set(bin.map((i) => i.kind));
  $("#filters").replaceChildren(
    ...FILTERS.filter(([k]) => k === "all" || present.has(k)).map(([k, label]) =>
      el("button", { class: filter === k ? "on" : "", text: `${label}${k === "all" ? ` · ${bin.length}` : ""}`, onclick: () => ((filter = k), renderBin()) }),
    ),
  );
}

async function loadBin() {
  bin = await ask({ type: "bin:list" });
  for (const id of [...selected]) if (!bin.some((i) => i.id === id)) selected.delete(id);
  $("#binCount").textContent = bin.length ? String(bin.length) : "";
  renderBin();
}

function itemMedia(it) {
  if (it.thumb) return el("img", { src: it.thumb, alt: "" });
  if (it.kind === "image" && it.src) return el("img", { src: it.src, alt: "", referrerpolicy: "no-referrer" });
  if (it.kind === "code") return el("div", { class: "txt code", text: (it.text || "").slice(0, 400) });
  if (it.kind === "text") return el("div", { class: "txt", text: `“${(it.text || "").slice(0, 300)}”` });
  return el("div", { class: "txt", text: it.title || it.url || it.kind });
}

function renderBin() {
  renderFilters();
  const list = filter === "all" ? bin : bin.filter((i) => i.kind === filter);
  $("#binEmpty").hidden = bin.length > 0;
  $("#binGrid").replaceChildren(
    ...list.map((it) => {
      const card = el(
        "div",
        { class: `item${selected.has(it.id) ? " sel" : ""}`, title: it.title },
        el("div", { class: "media" }, itemMedia(it)),
        el("span", { class: "kind", text: it.kind }),
        el("span", { class: "tick" }),
        el(
          "div",
          { class: "tools" },
          it.pageUrl || it.url ? el("button", { title: "Open where it came from", text: "↗", onclick: (e) => (e.stopPropagation(), ask({ type: "openTab", url: it.url || it.pageUrl })) }) : null,
          el("button", { title: "Remove from bin", text: "✕", onclick: (e) => (e.stopPropagation(), ask({ type: "bin:remove", ids: [it.id] })) }),
        ),
        el(
          "div",
          { class: "meta" },
          el("div", { class: "t", text: it.title || "Untitled" }),
          el("div", { class: "s", text: `${it.siteName || host(it.pageUrl)} · ${ago(it.createdAt)}` }),
          it.sentTo?.length ? el("div", { class: "sent", text: `✓ ${it.sentTo[it.sentTo.length - 1].label}` }) : null,
        ),
      );
      card.addEventListener("click", () => {
        if (selected.has(it.id)) selected.delete(it.id);
        else selected.add(it.id);
        card.classList.toggle("sel", selected.has(it.id));
        updateActions();
      });
      return card;
    }),
  );
  updateActions();
}

// ----- footer actions for selected bin items -----
let dests = null;
let destsLoading = null;
async function loadDests() {
  dests = await ask({ type: "destinations" });
  const sel = $("#dest");
  const keep = sel.value;
  sel.replaceChildren();
  const groups = new Map();
  for (const d of dests.destinations) {
    if (!groups.has(d.group)) groups.set(d.group, el("optgroup", { label: d.group }));
    groups.get(d.group).append(el("option", { value: d.id, text: d.label }));
  }
  groups.forEach((g) => sel.append(g));
  sel.value = keep && dests.destinations.some((d) => d.id === keep) ? keep : dests.defaultId;
  destChanged();
}
function destChanged() {
  const v = $("#dest").value || "";
  $("#newName").hidden = !v.endsWith(":new");
  $("#asNoteWrap").style.display = v.startsWith("sbm:") ? "flex" : "none";
}
$("#dest").addEventListener("change", destChanged);

function updateActions() {
  const n = selected.size;
  $("#actions").hidden = current !== "bin" || n === 0;
  $("#selCount").textContent = `${n} selected`;
  $("#taskItemsLabel").textContent = n ? `Include ${n} selected bin item${n === 1 ? "" : "s"}` : "Include selected bin items (none selected)";
  $("#taskItems").disabled = !n;
  if (!n) $("#taskItems").checked = false;
  // Fill the destinations once there's something to send (Settings also sets `dests`, without filling them).
  if (n && !$("#dest").options.length && !destsLoading)
    destsLoading = loadDests()
      .catch((e) => ($("#actMsg").textContent = e.message))
      .finally(() => (destsLoading = null));
}
$("#selClear").addEventListener("click", () => {
  selected.clear();
  renderBin();
});
$("#removeSel").addEventListener("click", async () => {
  await ask({ type: "bin:remove", ids: [...selected] });
  selected.clear();
});
$("#sendSel").addEventListener("click", async () => {
  const msg = $("#actMsg");
  const btn = $("#sendSel");
  btn.disabled = true;
  msg.className = "sm";
  msg.textContent = "Sending…";
  try {
    const identity = dests?.identity || undefined;
    const res = await ask({ type: "send", itemIds: [...selected], destination: $("#dest").value, note: $("#sendNote").value, asNote: $("#asNote").checked, newName: $("#newName").value, identity });
    const failed = res.results?.filter((r) => !r.ok) || [];
    msg.className = failed.length ? "sm bad" : "sm ok";
    msg.replaceChildren(document.createTextNode(failed.length ? `${res.message}. ${failed[0].error}` : `✓ ${res.message}  `));
    if (res.openUrl) msg.append(el("button", { class: "link", text: "Open", onclick: () => ask({ type: "openTab", url: res.openUrl }) }));
    if ($("#dest").value.endsWith(":new")) await loadDests();
  } catch (e) {
    msg.className = "sm bad";
    msg.textContent = e.message;
  }
  btn.disabled = false;
});
async function askAgentWith(itemIds, prompt, includePage) {
  await ask({ type: "agent:run", prompt, itemIds, includePage });
  showTab("agents");
}
$("#askSelGo").addEventListener("click", async () => {
  const p = $("#askSel").value.trim();
  if (!p) return $("#askSel").focus();
  try {
    await askAgentWith([...selected], p, false);
    $("#askSel").value = "";
  } catch (e) {
    $("#actMsg").className = "sm bad";
    $("#actMsg").textContent = e.message;
  }
});
$("#askSel").addEventListener("keydown", (e) => e.key === "Enter" && $("#askSelGo").click());

// ---------- agents ----------
let runs = [];
// Status by glyph, not colour: ● working · ◐ waiting on you · ○ idle · ! failed.
const GLYPH = { starting: "●", running: "●", waiting: "◐", error: "!" };
async function refreshHelper() {
  const card = $("#helperCard");
  let h;
  try {
    h = await ask({ type: "helper:status" });
  } catch {
    h = { running: false };
  }
  $("#helperDot").className = `hdot ${h.running ? "on" : "off"}`;
  if (h.running) {
    card.replaceChildren(
      el("div", { class: "row between", style: "margin:0" }, el("b", { text: "Claude on this Mac is ready" }), el("span", { class: "sm", text: h.connected ? "connected" : "reachable" })),
      el("p", { class: "sm", text: `Runs are saved in ${h.health?.runsDir || "~/Eye/runs"}.` }),
    );
  } else {
    card.replaceChildren(
      el("b", { text: "Start the agent helper" }),
      el(
        "ol",
        { class: "helper-steps" },
        el("li", { text: "In Finder, open the “chrome extensions” folder you loaded Eye from." }),
        el("li", {}, "Open ", el("code", { text: "eye-helper" }), " and double-click ", el("code", { text: "start.command" }), ". The first time, macOS may ask — right-click it and choose Open."),
        el("li", { text: "Keep that Terminal window open while you use agents." }),
      ),
      el("div", { class: "row" }, el("span", { class: "grow sm", text: "Nothing leaves your Mac except what Claude Code normally sends." }), el("button", { class: "btn", text: "Check again", onclick: refreshHelper })),
    );
  }
}
async function loadRuns() {
  runs = await ask({ type: "agent:runs" });
  const live = runs.filter((r) => r.status === "running" || r.status === "starting").length;
  $("#runCount").textContent = live ? `· ${live} live` : runs.length ? String(runs.length) : "";
  renderRuns();
}
const openRuns = new Set();
function renderRuns() {
  $("#runList").replaceChildren(
    ...(runs.length
      ? runs.map((r) => {
          const live = r.status === "running" || r.status === "starting";
          const showLog = openRuns.has(r.id) || live;
          const log = el(
            "div",
            { class: "log" },
            r.events.map((e) =>
              e.kind === "text"
                ? el("div", { class: "e", text: e.text })
                : e.kind === "tool"
                  ? el("div", { class: "e tool" }, el("b", { text: `→ ${e.name}` }), document.createTextNode(` ${JSON.stringify(e.input || {}).slice(0, 220)}`))
                  : e.kind === "tool-result"
                    ? el("div", { class: "e tool", text: `${e.ok ? "✓" : "✗"} ${e.summary || ""}` })
                    : el("div", { class: "e tool", text: e.text || "" }),
            ),
          );
          return el(
            "div",
            { class: "run" },
            el("div", { class: "head" }, el("span", { class: `pillst ${r.status}`, text: `${GLYPH[r.status] || "○"} ${r.status}` }), el("span", { class: "p", text: r.prompt })),
            el("div", { class: "sm", text: `${r.name ? `${r.name} · ` : ""}${r.pageTitle || host(r.pageUrl) || "No page"} · ${ago(r.startedAt)}${r.costUsd != null ? ` · $${r.costUsd.toFixed(3)}` : ""}${r.element ? ` · ${r.element.label}` : ""}` }),
            r.items?.some((i) => i.thumb) ? el("div", { class: "thumbs" }, r.items.filter((i) => i.thumb).slice(0, 8).map((i) => el("img", { src: i.thumb, alt: "" }))) : null,
            r.result ? el("div", { class: "result", text: r.result }) : null,
            r.error && r.status !== "done" ? el("div", { class: "result bad", text: r.error }) : null,
            showLog && r.events.length ? log : null,
            el(
              "div",
              { class: "row" },
              live ? el("button", { class: "btn", text: "Stop", onclick: () => ask({ type: "agent:stop", runId: r.id }) }) : null,
              !live && r.events.length ? el("button", { class: "link", text: showLog ? "Hide steps" : `Show ${r.events.length} steps`, onclick: () => (openRuns.has(r.id) ? openRuns.delete(r.id) : openRuns.add(r.id), renderRuns()) }) : null,
              el("span", { class: "grow" }),
              r.workdir ? el("button", { class: "link", text: "Copy run folder", title: r.workdir, onclick: () => navigator.clipboard.writeText(r.workdir) }) : null,
            ),
          );
        })
      : [el("p", { class: "sm", text: "No runs yet · press ` on a page and type, or write a task above" })]),
  );
}
$("#taskRun").addEventListener("click", async () => {
  const prompt = $("#taskPrompt").value.trim();
  if (!prompt) return $("#taskPrompt").focus();
  const msg = $("#taskMsg");
  msg.className = "grow sm";
  msg.textContent = "Starting…";
  try {
    await ask({ type: "agent:run", prompt, itemIds: $("#taskItems").checked ? [...selected] : [], includePage: $("#taskPage").checked });
    $("#taskPrompt").value = "";
    msg.textContent = "";
  } catch (e) {
    msg.className = "grow sm bad";
    msg.textContent = e.message;
    refreshHelper();
  }
});
$("#taskPrompt").addEventListener("keydown", (e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && $("#taskRun").click());
$("#clearRuns").addEventListener("click", () => ask({ type: "agent:clear" }).then(loadRuns));

// ---------- your agents (daimon) ----------
// The hub's agents, their questions and what they said, from the service worker
// (agents.js). The line below only takes @NAME and daimon's own commands: the worker
// routes it (plain text is for Eye's agents, in the bar, and is never handed to the hub).
let hub = null;
async function loadAgents() {
  // (not ask(): this answer carries an `error` of its own — the hub's — and is still an answer)
  const r = await chrome.runtime.sendMessage({ type: "agents:state" }).catch(() => null);
  if (!r || !("linked" in r)) return; // the worker is restarting; its next broadcast brings it back
  hub = r;
  renderAgents();
  settings?.renderLink();
}
function renderAgents() {
  const s = hub;
  $("#hubStatus").textContent = !s.linked ? "not linked" : s.connected ? "● connected" : s.error ? "○ offline" : "○ connecting";
  const note = $("#hubNote");
  note.className = s.error ? "sm bad" : "sm";
  if (!s.linked) note.replaceChildren("Link your agents in ", el("button", { class: "link", text: "Settings", onclick: () => showTab("settings") }), " to see your Claude Code sessions here.");
  else note.textContent = s.error || s.hint || "";
  $("#hubRoster").replaceChildren(
    ...s.agents.map((a) =>
      el(
        "div",
        { class: "agent" },
        el("span", { class: "g", text: HUB_GLYPH[a.status] || "○", "aria-hidden": "true" }),
        el("b", { text: a.name }),
        el("span", { class: "sm", text: [a.status, a.task].filter(Boolean).join(" · ") }),
        el("button", { class: "link", text: "stop", title: `Stop ${a.name}`, onclick: () => hubSend(`/stop ${a.id}`, `/stop ${a.name}`) }),
        el("button", { class: "link", text: "dismiss", title: `Send ${a.name} home`, onclick: () => hubSend(`/dismiss ${a.id}`, `/dismiss ${a.name}`) }),
      ),
    ),
  );
  $("#hubAsks").replaceChildren(
    ...s.approvals.map((ap) =>
      el(
        "div",
        { class: "ask" },
        el("span", { class: "g", text: "◐", "aria-hidden": "true" }),
        el("b", { text: ap.name }),
        el("span", { class: "t", text: ap.title }),
        // A question's options are answers (each one approves with it); a real refusal is always
        // there too, called "deny" when "no" is already one of the answers.
        ...(ap.options.length ? ap.options : ["yes"]).map((o) => el("button", { class: "link", text: o, onclick: () => hubAnswer(ap.id, true, ap.options.length ? o : "") })),
        el("button", { class: "link deny", text: ap.options.some((o) => /^no$/i.test(String(o).trim())) ? "deny" : "no", title: "Refuse", onclick: () => hubAnswer(ap.id, false) }),
      ),
    ),
  );
  const log = $("#hubLog");
  const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
  log.replaceChildren(
    ...(s.lines.length
      ? s.lines.slice(-120).map((l) => el("div", { class: `ln k-${l.kind}` }, el("span", { class: "who", text: l.who }), el("span", { class: "t", text: l.text })))
      : s.linked
        ? [el("p", { class: "sm empty", text: "What your agents say shows here." })]
        : []),
  );
  if (atEnd) log.scrollTop = log.scrollHeight;
}
const hubMsg = (text) => ($("#hubMsg").textContent = text);
/** One line for the hub, as typed (the worker routes it) → its answer, or null. */
async function hubSend(line, shown = line) {
  hubMsg(`${shown} …`);
  try {
    const r = await ask({ type: "agents:command", line });
    hubMsg(r.lines.join("\n"));
    return r;
  } catch (e) {
    hubMsg(e.message);
    return null;
  }
}
async function hubAnswer(approvalId, allow, answer = "") {
  try {
    hubMsg((await ask({ type: "agents:answer", approvalId, allow, answer })).lines.join("\n"));
  } catch (e) {
    hubMsg(e.message);
  }
}
$("#hubInput").addEventListener("keydown", async (e) => {
  if (e.key !== "Enter" || e.isComposing) return;
  const input = e.target;
  const line = input.value.trim();
  if (!line) return hubMsg("");
  const r = await hubSend(line);
  if (r?.sent && input.value.trim() === line) input.value = "";
});
// While the panel is open, keep the worker (and so the hub's live feed) up.
setInterval(() => document.visibilityState === "visible" && chrome.runtime.sendMessage({ type: "agents:ping" }).catch(() => {}), 20000);

// ---------- map ----------
let mapData = null;
let statuses = {};
let spa = false;
let siteOrigin = null;
async function refreshMapSite() {
  const tab = await ask({ type: "activeTab" }).catch(() => null);
  const origin = tab && !tab.restricted ? (() => {
    try {
      return new URL(tab.url).origin;
    } catch {
      return null;
    }
  })() : null;
  $("#mapScan").disabled = !origin;
  if (origin === siteOrigin && mapData) return;
  siteOrigin = origin;
  $("#mapSite").textContent = origin ? host(origin) : "Open a website to map it";
  mapData = origin ? await ask({ type: "map:last", origin }).catch(() => null) : null;
  statuses = {};
  spa = false;
  renderMap();
}
$("#mapScan").addEventListener("click", async () => {
  const b = $("#mapScan");
  b.disabled = true;
  b.textContent = "Scanning…";
  $("#mapNote").textContent = "Reading links, robots.txt, sitemaps and the site's own JavaScript…";
  try {
    mapData = await ask({ type: "map:scan" });
    statuses = {};
    spa = false;
    $("#mapNote").textContent = "";
  } catch (e) {
    $("#mapNote").textContent = e.message;
  }
  b.disabled = false;
  b.textContent = "Scan again";
  renderMap();
});
$("#mapCheck").addEventListener("click", async () => {
  if (!mapData) return;
  const b = $("#mapCheck");
  b.disabled = true;
  b.textContent = "Checking…";
  try {
    const visible = visibleRoutes().filter((r) => !r.dynamic).map((r) => r.path);
    const res = await ask({ type: "map:check", origin: mapData.origin, paths: visible });
    statuses = res.statuses;
    spa = res.spa;
  } catch (e) {
    $("#mapNote").textContent = e.message;
  }
  b.textContent = "Check which open";
  b.disabled = false;
  renderMap();
});
["#mapFilter", "#mapHidden", "#mapApi"].forEach((s) => $(s).addEventListener("input", renderMap));
function visibleRoutes() {
  if (!mapData) return [];
  const q = $("#mapFilter").value.trim().toLowerCase();
  return mapData.routes.filter((r) => (!q || r.path.toLowerCase().includes(q)) && (!$("#mapHidden").checked || r.hidden) && ($("#mapApi").checked || !r.api));
}
function renderMap() {
  const stats = $("#mapStats");
  const list = $("#mapList");
  $("#mapCheck").disabled = !mapData;
  if (!mapData) {
    stats.replaceChildren();
    list.replaceChildren(el("p", { class: "sm", text: siteOrigin ? "Scan to see every page this site exposes — linked ones, ones in its sitemap and robots.txt, and ones that only exist in its code." : "" }));
    return;
  }
  const s = mapData.stats;
  stats.replaceChildren(
    el("span", {}, el("b", { text: String(s.total) }), " pages"),
    el("span", {}, el("b", { text: String(s.linked) }), " linked"),
    el("span", {}, el("b", { text: String(s.sitemap) }), " in sitemap"),
    el("span", {}, el("b", { text: String(s.hidden) }), " hidden"),
    el("span", {}, el("b", { text: String(s.api) }), " API"),
    el("span", { text: `${mapData.scripts} scripts read · ${new Date(mapData.scannedAt).toLocaleTimeString()}` }),
  );
  if (spa) $("#mapNote").textContent = "This site answers every address with its app (a single-page app), so “200” only means the address loads the app — open a page to see what it really shows.";
  const groups = new Map();
  for (const r of visibleRoutes()) {
    const g = r.path === "/" ? "/" : "/" + r.path.split("/")[1];
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(r);
  }
  list.replaceChildren(
    ...[...groups.entries()].map(([g, rs]) =>
      el(
        "div",
        { class: "group" },
        el("div", { class: "gh" }, el("span", { text: g }), el("span", { text: String(rs.length) })),
        rs.map((r) => {
          const st = statuses[r.path];
          const stCls = typeof st === "number" ? `s${String(st)[0]}` : st || "";
          return el(
            "div",
            {
              class: `route${r.hidden ? " hidden" : ""}`,
              title: r.dynamic ? "Has a placeholder — click to copy" : "Open in a new tab",
              onclick: () => (r.dynamic ? navigator.clipboard.writeText(mapData.origin + r.path) : ask({ type: "openTab", url: mapData.origin + r.path })),
            },
            el("span", { class: "path", text: r.path }),
            r.api ? el("span", { class: "b api", text: "api" }) : null,
            r.sources.map((src) => el("span", { class: `b ${src}`, text: src })),
            st != null ? el("span", { class: `st ${stCls}`, text: String(st) }) : null,
          );
        }),
      ),
    ),
  );
}
chrome.tabs.onActivated.addListener(() => current === "map" && refreshMapSite());
chrome.tabs.onUpdated.addListener((_id, info) => info.url && current === "map" && refreshMapSite());

// ---------- settings: settings.js ----------
settings = initSettings({ $, $$, el, ask, flash, showTab, current: () => current, hub: () => hub, loadAgents, setDests: (x) => (dests = x) });
settings.startMicTab();

// ---------- live updates ----------
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "bin:changed") loadBin();
  if (msg?.type === "run:changed") {
    clearTimeout(loadRuns.timer);
    loadRuns.timer = setTimeout(loadRuns, 150);
  }
  if (msg?.type === "helper:changed") {
    $("#helperDot").className = `hdot ${msg.connected ? "on" : "off"}`;
    if (msg.connected && current === "settings" && settings?.authFailed()) settings.loadAuth(); // (the helper just came up)
  }
  // A scan /map started is done: the map view shows it, if it's showing that site.
  if (msg?.type === "map:changed" && current === "map" && msg.origin === siteOrigin) {
    mapData = null;
    refreshMapSite();
  }
  if (msg?.type === "agents:changed" || msg?.type === "chat:line") {
    clearTimeout(loadAgents.timer);
    loadAgents.timer = setTimeout(loadAgents, 80);
  }
});

loadBin();
loadRuns();
refreshHelper();
loadAgents();
takePanelTab();
