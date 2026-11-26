// Eye — recording, in the service worker: ⌥⇧R or the toolbar icon's "Record this tab" (this tab,
// straight away) · /record (Chrome's picker of tabs, windows and screens). The recorder itself is
// offscreen.js; what's being recorded lives in session storage, so a worker that was stopped carries
// on (recBoot). background.js wires in the rest (initRec) and routes the recorder's messages here.
import { REC_MAX_MS, REC_PICK_WAIT_MS, MIC_NOT_ALLOWED, recTime } from "./lib/rec.js";
import { sleep, idbReq } from "./lib/util.js";

/**
 * What lives in background.js (and agents.js), wired in once at the worker's start:
 *   RESTRICTED (pages Chrome keeps extensions out of) · barText(e) · toBar(tabId, {lines, chips})
 *   binAdd(clip, {blob, thumb}) · notify(title, message) · holdBadge(on) (agents.js: the badge shows the time)
 */
const d = {};
export function initRec(deps) {
  Object.assign(d, deps);
}

// ----- recording: ⌥⇧R or the toolbar icon's "Record this tab" (this tab, straight away) · /record (Chrome's picker) -----
// The recorder is an offscreen document (offscreen.js): Chrome may stop this worker at any time and
// leaves that document alone. What's being recorded is in session storage (REC), so a worker that was
// stopped carries on: the recorder's tick each second wakes it, and the badge goes on counting.
// From the moment a recording is asked for (while Chrome's picker is up, too) Eye draws nothing in any
// page: content.js hides its <eye-ui>s and the bar's agent lines wait for the end. The toolbar icon stops
// it instead of opening the panel, and the badge shows the time once it's going. ⌥⇧R, the toolbar icon
// (or its menu), the backtick and the "Open the bar" command all stop it; while Chrome's picker is up
// they cancel it (closing the recorder drops the picker). The file goes to the bin, its chip to the bar.
// tabCapture hands out a tab's stream only after a Chrome-level invocation (a Chrome shortcut, the
// toolbar icon or its menu), so that's ⌥⇧R. /record goes through Chrome's own picker of tabs, windows
// and screens: getDisplayMedia in the offscreen document (a stream chrome.desktopCapture picks from a
// worker is tied to the tab it was asked from, and the offscreen document can't open it).
// Every change of state takes its turn (recStep), endings included, and the state is cleared last: a
// start waits for the ending before it, and a worker stopped half-way finds what it still has to undo.
const REC = "eye.rec"; // session: {active, source, tabId, startedAt, id, badgeWas} · until it starts {starting, id, source, tabId, at} · (ending: being put away)
const REC_HIDDEN = "eye.recHidden"; // session: pages were told to hide and haven't all been told to show again
const REC_LIMITS = "eye.recLimits"; // session: {pickWaitMs, maxMs} (tests shorten them; only Eye's own pages can write here)
const REC_DONE = "recording attached · it's in your bin too";
const REC_ASK = "Chrome asks what to record · ` stops it";
const REC_TAB_WAIT = 20000; // a tab's recording that hasn't started in this long won't
export const OFFSCREEN = "offscreen.html";
const actionTitle = () => chrome.runtime.getManifest().action?.default_title || "Eye";

