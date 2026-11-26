// Eye — the recorder: an offscreen document the worker opens for a recording and closes after it.
//
// MediaRecorder needs a page, and Chrome may stop the worker at any time; it leaves this document
// alone, so a recording goes on through a worker restart. This holds the stream and the recorder
// and nothing else: what's being recorded, the badge, the bin and the bar are the worker's.
// Closing this document (the worker does, to cancel) also drops Chrome's picker if it's still up.
//
// From the worker (chrome.runtime.sendMessage, target "offscreen"; anything else is ignored):
//   {type:"rec:start", id, source:"tab"|"picker", streamId, screens, mic, pickWaitMs, maxMs} → {ok} at
//       once, then rec:started or rec:failed. "tab": the stream id chrome.tabCapture gave the worker.
//       "picker": Chrome's own picker of tabs, windows and screens (getDisplayMedia; screens: it
//       opens on the screens), given up on after pickWaitMs. A recording stops itself at maxMs.
//   {type:"rec:stop", discard?} → {ok, key} once the file is kept · {ok:false, error} (discard: nothing kept)
//   {type:"rec:status"} → {active, starting, stopping, id, failed} (failed: the last start that
//       didn't, {id, error, cancelled}, for a worker that restarted before it heard)
// To the worker (each one wakes it if it was stopped):
//   {type:"rec:started", id, startedAt} · {type:"rec:failed", id, error, cancelled}
//   {type:"rec:tick", id, ms} every second
//   {type:"rec:ended", id, ok, key | error} whenever a recording is over: the worker asked (so a worker
//       stopped since it asked still hears of it), it ended by itself (Chrome's "Stop sharing", the tab
//       closed), or it reached maxMs.
// The file goes to IndexedDB "eye-rec" (store "files", under the recording's id):
// {blob, ms, thumb, w, h, notes}. The worker takes it from there into the bin (a Blob can't go in a message).
import { REC_TYPES, REC_BITRATE, REC_MAX_MS, REC_PICK_WAIT_MS, spanText, captureFailure } from "./lib/rec.js";

const WORKER = chrome.runtime.getURL("background.js");
const THUMB = 420; // the bin's thumbnails, longest side

let rec = null; // the one recording: {id, state: "starting" | "on" | "stopping", streams, recorder, chunks, …}
let lastFailed = null; // {id, error, cancelled}

const tell = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.target !== "offscreen") return;
  if (sender.id !== chrome.runtime.id || sender.tab || sender.url !== WORKER) return; // (the worker only)
  switch (msg.type) {
    case "rec:start":
      reply({ ok: true });
      start(msg);
      return;
    case "rec:stop":
      stop(!!msg.discard).then(reply);
      return true;
    case "rec:status":
      reply({ active: rec?.state === "on", starting: rec?.state === "starting", stopping: rec?.state === "stopping", id: rec?.id ?? null, failed: lastFailed });
      return;
  }
});

function failed(r, { error, cancelled = false }) {
  release(r);
  if (rec === r) rec = null;
  lastFailed = { id: r.id, error, cancelled };
  tell({ type: "rec:failed", ...lastFailed });
}

async function start({ id, source, streamId, screens = false, mic = false, pickWaitMs = REC_PICK_WAIT_MS, maxMs = REC_MAX_MS }) {
  if (rec) return tell({ type: "rec:failed", id, error: "something is being recorded already" });
  const r = (rec = { id, state: "starting", streams: [], notes: [] });
  // Chrome's picker left open too long: given up on (the worker closes this document, and the picker with it).
  const giveUp =
    source === "tab"
      ? 0
      : setTimeout(() => {
          if (rec !== r || r.state !== "starting") return;
          r.abandoned = true;
          failed(r, { error: "nothing was picked in time" });
        }, pickWaitMs);
  try {
    const main = source === "tab" ? await tabStream(streamId) : await pickedStream(!!screens);
    clearTimeout(giveUp);
    r.streams.push(main);
    if (r.abandoned) return release(r); // (picked after it was given up on)
    const video = main.getVideoTracks()[0];
    if (!video) throw new Error("there's no picture to record");
    let voice = null;
    if (mic) {
      try {
        voice = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        r.streams.push(voice);
      } catch {
        // (the worker asks for it only once it's allowed: this is Chrome changing its mind)
        r.notes.push("recorded without the mic · Chrome didn't let Eye use it");
      }
    }
    const audio = soundOf(r, main, voice, source === "tab");
    const mime = REC_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) || "";
    const recorder = new MediaRecorder(new MediaStream([video, ...audio]), { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: REC_BITRATE });
    r.chunks = [];
    recorder.ondataavailable = (e) => e.data?.size && r.chunks.push(e.data);
    recorder.onerror = () => ended(r);
    r.recorder = recorder;
    r.mime = (recorder.mimeType || mime || "video/webm").split(";")[0];
    r.track = video;
    // (the picture, for the bin's thumbnail at the end)
    r.view = document.createElement("video");
    r.view.muted = true;
    r.view.playsInline = true;
    r.view.srcObject = new MediaStream([video]);
    r.view.play().catch(() => {});
    video.addEventListener("ended", () => ended(r), { once: true });
    recorder.start(1000); // (a chunk a second: what was recorded so far is never only in the encoder)
    r.startedAt = Date.now();
    r.state = "on";
    r.timer = setInterval(() => tell({ type: "rec:tick", id, ms: Date.now() - r.startedAt }), 1000);
    // At its longest, a recording stops itself, and says so.
    r.cap = setTimeout(() => {
      if (rec !== r || r.state !== "on") return;
      r.notes.push(`recording stopped at ${spanText(maxMs)}`);
      stop();
    }, maxMs);
    tell({ type: "rec:started", id, startedAt: r.startedAt });
  } catch (e) {
    clearTimeout(giveUp);
    if (r.abandoned) return release(r);
    failed(r, captureFailure(e, source !== "tab"));
  }
}

