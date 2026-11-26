// Eye — the bar's line, in the service worker: one line from a bar (bar:send) with
// what's attached to it, routed to Eye's own agents, your daimon agents or a slash command; the
// target (whom a plain line goes to); the SLASH registry and the commands that are about the line
// itself (/new /bin /save /edit /code /map /theme /help); and what a line's chips become: a run's
// clips, a daimon message with files, a bin item. background.js wires in the rest (initLine), the
// way agents.js is wired: nothing here reaches into the worker but through `d`.
import { route, composeHubMessage } from "./lib/route.js";
import { SEND_MAX, HANDOFF_ITEM_MAX, sendBudget, helperReason, mediaNote } from "./lib/handoff.js";

/**
 * What lives in background.js (and agents.js), wired in once at the worker's start:
 *   loadRuns() · eyeNames() → names of Eye's runs · startRun(opts) · continueRun(opts)
 *   hubCommand(typed) · hubAgentName(name) · addLine(line)            (agents.js)
 *   connectHelper() · helperAsk(msg, replyType, ms)
 *   binGet(id) · binAdd(clip) · fetchBlob(url, max) · fromBase64(b64, mime) · toBase64(bytes) · fileNameFor(clip, mime)
 *   adapters · getSettings() · setSettings(patch) · send(msg)
 *   openPanel(tab, name) · askTab(tabId, msg) · activeTab() · siteMap(tabId) · broadcast(msg) · hostOf(url) · RESTRICTED
 */
const d = {};
export function initLine(deps) {
  Object.assign(d, deps);
}

/** A line's text cut to `n` characters (an ellipsis when it was longer). */
export const clipText = (t, n) => (String(t).length > n ? `${String(t).slice(0, n - 1)}…` : String(t));

// ---------- the bar's line (bar:send) ----------
// One line from the bar, with what's attached to it (chips), routed by lib/route.js:
// plain text goes to the current target (a new Eye agent when there is none), `@NAME`
// picks who, daimon's slash forms go to the hub, Eye's own slash commands to SLASH.
// Chip = {id, kind: image|video|text|element|shot|recording|file, title, thumb?, clip}
const TARGET = "eye.target"; // local: {name|null, at}
const TARGET_IDLE = 30 * 60 * 1000; // after this long without a line to it, a plain line starts fresh
const EYE_NAME = /^EYE·\d+$/;
const MEDIA_CHIPS = new Set(["image", "video", "shot", "recording", "file"]);

// The target is read and written one step at a time, in the order asked (a run that fails to
// start clears it after the line that started it set it, never before).
let targetQueue = Promise.resolve();
function targetStep(fn) {
  const step = targetQueue.then(fn);
  targetQueue = step.catch(() => {});
  return step;
}
// Every bar follows the target (a later failure or refusal can clear what bar:send answered).
const writeTarget = (name) =>
  chrome.storage.local.set({ [TARGET]: { name: name || null, at: Date.now() } }).then(() => d.broadcast({ type: "target:changed", target: name || null }));
const getTarget = () =>
  targetStep(async () => {
    const t = (await chrome.storage.local.get(TARGET))[TARGET];
    if (!t?.name) return null;
    if (!(Date.now() - (Number(t.at) || 0) < TARGET_IDLE)) {
      await writeTarget(null);
      return null;
    }
    return t.name;
  });
const setTarget = (name) => targetStep(() => writeTarget(name));
/** Clears the target if it's `name` → whether it was. */
const dropTarget = (name) =>
  targetStep(async () => {
    const t = (await chrome.storage.local.get(TARGET))[TARGET];
    if (!name || t?.name !== name) return false;
    await writeTarget(null);
    return true;
  });

/**
 * Eye's own slash commands: `/cmd arg` → await SLASH[cmd](arg, {tabId, chips, target, line,
 * area}) → {lines?, chips?}. `chips` is what the bar should hold afterwards (left out: the
 * chips it sent, untouched; a handler that throws leaves them too). `area`: the box an area
 * shot was dragged to (see /shot).
 * (daimon's forms, /yes /no /who …, never get here: route() sends them to the hub.)
 * A handler runs inside the line queue, so it must never call sendLine (that would wait on itself).
 * The handlers themselves are under "Eye's slash commands" below.
 */
const SLASH = Object.create(null);
SLASH.new = async () => {
  await setTarget(null);
  return { lines: ["the next line starts a new Eye agent"] };
};

