// Eye — service worker.
//
// - Bin: everything you grab lands in an IndexedDB "bin" (files kept as Blobs,
//   so a picture survives the page that showed it).
// - Send: to a Storyboardmore board or BRN admin, through the same save code
//   the clippers use (lib/adapters), signed in to each app separately.
// - Agent: talks to eye-helper on this Mac over a local WebSocket. The helper
//   runs Claude Code; when the agent wants to read or change the page, save
//   something or take a screenshot, the helper relays a tool call here.
// - Site map: collects every path a site exposes (links, robots.txt,
//   sitemaps, and route strings inside its own JavaScript).
import "./config.js";
import { createAuth } from "./lib/oauth.js";
import { clipBytes, hostOf, extFromMime } from "./lib/bg-core.js";
import { createSbmAdapter } from "./lib/adapters/sbm.js";
import { createBrnAdapter } from "./lib/adapters/brn.js";
import { initAgents, ensureAgents, linkAgents, unlinkAgents, agentsState, agentsCommand, hubCommand, hubAgentName, answerAgents, addLine, barVisible, barPing, tabGone, holdBadge, ALARM as AGENTS_ALARM } from "./agents.js";
import { SEND_MAX, RUN_ITEM_MAX, sendBudget, mediaNote } from "./lib/handoff.js";
import { initLine, SLASH, sendLine, afterLine, dropTarget, runChips, barText, tabOf, withClips, toBar, chipItem, chipName, MEDIA_CHIPS, clipText } from "./line.js";
import { sleep, idbReq } from "./lib/util.js";
import { initRec, stopRecording, recordThisTab, recEvent, recRead, recToolbar, recBoot, recStep, recordSlash, OFFSCREEN } from "./recording.js";

const C = globalThis.EYE_CONFIG;
const RESTRICTED = /^(chrome|edge|about|chrome-extension|devtools|view-source):|^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/;

// ---------- accounts ----------
const auths = {
  sbm: createAuth({ supabaseUrl: C.sbm.supabaseUrl, anonKey: C.sbm.anonKey, clientName: "Eye (Chrome)", storeKey: "eye.auth.sbm" }),
  brn: createAuth({ supabaseUrl: C.brn.supabaseUrl, anonKey: C.brn.anonKey, clientName: "Eye (Chrome)", storeKey: "eye.auth.brn" }),
};

// ---------- settings ----------
const SETTINGS = "eye.settings";
// engine: which agent CLI Eye's agents run ("claude" | "codex"); codexWebSearch: Codex only.
// chatFadeMs: how long a chat line stays above the bar; keepBarOpen: the bar never folds by itself.
// clickRipples: while Eye records, a click on the page shows (for demos).
const DEFAULTS = { allowCommands: false, model: "", identity: null, lastDestination: null, theme: "auto", engine: "claude", codexWebSearch: false, chatFadeMs: 8000, keepBarOpen: false, clickRipples: false };
const ENGINES = ["claude", "codex"];
async function getSettings() {
  return { ...DEFAULTS, ...((await chrome.storage.local.get(SETTINGS))[SETTINGS] ?? {}) };
}
async function setSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  if (!ENGINES.includes(next.engine)) next.engine = DEFAULTS.engine;
  next.codexWebSearch = next.codexWebSearch === true;
  next.keepBarOpen = next.keepBarOpen === true;
  next.clickRipples = next.clickRipples === true;
  next.chatFadeMs = Math.min(Math.max(Math.round(Number(next.chatFadeMs)) || DEFAULTS.chatFadeMs, 200), 120000);
  await chrome.storage.local.set({ [SETTINGS]: next });
  pushSettings(next);
  return next;
}
// Content scripts can't read chrome.storage (see the access level below), so they hear
// about settings from here: asked for on load ("page:settings"), pushed when they change.
// Only what content.js uses goes to a page: it shares its process with the site, so the
// rest (your identity, whether agents may run commands, …) stays with Eye's own pages.
const PAGE_KEYS = ["clickRipples"];
const pageSettings = (settings) => Object.fromEntries(PAGE_KEYS.map((k) => [k, settings[k]]));
async function pushSettings(settings) {
  const shown = pageSettings(settings);
  for (const t of await chrome.tabs.query({}).catch(() => []))
    if (t.id != null && /^https?:/.test(t.url || "")) chrome.tabs.sendMessage(t.id, { type: "settings:changed", settings: shown }, { frameId: 0 }).catch(() => {});
}

const adapters = {
  sbm: createSbmAdapter({ config: C.sbm, auth: auths.sbm, via: "eye" }),
  brn: createBrnAdapter({
    config: C.brn,
    auth: auths.brn,
    source: "Eye extension",
    toolName: "Eye",
    getIdentity: async () => (await getSettings()).identity,
    saveIdentity: (identity) => setSettings({ identity }),
  }),
};

// ---------- small helpers ----------
const broadcast = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

async function blobToDataUrl(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  return `data:${blob.type || "application/octet-stream"};base64,${toBase64(buf)}`;
}
function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromBase64(b64, mime) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return new Blob([out], { type: mime || "application/octet-stream" });
}

async function thumbOf(blob) {
  try {
    if (!blob?.type?.startsWith("image/") || /svg/.test(blob.type)) return null;
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 420 / Math.max(bmp.width, bmp.height));
    const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * scale)), Math.max(1, Math.round(bmp.height * scale)));
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const d = { w: bmp.width, h: bmp.height };
    bmp.close?.();
    return { thumb: await blobToDataUrl(await c.convertToBlob({ type: "image/jpeg", quality: 0.8 })), ...d };
  } catch {
    return null;
  }
}

async function fetchBlob(url, maxBytes = 25 * 1024 * 1024) {
  if (!/^https?:/i.test(url || "")) return null;
  try {
    const r = await fetch(url, { credentials: "include", redirect: "follow" });
    if (!r.ok) return null;
    const len = Number(r.headers.get("content-length") || 0);
    if (len && len > maxBytes) return null;
    const b = await r.blob();
    if (b.size > maxBytes || /^text\/html/.test(b.type)) return null;
    return b;
  } catch {
    return null;
  }
}

// ---------- bin (IndexedDB) ----------
let dbp = null;
function db() {
  return (dbp ||= new Promise((resolve, reject) => {
    const r = indexedDB.open("eye", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("bin", { keyPath: "id" });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
}
async function store(mode) {
  return (await db()).transaction("bin", mode).objectStore("bin");
}
const binGet = async (id) => idbReq((await store("readonly")).get(id));
const binPut = async (item) => idbReq((await store("readwrite")).put(item));
const binDelete = async (id) => idbReq((await store("readwrite")).delete(id));
async function binAll() {
  const all = await idbReq((await store("readonly")).getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}
/** What the panel and pages see: no Blobs (they can't cross messages). */
function publicItem(it) {
  const { blob, ...rest } = it;
  return { ...rest, hasFile: !!blob, size: blob?.size ?? null, mime: it.mime || blob?.type || null };
}

const FILE_KINDS = new Set(["image", "frame", "screenshot", "video", "file"]);

/**
 * Puts a clip in the bin. `blob` and `thumb` ({thumb, w, h}) are for Eye's own callers that
 * already hold the file (a screenshot): its bytes aren't read again, nor decoded for a thumbnail.
 */
async function binAdd(clip, { blob: givenBlob = null, thumb: givenThumb = null } = {}) {
  const item = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    kind: clip.kind,
    title: (clip.title || clip.pageTitle || clip.text?.slice(0, 80) || hostOf(clip.pageUrl) || "Untitled").slice(0, 300),
    src: clip.src || null,
    url: clip.url || null,
    poster: clip.poster || null,
    text: clip.text || null,
    note: clip.note || null,
    pageUrl: clip.pageUrl || null,
    pageTitle: clip.pageTitle || null,
    siteName: clip.siteName || hostOf(clip.pageUrl) || null,
    fragmentUrl: clip.fragmentUrl || null,
    description: clip.description || null,
    selector: clip.selector || null,
    time: clip.time ?? null,
    width: clip.width || null,
    height: clip.height || null,
    fileName: clip.fileName || null,
    mime: null,
    sentTo: [],
  };
  let blob = givenBlob instanceof Blob ? givenBlob : null;
  if (!blob && clip.dataUrl) blob = await (await fetch(clip.dataUrl)).blob();
  else if (!blob && clip.fileBase64) blob = fromBase64(clip.fileBase64, clip.mime);
  else if (!blob && clip.kind === "image" && clip.src) blob = await fetchBlob(clip.src);
  if (blob) {
    item.blob = blob;
    item.mime = blob.type || null;
  }
  const t = givenThumb || (await thumbOf(blob || (clip.kind === "video" && clip.poster ? await fetchBlob(clip.poster, 8 * 1024 * 1024) : null)));
  if (t) {
    item.thumb = t.thumb;
    if (blob) {
      item.width = item.width || t.w;
      item.height = item.height || t.h;
    }
  }
  await binPut(item);
  broadcast({ type: "bin:changed" });
  return publicItem(item);
}

function itemToClip(it) {
  if (it.kind === "code") {
    return { kind: "text", quote: false, text: ["```html", it.text || "", "```"].join("\n"), title: it.title, pageUrl: it.pageUrl, pageTitle: it.pageTitle, siteName: it.siteName };
  }
  return {
    kind: it.kind,
    src: it.src,
    url: it.url,
    poster: it.poster,
    text: it.text,
    title: it.title,
    pageUrl: it.pageUrl,
    pageTitle: it.pageTitle,
    siteName: it.siteName,
    fragmentUrl: it.fragmentUrl,
    description: it.description,
    width: it.width,
    height: it.height,
    time: it.time,
    fileName: it.fileName,
  };
}

function fileNameFor(it, mime) {
  if (it.fileName) return it.fileName;
  const base = (it.title || it.kind || "eye").replace(/[^\w\- ]+/g, "").trim().slice(0, 60) || "eye";
  return `${base}.${extFromMime(mime) || "bin"}`;
}

// ---------- destinations + send ----------
async function destinations() {
  const [s, b, settings] = await Promise.all([
    adapters.sbm.destinations().catch((e) => ({ signedIn: false, error: e.message, destinations: [] })),
    adapters.brn.destinations().catch((e) => ({ signedIn: false, error: e.message, destinations: [{ id: "inbox", label: "Admin inbox (Intake)" }] })),
    getSettings(),
  ]);
  const list = [];
  for (const d of s.destinations || []) list.push({ id: `sbm:${d.id}`, label: d.label, group: `Storyboardmore${d.group ? " · " + d.group : ""}` });
  if (s.signedIn) list.push({ id: "sbm:new", label: "+ New storyboard…", group: "Storyboardmore" });
  for (const d of b.destinations || []) list.push({ id: `brn:${d.id}`, label: d.label, group: `BRN${d.group ? " · " + d.group : ""}` });
  if (b.canCreate) list.push({ id: "brn:new", label: "+ New Files collection…", group: "BRN" });
  const ids = new Set(list.map((d) => d.id));
  const defaultId = settings.lastDestination && ids.has(settings.lastDestination) && !settings.lastDestination.endsWith(":new")
    ? settings.lastDestination
    : s.defaultId ? `sbm:${s.defaultId}` : `brn:${b.defaultId || "inbox"}`;
  return {
    destinations: list,
    defaultId,
    accounts: {
      sbm: { signedIn: !!s.signedIn, email: s.user?.email || null, error: s.error || null },
      brn: { signedIn: !!b.signedIn, email: b.user?.email || null, admin: !!b.admin, error: b.error || null },
    },
    brnNeedsIdentity: !!b.needsIdentity,
    identity: settings.identity,
  };
}

async function sendOne({ clip, itemId, destination, note, asNote, identity, newName }) {
  if (!destination) throw new Error("Pick where it goes.");
  const [app, ...rest] = destination.split(":");
  let destId = rest.join(":");
  const adapter = adapters[app];
  if (!adapter) throw new Error("Unknown destination.");
  let made = null;
  if (destId === "new") {
    if (!newName?.trim()) throw new Error(app === "sbm" ? "Name the new storyboard." : "Name the new collection.");
    destId = (await adapter.createDestination(newName.trim())).id;
    destination = made = `${app}:${destId}`;
  }
  try {
    let bytes = null;
    let it = null;
    if (itemId) {
      it = await binGet(itemId);
      if (!it) throw new Error("That item isn't in your bin any more.");
      clip = itemToClip(it);
      if (it.blob) {
        const mime = it.mime || it.blob.type || "application/octet-stream";
        bytes = { blob: it.blob, mime, size: it.blob.size, name: fileNameFor(it, mime) };
      }
    }
    if (!clip) throw new Error("Nothing to send.");
    const max = C[app].maxUploadBytes;
    if (!bytes && FILE_KINDS.has(clip.kind) && (clip.dataUrl || clip.src)) {
      try {
        bytes = await clipBytes(clip, max);
      } catch (e) {
        // Streams and hotlink-protected files still save, as a link or linked picture.
        if (!(e.code === "TOO_BIG" || e.code === "FETCH_FAILED") || !["video", "image"].includes(clip.kind)) throw e;
      }
    }
    if (bytes && bytes.size > max) throw new Error(`That file is over the ${(max / 1048576).toFixed(0)} MB limit for ${C[app].name}.`);
    const res = await adapter.save(clip, bytes, { destinationId: destId, note, asNote, identity });
    await setSettings({ lastDestination: destination });
    if (it) {
      it.sentTo = [...(it.sentTo || []), { destination, label: res.message, openUrl: res.openUrl || null, at: Date.now() }];
      await binPut(it);
      broadcast({ type: "bin:changed" });
    }
    return { ...res, destination };
  } catch (e) {
    // The new board exists now: even though this item failed, what comes next (send()'s next item) goes there.
    if (made) e.destination = made;
    throw e;
  }
}

async function send(msg) {
  if (!msg.itemIds?.length) return sendOne(msg);
  const results = [];
  let destination = msg.destination;
  for (const itemId of msg.itemIds) {
    try {
      const r = await sendOne({ ...msg, itemId, destination });
      destination = r.destination; // "new" becomes the created board for the rest
      results.push({ itemId, ok: true, message: r.message, openUrl: r.openUrl });
    } catch (e) {
      if (e.destination) destination = e.destination; // (made, then this one failed: the rest still go there)
      results.push({ itemId, ok: false, error: e.message });
    }
  }
  const ok = results.filter((r) => r.ok).length;
  return { ok: ok > 0, results, message: `${ok} of ${results.length} sent`, openUrl: results.find((r) => r.openUrl)?.openUrl || null };
}

// ---------- talking to pages ----------
async function ensureContent(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: "ping" }, { frameId: 0 });
    if (pong?.ok) return true;
  } catch {
    /* not injected yet */
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    return true;
  } catch {
    return false;
  }
}
async function askTab(tabId, msg) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error("That tab is closed.");
  if (RESTRICTED.test(tab.url || "")) throw new Error("Chrome doesn't let extensions into this kind of page.");
  if (!(await ensureContent(tabId))) throw new Error("Eye can't reach this page.");
  // (no answer at all: nothing of Eye's is listening there, whatever Chrome calls that)
  const res = await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }).catch(() => null);
  if (res == null) throw new Error("Eye can't reach this page.");
  if (res?.error) throw new Error(res.error);
  return res;
}
const activeTab = async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];