let recMem; // REC as this worker last read or wrote it (undefined: not read yet)
export async function recRead() {
  if (recMem === undefined) recMem = (await chrome.storage.session.get(REC).catch(() => ({})))[REC] || null;
  return recMem;
}
function recWrite(st) {
  recMem = st || null;
  return (st ? chrome.storage.session.set({ [REC]: st }) : chrome.storage.session.remove(REC)).catch(() => {});
}
let recQueue = Promise.resolve();
export function recStep(fn) {
  const step = recQueue.then(fn);
  recQueue = step.catch(() => {});
  return step;
}
// One ending at a time, in turn with the rest (a stop asked for twice is the same stop).
let recEnding = null;
const recEnd = (fn) => (recEnding ||= recStep(fn).finally(() => (recEnding = null)));
const recWaits = new Map(); // start id → resolve({ok, error?, cancelled?}), while this worker waits to hear how it went
const hhmm = (t) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
export const recFailLine = (r) => (r.cancelled ? "no recording · nothing was picked" : `no recording · ${d.barText(r.error || "it didn't start")}`);
async function recLimits() {
  const got = (await chrome.storage.session.get(REC_LIMITS).catch(() => ({})))[REC_LIMITS] || {};
  const ms = (v, d) => (Number(v) >= 1000 ? Number(v) : d);
  return { pickWaitMs: ms(got.pickWaitMs, REC_PICK_WAIT_MS), maxMs: ms(got.maxMs, REC_MAX_MS) };
}
/** Whether Eye may use the mic (it can't ask from the recorder: Settings does, once). */
const micAllowed = () => navigator.permissions.query({ name: "microphone" }).then((p) => p.state === "granted", () => false);

// The recorder: one offscreen document, made for a recording and closed after it.
const offscreenOpen = async () => (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [chrome.runtime.getURL(OFFSCREEN)] }).catch(() => [])).length > 0;
let offscreenMaking = null;
async function ensureOffscreen() {
  if (await offscreenOpen()) return;
  await (offscreenMaking ||= chrome.offscreen
    .createDocument({ url: OFFSCREEN, reasons: ["USER_MEDIA", "DISPLAY_MEDIA"], justification: "Records the tab, window or screen you asked Eye to record." })
    .catch(async (e) => {
      if (!(await offscreenOpen())) throw e; // (one made meanwhile is the one)
    })
    .finally(() => (offscreenMaking = null)));
}
async function closeOffscreen() {
  if (await offscreenOpen()) await chrome.offscreen.closeDocument().catch(() => {});
}
const recorder = (msg) => chrome.runtime.sendMessage({ ...msg, target: "offscreen" });
const recorderNow = async () => ((await offscreenOpen()) ? recorder({ type: "rec:status" }).catch(() => null) : null);

/** Every page's Eye hides (on) or shows again. */
async function recToPages(on) {
  if (on) await chrome.storage.session.set({ [REC_HIDDEN]: true }).catch(() => {});
  const tabs = (await chrome.tabs.query({}).catch(() => [])).filter((t) => t.id != null && /^https?:/.test(t.url || ""));
  await Promise.all(tabs.map((t) => Promise.race([chrome.tabs.sendMessage(t.id, { type: "rec", on }, { frameId: 0 }).catch(() => null), sleep(700)])));
  if (!on) await chrome.storage.session.remove(REC_HIDDEN).catch(() => {});
}
/** The toolbar icon: "starting" (Chrome's picker is up) and "on" (recording) take a click to stop; off, a click opens the panel. */
export async function recToolbar(mode) {
  const on = mode === "starting" || mode === "on";
  await chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: !on }).catch(() => {});
  const title = mode === "on" ? "Eye · recording · click to stop" : mode === "starting" ? "Eye · Chrome asks what to record · click to stop" : actionTitle();
  await chrome.action.setTitle({ title }).catch(() => {});
  chrome.contextMenus.update("eye-record", { title: on ? "Stop recording" : "Record this tab" }, () => void chrome.runtime.lastError);
  if (mode === "on") {
    chrome.action.setBadgeBackgroundColor({ color: "#111" }).catch(() => {});
    chrome.action.setBadgeTextColor?.({ color: "#fff" }).catch(() => {});
  }
}

/**
 * Starts a recording → {ok} once it's going · {ok:false, error, cancelled?}. "tab": `tabId`, with its
 * sound (only after ⌥⇧R or the toolbar). "picker": Chrome's picker (`screens`: it opens on the screens);
 * `tabId` is then the tab whose bar asked. `mic`: your mic too (only once it's allowed). One at a time.
 */