const lineId = () => `y${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

// Lines are handled one at a time, in the order they came, from every tab (they share the
// target): a second quick line sees the agent the first one started.
let lineQueue = Promise.resolve();
function sendLine(msg) {
  const next = lineQueue.then(() => sendLineNow(msg));
  lineQueue = next.catch(() => {});
  return next;
}
/**
 * Runs `fn` once the line being answered now (and every line before it) is done: for work a slash
 * command starts that no later line should wait for (/animate gathering files and opening Animate).
 */
const afterLine = (fn) => lineQueue.then(fn);

/**
 * → {target, lines, you, chips?}: who the bar now talks to, what to show under the line, the
 * line itself as a ChatLine ({who: "YOU", kind: "you"}), and (after a slash command) the chips
 * the bar should hold. The YOU line goes back to the bar that sent it only — it is neither
 * broadcast nor kept — so another tab's bar never shows what you typed here. What agents
 * answer arrives as chat:line broadcasts, as ever.
 */
async function sendLineNow({ line, chips, tabId, area = null }) {
  await d.loadRuns();
  const typed = String(line ?? "").trim();
  chips = (Array.isArray(chips) ? chips : []).filter((c) => c && typeof c === "object");
  const you = typed ? { id: lineId(), at: Date.now(), who: "YOU", text: typed, kind: "you" } : null;
  let target = await getTarget();
  const eyeNames = d.eyeNames();
  if (target && EYE_NAME.test(target) && !eyeNames.includes(target)) target = null; // that run was cleared
  const r = route(typed, { target, eyeNames });
  const answer = (lines = [], extra = {}) => ({ target, lines, you, ...extra });
  const aim = async (name) => {
    target = name;
    await setTarget(name);
  };
  const notes = [];
  try {
    switch (r.to) {
      case "empty":
        return { target, lines: typed ? ["@NAME and then what to tell it"] : chips.length ? ["say what to do with it"] : [], you: null };
      case "eye-gone":
        return answer([`${r.name} isn't here any more · /new starts a new one`]);
      case "eye-new": {
        const run = await d.startRun({ prompt: r.text, ...runChips(chips), tabId, includePage: true, notes });
        if (run.status !== "error") await aim(run.name); // (one that couldn't even be sent isn't a conversation)
        return answer(notes);
      }
      case "eye": {
        await aim(r.name);
        if (!r.text && !chips.length) return answer([`talking to ${r.name}`]);
        const out = await d.continueRun({ name: r.name, prompt: r.text, tabId, chips, notes });
        return answer(out?.queued ? [`${r.name} is working · this goes next`] : notes);
      }
      case "hub": {
        const at = /^@(\S+)\s*([\s\S]*)$/.exec(r.typed); // to one agent (else `all …` or a slash form)
        const name = at ? d.hubAgentName(at[1]) : null;
        if (at && !at[2] && !chips.length) {
          if (!name) return answer((await d.hubCommand(r.typed)).lines);
          await aim(name);
          return answer([`talking to ${name}`]);
        }
        const out = chips.length && (at || /^all\s/i.test(r.typed)) ? await hubWithChips(r.typed, chips, tabId) : await d.hubCommand(r.typed);
        if (name) await aim(name);
        return answer(out.lines || []);
      }
      case "slash": {
        const fn = r.cmd ? SLASH[r.cmd] : null;
        if (!fn) return answer(["not a command · /help"], { chips });
        let out;
        try {
          out = (await fn(r.arg, { tabId, chips, target, line: typed, area })) || {};
        } catch (e) {
          return answer([e?.message || String(e)], { chips }); // (what was attached stays attached)
        }
        target = await getTarget();
        return answer(out.lines || [], { chips: Array.isArray(out.chips) ? out.chips : chips });
      }
      default:
        return answer();
    }
  } catch (e) {
    return answer([...notes, e?.message || String(e)]);
  }
}


/** Chips as startRun takes them: every clip (named after its chip if it has no title), and a picked element as the run's element. */
function runChips(chips) {
  const clips = chips.filter((c) => c.clip && typeof c.clip === "object").map((c) => ({ ...c.clip, title: c.clip.title || c.title || null }));
  const el = chips.find((c) => c.kind === "element" && c.clip)?.clip;
  const element = el ? { selector: el.selector || null, label: el.title || el.selector || null, html: el.html || el.text || null } : null;
  return { clips, element };
}

/**
 * `@NAME words` (or `all words`) with chips, for a daimon agent: one text message (≤4000,
 * see composeHubMessage) with the page, selected text, a picked element, and the media as
 * files the helper saves on this Mac (~/Eye/handoff/<id>/), at most SEND_MAX in one message.
 * What can't go as a file goes as its address, and the bar names everything that didn't go
 * as a file (mediaNote) and why.
 */