// ---------- agent (eye-helper) ----------
const WS_URL = C.helperUrl.replace(/^http/, "ws") + "/ws";
const RUNS = "eye.runs";
let sock = null;
let sockReady = null;
let sockOpenedAt = 0; // when the socket now open opened (its hello can't know of runs sent on it)
let pingTimer = 0;
const runs = new Map(); // runId -> run
let runsLoaded = null;

function helperOffError() {
  const e = new Error("Eye's helper isn't running on this Mac. Double-click eye-helper/start.command (in the chrome extensions folder), then try again.");
  e.code = "HELPER_OFF";
  return e;
}

function loadRuns() {
  return (runsLoaded ||= chrome.storage.local.get(RUNS).then((got) => {
    for (const r of got[RUNS] || []) runs.set(r.id, r);
    // Runs that were going when the worker slept (or waiting to hear whether a turn was taken):
    // pick their events back up (the helper's hello settles the rest).
    if ([...runs.values()].some((r) => r.status === "running" || r.status === "starting" || r.pending)) connectHelper().catch(() => {});
  }));
}
let saveTimer = 0;
function saveRuns() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const list = [...runs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 40);
    chrome.storage.local.set({ [RUNS]: list });
  }, 300);
}

function runSummary(r) {
  return r;
}

// Streamed text arrives in many small pieces; tell the panel at most ~8 times a second. (Only Eye's
// own pages hear it: a run carries what was typed, and a page never gets that.)
const pushTimers = new Map();
function pushRun(r, now = false) {
  saveRuns();
  const send = () => {
    pushTimers.delete(r.id);
    broadcast({ type: "run:changed", run: runSummary(r) });
  };
  if (now) {
    clearTimeout(pushTimers.get(r.id));
    return send();
  }
  if (!pushTimers.has(r.id)) pushTimers.set(r.id, setTimeout(send, 120));
}

function connectHelper() {
  if (sock && sock.readyState === WebSocket.OPEN) return Promise.resolve(sock);
  if (sock && sock.readyState === WebSocket.CONNECTING && sockReady) return sockReady;
  sockReady = new Promise((resolve, reject) => {
    let s;
    try {
      s = new WebSocket(WS_URL);
    } catch {
      reject(helperOffError());
      return;
    }
    sock = s;
    const timer = setTimeout(() => {
      try {
        s.close();
      } catch {
        /* fine */
      }
      reject(helperOffError());
    }, 5000);
    s.onopen = () => {
      clearTimeout(timer);
      clearInterval(pingTimer);
      sockOpenedAt = Date.now();
      // Keeps the socket (and this service worker) alive while runs go.
      pingTimer = setInterval(() => s.readyState === WebSocket.OPEN && s.send(JSON.stringify({ type: "ping" })), 20000);
      broadcast({ type: "helper:changed", connected: true });
      resolve(s);
    };
    s.onerror = () => {};
    s.onclose = () => {
      clearTimeout(timer);
      clearInterval(pingTimer);
      if (sock === s) sock = null;
      broadcast({ type: "helper:changed", connected: false });
      reject(helperOffError());
      const live = [...runs.values()].filter((r) => r.status === "running" || r.status === "starting");
      if (live.length) setTimeout(() => connectHelper().catch(() => {}), 3000);
    };
    s.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      onHelperMessage(m).catch((err) => console.warn("eye helper message", err));
    };
  });
  return sockReady;
}

function sockSend(obj) {
  if (sock?.readyState !== WebSocket.OPEN) return false;
  sock.send(JSON.stringify(obj));
  return true;
}

// One question to the helper that isn't about a run (e.g. daimon-setup): the next
// reply of `replyType` answers it (an error with no runId answers the oldest).
const helperWaiters = [];
async function helperAsk(msg, replyType, ms = 30000) {
  await connectHelper();
  return new Promise((resolve, reject) => {
    const w = { type: replyType, resolve };
    const out = () => helperWaiters.splice(helperWaiters.indexOf(w) >>> 0, 1);
    w.timer = setTimeout(() => (out(), reject(Object.assign(new Error("Eye's helper didn't answer"), { code: "HELPER_SLOW" }))), ms);
    helperWaiters.push(w);
    if (!sockSend(msg)) {
      clearTimeout(w.timer);
      out();
      reject(helperOffError());
    }
  });
}
function answerWaiter(m) {
  if (m.runId || !helperWaiters.length) return false;
  const i = m.type === "error" ? 0 : helperWaiters.findIndex((w) => w.type === m.type);
  if (i < 0) return false;
  const [w] = helperWaiters.splice(i, 1);
  clearTimeout(w.timer);
  w.resolve(m.type === "error" ? { ok: false, error: m.error } : m);
  return true;
}

