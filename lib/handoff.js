// How much Eye hands the helper in one message, and what the bar says about
// attached media that didn't go as a file. Plain ES module: no chrome APIs.

const MB = 1024 * 1024;
// All the files of one message to the helper (a run, a continue or a hand-off). The helper's socket
// takes 256 MB a message and base64 adds a third, so this leaves room for the rest of the message.
export const SEND_MAX = 150 * MB;
export const HANDOFF_ITEM_MAX = 50 * MB; // one file handed to a daimon agent
export const RUN_ITEM_MAX = 20 * MB; // one file for an Eye agent's run folder

/** A running total: take(bytes) says whether one more file that size still fits (and counts it if so). */
export function sendBudget(total = SEND_MAX, each = HANDOFF_ITEM_MAX) {
  let left = total;
  return {
    take(bytes) {
      if (!(bytes >= 0) || bytes > each || bytes > left) return false;
      left -= bytes;
      return true;
    },
    get left() {
      return left;
    },
  };
}

/** Why the helper didn't take the files, in the bar's words. */
export function helperReason(err) {
  if (err?.code === "HELPER_OFF") return "Eye's helper isn't running";
  if (err?.code === "HELPER_SLOW") return "Eye's helper didn't answer in time";
  return `the helper couldn't save them (${err?.message || err || "no answer"})`;
}

const listOf = (names) => (names.length <= 3 ? names.join(", ") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`);

/**
 * The line about attached media that didn't go as a file, or null when every one did.
 * outcomes: [{name, as: "file" | "link" | "lost", why?}] — "link": only its address went;
 * "lost": nothing of it went. Grouped by why, each group naming its items.
 */
export function mediaNote(outcomes = []) {
  const groups = new Map();
  for (const o of outcomes) {
    if (!o || o.as === "file") continue;
    const why = o.why || "";
    if (!groups.has(why)) groups.set(why, { linked: [], lost: [] });
    groups.get(why)[o.as === "link" ? "linked" : "lost"].push(o.name || "an item");
  }
  if (!groups.size) return null;
  return [...groups]
    .map(([why, { linked, lost }]) => {
      const parts = [];
      if (linked.length) parts.push(`${listOf(linked)} went as ${linked.length === 1 ? "a link" : "links"}`);
      if (lost.length) parts.push(`${listOf(lost)} couldn't be sent`);
      return [why, parts.join(" · ")].filter(Boolean).join(" · ");
    })
    .join("; ");
}