async function hubWithChips(typed, chips, tabId) {
  const m = /^(@\S+|all)\s*([\s\S]*)$/i.exec(typed);
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null;
  const page = tab && !d.RESTRICTED.test(tab.url || "") ? { url: tab.url, title: tab.title || "" } : null;
  const selection = chips.filter((c) => c.kind === "text" && c.clip?.text).map((c) => String(c.clip.text)).join("\n\n") || null;
  const el = chips.find((c) => c.kind === "element" && c.clip)?.clip;
  const element = el ? { selector: el.selector || "", html: el.html || el.text || "" } : null;
  const media = chips.filter((c) => MEDIA_CHIPS.has(c.kind) && c.clip);
  const files = [];
  const links = [];
  const outcomes = [];
  if (media.length) {
    // The helper first: without it there's no point reading (or holding) any file.
    let reason = null;
    try {
      await d.connectHelper();
    } catch (e) {
      reason = helperReason(e);
    }
    const budget = sendBudget(SEND_MAX, HANDOFF_ITEM_MAX);
    const items = [];
    for (const c of media) items.push(await handoffItem(c.clip, reason ? null : budget)); // one at a time
    let paths = [];
    if (!reason && items.some((it) => it.dataBase64)) {
      try {
        const res = await d.helperAsk({ type: "handoff", id: crypto.randomUUID(), items }, "handoff", 60000);
        if (res?.ok) paths = res.paths || [];
        else reason = helperReason(new Error(res?.error || "no answer"));
      } catch (e) {
        reason = helperReason(e);
      }
    }
    media.forEach((c, i) => {
      const it = items[i];
      const name = c.title || c.clip.title || c.kind;
      if (typeof paths[i] === "string") {
        files.push({ path: paths[i], sourceUrl: it.url });
        return outcomes.push({ name, as: "file" });
      }
      if (it.url) links.push(it.url);
      outcomes.push({ name, as: it.url ? "link" : "lost", why: it.tooBig ? "too big to send at once" : reason });
    });
  }
  const text = [m[2].trim(), ...links.map((u) => `Media: ${u}`)].filter(Boolean).join("\n");
  const out = await d.hubCommand(`${m[1]} ${composeHubMessage({ text, page, selection, files, element })}`);
  const note = mediaNote(outcomes);
  return { lines: [...(out.lines || []), ...(note ? [note] : [])] };
}

/**
 * A media clip as the helper's hand-off takes it: its address, and its bytes when Eye can get
 * them and `budget` still takes them (no budget: the helper isn't there, so nothing is read).
 */
async function handoffItem(clip, budget) {
  const url = [clip.src, clip.url].find((u) => /^https?:/i.test(u || "")) || null;
  const item = { url };
  if (!budget) return item;
  let blob = null;
  try {
    if (/^data:/i.test(clip.dataUrl || "")) blob = await (await fetch(clip.dataUrl)).blob();
    else if (clip.fileBase64) blob = d.fromBase64(clip.fileBase64, clip.mime);
    else if (clip.itemId) blob = (await d.binGet(String(clip.itemId)))?.blob || null; // (a screenshot, kept in the bin)
    else if (url) blob = await d.fetchBlob(url, HANDOFF_ITEM_MAX);
  } catch {
    blob = null;
  }
  if (!blob) return item;
  if (!budget.take(blob.size)) return { ...item, tooBig: true };
  item.mime = blob.type || clip.mime || "application/octet-stream";
  item.name = d.fileNameFor(clip, item.mime);
  item.dataBase64 = d.toBase64(new Uint8Array(await blob.arrayBuffer()));
  return item;
}


// ---------- Eye's slash commands ----------
// The SLASH registry is above. Each handler answers with lines for the bar and, when it changes
// them, the chips the bar holds afterwards. Here: /new /bin /save /edit /code /map /theme /help;
// /shot, /animate (background.js) and /record (recording.js) add themselves.
// An error or a note as a bar line: no full stop at the end, a small first letter unless it's a name.
const NAMES = /^(Eye|Chrome|Storyboardmore|BRN|Animate|Icarus|Claude|Codex)\b/;
function barText(s) {
  const t = String(s?.message ?? s ?? "").trim().replace(/\.$/, "");
  return !t || NAMES.test(t) || /^[A-Z]{2,}\b/.test(t) ? t : t[0].toLowerCase() + t.slice(1);
}
const tabOf = async ({ tabId }) => (tabId != null ? chrome.tabs.get(tabId).catch(() => null) : d.activeTab());
const withClips = (chips) => chips.filter((c) => c?.clip && typeof c.clip === "object");