/** This tab, with its sound (the stream id from chrome.tabCapture, for this document). */
function tabStream(streamId) {
  if (!streamId) throw new Error("there's no tab to record");
  const want = { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } };
  return navigator.mediaDevices.getUserMedia({ video: want, audio: want });
}
/** What you pick in Chrome's own picker (tabs, windows, screens), its sound too if you let it. */
function pickedStream(screens) {
  return navigator.mediaDevices.getDisplayMedia({ video: screens ? { displaySurface: "monitor" } : true, audio: true, systemAudio: "include" });
}

/** The one sound track to record (a tab's sound and your mic, mixed), or none. */
function soundOf(r, main, voice, playBack) {
  const shown = main.getAudioTracks();
  if (!shown.length && !voice) return [];
  const context = () => (r.ctx ||= new AudioContext());
  // Recording a tab mutes it for you: its sound goes on playing from here.
  if (playBack && shown.length) context().createMediaStreamSource(new MediaStream(shown)).connect(r.ctx.destination);
  if (!voice) return shown.slice(0, 1);
  if (!shown.length) return voice.getAudioTracks().slice(0, 1);
  const mix = context().createMediaStreamDestination();
  context().createMediaStreamSource(new MediaStream(shown)).connect(mix);
  context().createMediaStreamSource(voice).connect(mix);
  r.ctx.resume().catch(() => {});
  return mix.stream.getAudioTracks();
}

/** The recording ended by itself (Chrome's "Stop sharing", the tab it records closed, the recorder failed). */
function ended(r) {
  if (rec === r && r.state === "on") stop();
}

/** Stops the recording and keeps the file → {ok, key} · {ok:false, error}. Asked twice, the same answer. */
function stop(discard = false) {
  const r = rec;
  if (!r || r.state === "starting") return Promise.resolve({ ok: false, error: "nothing is being recorded" });
  return (r.stopping ||= (async () => {
    r.state = "stopping";
    clearInterval(r.timer);
    clearTimeout(r.cap);
    const ms = Date.now() - r.startedAt;
    const shot = await still(r); // (while the picture is still coming)
    await new Promise((done) => {
      if (r.recorder.state === "inactive") return done();
      r.recorder.addEventListener("stop", done, { once: true });
      setTimeout(done, 5000); // (a recorder that never says it stopped: what it gave so far)
      try {
        r.recorder.stop();
      } catch {
        done();
      }
    });
    try {
      if (discard) return { ok: true, key: null };
      const blob = new Blob(r.chunks, { type: r.mime });
      if (!blob.size) throw new Error("the recording came out empty");
      await keep(r.id, { blob, ms, notes: r.notes, ...shot });
      tell({ type: "rec:ended", id: r.id, ok: true, key: r.id });
      return { ok: true, key: r.id };
    } catch (e) {
      const error = captureFailure(e).error;
      tell({ type: "rec:ended", id: r.id, ok: false, error });
      return { ok: false, error };
    } finally {
      release(r);
      if (rec === r) rec = null;
    }
  })());
}

/** A frame of what's being recorded, as the bin's thumbnail → {thumb, w, h} (thumb null if there's none to be had). */
async function still(r) {
  const out = { thumb: null, w: r.view?.videoWidth || null, h: r.view?.videoHeight || null };
  try {
    let src = r.view?.readyState >= 2 && r.view.videoWidth ? r.view : null;
    if (!src && typeof ImageCapture === "function" && r.track?.readyState === "live")
      src = await Promise.race([new ImageCapture(r.track).grabFrame(), new Promise((res) => setTimeout(() => res(null), 800))]);
    if (!src) return out;
    const w = src.videoWidth || src.width;
    const h = src.videoHeight || src.height;
    const s = Math.min(1, THUMB / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * s));
    c.height = Math.max(1, Math.round(h * s));
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    src.close?.();
    return { thumb: c.toDataURL("image/jpeg", 0.8), w, h };
  } catch {
    return out;
  }
}

function release(r) {
  clearInterval(r.timer);
  clearTimeout(r.cap);
  for (const s of r.streams || []) for (const t of s.getTracks()) t.stop();
  if (r.view) r.view.srcObject = null;
  r.ctx?.close().catch(() => {});
}

function keep(key, value) {
  return new Promise((resolve, reject) => {
    const q = indexedDB.open("eye-rec", 1);
    q.onupgradeneeded = () => q.result.createObjectStore("files");
    q.onerror = () => reject(q.error);
    q.onsuccess = () => {
      const d = q.result;
      const tx = d.transaction("files", "readwrite");
      tx.objectStore("files").put(value, key);
      tx.oncomplete = () => (d.close(), resolve());
      tx.onerror = tx.onabort = () => (d.close(), reject(tx.error || new Error("couldn't keep the recording")));
    };
  });
}