export async function startRecording({ source = "tab", tabId = null, mic = false, screens = false } = {}) {
  if (source !== "tab" && source !== "picker") return { ok: false, error: "there's nothing to record" };
  const begun = await recStep(async () => {
    const st = await recRead();
    if (st?.active) return { ok: false, error: "already recording · ` or ⌥⇧R stops it" };
    if (st?.starting && (await recorderNow())?.starting) return { ok: false, error: "Chrome is asking what to record" };
    let streamId = null;
    if (source === "tab") {
      const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null;
      if (!tab) return { ok: false, error: "that tab is closed" };
      if (d.RESTRICTED.test(tab.url || "")) return { ok: false, error: "Chrome doesn't let Eye record this kind of page" };
      try {
        streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      } catch (e) {
        return { ok: false, error: /invoked|activeTab/i.test(e?.message || "") ? "Chrome lets Eye record a tab from ⌥⇧R or the toolbar icon" : d.barText(e) };
      }
    }
    await recFiles("readwrite", (s) => idbReq(s.clear())).catch(() => {}); // (what an earlier recording left: nobody will take it now)
    const id = crypto.randomUUID();
    await recWrite({ starting: true, id, source, tabId, at: Date.now() });
    await recToolbar("starting");
    await recToPages(true); // (out of every page before anything is captured: clean from the first frame)
    return { ok: true, id, streamId };
  });
  if (!begun.ok) return begun;
  const outcome = new Promise((resolve) => recWaits.set(begun.id, resolve));
  const fail = (error) => recStep(() => recFailed({ id: begun.id, error }));
  if (source === "tab") setTimeout(() => recWaits.has(begun.id) && fail("Chrome didn't start recording the tab"), REC_TAB_WAIT);
  try {
    await ensureOffscreen();
    // Stopped (cancelled) while the recorder was being made: it goes again, and Chrome's picker never shows.
    if (!recWaits.has(begun.id)) {
      if (!recWaits.size) await closeOffscreen();
      return outcome;
    }
    const ack = await recorder({ type: "rec:start", id: begun.id, source, streamId: begun.streamId, mic: !!mic, screens: !!screens, ...(await recLimits()) });
    if (!ack?.ok) throw new Error("Eye's recorder didn't answer");
  } catch (e) {
    fail(d.barText(e));
  }
  return outcome;
}

// What the recorder says (offscreen.js): it started, it couldn't, the time, it's over (asked to stop, by itself, at its longest).
export function recEvent(msg) {
  if (msg.type === "rec:started") return recStep(() => recStarted(msg));
  if (msg.type === "rec:failed") return recStep(() => recFailed(msg));
  if (msg.type === "rec:tick") return recTick(msg);
  if (msg.type === "rec:ended") return recEnd(() => recEndedItself(msg));
}
async function recStarted({ id, startedAt }) {
  const st = await recRead();
  if (!st || st.id !== id) return void recorder({ type: "rec:stop", discard: true }).catch(() => {}); // (one nobody waits for any more)
  if (!st.starting) return;
  const at = Number(startedAt) || Date.now();
  const badgeWas = await chrome.action.getBadgeText({}).catch(() => "");
  d.holdBadge(true);
  await recWrite({ active: true, source: st.source, tabId: st.tabId, startedAt: at, id, badgeWas });
  await recToolbar("on");
  await chrome.action.setBadgeText({ text: recTime(Date.now() - at) }).catch(() => {});
  recWaits.get(id)?.({ ok: true });
  recWaits.delete(id);
}
/** A start that didn't (refused, cancelled, given up on): Eye back on every page, and the bar that asked says why. */
async function recFailed({ id, error, cancelled = false }) {
  const st = await recRead();
  const mine = st?.id === id && !!st.starting; // (not another recording's, nor one that started after all)
  if (mine) await recReleaseNow(st);
  const out = { ok: false, error: error || "it didn't start", cancelled: !!cancelled };
  const waiting = recWaits.get(id);
  recWaits.delete(id);
  if (waiting) waiting(out);
  // (this worker was stopped since the start was asked for: nobody else is there to say)
  else if (mine && st.tabId != null) await d.toBar(st.tabId, { lines: [recFailLine(out)] });
}
/** While Chrome's picker is still up: closing the recorder drops it, and nothing was recorded. */
async function recCancel(st) {
  await closeOffscreen();
  await recFailed({ id: st.id, error: "stopped before it started" });
  return { itemId: null };
}
async function recTick({ id, ms }) {
  const st = await recRead();
  // (its start went unheard: this worker was stopped meanwhile)
  if (st?.starting && st.id === id) return recStep(() => recStarted({ id, startedAt: Date.now() - (Number(ms) || 0) }));
  if (!st?.active || st.ending || st.id !== id) return;
  d.holdBadge(true); // (again, for a worker that restarted)
  await chrome.action.setBadgeText({ text: recTime(ms) }).catch(() => {});
}
async function recEndedItself(msg) {
  const st = await recRead();
  if (!st?.active || st.ending || st.id !== msg.id) return { itemId: null };
  return recFinish(st, msg);
}