/**
 * Lines and chips for one tab's bar, after its line was answered (a full-page shot finishing): to
 * its iframe, from the worker (bar.html knows its tab, and takes these only from the worker).
 */
async function toBar(tabId, { lines = [], chips = [] }) {
  const msg = { type: "bar:deliver", tabId, lines, chips };
  d.broadcast(msg);
}

// ----- keeping and sending what's attached: /bin · /save sbm|brn [board name] -----
/** The bin item for a chip → its id (a screenshot is in the bin already; anything else goes in now). */
async function chipItem(chip) {
  const clip = chip.clip;
  if (clip.itemId) {
    const it = await d.binGet(String(clip.itemId)).catch(() => null);
    if (it) return it.id;
    throw new Error("it isn't in your bin any more");
  }
  if (chip.kind === "element") {
    const html = clip.html || clip.text || "";
    return (await d.binAdd({ kind: "code", text: html, selector: clip.selector || null, title: clip.title || chip.title || clip.selector || "A piece of the page", pageUrl: clip.pageUrl || null, pageTitle: clip.pageTitle || null })).id;
  }
  const c = { ...clip, title: clip.title || chip.title || null };
  if (c.dataUrl && !/^data:/i.test(c.dataUrl)) delete c.dataUrl; // (only bytes a chip carries, never an address to fetch)
  return (await d.binAdd(c)).id;
}

const chipName = (c) => clipText(String(c.title || c.clip?.title || c.clip?.fileName || c.kind || "it").trim(), 40);

SLASH.bin = async (_arg, ctx) => {
  const list = withClips(ctx.chips);
  if (!list.length) {
    const tab = await tabOf(ctx);
    if (tab) await d.openPanel(tab, "bin");
    return { lines: ["attach something first · your bin is in Eye's panel"] };
  }
  const left = new Set(); // (what couldn't go in stays attached)
  const why = new Set();
  for (const c of list) {
    try {
      await chipItem(c);
    } catch (e) {
      left.add(c);
      why.add(`${chipName(c)} couldn't be kept · ${barText(e)}`);
    }
  }
  const kept = list.length - left.size;
  return { lines: [...(kept ? [kept === 1 ? "kept in your bin" : `${kept} kept in your bin`] : []), ...why], chips: ctx.chips.filter((c) => left.has(c) || !list.includes(c)) };
};

/** Where /save sends: the board named (made when there's none by that name), else the last one used there, else that app's default. */
async function saveTarget(app, name) {
  const a = await d.adapters[app].destinations();
  if (app === "sbm" && !a.signedIn) throw new Error("sign in to Storyboardmore first · Eye's panel, Settings");
  if (app === "brn" && a.needsIdentity) {
    const who = (await d.getSettings()).identity;
    if (!who?.name || !who?.email) throw new Error("add your name and email in Settings first · BRN's inbox asks who sent it");
  }
  const list = (a.destinations || []).filter((d) => d.id !== "new");
  const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (name) {
    const hit = list.find((d) => norm(d.label) === norm(name));
    if (hit) return { destination: `${app}:${hit.id}`, label: hit.label };
    if (!a.canCreate) throw new Error(app === "brn" ? `BRN has no collection called “${name}” · only an admin can make one` : `there's no storyboard called “${name}”`);
    return { destination: `${app}:new`, newName: name, label: name, made: app === "sbm" ? "a new storyboard" : "a new collection" };
  }
  const last = String((await d.getSettings()).lastDestination || "");
  const lastId = last.startsWith(`${app}:`) ? last.slice(app.length + 1) : null;
  const pick = list.find((d) => d.id === lastId) || list.find((d) => d.id === a.defaultId) || list[0];
  if (!pick) throw new Error(app === "sbm" ? "make a storyboard first · /save sbm and a name" : "BRN has nowhere to save to");
  return { destination: `${app}:${pick.id}`, label: pick.label };
}
SLASH.save = async (arg, ctx) => {
  const m = /^(sbm|storyboardmore|brn)(?:\s+([\s\S]*))?$/i.exec(arg);
  if (!m) return { lines: ["/save sbm or /save brn, then a board's name if you like"] };
  const app = m[1].toLowerCase() === "brn" ? "brn" : "sbm";
  const list = withClips(ctx.chips);
  if (!list.length) return { lines: ["attach something first"] };
  const where = await saveTarget(app, (m[2] || "").trim());
  // Each goes through the bin, so it keeps its file and where it went (sentTo). One that doesn't go
  // stays attached holding its bin item, so trying again doesn't put it in the bin twice.
  const back = new Map(); // chip → what the bar holds instead (didn't go)
  const why = [];
  const going = [];
  for (const c of list) {
    try {
      going.push({ chip: c, itemId: await chipItem(c) });
    } catch (e) {
      back.set(c, c);
      why.push(`${chipName(c)} wasn't saved · ${barText(e)}`);
    }
  }
  if (going.length) {
    // (send() makes a new board once, and fills that one even after an item fails)
    const res = await d.send({ itemIds: going.map((g) => g.itemId), destination: where.destination, newName: where.newName });
    res.results.forEach((r, i) => {
      if (r.ok) return;
      const { chip, itemId } = going[i];
      back.set(chip, { ...chip, clip: { ...chip.clip, itemId } });
      why.push(`${chipName(chip)} wasn't saved · ${barText(r.error || "it didn't go")}`);
    });
  }
  const sent = list.length - back.size;
  const lines = sent ? [`${sent === 1 ? "" : `${sent} `}saved to ${where.label}${where.made ? ` · ${where.made}` : ""}`] : [];
  return { lines: [...lines, ...why], chips: ctx.chips.flatMap((c) => (back.has(c) ? [back.get(c)] : list.includes(c) ? [] : [c])) };
};