async function helperHealth() {
  try {
    const r = await fetch(`${C.helperUrl}/health`, { signal: AbortSignal.timeout(2500) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

// ----- Eye's agents in the chat -----
// Each finished text block of a run (and its final answer) is a chat line from the run's
// name, merged with your daimon agents' lines by agents.js.
const LINE_MAX = 280;
function eyeSay(run, text) {
  const t = String(text || "").trim();
  if (!run.name || !t) return;
  run.lastSaid = t;
  addLine({ who: run.name, text: t.slice(0, LINE_MAX), kind: "eye" }).catch(() => {});
}
function flushBlock(run) {
  if (run.block) eyeSay(run, run.block);
  run.block = "";
}

const NOT_SENT = " · what you sent after it wasn't sent";

function finishRun(run, d) {
  run.status = d.ok ? "done" : d.error === "Stopped" ? "stopped" : "error";
  run.result = d.result || null;
  run.error = d.ok ? null : d.error || "The agent stopped without an answer.";
  run.costUsd = d.costUsd ?? null;
  run.durationMs = d.durationMs ?? null;
  run.endedAt = Date.now();
  flushBlock(run);
  const firstTurn = (run.turn || 1) === 1;
  // Lines sent while it worked go on now, unless it was stopped or never got going.
  const goOn = run.status === "done" || (run.status === "error" && !firstTurn);
  const dropped = goOn ? 0 : dropFollowUps(run);
  if (run.status === "done") {
    // (Claude Code's result is usually its last text block again: once is enough)
    if (run.result && run.result.trim() !== run.lastSaid) eyeSay(run, run.result);
  } else if (run.status === "stopped") eyeSay(run, `stopped${dropped ? NOT_SENT : ""}`);
  else if (firstTurn) {
    // Its first turn failed (no agent to go on with, e.g. Codex isn't installed): the next plain
    // line starts a new Eye agent instead of being sent to this one again and again.
    const failed = `failed · ${clipText(run.error, 200)}`;
    run.lastSaid = failed;
    dropTarget(run.name).then((wasTarget) => addLine({ who: run.name, kind: "eye", text: `${failed}${wasTarget ? " · the next line starts a new Eye agent" : ""}${dropped ? NOT_SENT : ""}` }));
  } else eyeSay(run, `failed · ${run.error}`);
  pushRun(run, true);
  if (goOn) sendFollowUp(run);
}

async function onHelperMessage(m) {
  await loadRuns();
  if (m.type === "pong") return;
  if (answerWaiter(m)) return;
  const r = m.runId ? runs.get(m.runId) : null;
  const finish = finishRun;
  switch (m.type) {
    case "hello": {
      // After a reconnect: settle runs that finished while we were away, keep the live ones.
      const live = new Set((m.runs || []).map((x) => x.runId));
      for (const run of runs.values()) {
        if (run.status !== "running" && run.status !== "starting") continue;
        if (live.has(run.id)) continue;
        if (run.sentAt >= sockOpenedAt) continue; // sent on this socket, after the helper wrote this hello
        const done = (m.recent || []).find((d) => d.runId === run.id);
        finish(run, done || { ok: false, error: "Eye lost track of this run (the helper restarted)." });
      }
      // A turn sent before this socket opened: the helper took it if the run is going now.
      for (const run of runs.values())
        if (run.pending && !(run.pending.at >= sockOpenedAt)) {
          if (live.has(run.id)) acceptContinue(run);
          else refuseContinue(run, "the helper restarted before it could");
        }
      return;
    }
    case "error":
      if (r?.pending) refuseContinue(r, m.error || "the helper said no");
      else if (r && (r.status === "running" || r.status === "starting")) finish(r, { ok: false, error: m.error });
      return;
    case "run-started":
      if (r) {
        r.status = "running";
        r.workdir = m.workdir || null;
        pushRun(r, true);
      }
      return;
    case "run-continued":
      if (r) acceptContinue(r);
      return;
    case "event": {
      if (!r || !m.event) return;
      // Text streams in pieces (a new block starts with a blank line): join them.
      const last = r.events[r.events.length - 1];
      if (m.event.kind === "text" && last?.kind === "text") last.text += m.event.text || "";
      else r.events.push({ ...m.event, at: Date.now() });
      if (r.events.length > 400) r.events.splice(0, r.events.length - 400);
      // The chat gets each text block once it's finished: at the next block, step or the end.
      if (m.event.kind === "text") {
        const t = m.event.text || "";
        if (t.startsWith("\n\n") && r.block) {
          flushBlock(r);
          r.block = t.slice(2);
        } else r.block = (r.block || "") + t;
      } else flushBlock(r);
      pushRun(r);
      return;
    }
    case "run-done":
      if (r) finish(r, m);
      return;
    case "tool-call": {
      const run = r || { id: m.runId, tabId: null };
      let reply;
      try {
        reply = { type: "tool-result", callId: m.callId, ok: true, result: await runTool(run, m.name, m.args || {}) };
      } catch (e) {
        reply = { type: "tool-result", callId: m.callId, ok: false, error: e.message || String(e) };
      }
      sockSend(reply);
      return;
    }
    default:
      return;
  }
}

// Every run is an Eye agent with a name, EYE·1, EYE·2, … (the counter lives in storage, so
// numbers aren't reused after the worker restarts, nor while a run with that number is kept).
const NEXT_EYE = "eye.nextEyeNo";
let naming = Promise.resolve();
function nextEyeName() {
  const next = naming.then(async () => {
    await loadRuns();
    const stored = Number((await chrome.storage.local.get(NEXT_EYE))[NEXT_EYE]) || 1;
    const used = Math.max(0, ...[...runs.values()].map((r) => Number(/^EYE·(\d+)$/.exec(r.name || "")?.[1]) || 0));
    const n = Math.max(stored, used + 1);
    await chrome.storage.local.set({ [NEXT_EYE]: n + 1 });
    return `EYE·${n}`;
  });
  naming = next.catch(() => {});
  return next;
}

/** The page a run should see: URL and title, plus the page's own context when Eye can reach it. */
async function pageFor(tab, includePage = true) {
  if (!tab || RESTRICTED.test(tab.url || "")) return null;
  let page = { url: tab.url, title: tab.title };
  if (includePage) {
    try {
      page = { ...page, ...(await askTab(tab.id, { type: "page:context" })) };
    } catch {
      /* the URL and title are enough */
    }
  }
  return page;
}

/**
 * What an agent gets of the picked things: one item each (its file as base64 while the message's
 * budget lasts), what the run card shows, and the outcome of each file that couldn't go
 * (for mediaNote). Files are read and encoded one at a time.
 */
async function gatherItems({ clips = [], itemIds = [] }) {
  const budget = sendBudget(SEND_MAX, RUN_ITEM_MAX);
  const items = [];
  const shown = [];
  const outcomes = [];
  const add = async (it, blob, show) => {
    const item = await agentItem(it, blob, budget);
    items.push(item);
    shown.push(show);
    if (blob && !item.dataBase64) outcomes.push({ name: show.title || it.kind, as: item.url || item.src ? "link" : "lost", why: "too big to send at once" });
  };
  for (const id of itemIds) {
    const it = await binGet(id);
    if (it) await add(it, it.blob, { id: it.id, kind: it.kind, title: it.title, thumb: it.thumb || null });
  }
  for (const clip of clips) {
    // A chip that stands for a bin item (a screenshot): that item, with its file.
    const kept = clip.itemId ? await binGet(String(clip.itemId)).catch(() => null) : null;
    if (kept) {
      await add(kept, kept.blob, { id: kept.id, kind: kept.kind, title: kept.title, thumb: kept.thumb || null });
      continue;
    }
    let blob = null;
    try {
      if (clip.dataUrl) blob = await (await fetch(clip.dataUrl)).blob();
      else if (clip.kind === "image" && clip.src) blob = await fetchBlob(clip.src, RUN_ITEM_MAX);
    } catch {
      blob = null;
    }
    const t = blob ? await thumbOf(blob) : null;
    const { dataUrl, ...rest } = clip;
    await add({ id: crypto.randomUUID(), ...rest }, blob, { id: null, kind: clip.kind, title: clip.title || clip.text?.slice(0, 60) || clip.kind, thumb: t?.thumb || null });
  }
  return { items, shown, note: mediaNote(outcomes) };
}

/**
 * Gathers what the agent should see: the picked items (with their files) and the page.
 * `notes` (optional) collects lines for the bar, e.g. about files too big to send.
 */
async function startRun({ prompt, clips = [], itemIds = [], element = null, tabId = null, includePage = true, notes = null }) {
  await loadRuns();
  prompt = String(prompt || "").trim();
  if (!prompt) throw new Error("Tell the agent what you want.");
  await connectHelper();
  const name = await nextEyeName();
  const settings = await getSettings();
  const engine = settings.engine === "codex" ? "codex" : "claude";
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : await activeTab();
  const { items, shown, note } = await gatherItems({ clips, itemIds });
  if (note) notes?.push(note);
  const page = await pageFor(tab, includePage);
  const run = {
    id: crypto.randomUUID(),
    name,
    engine,
    turn: 1,
    prompt,
    status: "starting",
    tabId: tab?.id ?? null,
    pageUrl: page?.url || null,
    pageTitle: page?.title || null,
    items: shown,
    element: element ? { selector: element.selector, label: element.label || element.selector } : null,
    events: [],
    result: null,
    error: null,
    workdir: null,
    startedAt: Date.now(),
    endedAt: null,
    sentAt: Date.now(),
  };
  runs.set(run.id, run);
  const sent = sockSend({
    type: "run",
    runId: run.id,
    prompt,
    context: { page, element },
    items,
    options: {
      engine,
      allowCommands: !!settings.allowCommands,
      model: engine === "claude" ? settings.model || null : null,
      webSearch: engine === "codex" && !!settings.codexWebSearch,
    },
  });
  if (!sent) finishRun(run, { ok: false, error: helperOffError().message });
  else pushRun(run);
  return runSummary(run);
}

// ----- a conversation: more turns of one Eye agent -----
const CONTINUE_WAIT = 60000; // how long a turn may wait for the helper to take it
const busy = (run) => run.status === "running" || run.status === "starting" || !!run.pending;
// Lines sent to an Eye agent while it was working: they go, in order, when it's done. (Kept in
// this worker only: if it restarts meanwhile, they're gone, and so is what they'd attach.)
const followUps = new Map(); // runId -> [{prompt, tabId, chips}]

/**
 * One more turn of the Eye agent called `name`, in the same helper session and folder. It
 * acts on `tabId` (the tab you sent the line from); if that page isn't where it was, the
 * prompt starts by saying so and the run's page follows. The chips go with it as the turn's
 * items (files into its media/ folder). Nothing about the run changes until the helper takes
 * the turn (run-continued); if it refuses, the run stays as it was and the chat says so.
 * While the agent is still working the line waits for it → {queued: true}.
 */
async function continueRun({ name, prompt, tabId = null, chips = [], notes = null }) {
  await loadRuns();
  const run = [...runs.values()].find((r) => r.name === name);
  if (!run) throw new Error(`${name} isn't here any more · /new starts a new one`);
  const typed = String(prompt || "").trim();
  if (!typed) throw new Error(`tell ${name} what you want`);
  const wait = () => {
    const q = followUps.get(run.id) || [];
    q.push({ prompt: typed, tabId, chips });
    followUps.set(run.id, q);
    return { ...runSummary(run), queued: true };
  };
  if (busy(run)) return wait();
  await connectHelper();
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : await activeTab();
  const page = await pageFor(tab);
  const moved = !!page?.url && page.url !== run.pageUrl;
  const text = moved ? `You're now on ${page.url}${page.title ? ` (${page.title})` : ""}. ${typed}` : typed;
  const { clips, element } = runChips(chips);
  const { items, shown, note } = await gatherItems({ clips });
  if (note) notes?.push(note);
  if (busy(run)) return wait(); // (another line got to it meanwhile)
  const at = Date.now();
  run.pending = { at, typed, tabId: tab?.id ?? run.tabId, page: moved ? { url: page.url, title: page.title || null } : null, items: shown };
  run.sentAt = at;
  const context = { ...(page ? { page } : {}), ...(element ? { element } : {}) };
  if (!sockSend({ type: "continue", runId: run.id, prompt: text, context, items })) {
    run.pending = null;
    throw helperOffError();
  }
  setTimeout(() => run.pending?.at === at && refuseContinue(run, "Eye's helper didn't answer in time"), CONTINUE_WAIT);
  pushRun(run, true);
  return runSummary(run);
}

/** The helper took the turn: now the run is going again, on the tab (and page) the line came from. */
function acceptContinue(run) {
  const p = run.pending;
  run.pending = null;
  Object.assign(run, { status: "running", result: null, error: null, endedAt: null, block: "" });
  if (p) {
    run.turn = (run.turn || 1) + 1;
    if (p.tabId != null) run.tabId = p.tabId;
    if (p.page) {
      run.pageUrl = p.page.url;
      run.pageTitle = p.page.title;
    }
    if (p.items?.length) run.items = [...(run.items || []), ...p.items];
    run.events.push({ kind: "status", text: `› ${p.typed.slice(0, 300)}`, at: Date.now() });
  }
  pushRun(run, true);
}

/** The helper won't go on with it (its folder is gone, it never had a session, …): say so, start fresh next. */
async function refuseContinue(run, why) {
  if (!run.pending) return;
  run.pending = null;
  pushRun(run, true);
  const dropped = dropFollowUps(run);
  const wasTarget = await dropTarget(run.name);
  addLine({ who: run.name, kind: "eye", text: `${run.name} can't go on (${clipText(why, 160)})${wasTarget ? " · the next line starts a new Eye agent" : ""}${dropped ? NOT_SENT : ""}` });
}

function dropFollowUps(run) {
  const n = followUps.get(run.id)?.length || 0;
  followUps.delete(run.id);
  return n;
}
/** The next line that waited for this agent, sent now. */
function sendFollowUp(run) {
  const q = followUps.get(run.id);
  const next = q?.shift();
  if (!q?.length) followUps.delete(run.id);
  if (!next) return;
  const notes = [];
  continueRun({ name: run.name, ...next, notes })
    .then(() => notes.forEach((text) => addLine({ text, kind: "system" })))
    .catch((e) => addLine({ who: run.name, kind: "eye", text: `${run.name} can't go on (${clipText(e?.message || e, 160)})` }));
}

/** An item for the helper; its file goes as base64 when the message's budget still takes it. */
async function agentItem(it, blob, budget = sendBudget(SEND_MAX, RUN_ITEM_MAX)) {
  const out = {
    id: it.id,
    kind: it.kind === "code" ? "text" : it.kind,
    title: it.title || null,
    url: it.url || null,
    src: it.src || null,
    pageUrl: it.pageUrl || null,
    text: it.kind === "code" ? `HTML of ${it.selector || "an element"}:\n${it.text || ""}` : it.text || null,
    note: it.note || null,
    fileName: null,
    mime: null,
  };
  if (blob && budget.take(blob.size)) {
    out.mime = blob.type || "application/octet-stream";
    out.fileName = fileNameFor(it, out.mime);
    out.dataBase64 = toBase64(new Uint8Array(await blob.arrayBuffer()));
  }
  return out;
}

async function stopRun(runId) {
  await loadRuns();
  const r = runs.get(runId);
  if (!r) return { ok: false };
  if (!sockSend({ type: "stop", runId }) && (r.status === "running" || r.status === "starting")) finishRun(r, { ok: false, error: "Stopped" });
  return { ok: true };
}

// ----- the tools the agent can use (relayed by eye-helper) -----
async function runTool(run, name, args) {
  const tabId = run.tabId;
  const needTab = () => {
    if (tabId == null) throw new Error("This run has no browser tab to work in.");
    return tabId;
  };
  switch (name) {
    case "page_read":
    case "page_edit":
    case "notify":
      if (name === "notify" && tabId == null) {
        notify("Eye", args.message);
        return { text: "Shown as a notification." };
      }
      return askTab(needTab(), { type: "tool", name, args });
    case "page_css": {
      if (!args.css) throw new Error("No CSS given.");
      await chrome.scripting.insertCSS({ target: { tabId: needTab() }, css: String(args.css) });
      return { text: "CSS added to the page (it lasts until the page reloads)." };
    }
    case "page_script":
      return runPageScript(needTab(), String(args.code || ""));
    case "page_screenshot": {
      const tab = await shotTab(needTab());
      const dataUrl = await captureTab(tab, { hideEye: true });
      const blob = await (await fetch(dataUrl)).blob();
      const small = await shrinkForAgent(blob);
      return { text: `Screenshot of ${tab.title || tab.url}`, image: { base64: toBase64(new Uint8Array(await small.arrayBuffer())), mime: small.type } };
    }
    case "open_tab": {
      if (!/^https?:\/\//i.test(args.url || "")) throw new Error("Only http(s) addresses can be opened.");
      const t = await chrome.tabs.create({ url: args.url, active: false });
      return { text: `Opened ${args.url} in a background tab (id ${t.id}).` };
    }
    case "list_destinations": {
      const d = await destinations();
      const lines = d.destinations.filter((x) => !x.id.endsWith(":new")).map((x) => `${x.id}  —  ${x.group}: ${x.label}`);
      const acc = `Storyboardmore: ${d.accounts.sbm.signedIn ? "signed in" : "not signed in (boards unavailable)"}. BRN: ${d.accounts.brn.signedIn ? (d.accounts.brn.admin ? "signed in as admin" : "signed in") : "not signed in (admin inbox only)"}.`;
      return { text: `${acc}\nDefault: ${d.defaultId}\n${lines.join("\n") || "(none)"}` };
    }
    case "save_to": {
      const clip = await clipFromTool(run, args);
      const res = await sendOne({ clip, destination: args.destination, note: args.kind === "note" ? "" : args.text || "", asNote: args.kind === "note" });
      return { text: `${res.message}${res.openUrl ? ` — ${res.openUrl}` : ""}` };
    }
    case "bin_add": {
      const clip = await clipFromTool(run, { ...args, kind: args.fileBase64 ? (/^image\//.test(args.mime || "") ? "image" : "file") : args.url ? (/\.(png|jpe?g|gif|webp|avif)(\?|$)/i.test(args.url) ? "image" : "link") : "note" });
      const item = await binAdd({ ...clip, note: args.note || null });
      return { text: `Added “${item.title}” to the bin.` };
    }
    default:
      throw new Error(`Eye doesn't have a tool called ${name}.`);
  }
}

async function clipFromTool(run, args) {
  const base = { title: args.title || null, pageUrl: run.pageUrl || null, pageTitle: run.pageTitle || null, siteName: hostOf(run.pageUrl || "") || null };
  if (args.fileBase64) {
    const mime = args.mime || "application/octet-stream";
    return { ...base, kind: /^image\//.test(mime) ? "image" : /^video\//.test(mime) ? "video" : "file", dataUrl: `data:${mime};base64,${args.fileBase64}`, fileBase64: args.fileBase64, mime, fileName: args.fileName || null, title: args.title || args.fileName || "From Eye's agent" };
  }
  if (args.kind === "image" && args.url) return { ...base, kind: "image", src: args.url };
  if (args.kind === "link" && args.url) return { ...base, kind: "link", url: args.url, title: args.title || args.url };
  if (args.kind === "note" || args.text) return { ...base, kind: "text", quote: false, text: String(args.text || args.title || "").slice(0, 100000), title: args.title || "Note from Eye's agent" };
  if (args.url) return { ...base, kind: "link", url: args.url, title: args.title || args.url };
  throw new Error("Give text, a url or a file to save.");
}

async function shrinkForAgent(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 1568 / Math.max(bmp.width, bmp.height));
    if (scale === 1) return blob;
    const c = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    return await c.convertToBlob({ type: "image/png" });
  } catch {
    return blob;
  }
}

/**
 * Runs the agent's JavaScript in the page, as the body of an async function
 * (so `return x` sends x back). User scripts skip the site's CSP when Chrome
 * allows them; otherwise plain injection.
 */
async function runPageScript(tabId, body) {
  if (!body.trim()) throw new Error("No code given.");
  const code = `(async () => {\n${body}\n})()`;
  const fmtResult = (v) => {
    if (v === undefined) return "Ran (no result).";
    try {
      return typeof v === "string" ? v.slice(0, 20000) : JSON.stringify(v, null, 1).slice(0, 20000);
    } catch {
      return String(v).slice(0, 20000);
    }
  };
  if (chrome.userScripts?.execute) {
    try {
      const [res] = await chrome.userScripts.execute({ target: { tabId }, js: [{ code }], world: "MAIN" });
      if (res?.error) throw new Error(res.error);
      return { text: fmtResult(res?.result) };
    } catch (e) {
      if (!/user ?scripts|not (allowed|enabled)|permission/i.test(e.message || "")) return { text: `Error: ${e.message}` };
      /* fall through to plain injection */
    }
  }
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async (src) => {
      try {
        // eslint-disable-next-line no-eval
        const v = await (0, eval)(src);
        return { ok: true, v: v === undefined ? undefined : typeof v === "object" ? JSON.parse(JSON.stringify(v ?? null)) : v };
      } catch (e) {
        return { ok: false, e: String(e && e.message ? e.message : e) };
      }
    },
    args: [code],
  });
  const out = res?.result;
  if (!out) return { text: "Ran (no result)." };
  if (!out.ok) {
    const csp = /unsafe-eval|Content Security Policy|EvalError/i.test(out.e);
    return { text: `Error: ${out.e}${csp ? " — this site blocks scripts. Turn on “Allow User Scripts” for Eye in chrome://extensions to get past it, or use page_edit / page_css." : ""}` };
  }
  return { text: fmtResult(out.v) };
}

// ---------- the bar's line, its target and its slash commands: line.js ----------
// (Eye's own commands that need the page or the recorder add themselves to SLASH: /shot and
// /animate here, /record in recording.js.)

// ----- screenshots: /shot (what's showing) · /shot area (a box you drag) · /shot full (the whole page) -----
// captureVisibleTab takes whatever tab is showing in a window. So right before and right after
// each capture, the tab must still be the one showing in the window it was in, or the capture is
// thrown away ("you left the tab"): a shot never holds another tab's pixels.
const leftTab = () => Object.assign(new Error("you left the tab"), { code: "LEFT_TAB" });
async function stillShown(tab) {
  const now = await chrome.tabs.get(tab.id).catch(() => null);
  if (!now) throw new Error("that tab is closed");
  if (!now.active || now.windowId !== tab.windowId) throw leftTab();
}
// Captures take turns, 550 ms apart (Chrome allows about two a second). Every capture leaves Eye's bar
// out of the picture by asking bar.html itself (veilBar): the page's renderer can't keep it in. `hideEye`:
// the rest of Eye on the page (the host, its outlines, the ripples) is hidden by the page's own script
// too, for just that turn; a page that doesn't say it did isn't captured. All of it is back after the
// turn, whatever happens.
const CAPTURE_GAP = 550;
let captureQueue = Promise.resolve();
let lastCapture = 0;
function captureTab(tab, { hideEye = false } = {}) {
  const next = captureQueue.then(async () => {
    const wait = lastCapture + CAPTURE_GAP - Date.now();
    if (wait > 0) await sleep(wait);
    let hid = false;
    let veiled = false;
    try {
      if (hideEye) {
        await askTab(tab.id, { type: "shot:hide", on: true }).catch(() => {
          throw new Error("Eye couldn't step out of the picture on this page · try again");
        });
        hid = true;
      }
      veiled = true;
      if (!(await veilBar(tab.id, true))) throw new Error("Eye's bar didn't step out of the picture · try again");
      await stillShown(tab);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      await stillShown(tab);
      return dataUrl;
    } finally {
      lastCapture = Date.now();
      if (veiled) veilBar(tab.id, false);
      if (hid) await askTab(tab.id, { type: "shot:hide", on: false }).catch(() => {});
    }
  });
  captureQueue = next.catch(() => {});
  return next;
}

// The bar's iframe out of the picture (on) or back: every bar.html in that tab hides itself (bar.js acts
// on this only from the worker) and says so once a frame without it is drawn (bar:veiled) → whether every
// one did in time. A tab with no bar has nothing to hide. Back again (off) isn't waited for.
const VEIL_WAIT = 500;
const veils = new Map(); // id → {tabId, frames: Set(frameId), done()}
async function veilBar(tabId, on) {
  if (!on) return void broadcast({ type: "bar:veil", tabId, on: false, id: "off" });
  const bars = (await chrome.runtime.getContexts({ contextTypes: ["TAB"], tabIds: [tabId] }).catch(() => [])).filter((c) => {
    try {
      return new URL(c.documentUrl).pathname === "/bar.html";
    } catch {
      return false;
    }
  });
  if (!bars.length) return true;
  const id = crypto.randomUUID();
  const said = new Promise((done) => veils.set(id, { tabId, frames: new Set(bars.map((c) => c.frameId)), done }));
  broadcast({ type: "bar:veil", tabId, on: true, id });
  const ok = await Promise.race([said.then(() => true), sleep(VEIL_WAIT).then(() => false)]);
  veils.delete(id);
  return ok;
}
/** A bar.html says it's out of the picture. */
function barVeiled(sender, id) {
  const v = veils.get(String(id || ""));
  if (!v || sender.tab?.id !== v.tabId) return;
  v.frames.delete(sender.frameId);
  if (!v.frames.size) v.done();
}
const capturedBitmap = async (tab, opts) => createImageBitmap(await (await fetch(await captureTab(tab, opts))).blob());

/** The tab to capture, shown in its window first (only the shown tab can be captured). */
async function shotTab(tabId) {
  const tab = await tabOf({ tabId });
  if (!tab) throw new Error("that tab is closed");
  if (RESTRICTED.test(tab.url || "")) throw new Error("Chrome doesn't let Eye capture this kind of page");
  if (!tab.active) {
    await chrome.tabs.update(tab.id, { active: true });
    await sleep(400);
    return (await chrome.tabs.get(tab.id).catch(() => null)) || tab;
  }
  return tab;
}

async function shotVisible(tab) {
  return { blob: await (await fetch(await captureTab(tab, { hideEye: true }))).blob() };
}

/** The box content.js measured, in CSS pixels of the viewport it was dragged in ({x, y, w, h, vw, dpr}), or null. */
function areaOf(a) {
  if (!a || typeof a !== "object") return null;
  const r = Object.fromEntries(["x", "y", "w", "h", "vw", "dpr"].map((k) => [k, Number(a[k])]));
  return ["x", "y", "w", "h"].every((k) => Number.isFinite(r[k])) && r.w >= 2 && r.h >= 2 ? r : null;
}
async function shotArea(tab, area) {
  const bmp = await capturedBitmap(tab, { hideEye: true });
  try {
    // Device pixels per CSS pixel: the capture's width over the viewport's (devicePixelRatio, page zoom and all).
    const scale = area.vw > 0 ? bmp.width / area.vw : area.dpr > 0 ? area.dpr : 1;
    const x0 = Math.max(0, Math.round(area.x * scale));
    const y0 = Math.max(0, Math.round(area.y * scale));
    const w = Math.min(bmp.width, Math.round((area.x + area.w) * scale)) - x0;
    const h = Math.min(bmp.height, Math.round((area.y + area.h) * scale)) - y0;
    if (w < 2 || h < 2) throw new Error("that box is off the page");
    const c = new OffscreenCanvas(w, h);
    c.getContext("2d").drawImage(bmp, x0, y0, w, h, 0, 0, w, h);
    return { blob: await c.convertToBlob({ type: "image/png" }) };
  } finally {
    bmp.close?.();
  }
}

// The whole page: content.js scrolls it a viewport at a time (fixed and sticky things hidden after
// the first step, so a header shows once), each step is captured, and the steps are stitched here.
// A page that scrolls inside a box (its document doesn't) gives what's showing, and says so.
const FULL_MAX_STEPS = 40;
const FULL_MAX_PIXELS = 64 * 1024 * 1024; // the stitched picture at most (it's held in memory whole)
const FULL_MAX_SIDE = 32767; // a canvas's longest side
async function shotFull(tab) {
  const m = await askTab(tab.id, { type: "shot:full", op: "start" });
  try {
    let bmp = await capturedBitmap(tab);
    const scale = m.vw > 0 ? bmp.width / m.vw : m.dpr || 1;
    const W = Math.max(1, Math.min(bmp.width, Math.round((m.cw || m.vw) * scale))); // (no scrollbar)
    // CSS pixels each capture shows: the viewport (no scrollbar), or less if Chrome captured less of it.
    const step = Math.max(1, Math.min(m.ch || m.vh, Math.floor(bmp.height / scale)));
    const most = Math.floor(Math.min(FULL_MAX_SIDE, FULL_MAX_PIXELS / W) / scale);
    const total = m.inner ? step : Math.min(Math.max(m.sh, step), most);
    const canvas = new OffscreenCanvas(W, Math.max(1, Math.round(total * scale)));
    const g = canvas.getContext("2d");
    const draw = (b, y) => {
      const h = Math.min(b.height, Math.round(step * scale));
      g.drawImage(b, 0, 0, W, h, 0, Math.round(y * scale), W, h);
      b.close?.();
    };
    let y = m.y;
    draw(bmp, y);
    let i = 1;
    for (; y + step < total && i < FULL_MAX_STEPS; i++) {
      const s = await askTab(tab.id, { type: "shot:full", op: "step", i, y: y + step });
      if (!(s?.y > y)) break; // the page scrolls no further
      y = s.y;
      bmp = await capturedBitmap(tab);
      draw(bmp, y);
    }
    // (a page that wouldn't scroll as far as it says it's tall: what was captured)
    const H = Math.min(canvas.height, Math.round(Math.min(y + step, total) * scale));
    let out = canvas;
    if (H < canvas.height) {
      out = new OffscreenCanvas(W, H);
      out.getContext("2d").drawImage(canvas, 0, 0);
    }
    const cut = !m.inner && (m.sh > most || (i >= FULL_MAX_STEPS && y + step < total)); // (too tall for one picture, or too many steps)
    return { blob: await out.convertToBlob({ type: "image/png" }), thumb: await canvasThumb(out), cut, inner: !!m.inner };
  } finally {
    await askTab(tab.id, { type: "shot:full", op: "end" }).catch(() => {});
  }
}
/** A bin thumbnail straight from a canvas (a tall page: its top, card-shaped), without decoding the PNG again. */
async function canvasThumb(src) {
  const top = Math.min(src.height, Math.round(src.width * 1.25));
  const s = Math.min(1, 420 / Math.max(src.width, top));
  const c = new OffscreenCanvas(Math.max(1, Math.round(src.width * s)), Math.max(1, Math.round(top * s)));
  c.getContext("2d").drawImage(src, 0, 0, src.width, top, 0, 0, c.width, c.height);
  return { thumb: await blobToDataUrl(await c.convertToBlob({ type: "image/jpeg", quality: 0.8 })), w: src.width, h: src.height };
}

/** A shot into the bin → the chip that stands for it (a full page can be tens of MB: the bytes stay in the bin). */
async function keepShot(tab, how, shot) {
  const title = clipText(`${SHOT_NAMES[how]} · ${tab.title || hostOf(tab.url) || "a page"}`, 200);
  const item = await binAdd({ kind: "screenshot", title, pageUrl: tab.url, pageTitle: tab.title || null }, { blob: shot.blob, thumb: shot.thumb || null });
  return {
    id: `shot-${item.id}`,
    kind: "shot",
    title,
    thumb: item.thumb || null,
    clip: { kind: "screenshot", itemId: item.id, title, mime: item.mime, width: item.width, height: item.height, pageUrl: item.pageUrl, pageTitle: item.pageTitle, siteName: item.siteName },
  };
}
const noShot = (e) => new Error(`no screenshot · ${barText(e)}`);
const SHOT_DONE = "screenshot attached · it's in your bin too";

// A full-page shot can take half a minute: it runs outside the line queue (the line is answered
// at once, and other lines don't wait), and its chip and line go to the bar of the tab that asked.
const fullShots = new Map(); // tabId → the full-page shot running there
async function fullShot(tab) {
  let out;
  try {
    const shot = await shotFull(tab);
    const chip = await keepShot(tab, shot.inner ? "visible" : "full", shot);
    const lines = [shot.inner ? SHOT_DONE : `full-page ${SHOT_DONE}`];
    if (shot.inner) lines.push("this page scrolls inside a box · only what's visible was captured");
    if (shot.cut) lines.push("the page is longer than one picture holds · this is its top part");
    out = { lines, chips: [chip] };
  } catch (e) {
    out = { lines: [noShot(e).message] };
  }
  await toBar(tab.id, out);
}

const SHOT_NAMES = { visible: "Screenshot", area: "Screenshot of an area", full: "Full-page screenshot" };
SLASH.shot = async (arg, ctx) => {
  const how = arg.toLowerCase() || "visible";
  if (!Object.hasOwn(SHOT_NAMES, how) || (how === "visible" && arg)) return { lines: ["/shot, /shot full or /shot area"] };
  const area = how === "area" ? areaOf(ctx.area) : null;
  if (how === "area" && !area) return { lines: ["drag a box on the page: type /shot area in its bar"] };
  const busy = () => ({ lines: ["a full-page screenshot is being taken here · one moment"] });
  if (fullShots.has(ctx.tabId)) return busy();
  let tab;
  try {
    tab = await shotTab(ctx.tabId);
  } catch (e) {
    throw noShot(e);
  }
  if (fullShots.has(tab.id)) return busy();
  if (how === "full") {
    fullShots.set(tab.id, fullShot(tab).finally(() => fullShots.delete(tab.id)));
    return { lines: ["taking a full-page screenshot…"] };
  }
  let shot;
  try {
    shot = how === "area" ? await shotArea(tab, area) : await shotVisible(tab);
  } catch (e) {
    throw noShot(e);
  }
  return { lines: [SHOT_DONE], chips: [...ctx.chips, await keepShot(tab, how, shot)] };
};

// ----- Send to Animate: /animate [brief] · ↗ Animate -----
// Eye opens Animate (config.animateUrl; settings.animateUrl overrides it, for tests) in a new tab, as
// <Animate>/?from=eye#eye=<nonce>, and keeps that tab's hand-off in session storage. When Animate's page
// says it's ready, Eye's content script there asks for it (animate:pending), pulls each file in chunks
// (animate:chunk) and posts brief and files to the page in one message; Animate answers, and the content
// script passes the answer on (animate:accepted · animate:refused) for the bar that asked. Only Eye's
// content script in the top frame of the tab Eye opened, while that tab is on the origin the hand-off was
// opened for, gets anything, and the files only once: the hand-off goes once its last byte is handed over,
// when Animate doesn't say it's ready (or, after that, how it went) in time, or with its tab. Animate's
// "ready" is said once: animate-early.js (at document_start) hears it if content.js isn't there yet.
// (Animate's half is in Animate's repo, src/lib/eye.ts.)
const ANIMATE = "eye.animate."; // session: eye.animate.<Animate's tab> → {nonce, brief, items: [{name, mime, itemId, size}], at, from, origin, due, answerMs, ready?} (also the alarm's name)
const ANIMATE_ANSWER = "eye.animateAnswer."; // session: eye.animateAnswer.<Animate's tab> → {from, origin, due, ready}: the files went, Animate's answer is awaited
const ANIMATE_WAIT = 60000; // how long Animate's page has to say it's ready (settings.animateTimeoutMs, for tests)
const ANIMATE_ANSWER_WAIT = 5 * 60000; // then how long the files and Animate's answer may take (settings.animateAnswerMs, for tests)
const ANIMATE_CHUNK = 6 * 1024 * 1024; // bytes in one chunk: 8 MiB as base64, well inside one message
const ANIMATE_MAX_FILES = 20; // what Animate takes in one hand-off (its EYE_MAX_FILES) …
const ANIMATE_FILE_MAX = 300_000_000; // … and in one file (its EYE_MAX_BYTES): nothing bigger is moved, or fetched
const ANIMATE_LATE = "Animate didn't answer · it may not have the Eye hand-off yet";
const ANIMATE_QUIET = "Animate didn't say how it went";
const ANIMATE_REASON = /^[a-z][a-z-]{0,31}$/; // why Animate said no: no-files, too-big, busy, error, sign-in …

/** Where Animate is (an http(s) address), its origin, and how long its page has to say it's ready, then how it went. */
async function animateConf() {
  const s = await getSettings();
  let url = null;
  for (const u of [s.animateUrl, C.animateUrl]) {
    try {
      const x = u ? new URL(String(u)) : null;
      if (x && /^https?:$/.test(x.protocol)) {
        url = x;
        break;
      }
    } catch {
      /* not an address: the next one */
    }
  }
  const ms = (v, d) => (Number(v) >= 100 ? Math.min(Number(v), 30 * 60000) : d);
  return { url, origin: url?.origin ?? null, waitMs: ms(s.animateTimeoutMs, ANIMATE_WAIT), answerMs: ms(s.animateAnswerMs, ANIMATE_ANSWER_WAIT) };
}
// Every read and change of a hand-off takes its turn (the tab's hand-off is written before its page can ask for it).
let animateQueue = Promise.resolve();
function animateStep(fn) {
  const step = animateQueue.then(fn);
  animateQueue = step.catch(() => {});
  return step;
}
const animateGet = async (key) => (await chrome.storage.session.get(key).catch(() => ({})))[key] || null;
const animateDrop = (tab) => Promise.all([chrome.storage.session.remove([ANIMATE + tab, ANIMATE_ANSWER + tab]).catch(() => {}), chrome.alarms.clear(ANIMATE + tab).catch(() => {})]);
/** A tab's hand-off is due at `due`: a timer while this worker lives, an alarm (same name, so the last one counts) for a worker stopped meanwhile. */
function animateArm(tab, due) {
  setTimeout(() => animateExpire(tab), Math.max(0, due - Date.now()));
  chrome.alarms.create(ANIMATE + tab, { when: due }).catch(() => {});
}
/** Its time ran out: the hand-off goes, and the bar that asked hears that Animate never said it was ready, or never said how it went. */
function animateExpire(tab) {
  return animateStep(async () => {
    const h = (await animateGet(ANIMATE + tab)) || (await animateGet(ANIMATE_ANSWER + tab));
    if (!h || Date.now() + 50 < h.due) return; // (a timer for an earlier deadline)
    await animateDrop(tab);
    if (h.from != null) await toBar(h.from, { lines: [h.ready ? ANIMATE_QUIET : ANIMATE_LATE] });
  });
}

/** A media chip's file for Animate → {name, mime, itemId, size}: through the bin (as /save goes), fetched into it when the bin has only its address. */
async function animateFile(chip) {
  const itemId = await chipItem(chip);
  const it = await binGet(itemId);
  if (!it) throw new Error("it isn't in your bin any more");
  const failed = (why) => Object.assign(new Error(why), { itemId });
  if (!(it.blob instanceof Blob)) {
    const blob = await fetchBlob([it.src, it.url].find((u) => /^https?:/i.test(u || "")), ANIMATE_FILE_MAX);
    if (!blob) throw failed("Eye can't get its file");
    it.blob = blob;
    it.mime = blob.type || it.mime || null;
    await binPut(it);
    broadcast({ type: "bin:changed" });
  }
  if (it.blob.size > ANIMATE_FILE_MAX) throw failed("it's bigger than Animate takes");
  const mime = it.mime || it.blob.type || "application/octet-stream";
  return { name: fileNameFor(it, mime), mime, itemId, size: it.blob.size };
}

/**
 * Opens Animate on the media chips → {tabId: Animate's (null when nothing could go), sent: [chip], left: [{chip, back, why}],
 * extra: [chip]} (`back`: what the bar holds instead of a chip that couldn't go; `extra`: past what Animate takes at once,
 * not touched). `tabId` is the tab whose bar asked, and hears how it went.
 */
async function sendToAnimate({ chips, brief = "", tabId = null }) {
  const { url, origin, waitMs, answerMs } = await animateConf();
  if (!url) throw new Error("Eye doesn't know where Animate is");
  const items = [];
  const sent = [];
  const left = [];
  const extra = [];
  for (const c of withClips(chips).filter((c) => MEDIA_CHIPS.has(c.kind))) {
    if (items.length >= ANIMATE_MAX_FILES) {
      extra.push(c);
      continue;
    }
    try {
      items.push(await animateFile(c)); // (one at a time)
      sent.push(c);
    } catch (e) {
      left.push({ chip: c, back: e.itemId ? { ...c, clip: { ...c.clip, itemId: e.itemId } } : c, why: barText(e) });
    }
  }
  if (!items.length) return { tabId: null, sent, left, extra };
  const nonce = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const address = new URL(url.href);
  address.searchParams.set("from", "eye");
  address.hash = `eye=${nonce}`;
  const asker = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null;
  const opened = await animateStep(async () => {
    const t = await chrome.tabs.create({ url: address.href, active: true, ...(asker ? { windowId: asker.windowId, index: asker.index + 1, openerTabId: asker.id } : {}) });
    const at = Date.now();
    await chrome.storage.session.set({ [ANIMATE + t.id]: { nonce, brief: String(brief || "").trim().slice(0, 4000), items, at, from: tabId, origin, due: at + waitMs, answerMs } });
    return { id: t.id, due: at + waitMs };
  });
  animateArm(opened.id, opened.due);
  return { tabId: opened.id, sent, left, extra };
}
/** /animate's work, once its line is answered (a long video takes a while to fetch): the files gathered, Animate opened, and what didn't go back to the bar that asked, with a line each. */
async function animateJob({ chips, brief, tabId }) {
  let out;
  try {
    out = await sendToAnimate({ chips, brief, tabId });
  } catch (e) {
    if (tabId != null) await toBar(tabId, { lines: [`Animate didn't open · ${barText(e)}`], chips });
    return;
  }
  const lines = out.left.map((l) => `${chipName(l.chip)} can't go to Animate · ${l.why}`);
  if (out.extra.length) lines.push(`Animate takes ${ANIMATE_MAX_FILES} at a time · ${out.extra.length === 1 ? "1 stays" : `${out.extra.length} stay`} attached`);
  const back = [...out.left.map((l) => l.back), ...out.extra];
  if (tabId != null && (lines.length || back.length)) await toBar(tabId, { lines, chips: back });
}
/** Who sent a hand-off message: Eye's content script in a tab's top frame → {tab, origin}, or null. */
function animateFrom(sender) {
  const tab = sender?.tab?.id;
  if (tab == null || sender.frameId !== 0 || sender.id !== chrome.runtime.id || eyePageOf(sender)) return null;
  let origin;
  try {
    origin = new URL(sender.url).origin;
  } catch {
    return null;
  }
  return sender.origin == null || sender.origin === origin ? { tab, origin } : null;
}
/** Animate's page is ready (animate:pending) → the brief, the nonce and what the files are, for that tab on the hand-off's own origin only. */
function animatePending(from) {
  return animateStep(async () => {
    const h = await animateGet(ANIMATE + from.tab);
    if (!h || h.origin !== from.origin) return null;
    if (!h.ready) {
      // In time: now the files and Animate's answer have answerMs.
      h.ready = true;
      h.due = Date.now() + (Number(h.answerMs) || ANIMATE_ANSWER_WAIT);
      await chrome.storage.session.set({ [ANIMATE + from.tab]: h });
      animateArm(from.tab, h.due);
    }
    return { ok: true, tabId: from.tab, nonce: h.nonce, brief: h.brief, files: h.items.map(({ name, mime, size }) => ({ name, mime, size, chunks: Math.max(1, Math.ceil(size / ANIMATE_CHUNK)) })) };
  });
}
/** Chunk n of file i, as base64. After the last one only Animate's answer is left: the files can't be had again. */
function animateChunk(from, i, n) {
  return animateStep(async () => {
    const h = await animateGet(ANIMATE + from.tab);
    const f = h?.ready && h.origin === from.origin && Number.isInteger(i) ? h.items[i] : null;
    const chunks = f ? Math.max(1, Math.ceil(f.size / ANIMATE_CHUNK)) : 0;
    if (!f || !Number.isInteger(n) || n < 0 || n >= chunks) return null;
    const it = await binGet(f.itemId).catch(() => null);
    if (!(it?.blob instanceof Blob) || it.blob.size !== f.size) {
      await animateDrop(from.tab);
      if (h.from != null) await toBar(h.from, { lines: [`Animate didn't get the files · ${clipText(f.name, 40)} isn't in your bin any more`] });
      return null;
    }
    const data = toBase64(new Uint8Array(await it.blob.slice(n * ANIMATE_CHUNK, (n + 1) * ANIMATE_CHUNK).arrayBuffer()));
    if (i === h.items.length - 1 && n === chunks - 1) {
      await chrome.storage.session.remove(ANIMATE + from.tab).catch(() => {});
      await chrome.storage.session.set({ [ANIMATE_ANSWER + from.tab]: { from: h.from, origin: h.origin, due: h.due, ready: true } }).catch(() => {});
    }
    return { ok: true, data };
  });
}
/** What Animate answered, once, to the bar that asked. */
function animateAnswer(from, msg) {
  return animateStep(async () => {
    const w = await animateGet(ANIMATE_ANSWER + from.tab);
    if (!w || w.origin !== from.origin) return null;
    await animateDrop(from.tab);
    const why = String(msg.reason ?? "");
    const line = msg.type === "animate:accepted" ? "Animate is building" : `Animate said no · ${ANIMATE_REASON.test(why) ? why : "error"}`;
    if (w.from != null) await toBar(w.from, { lines: [line] });
    return { ok: true };
  });
}

// Answered at once, as /shot full is: the files are gathered (a page's video fetched) and Animate opened after the line,
// outside the line queue; what can't go comes back to this bar later (toBar), and so does what Animate makes of it.
SLASH.animate = async (arg, ctx) => {
  const list = withClips(ctx.chips);
  if (!list.length) return { lines: ["attach something first"] };
  const media = list.filter((c) => MEDIA_CHIPS.has(c.kind));
  if (!media.length) return { lines: ["attach a picture or a video for Animate"] };
  const job = { chips: media, brief: arg, tabId: ctx.tabId ?? null };
  // (the job starts once this line is answered, and no later line waits for the job)
  afterLine(() => animateJob(job)).catch(() => {});
  return { lines: ["opening Animate…"], chips: ctx.chips.filter((c) => !media.includes(c)) };
};

// ----- recording: recording.js (⌥⇧R, the toolbar icon, /record) -----
SLASH.record = recordSlash;

// ---------- site map ----------
const ASSET = /\.(m?js|cjs|ts|tsx|jsx|css|scss|map|png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|json|txt|xml|wasm|pdf|zip|gz|br|lottie|glb|gltf|hdr|webmanifest)$/i;
const NOISE = /^\/(_next|static|assets|_nuxt|build|dist|cdn-cgi|node_modules|webpack|__|@vite|@fs|@id|src\/|favicon|apple-touch|sw\.js|service-worker|manifest|_app|_document|_error|\.well-known\/(?!security))/i;

function normPath(p) {
  if (!p) return null;
  let s = p.trim();
  if (!s.startsWith("/") || s.startsWith("//")) return null;
  s = s.split("#")[0].split("?")[0];
  if (s.length > 140 || s.length < 1) return null;
  if (/[\s<>"'`\\^|(){},;]/.test(s.replace(/\{[A-Za-z_]\w*\}/g, ""))) return null;
  if (ASSET.test(s) || NOISE.test(s)) return null;
  if (/\/\/|\.\.|^\/[^/]*\.[a-z]{2,4}\.[a-z]/i.test(s)) return null;
  // Dynamic segments from common routers → :param
  s = s
    .replace(/\/\$([A-Za-z_]\w*)/g, "/:$1")
    .replace(/\/\$(?=\/|$)/g, "/*")
    .replace(/\/\[\.\.\.([A-Za-z_]\w*)\]/g, "/*$1")
    .replace(/\/\[\[?([A-Za-z_]\w*)\]?\]/g, "/:$1")
    .replace(/\/\{([A-Za-z_]\w*)\}/g, "/:$1");
  if (/[$[\]]/.test(s)) return null;
  if (s.length > 1) s = s.replace(/\/+$/, "");
  // Must look like words, not a date format or a regex fragment.
  if (!/^\/([A-Za-z0-9_\-.~:*@%+]+(\/|$))*$/.test(s)) return null;
  if (/^\/(?:[a-z]{1,2}|\d+)$/i.test(s) && !/^\/(go|me|ai|ui|tv|fm|qa|hr|pr|vr|ar)$/i.test(s)) return null;
  // Date/time formats and similar ("/MM/DD/YYYY", "/HH/mm") aren't pages.
  const segs = s.split("/").filter(Boolean);
  if (segs.length > 1 && segs.every((g) => /^([A-Z]{1,4}|[a-z]|\d{1,4}|[Hhms]{1,2}|y{2,4}|d{1,2})$/.test(g))) return null;
  return s || "/";
}

function extractRoutes(text, limit = 4000) {
  const out = new Set();
  const re = /["'`](\/[A-Za-z0-9_\-./:$[\]{}*@~%+]{0,139})["'`]/g;
  let m;
  const src = text.length > 6_000_000 ? text.slice(0, 6_000_000) : text;
  while ((m = re.exec(src)) && out.size < limit) {
    const p = normPath(m[1]);
    if (p) out.add(p);
  }
  return out;
}

function sameSite(a, b) {
  const ha = hostOf(a), hb = hostOf(b);
  if (!ha || !hb) return false;
  const base = (h) => h.split(".").slice(-2).join(".");
  return base(ha) === base(hb);
}

async function fetchText(url, max = 8 * 1024 * 1024) {
  try {
    const r = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(12000) });
    if (!r.ok) return null;
    const t = await r.text();
    return t.length > max ? t.slice(0, max) : t;
  } catch {
    return null;
  }
}

async function siteMap(tabId) {
  const page = await askTab(tabId, { type: "map:collect" });
  const origin = page.origin;
  const routes = new Map();
  const add = (raw, source) => {
    let p = raw;
    if (/^https?:\/\//i.test(raw)) {
      try {
        const u = new URL(raw);
        if (u.origin !== origin) return;
        p = u.pathname;
      } catch {
        return;
      }
    }
    p = normPath(p);
    if (!p) return;
    const r = routes.get(p) || { path: p, sources: [] };
    if (!r.sources.includes(source)) r.sources.push(source);
    routes.set(p, r);
  };
  add("/", "link");
  add(new URL(page.url).pathname, "link");
  page.links.forEach((u) => add(u, "link"));
  page.inlineRoutes.forEach((p) => add(p, "code"));

  // robots.txt: Allow/Disallow lines often name the private corners; Sitemap lines point at the rest.
  const sitemaps = new Set([`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`]);
  const robots = await fetchText(`${origin}/robots.txt`, 512 * 1024);
  if (robots && !/<html/i.test(robots)) {
    for (const line of robots.split(/\r?\n/)) {
      const m = line.match(/^\s*(allow|disallow)\s*:\s*(\S+)/i);
      if (m) add(m[2].replace(/\*.*$/, "").replace(/\$$/, ""), "robots");
      const s = line.match(/^\s*sitemap\s*:\s*(\S+)/i);
      if (s) sitemaps.add(s[1]);
    }
  }
  // Sitemaps (and sitemap indexes), a few levels deep.
  const queue = [...sitemaps];
  const seen = new Set();
  let locs = 0;
  while (queue.length && seen.size < 12 && locs < 5000) {
    const sm = queue.shift();
    if (seen.has(sm)) continue;
    seen.add(sm);
    const xml = await fetchText(sm, 6 * 1024 * 1024);
    if (!xml || !/<(urlset|sitemapindex)/i.test(xml)) continue;
    const isIndex = /<sitemapindex/i.test(xml);
    for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
      const u = m[1].replace(/&amp;/g, "&");
      if (isIndex) queue.push(u);
      else {
        add(u, "sitemap");
        locs++;
      }
    }
  }
  // The site's own JavaScript: route tables live there, linked or not.
  const scripts = [...new Set(page.scripts)].filter((u) => /^https?:/.test(u) && (u.startsWith(origin) || sameSite(u, origin))).slice(0, 60);
  let scanned = 0;
  let bytes = 0;
  for (const url of scripts) {
    if (bytes > 30 * 1024 * 1024) break;
    const js = await fetchText(url);
    if (!js) continue;
    scanned++;
    bytes += js.length;
    for (const p of extractRoutes(js)) add(p, "code");
  }
  const list = [...routes.values()].map((r) => ({
    ...r,
    api: /^\/(api|rest|graphql|v\d+|rpc|functions|trpc|auth\/v1|storage\/v1)(\/|$)/i.test(r.path),
    dynamic: /[:*]/.test(r.path),
    hidden: !r.sources.includes("link") && !r.sources.includes("sitemap"),
  }));
  list.sort((a, b) => a.path.localeCompare(b.path));
  const result = {
    origin,
    url: page.url,
    scannedAt: Date.now(),
    scripts: scanned,
    routes: list,
    stats: {
      total: list.length,
      linked: list.filter((r) => r.sources.includes("link")).length,
      sitemap: list.filter((r) => r.sources.includes("sitemap")).length,
      hidden: list.filter((r) => r.hidden).length,
      api: list.filter((r) => r.api).length,
    },
  };
  await chrome.storage.session.set({ [`eye.map.${origin}`]: result }).catch(() => {});
  return result;
}

/** Light check of which pages open for you (your cookies, 3 at a time, max 150). */
async function mapCheck(origin, paths) {
  const probe = await fetch(`${origin}/eye-check-${Math.random().toString(36).slice(2)}`, { credentials: "include", redirect: "manual", signal: AbortSignal.timeout(8000) }).catch(() => null);
  const spa = probe?.status === 200;
  const todo = paths.filter((p) => !/[:*]/.test(p)).slice(0, 150);
  const out = {};
  let i = 0;
  async function worker() {
    while (i < todo.length) {
      const p = todo[i++];
      try {
        const r = await fetch(origin + p, { credentials: "include", redirect: "manual", signal: AbortSignal.timeout(8000) });
        out[p] = r.type === "opaqueredirect" ? "redirect" : r.status;
      } catch {
        out[p] = "error";
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return { spa, statuses: out };
}

// ---------- notifications ----------
function notify(title, message) {
  chrome.notifications?.create({ type: "basic", iconUrl: "icons/icon128.png", title: title || "Eye", message: String(message || "").slice(0, 300), priority: 0 });
}

// ---------- menus, shortcuts, panel ----------
function buildMenus() {
  chrome.contextMenus.removeAll(() => {
    const add = (id, title, contexts) => chrome.contextMenus.create({ id, title, contexts });
    add("eye-bin", "Add to Eye bin", ["image", "video", "selection", "link", "page"]);
    // (attached to the bar, which opens: what to do with it, and ↗ to send it, are there)
    add("eye-ask", "Ask Eye about this", ["image", "video", "selection", "link", "page"]);
    chrome.contextMenus.create({ id: "eye-sep", type: "separator", contexts: ["page", "image", "video", "selection", "link"] });
    add("eye-code", "Pick a piece of this page", ["page", "image", "video", "selection", "link"]);
    add("eye-mode", "Eye mode (edit this page)", ["page"]);
    add("eye-map", "Show every page of this site", ["page"]);
    // (the toolbar icon's own menu: a Chrome-level invocation, so Chrome lets Eye record the tab)
    add("eye-record", "Record this tab", ["action"]);
  });
}
chrome.runtime.onInstalled.addListener(() => {
  buildMenus();
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  buildMenus();
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
});

async function openPanel(tab, tabName) {
  if (tabName) await chrome.storage.session.set({ "eye.panelTab": tabName }).catch(() => {});
  try {
    await chrome.sidePanel.open({ tabId: tab.id, windowId: tab.windowId });
  } catch {
    /* needs a click; the action button still opens it */
  }
}

/** A click on one of Eye's right-click menu items (Chrome's own menu: see buildMenus). */
async function menuClicked(info, tab) {
  const id = String(info.menuItemId);
  if (id === "eye-map") return openPanel(tab, "map");
  if (id === "eye-record") return recordThisTab(tab);
  const action = { "eye-bin": "bin", "eye-ask": "ask", "eye-code": "pick-code", "eye-mode": "eye-mode" }[id];
  if (!action) return;
  let res;
  try {
    res = await askTab(tab.id, { type: "menu", action, info: { srcUrl: info.srcUrl ?? null, linkUrl: info.linkUrl ?? null, selectionText: info.selectionText ?? null, mediaType: info.mediaType ?? null, pageUrl: info.pageUrl ?? tab.url } });
  } catch (e) {
    // Pages Eye can't draw on: drop it straight in the bin.
    if (action === "bin") {
      await binAdd(
        info.srcUrl && info.mediaType === "image"
          ? { kind: "image", src: info.srcUrl, pageUrl: tab.url, pageTitle: tab.title }
          : info.linkUrl
            ? { kind: "link", url: info.linkUrl, title: info.linkUrl, pageUrl: tab.url, pageTitle: tab.title }
            : info.selectionText
              ? { kind: "text", text: info.selectionText, pageUrl: tab.url, pageTitle: tab.title }
              : { kind: "page", url: tab.url, title: tab.title, pageUrl: tab.url, pageTitle: tab.title },
      );
      notify("Eye", "Added to your bin");
    } else notify("Eye", e.message);
    return;
  }
  // "Add to Eye bin": the page says what was clicked (its largest picture, a video's frame), and it's kept
  // here; the bar of that tab says so. (Only what a clip is made of: never an address for a data URL.)
  if (action !== "bin") return;
  const clip = res?.clip && typeof res.clip === "object" ? { ...res.clip } : null;
  if (!clip || !["image", "video", "frame", "text", "link", "page"].includes(clip.kind)) return void (await toBar(tab.id, { lines: ["there's nothing there to keep"] }));
  if (clip.dataUrl && !/^data:image\//i.test(clip.dataUrl)) delete clip.dataUrl;
  delete clip.fileBase64;
  const lines = await binAdd(clip).then(
    () => ["kept in your bin"],
    (e) => [`it couldn't be kept · ${barText(e)}`],
  );
  await toBar(tab.id, { lines });
}
chrome.contextMenus.onClicked.addListener((info, tab) => void menuClicked(info, tab).catch(() => {}));
// (the e2e suite clicks the menu through this: Chrome's own menu can't be clicked under Playwright)
globalThis.eyeMenuClicked = menuClicked;

chrome.commands.onCommand.addListener(async (command, tab) => {
  tab = tab ?? (await activeTab());
  if (!tab) return;
  if (command === "record-tab") return recordThisTab(tab);
  // "Open the bar" (no key of its own: you pick one at chrome://extensions/shortcuts) does what the backtick does.
  if (command === "open-bar") return void askTab(tab.id, { type: "bar:open" }).catch(() => {});
  const type = { "eye-mode": "eye-mode", "pick-code": "pick-code" }[command];
  if (type) askTab(tab.id, { type: "menu", action: type, info: {} }).catch((e) => notify("Eye", e.message));
});
// A click on the toolbar icon opens the panel (openPanelOnActionClick), except while Eye records (or Chrome
// asks what to record): then it lands here, and stops (or cancels) it.
chrome.action.onClicked.addListener(() => {
  recRead()
    .then((st) => (st?.active || st?.starting ? stopRecording() : recToolbar(null)))
    .catch(() => {});
});

// ---------- message router ----------
// A content script shares its page's process (a page that takes over its renderer could send
// anything as one), so it gets only what content.js itself sends; everything else is for Eye's
// own pages (the panel, the bar's iframe, the recorder). Some of these check further below.
const CONTENT_OK = new Set([
  "page:settings", // the few settings a page uses (click ripples), read-only
  "captureVisible", // a video frame a canvas can't read: what's on screen there (Eye hidden meanwhile)
  "rec:stop", // the backtick (or "Open the bar") while Eye records
  "rec:state", // a page that loads while Eye records hides at once
  "bar:nonce", // the nonce its bar iframe gets
  "animate:pending", // the Animate hand-off, in the tab Eye opened for it (see animateFrom)
  "animate:chunk",
  "animate:accepted",
  "animate:refused",
]);
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const run = async () => {
    if (!eyePageOf(sender) && !CONTENT_OK.has(msg?.type)) return REFUSED();
    switch (msg?.type) {
      case "state": {
        if (!EYE_PAGES.includes(eyePageOf(sender))) return REFUSED();
        const [d, settings, health] = await Promise.all([destinations(), getSettings(), msg.withHelper ? helperHealth() : null]);
        return { ...d, settings, helper: { running: !!health, connected: sock?.readyState === WebSocket.OPEN, health } };
      }
      case "destinations":
        return destinations();
      case "signIn":
        await auths[msg.app].signIn();
        return { ok: true };
      case "signOut":
        await auths[msg.app].signOut();
        return { ok: true };
      case "send":
        return send(msg);
      case "settings":
        // Reading or changing every setting is for Eye's own pages; a page's content script
        // gets the few it uses (page:settings) and can change none.
        if (!EYE_PAGES.includes(eyePageOf(sender))) return REFUSED();
        return msg.patch ? setSettings(msg.patch) : getSettings();
      case "page:settings":
        return pageSettings(await getSettings());
      case "bin:add":
        return binAdd(msg.clip);
      case "bin:list":
        return (await binAll()).map(publicItem);
      case "bin:remove":
        for (const id of msg.ids || []) await binDelete(id);
        broadcast({ type: "bin:changed" });
        return { ok: true };
      case "bin:update": {
        const it = await binGet(msg.id);
        if (!it) return { ok: false };
        Object.assign(it, msg.patch || {});
        await binPut(it);
        broadcast({ type: "bin:changed" });
        return publicItem(it);
      }
      case "bin:file": {
        // A file from the bin, as a data URL, for previews and downloads in the panel.
        const it = await binGet(msg.id);
        return it?.blob ? { dataUrl: await blobToDataUrl(it.blob) } : { dataUrl: null };
      }
      case "agent:run":
        return startRun({ ...msg, tabId: msg.tabId ?? sender.tab?.id ?? null });
      case "agent:stop":
        return stopRun(msg.runId);
      case "agent:runs":
        // (runs carry what was typed, from every tab: Eye's own pages only)
        if (!EYE_PAGES.includes(eyePageOf(sender))) return REFUSED();
        await loadRuns();
        return [...runs.values()].sort((a, b) => b.startedAt - a.startedAt).map(runSummary);
      case "agent:clear":
        await loadRuns();
        for (const [id, r] of runs) if (!["running", "starting"].includes(r.status) && !r.pending) runs.delete(id);
        saveRuns();
        broadcast({ type: "run:changed" });
        return { ok: true };
      case "helper:status": {
        const health = await helperHealth();
        if (health && sock?.readyState !== WebSocket.OPEN) await connectHelper().catch(() => {});
        return { running: !!health, connected: sock?.readyState === WebSocket.OPEN, health };
      }
      // Sign-in for the agent CLIs (Settings): the helper reads `claude auth status` / `codex login
      // status`, and "Sign in" opens Terminal with their own login. Eye only reads the result.
      case "helper:auth": {
        if (eyePageOf(sender) !== "panel.html") return REFUSED();
        const r = await helperAsk({ type: "auth-status" }, "auth-status");
        if (r.ok === false) return { error: r.error || "Eye's helper couldn't check sign-in" };
        return { claude: r.claude || null, codex: r.codex || null };
      }
      case "helper:login": {
        if (eyePageOf(sender) !== "panel.html") return REFUSED();
        if (!ENGINES.includes(msg.engine)) return { ok: false, error: "sign in to claude or codex" };
        const r = await helperAsk({ type: "auth-login", engine: msg.engine }, "auth-login", 20000);
        return r.opened === true ? { ok: true, opened: true } : { ok: false, opened: false, error: r.error || "Terminal didn't open" };
      }
      case "map:scan": {
        const tabId = msg.tabId ?? (await activeTab())?.id;
        return siteMap(tabId);
      }
      case "map:last": {
        const got = await chrome.storage.session.get(`eye.map.${msg.origin}`).catch(() => ({}));
        return got[`eye.map.${msg.origin}`] || null;
      }
      case "map:check":
        return mapCheck(msg.origin, msg.paths || []);
      case "captureVisible":
        if (!sender.tab || sender.frameId !== 0) return REFUSED();
        return { dataUrl: await captureTab(sender.tab) };
      case "openTab":
        await chrome.tabs.create({ url: msg.url, active: msg.active !== false });
        return { ok: true };
      case "openPanel":
        if (sender.tab) await openPanel(sender.tab, msg.tab);
        return { ok: true };
      case "startOnTab": {
        // The panel's Eye mode and Pick: on the tab you're on.
        if (!["eye-mode", "pick-code"].includes(msg.action)) return { ok: false };
        const tab = await activeTab();
        if (!tab) return { ok: false };
        await askTab(tab.id, { type: "menu", action: msg.action, info: {} });
        return { ok: true };
      }
      case "activeTab": {
        const tab = await activeTab();
        return tab ? { id: tab.id, url: tab.url, title: tab.title, restricted: RESTRICTED.test(tab.url || "") } : null;
      }
      // ----- recording -----
      case "rec:started":
      case "rec:failed":
      case "rec:tick":
      case "rec:ended":
        // (the recorder only)
        if (eyePageOf(sender) !== OFFSCREEN) return REFUSED();
        await recEvent(msg);
        return { ok: true };
      case "rec:stop":
        // The backtick or "Open the bar" in a page (content.js), or Eye's own pages.
        if (!(sender.tab && sender.frameId === 0) && !EYE_PAGES.includes(eyePageOf(sender))) return REFUSED();
        stopRecording().catch(() => {});
        return { ok: true };
      case "rec:state": {
        // (a page that loads while Eye records hides at once)
        const st = await recRead();
        return { on: !!(st?.active || st?.starting) && !st.ending }; // (being put away: pages are being shown Eye again)
      }
      // ----- Send to Animate: content.js in Animate's page, in the tab Eye opened for it (see animateFrom) -----
      case "animate:pending":
      case "animate:chunk":
      case "animate:accepted":
      case "animate:refused": {
        const from = animateFrom(sender);
        if (!from) return REFUSED();
        let r;
        if (msg.type === "animate:pending") r = await animatePending(from);
        else if (msg.type === "animate:chunk") r = msg.tabId === from.tab ? await animateChunk(from, msg.i, msg.n) : null;
        else r = await animateAnswer(from, msg);
        return r || REFUSED();
      }
      // ----- the bar's iframe -----
      case "bar:nonce":
        // content.js names the nonce its bar iframe gets; bar.html runs only with that one, so a
        // site that frames bar.html itself gets an empty page (nothing to click, nothing to read).
        if (!sender.tab || sender.frameId !== 0 || eyePageOf(sender) || !/^[0-9a-f]{16,128}$/.test(String(msg.n || ""))) return REFUSED();
        await setBarNonce(sender.tab.id, String(msg.n));
        return { ok: true };
      case "bar:veiled":
        // (out of the picture for a capture of its tab: see veilBar)
        if (eyePageOf(sender) !== "bar.html" || !sender.tab) return REFUSED();
        barVeiled(sender, msg.id);
        return { ok: true };
      case "bar:hello": {
        if (eyePageOf(sender) !== "bar.html" || !sender.tab) return REFUSED();
        // (its tab, so it knows which bar:deliver is its own)
        return (await takeBarNonce(sender.tab.id, String(msg.n || ""))) ? { ok: true, tabId: sender.tab.id } : { ok: false };
      }
      // your agents (daimon): agents.js. Only Eye's own pages may drive the hub or read the
      // chat — never a content script, which shares its page with the site.
      case "agents:link":
      case "agents:unlink":
      case "agents:state":
      case "agents:command":
      case "agents:answer":
      case "agents:ping":
      case "bar:visible":
      case "bar:send": {
        if (!(AGENT_PAGES[msg.type] || []).includes(eyePageOf(sender))) return REFUSED();
        if (msg.type === "agents:link") return linkAgents(msg);
        if (msg.type === "agents:unlink") return unlinkAgents();
        if (msg.type === "agents:state") return ensureAgents().then(agentsState);
        if (msg.type === "agents:command") {
          await loadRuns();
          return agentsCommand(msg.line, [...runs.values()].map((r) => r.name).filter(Boolean));
        }
        // A bar lives in its page's tab (an iframe), and that's the tab it means; the panel
        // has none of its own (or is itself a tab, in tests), so it names one, else the active one.
        if (msg.type === "bar:send") {
          const tabId = eyePageOf(sender) === "bar.html" && sender.tab ? sender.tab.id : (msg.tabId ?? (await activeTab())?.id ?? null);
          return sendLine({ line: msg.line, chips: msg.chips, tabId, area: msg.area ?? null });
        }
        if (msg.type === "agents:answer") return answerAgents(msg);
        if (msg.type === "agents:ping") await barPing(sender.tab?.id);
        else await barVisible(sender.tab?.id, !!msg.visible);
        return { ok: true };
      }
      default:
        return { error: "unknown message" };
    }
  };
  run()
    .then((r) => reply(r))
    .catch((e) => reply({ error: e?.message || String(e), code: e?.code ?? null }));
  return true;
});

loadRuns();

// ---------- your agents (daimon) ----------
// Which of Eye's own pages sent a message ("panel.html", "bar.html"), or null for anything
// else (a content script's sender.url is the site's page).
function eyePageOf(sender) {
  const base = chrome.runtime.getURL("");
  const url = String(sender?.url || "");
  if (sender?.id !== chrome.runtime.id || !url.startsWith(base)) return null;
  return url.slice(base.length).split(/[?#]/)[0];
}
const EYE_PAGES = ["panel.html", "bar.html"];
// The nonce each tab's bar iframe was given (kept in session storage: the worker may restart between).
const BAR_NONCES = "eye.barNonces";
const barNonces = new Map();
let nonceWrites = Promise.resolve(); // one write at a time (two tabs at once would lose one)
function setBarNonce(tabId, n) {
  if (n) barNonces.set(tabId, n);
  else barNonces.delete(tabId);
  nonceWrites = nonceWrites.then(async () => {
    const all = (await chrome.storage.session.get(BAR_NONCES).catch(() => ({})))[BAR_NONCES] || {};
    if (n) all[tabId] = n;
    else delete all[tabId];
    await chrome.storage.session.set({ [BAR_NONCES]: all }).catch(() => {});
  });
  return nonceWrites;
}
const spentNonces = new Set(); // (so a nonce read back from session storage can't count twice)
const nonceLoads = new Map(); // tabId → the one session-storage read in flight for it
/** Whether `n` is the nonce this tab's bar was given; it works exactly once. */
async function takeBarNonce(tabId, n) {
  if (!n || spentNonces.has(n)) return false;
  if (!barNonces.has(tabId)) {
    // (the worker restarted since content.js named it: every hello for this tab waits on one read)
    if (!nonceLoads.has(tabId))
      nonceLoads.set(
        tabId,
        chrome.storage.session
          .get(BAR_NONCES)
          .then((got) => (got[BAR_NONCES] || {})[tabId] || null, () => null)
          .finally(() => nonceLoads.delete(tabId)),
      );
    const kept = await nonceLoads.get(tabId);
    if (kept && !barNonces.has(tabId) && !spentNonces.has(kept)) barNonces.set(tabId, kept);
  }
  // From here to the end nothing awaits: check and spend in one step.
  if (spentNonces.has(n) || barNonces.get(tabId) !== n) return false;
  spentNonces.add(n);
  if (spentNonces.size > 500) spentNonces.delete(spentNonces.values().next().value);
  setBarNonce(tabId, null);
  return true;
}
const REFUSED = () => ({ ok: false, refused: true, error: "only Eye's panel and bar can do that" });
const AGENT_PAGES = {
  "agents:link": ["panel.html"], // linking happens in Settings only
  "agents:unlink": ["panel.html"],
  "agents:state": EYE_PAGES,
  "agents:command": EYE_PAGES,
  "agents:answer": EYE_PAGES,
  "agents:ping": EYE_PAGES,
  "bar:visible": EYE_PAGES,
  "bar:send": EYE_PAGES, // drives Eye's agents and the hub
};
// The owner key (and everything else in storage.local) stays out of content scripts.
try {
  chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })?.catch?.(() => {});
} catch {
  /* an older Chrome: nothing to restrict with */
}
initAgents({ askHelper: helperAsk, broadcast });
initRec({ RESTRICTED, barText, toBar, binAdd, notify, holdBadge });
initLine({
  loadRuns,
  eyeNames: () => [...runs.values()].map((r) => r.name).filter(Boolean),
  startRun,
  continueRun,
  hubCommand,
  hubAgentName,
  addLine,
  connectHelper,
  helperAsk,
  binGet,
  binAdd,
  fetchBlob,
  fromBase64,
  toBase64,
  fileNameFor,
  adapters,
  getSettings,
  setSettings,
  send,
  openPanel,
  askTab,
  activeTab,
  siteMap,
  broadcast,
  hostOf,
  RESTRICTED,
});
// A tick every 30 s reconnects, so an agent's question still reaches the badge while no page keeps the worker up.
chrome.alarms.onAlarm.addListener((a) => a.name === AGENTS_ALARM && ensureAgents());
// (a hand-off's time ran out while this worker was stopped)
chrome.alarms.onAlarm.addListener((a) => a.name.startsWith(ANIMATE) && animateExpire(Number(a.name.slice(ANIMATE.length))));
chrome.tabs.onRemoved.addListener((tabId) => {
  tabGone(tabId);
  setBarNonce(tabId, null);
  animateStep(() => animateDrop(tabId)).catch(() => {}); // (Animate's tab closed: its hand-off goes with it)
});
chrome.notifications?.onClicked.addListener((id) => id.startsWith("eye-ask-") && chrome.notifications.clear(id).catch(() => {}));
ensureAgents();
recStep(recBoot).catch(() => {});
