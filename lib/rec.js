// Eye's recording rules, shared by the worker (background.js) and the recorder (offscreen.js).
// Pure: nothing here touches Chrome, so the unit tests load it as it is.

/** The first of these MediaRecorder takes is what Eye records in (mp4 where Chrome has it). */
export const REC_TYPES = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"];
export const REC_BITRATE = 8_000_000; // video bits a second: sharp text in a demo, about 60 MB a minute at most
export const REC_MAX_MS = 30 * 60 * 1000; // a recording stops by itself after this long
export const REC_PICK_WAIT_MS = 120 * 1000; // Chrome's picker left open this long: no recording

export const MIC_NOT_ALLOWED = "your mic isn't allowed yet · Settings → Allow microphone · recording without it";
export const SCREEN_NOT_ALLOWED = "macOS hasn't allowed Chrome to record the screen · System Settings → Privacy & Security → Screen Recording";

/** The badge's time: m:ss. */
export function recTime(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A length in words: "30 minutes", "1 minute", "3 seconds". */
export function spanText(ms) {
  const n = Number(ms) || 0;
  if (n >= 60000) {
    const m = Math.round(n / 60000);
    return `${m} minute${m === 1 ? "" : "s"}`;
  }
  const s = Math.max(1, Math.round(n / 1000));
  return `${s} second${s === 1 ? "" : "s"}`;
}

/**
 * Why a capture didn't start, in plain words → {error, cancelled}. `picker`: it was Chrome's picker
 * (a NotAllowedError there is you closing it, unless macOS refused Chrome the screen).
 */
export function captureFailure(e, picker = false) {
  const name = String(e?.name || "");
  const message = String(e?.message || "");
  if (name === "NotAllowedError" && /by system/i.test(message)) return { error: SCREEN_NOT_ALLOWED, cancelled: false };
  if (name === "NotAllowedError") return picker ? { error: "nothing was picked", cancelled: true } : { error: "Chrome didn't allow it", cancelled: false };
  if (name === "NotReadableError" || name === "AbortError") return { error: "Chrome couldn't capture that", cancelled: false };
  return { error: message || String(e || "it didn't work"), cancelled: false };
}