// ----- the page: /edit · /code (the bar does these itself; here for a line from elsewhere) · /map -----
SLASH.edit = async (_arg, ctx) => {
  const tab = await tabOf(ctx);
  if (!tab) return { lines: ["open a page to edit it"] };
  await d.askTab(tab.id, { type: "menu", action: "eye-mode", info: {} });
  return { lines: ["Eye mode · type over the page · Esc ends it"] };
};
SLASH.code = async (_arg, ctx) => {
  const tab = await tabOf(ctx);
  if (!tab) return { lines: ["open a page to pick from it"] };
  await d.askTab(tab.id, { type: "menu", action: "pick-code", info: {} });
  return { lines: ["click a piece of the page · Esc stops"] };
};
const mapping = new Map(); // origin → its scan, while one runs
SLASH.map = async (_arg, ctx) => {
  const tab = await tabOf(ctx);
  if (!tab || !/^https?:/i.test(tab.url || "")) return { lines: ["open a website to map it"] };
  const origin = new URL(tab.url).origin;
  await d.openPanel(tab, "map");
  // Not waited for: a big site takes a while, and other lines shouldn't wait behind it. The
  // panel's map view shows it when it's done (map:changed); a panel opened later finds it.
  if (!mapping.has(origin))
    mapping.set(
      origin,
      d.siteMap(tab.id)
        .then((m) => d.broadcast({ type: "map:changed", origin: m.origin }))
        .catch((e) => d.addLine({ kind: "system", text: `couldn't map ${d.hostOf(tab.url)} · ${barText(e)}` }).catch(() => {}))
        .finally(() => mapping.delete(origin)),
    );
  return { lines: [`mapping ${d.hostOf(tab.url)} · the map is in Eye's panel`] };
};

// ----- the look, and what you can type -----
SLASH.theme = async (arg, ctx) => {
  const want = arg.toLowerCase();
  if (!want) return { lines: [`the theme is ${(await d.getSettings()).theme} · /theme auto, dark or light`] };
  if (!["auto", "dark", "light"].includes(want)) return { lines: ["/theme auto, dark or light"] };
  await d.setSettings({ theme: want });
  return { lines: [want === "auto" ? "the theme follows the system" : `theme ${want}`] };
};
// One line per row of the spec's table ("What you can type"), the hub's forms paired up so all
// of it fits the 12 lines a focused bar shows (with the /help line itself).
const HELP = [
  "plain text · to whoever you're talking to (◌ starts a new Eye agent)",
  "@NAME text · to that agent, and you go on talking to it · @all text · to every agent",
  "/yes · /no why · answer what an agent is asking",
  "/who · who's doing what · /send task · /stop NAME · /share A B · as in Icarus",
  "/new · the next line starts a new Eye agent",
  "/shot · /shot full · /shot area · a screenshot, attached",
  "/record · /record screen · /record mic · a recording · ⌥⇧R records this tab",
  "/animate [prompt] · what's attached, to Animate",
  "/save sbm · /save brn [board name] · /bin · save what's attached",
  "/edit · /code · /map · Eye mode · the code picker · the site map",
  "/theme auto · dark · light · /help",
];
SLASH.help = async () => ({ lines: HELP });


export { SLASH, sendLine, afterLine, getTarget, setTarget, dropTarget, runChips, barText, tabOf, withClips, toBar, chipItem, chipName, MEDIA_CHIPS, TARGET, TARGET_IDLE, HELP };