/** Stops the recording → {itemId} (null: nothing was recorded, or it couldn't be kept); its chip goes to its tab's bar. While Chrome's picker is up, cancels it. */
export function stopRecording() {
  return recEnd(async () => {
    const st = await recRead();
    if (st?.starting) return recCancel(st);
    if (!st?.active || st.ending) return { itemId: null };
    const res = await recorder({ type: "rec:stop" }).catch(() => null);
    return recFinish(st, res || { ok: false, error: "Eye's recorder stopped answering" });
  });
}
/** ⌥⇧R and the toolbar's "Record this tab": records the tab straight away, or stops (or cancels) what's going. */
export async function recordThisTab(tab) {
  const st = await recRead();
  if (st?.active || st?.starting) return stopRecording();
  if (tab?.id == null) return;
  const r = await startRecording({ source: "tab", tabId: tab.id });
  if (r.ok) return;
  if (d.RESTRICTED.test(tab.url || "")) d.notify("Eye", r.error);
  else await d.toBar(tab.id, { lines: [recFailLine(r)] });
}

/** After a recording (in its turn): the file into the bin, Eye back on every page, the chip and a line to the bar it's for. */
async function recFinish(st, res) {
  let chip = null;
  let notes = [];
  let why = null;
  try {
    if (!res?.ok) throw new Error(res?.error || "the recording was lost");
    ({ chip, notes } = await recKeep(st));
  } catch (e) {
    why = d.barText(e);
  }
  await recReleaseNow(st);
  const lines = chip ? [REC_DONE, ...notes] : [`no recording · ${why}`];
  // (a picked one may show another window, or the screen: it goes to Eye's own bar, never into a page)
  if (st.tabId != null) await d.toBar(st.tabId, { lines, chips: chip ? [chip] : [] });
  return { itemId: chip?.clip.itemId ?? null };
}
/**
 * Puts everything back (call it in a step): the badge and the toolbar icon as they were, pages show Eye,
 * the recorder goes, and only then the state.
 */
async function recReleaseNow(st) {
  if (st) await recWrite({ ...st, ending: true }); // (the time stops counting; the state itself goes last)
  if (st?.active) await chrome.action.setBadgeText({ text: st.badgeWas || "" }).catch(() => {});
  d.holdBadge(false); // (what's waiting, counted again)
  await recToolbar(null);
  await recToPages(false);
  await closeOffscreen();
  await recWrite(null);
}

