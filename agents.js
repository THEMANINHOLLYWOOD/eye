// Eye — your daimon agents, held in the service worker.
//
// Eye is a world for the daimon hub, the way Icarus is: it connects with the
// owner key, the vendored SDK keeps a live picture of every agent and approval,
// and what they say becomes chat lines for the bar and the panel. The worker
// may be stopped at any time, so the lines (and what of the hub's feed they
// already cover) live in chrome.storage.session, and the hub's `hello` fills in
// whatever happened meanwhile. The owner key lives only in
// chrome.storage.local["eye.daimon"]; nothing here hands it out.
import "./config.js";
import { connect, keyFrom, newKey } from "./lib/daimon/daimon.js";
import { typed } from "./lib/daimon/commands.js";
import { HUB_SLASH, route } from "./lib/route.js";
import { NOT_HUB } from "./lib/agents-ui.js";

const LINK = "eye.daimon"; // local: {key, hub, how, at}
const LINES = "eye.lines"; // session: the last 200 ChatLines
const SEEN = "eye.hub"; // session: {seq, status:{agentId:status}, asked:{approvalId:1}, offline}
const BARS = "eye.bars"; // session: {tabId: when that tab last said its bar is showing}
export const ALARM = "eye-agents";
export const DEFAULT_HUB = globalThis.EYE_CONFIG?.daimonHub || "https://daimon-hub.fly.dev";
const MAX_LINES = 200;
const KEY_RULE = /^[A-Za-z0-9._~+/=-]{24,200}$/; // the hub's own rule for an owner key
const HUB_RULE = /^(https:\/\/[^\s/?#]+|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?)(\/[^\s?#]*)?$/i;
const LINK_WAIT = 8000; // how long linking waits for the hub's first answer
const FIRST_WAIT = 3000; // how long a fresh connection may hold up a caller
const RETRY_DEAD = 25000; // a connection the hub refused is tried again this much later (the alarm ticks every 30 s)
// The hub writes a heartbeat every 15 s. A stream that says nothing for longer than this is
// dead (a sleep or a network change can leave it "connected" with nothing behind it).
const STALE_MS = 45000;
const ICARUS_CODE = /^[A-HJ-NP-Z2-9]{12}$/; // Icarus's own rule: 12 of its alphabet (no I, O, 0, 1)
const BAR_FRESH = 60000; // a bar that hasn't pinged in this long is gone
const FATAL = [400, 401, 403, 404]; // what the SDK gives up on
const HUB_WORDS = new Set([...HUB_SLASH, "all"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deps = { askHelper: null, broadcast: (m) => chrome.runtime.sendMessage(m).catch(() => {}) };
/** Wires in what lives in background.js: `askHelper(msg, replyType)` and `broadcast(msg)`. */
export function initAgents(d) {
  Object.assign(deps, d);
}

let world = null; // the SDK connection Eye is using, or null
let mem = null; // {lines, seen}, loaded from session once per worker life
let loading = null;
const getLink = async () => (await chrome.storage.local.get(LINK))[LINK] || null;
const freshSeen = () => ({ seq: 0, status: {}, asked: {}, offline: false });

function load() {
  return (loading ||= chrome.storage.session.get([LINES, SEEN]).then((got) => {
    mem = { lines: Array.isArray(got[LINES]) ? got[LINES] : [], seen: { ...freshSeen(), ...(got[SEEN] || {}) } };
  }));
}
let saving = false;
function save() {
  if (saving) return;
  saving = true;
  queueMicrotask(() => {
    saving = false;
    chrome.storage.session.set({ [LINES]: mem.lines, [SEEN]: mem.seen }).catch(() => {});
  });
}

// ---------- lines ----------
function pushLine({ id, at, who = "", text = "", kind, approvalId }) {
  id = id || `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  if (mem.lines.some((l) => l.id === id)) return null;
  const line = { id, at: at || Date.now(), who: String(who || ""), text: String(text ?? ""), kind };
  if (approvalId) line.approvalId = approvalId;
  mem.lines.push(line);
  if (mem.lines.length > MAX_LINES) mem.lines.splice(0, mem.lines.length - MAX_LINES);
  save();
  deps.broadcast({ type: "chat:line", line });
  return line;
}
/** A line from Eye itself (an Eye agent's text, a system note) into the same chat. */
export async function addLine(line) {
  await load();
  return pushLine(line);
}
const system = (text) => pushLine({ text, kind: "system" });
const hubId = (ev) => `h${ev.seq}.${ev.t}`; // (seq alone repeats if the hub starts over)

// ---------- what the hub tells us ----------
function friendly(msg) {
  const m = String(msg || "");
  if (!m) return "";
  if (/not known here/i.test(m)) return "the hub doesn't know this key · link your agents again in Settings";
  if (/failed to fetch|network ?error|load failed|went quiet|the hub said 5\d\d/i.test(m)) return "agents are offline · Eye keeps trying";
  return m;
}

// What is really waiting on the owner (a blessed ask is raised and granted at once).
const waiting = (w) => (w ? w.pending().filter((ap) => !ap.auto) : []);
function onApproval(ap) {
  if (ap.auto) return; // blessed: granted before anyone could answer, so nothing to ask
  const seen = mem.seen;
  if (ap.status === "pending") {
    if (!seen.asked[ap.id]) {
      seen.asked[ap.id] = 1;
      pushLine({ id: `a${ap.id}`, at: ap.at, who: ap.name, text: ap.title, kind: "ask", approvalId: ap.id });
      notifyAsk(ap);
    }
  } else {
    delete seen.asked[ap.id];
    chrome.notifications?.clear(`eye-ask-${ap.id}`).catch(() => {});
  }
  save();
}
function onAgent(a) {
  const prev = mem.seen.status[a.id];
  if (a.status === "done" && prev && prev !== "done") pushLine({ who: a.name, text: a.task ? `done · ${a.task}` : "done", kind: "done" });
  mem.seen.status[a.id] = a.status;
  save();
}
const seenSeq = (seq) => {
  mem.seen.seq = Math.max(mem.seen.seq, seq || 0);
  save();
};
function onDown(w) {
  if (!w.eye.fatal && !mem.seen.offline) {
    mem.seen.offline = true;
    save();
    system("agents are offline");
  }
  changed();
}
// A hello (first connect, or after any gap): what was said and asked while Eye wasn't listening.
function resync(w) {
  const s = w.state;
  const seen = mem.seen;
  if ((s.seq || 0) < seen.seq) seen.seq = 0; // the hub started over
  for (const ev of s.feed) if (ev.type === "say" && (ev.seq || 0) > seen.seq) pushLine({ id: hubId(ev), at: ev.t, who: ev.name, text: ev.text, kind: "say" });
  const pending = waiting(w);
  for (const ap of pending) onApproval(ap);
  for (const id of Object.keys(seen.asked))
    if (!pending.some((ap) => ap.id === id)) {
      delete seen.asked[id];
      chrome.notifications?.clear(`eye-ask-${id}`).catch(() => {}); // answered while Eye wasn't listening
    }
  for (const a of s.agents.values()) onAgent(a);
  for (const id of Object.keys(seen.status)) if (!s.agents.has(id)) delete seen.status[id];
  seen.seq = Math.max(seen.seq, s.seq || 0);
  if (seen.offline) {
    seen.offline = false;
    system("agents are back");
  }
  save();
  changed();
}

function wire(w) {
  const mine = (fn) => (ev) => w === world && fn(ev);
  w.on("hello", mine(() => resync(w)));
  w.on("say", mine((ev) => (seenSeq(ev.seq), pushLine({ id: hubId(ev), at: ev.t, who: ev.name, text: ev.text, kind: "say" }))));
  w.on("approval", mine((ev) => (seenSeq(ev.seq), onApproval(ev.approval), changed())));
  w.on("agent", mine((ev) => (onAgent(ev.agent), changed())));
  w.on("gone", mine((ev) => (delete mem.seen.status[ev.agentId], save(), changed())));
  w.on("disconnect", mine(() => onDown(w)));
}

// A connection to `hub` as the owner of `key`. The SDK claims the owner itself; the
// wrapped fetch notes when the hub refuses the key (the SDK then stops for good, and
// says nothing more after a reconnect that fails that way).
function open(key, hub) {
  const box = { key, hub, fatal: "", deadAt: 0, lastByte: Date.now() };
  const isClaim = (u) => String(u).endsWith("/v1/owner/claim");
  const isStream = (u) => String(u).endsWith("/v1/stream");
  const f = async (url, opts) => {
    const res = await fetch(url, opts);
    if (isStream(url) && res.ok && res.body) {
      // The SDK skips the hub's ": hb" heartbeats; count every byte here so a dead stream shows.
      box.lastByte = Date.now();
      const tap = new TransformStream({ transform: (chunk, out) => ((box.lastByte = Date.now()), out.enqueue(chunk)) });
      return new Response(res.body.pipeThrough(tap), { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    if (isClaim(url) && FATAL.includes(res.status)) {
      const j = await res.clone().json().catch(() => ({}));
      box.fatal = j.error || `the hub said ${res.status}`;
      box.deadAt = Date.now();
      setTimeout(() => w === world && changed(), 0);
    } else if (isClaim(url) && res.ok) box.fatal = "";
    return res;
  };
  // (no name: the claim's name renames the owner, and Icarus names it after its hero)
  const w = connect({ hub, key, name: "", fetch: f });
  w.eye = box;
  wire(w);
  return w;
}
function adopt(w) {
  if (world && world !== w) world.close();
  world = w;
  if (w.state.connected) resync(w);
  else if (w.state.error) onDown(w);
  changed();
}
function drop() {
  world?.close();
  world = null;
  changed();
}
function forget() {
  mem.lines = mem.lines.filter((l) => !["say", "ask", "done"].includes(l.kind));
  mem.seen = freshSeen();
  save();
}

// ---------- badge, notifications, bars ----------
let lastBadge = null;
let badgeHeld = false; // a recording's time is in the badge (background.js): the count waits
/**
 * While Eye records, the badge shows the recording's time instead of what's waiting. Let go, it
 * shows the count again (background.js first puts back what it showed before the recording, for
 * when there's no hello yet to count from).
 */
export function holdBadge(on) {
  badgeHeld = !!on;
  if (badgeHeld) return;
  lastBadge = null;
  badge();
}
function badge() {
  if (badgeHeld) return;
  if (world && !world.state.owner) return; // no hello yet (e.g. just after a restart): keep what it shows
  const n = waiting(world).length;
  const text = n ? String(n) : "";
  if (text === lastBadge) return;
  lastBadge = text;
  chrome.action.setBadgeBackgroundColor({ color: "#111" }).catch(() => {});
  chrome.action.setBadgeTextColor?.({ color: "#fff" }).catch(() => {});
  chrome.action.setBadgeText({ text }).catch(() => {});
}
let changedTimer = 0;
function changed() {
  badge();
  clearTimeout(changedTimer);
  changedTimer = setTimeout(() => deps.broadcast({ type: "agents:changed" }), 60);
}

const bars = async () => (await chrome.storage.session.get(BARS))[BARS] || {};
async function barShowing() {
  const now = Date.now();
  return Object.values(await bars()).some((t) => now - t < BAR_FRESH);
}
/** A tab says its bar is showing (or not). */
export async function barVisible(tabId, visible) {
  if (tabId == null) return;
  const b = await bars();
  if (visible) b[tabId] = Date.now();
  else delete b[tabId];
  await chrome.storage.session.set({ [BARS]: b });
}
/** The 20 s keep-alive from a tab: its bar is still there. */
export async function barPing(tabId) {
  const b = await bars();
  if (tabId == null || !(tabId in b)) return;
  b[tabId] = Date.now();
  await chrome.storage.session.set({ [BARS]: b });
}
export const tabGone = (tabId) => barVisible(tabId, false);

// A quiet system notification for a new question, only when no bar is there to show it.
async function notifyAsk(ap) {
  if (await barShowing()) return;
  if (!world?.state.approvals.has(ap.id) || !mem.seen.asked[ap.id]) return; // answered meanwhile
  chrome.notifications
    ?.create(`eye-ask-${ap.id}`, { type: "basic", iconUrl: "icons/icon128.png", title: `${ap.name || "An agent"} asks`, message: String(ap.title || "").slice(0, 300), priority: 0, silent: true })
    .catch(() => {});
}

// ---------- the interface ----------
let ensuring = null;
let gen = 0; // bumped by unlink: a connection opened from an older read of the link is not kept
/**
 * Connects when linked and not connected (also after the worker restarted), tries a refused
 * key again now and then, and replaces a stream that has gone silent. Waits a little for a
 * fresh connection's hello.
 */
export function ensureAgents() {
  return (ensuring ||= (async () => {
    await load();
    const g = gen;
    const l = await getLink();
    if (g !== gen) return;
    if (!l) {
      if (world) drop();
      return;
    }
    if (world && world.eye.key === l.key && world.eye.hub === l.hub) {
      const e = world.eye;
      if (e.fatal ? Date.now() - e.deadAt < RETRY_DEAD : !(world.state.connected && Date.now() - e.lastByte > STALE_MS)) return;
    }
    keepAlarm();
    const w = open(l.key, l.hub);
    adopt(w);
    await Promise.race([w.ready.catch(() => {}), sleep(FIRST_WAIT)]);
  })().finally(() => (ensuring = null)));
}
let alarmChecked = false;
function keepAlarm() {
  if (alarmChecked) return;
  alarmChecked = true;
  chrome.alarms.get(ALARM).then((a) => a || chrome.alarms.create(ALARM, { periodInMinutes: 0.5 })).catch(() => {});
}

/**
 * Asks the helper whether Claude Code already has a daimon MCP server (`claude mcp get daimon`, nothing
 * else) → {existing} or {error, claudeMissing?}.
 */
async function claudeHasDaimon() {
  if (!deps.askHelper) return { error: "Eye's helper isn't running" };
  try {
    const r = await deps.askHelper({ type: "daimon-setup", check: true }, "daimon-setup");
    if (r?.ok) return { existing: !!r.existing };
    return { error: r?.error || "the helper couldn't check Claude Code", claudeMissing: !!r?.claudeMissing };
  } catch (e) {
    return { error: e?.message || String(e) };
  }
}

/**
 * Links Eye to an owner on the hub: with an Icarus save code (the key Icarus derives
 * from it), a pasted owner key, or a fresh owner whose token the helper gives to Claude Code.
 * For "fresh", the helper checks Claude Code before anything is made (an owner on the hub, a
 * token): if it already reports to a hub the answer is {existing:true} until you agree (force),
 * and a helper that's off or a Claude Code that's missing is said at once. With `check`, only
 * that check is made → {ok:true, existing}. A forced setup whose add failed answers {unset:true}
 * when Claude Code is left with no daimon server.
 */
export async function linkAgents({ how, code, key, hub, force = false, check = false } = {}) {
  await load();
  hub = String(hub || DEFAULT_HUB).trim().replace(/\/+$/, "");
  if (!HUB_RULE.test(hub)) return { ok: false, error: "the hub has to be an https:// address" };
  let k;
  if (how === "icarus") {
    const c = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); // Icarus shows its codes as ABCD-EFGH-JKLM
    // (the hub makes an owner for any well-formed key, so a typo would link to an empty one)
    if (!ICARUS_CODE.test(c)) return { ok: false, error: "an Icarus save code is 12 letters and digits, like ABCD-EFGH-JKLM (no I, O, 0 or 1)" };
    k = await keyFrom(c, "icarus");
  } else if (how === "key") {
    k = String(key || "").trim();
    if (!KEY_RULE.test(k)) return { ok: false, error: "an owner key is 24 or more letters, digits or -._~+/=" };
  } else if (how === "fresh") {
    const c = await claudeHasDaimon();
    if (c.error) return { ok: false, error: c.error, ...(c.claudeMissing ? { claudeMissing: true } : {}) };
    if (check) return { ok: true, existing: c.existing };
    if (c.existing && !force) return { ok: false, existing: true, error: "Claude Code already reports to a daimon hub · replace it?" };
    k = newKey();
  } else return { ok: false, error: "link with an Icarus save code, an owner key, or start fresh" };

  const w = open(k, hub);
  const got = await Promise.race([w.ready.then(() => "ok", () => "refused"), sleep(LINK_WAIT).then(() => "slow")]);
  if (got === "refused") {
    const error = friendly(w.eye.fatal || w.state.error);
    w.close();
    return { ok: false, error };
  }
  if (how === "fresh") {
    const fail = (r) => (w.close(), r);
    if (got !== "ok") return fail({ ok: false, error: "the hub didn't answer · try again" });
    try {
      const { token } = await w.mint("Eye");
      if (!deps.askHelper) return fail({ ok: false, error: "Eye's helper isn't running" });
      const r = await deps.askHelper({ type: "daimon-setup", hub, token, force: !!force }, "daimon-setup");
      if (!r?.ok) {
        // A forced setup removes Claude Code's daimon server before adding Eye's: if the add failed, it has none now.
        const unset = !!force && !r?.existing && (await claudeHasDaimon()).existing === false;
        return fail({ ok: false, existing: !!r?.existing, ...(unset ? { unset: true } : {}), error: r?.existing ? "Claude Code already reports to a daimon hub · replace it?" : r?.error || "the helper couldn't add daimon to Claude Code" });
      }
    } catch (e) {
      return fail({ ok: false, error: e?.message || String(e) });
    }
  }
  const prev = await getLink();
  if (!prev || prev.key !== k || prev.hub !== hub) forget(); // another owner: the old one's lines go
  await chrome.storage.local.set({ [LINK]: { key: k, hub, how, at: Date.now() } });
  adopt(w);
  alarmChecked = true;
  await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
  return got === "ok" ? { ok: true } : { ok: true, offline: true };
}

export async function unlinkAgents() {
  await load();
  gen++;
  await chrome.storage.local.remove(LINK); // first, so nothing reconnects from the old link meanwhile
  world?.close();
  world = null;
  forget();
  await chrome.alarms.clear(ALARM);
  changed();
  return { ok: true };
}

export async function agentsState() {
  await load();
  const l = await getLink();
  const w = l ? world : null;
  const s = w?.state;
  return {
    linked: !!l,
    how: l?.how || null,
    hub: l?.hub || null,
    connected: !!s?.connected,
    error: w && !s.connected ? friendly(w.eye.fatal || s.error) : "",
    agents: s ? [...s.agents.values()].map(({ id, name, status, task }) => ({ id, name, status, task: task || "" })) : [],
    approvals: waiting(w).map(({ id, name, title, options }) => ({ id, name, title, options: options || [] })),
    hint: s?.connected && !s.agents.size ? EMPTY_HINT[l.how] || EMPTY_HINT.key : "",
    lines: mem.lines.slice(),
  };
}
const EMPTY_HINT = {
  icarus: "no agents here yet · is this the right save code?",
  key: "no agents here yet · is this the right key?",
  fresh: "no agents here yet · a Claude Code session shows up when it checks in",
};

/**
 * Runs one hub line through daimon's `typed()`: `@NAME words`, `all words`, or a daimon
 * command word (`yes`, `no why`, `who`, `send task`, …; a leading `/` is fine). Anything
 * else is refused here too, so plain text can never reach `typed()`.
 */
export async function hubCommand(line) {
  const text = String(line ?? "").trim().replace(/^\//, "");
  if (!text) return { lines: [] };
  const first = text.split(/\s+/)[0].toLowerCase();
  if (!(first.length > 1 && first.startsWith("@")) && !HUB_WORDS.has(first)) return { lines: [NOT_HUB] };
  await ensureAgents();
  if (!world) return { lines: ["link your agents first · Settings"] };
  const out = await typed(world, text);
  return { lines: (out?.length ? out : ["not understood"]).map(friendly) };
}

/**
 * A line typed for the hub (the panel's Agents line): routed here, in the worker, with the
 * same route() the bar uses, so only `@NAME …`, `@all …` and daimon's slash forms reach
 * `typed()`. Plain text, Eye's own agents and anything else are answered, never sent.
 * → {lines, sent}
 */
export async function agentsCommand(line, eyeNames = []) {
  const r = route(line, { eyeNames });
  if (r.to === "hub") return { ...(await hubCommand(r.typed)), sent: true };
  if (r.to === "empty") return { lines: String(line ?? "").trim() ? ["@NAME and then what to tell it"] : [], sent: false };
  if (r.to === "eye") return { lines: [`${r.name} is one of Eye's agents · talk to it from the bar`], sent: false };
  if (r.to === "eye-gone") return { lines: [`${r.name} isn't here any more`], sent: false };
  return { lines: [NOT_HUB], sent: false };
}

/** The hub agent a typed name points at ("castor", "@CAS"), as daimon spells it, or null. */
export function hubAgentName(ref) {
  return world?.agentBy?.(ref)?.name || null;
}

/** Answers one particular approval (the yes · no on its line). */
export async function answerAgents({ approvalId, allow, answer = "" } = {}) {
  if (!approvalId) return { lines: ["which question? (/yes answers the oldest)"] };
  await ensureAgents();
  if (!world) return { lines: ["link your agents first · Settings"] };
  try {
    const r = await (allow ? world.approve(approvalId, answer) : world.deny(approvalId, answer));
    return { lines: [`${allow ? "approved" : "denied"} · ${r.approval.name}: ${r.approval.title}`] };
  } catch (e) {
    return { lines: [friendly(e?.message || String(e))] };
  }
}