// The file offscreen.js left in IndexedDB "eye-rec", under the recording's id: {blob, ms, thumb, w, h, notes}.
const recDb = () =>
  new Promise((resolve, reject) => {
    const q = indexedDB.open("eye-rec", 1);
    q.onupgradeneeded = () => q.result.createObjectStore("files");
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
async function recFiles(mode, fn) {
  const d = await recDb();
  try {
    return await fn(d.transaction("files", mode).objectStore("files"));
  } finally {
    d.close();
  }
}
/** The recording into the bin → {chip, notes}. The file leaves "eye-rec" only once the bin holds it. */
async function recKeep(st) {
  const file = await recFiles("readonly", (s) => idbReq(s.get(st.id)));
  if (!(file?.blob instanceof Blob) || !file.blob.size) throw new Error("the recording was lost");
  const tab = st.source === "tab" && st.tabId != null ? await chrome.tabs.get(st.tabId).catch(() => null) : null;
  const shown = tab && /^https?:/.test(tab.url || "") ? tab : null;
  const title = `Recording ${hhmm(st.startedAt || Date.now())}`;
  const item = await d.binAdd(
    { kind: "video", title, pageUrl: shown?.url || null, pageTitle: shown?.title || null, width: file.w || null, height: file.h || null },
    { blob: file.blob, thumb: file.thumb ? { thumb: file.thumb, w: file.w, h: file.h } : null },
  );
  await recFiles("readwrite", (s) => idbReq(s.delete(st.id))).catch(() => {});
  const clip = { kind: "video", itemId: item.id, title, mime: item.mime, width: item.width, height: item.height, pageUrl: item.pageUrl, pageTitle: item.pageTitle, siteName: item.siteName };
  return { chip: { id: `rec-${item.id}`, kind: "recording", title, thumb: item.thumb || null, clip }, notes: Array.isArray(file.notes) ? file.notes.map(String) : [] };
}

/** A worker that starts (in its turn): it carries on with what's going, or finishes what ended while no worker listened. */
export async function recBoot() {
  const st = await recRead();
  // What an earlier recording left in "eye-rec" (its bin copy failed, or it was never taken): only this one's file stays.
  for (const key of await recFiles("readonly", (s) => idbReq(s.getAllKeys())).catch(() => []))
    if (key !== st?.id) await recFiles("readwrite", (s) => idbReq(s.delete(key))).catch(() => {});
  if (!st) {
    // (no recording: the toolbar icon opens the panel, and a page still hidden shows Eye again)
    if ((await chrome.storage.session.get(REC_HIDDEN).catch(() => ({})))[REC_HIDDEN]) await recToPages(false);
    return recToolbar(null);
  }
  if (st.ending) return void (await recReleaseNow(st)); // (a worker stopped while it put one away)
  const now = await recorderNow();
  if (st.starting) {
    if (now?.id === st.id && now.starting) return; // (Chrome's picker is still up)
    if (now?.id === st.id && now.active) return recStarted({ id: st.id, startedAt: Date.now() });
    // It didn't start while no worker listened: say why (the recorder remembers), to the bar that asked.
    const why = now?.failed?.id === st.id ? now.failed : { error: "it didn't start" };
    return recFailed({ id: st.id, error: why.error, cancelled: why.cancelled });
  }
  if (now?.id === st.id && now.active) return void d.holdBadge(true);
  if (now?.id === st.id && now.stopping) return; // (it says rec:ended when the file is kept)
  // The recorder isn't recording this any more: what it kept (if anything) goes to the bin.
  recEnd(async () => {
    const cur = await recRead();
    if (!cur?.active || cur.ending || cur.id !== st.id) return { itemId: null }; // (finished meanwhile)
    return recFinish(cur, { ok: true });
  });
}

/** /record · /record screen · /record mic (SLASH.record): Chrome's picker, not waited for. */
export async function recordSlash(arg, ctx) {
  const how = arg.trim().toLowerCase();
  if (how && how !== "screen" && how !== "mic") return { lines: ["/record, /record screen or /record mic"] };
  if ((await recRead())?.active) return { lines: ["already recording · ` or ⌥⇧R stops it"] };
  const tabId = ctx.tabId ?? null;
  // The mic only once Eye is allowed it (the recorder can't ask): never promised otherwise.
  const mic = how === "mic" && (await micAllowed());
  // Not waited for: Chrome's picker waits on you, and other lines shouldn't wait behind it.
  startRecording({ source: "picker", tabId, mic, screens: how === "screen" }).then((r) => {
    if (!r.ok && tabId != null) d.toBar(tabId, { lines: [recFailLine(r)] });
  });
  if (how === "mic" && !mic) return { lines: [MIC_NOT_ALLOWED, REC_ASK] };
  return { lines: [mic ? "Chrome asks what to record · your mic too · ` stops it" : REC_ASK] };
}
