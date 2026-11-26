// Pure routing for the Eye text bar. No imports, no chrome APIs.
// Plain text is never sent to the hub parser; only "@..." and daimon slash forms are.

export const HUB_SLASH = ["yes", "no", "who", "send", "stop", "share", "bless", "unbless", "dismiss"];

const MAX_TOTAL = 4000;
const MAX_SELECTION = 1500;

const norm = (s) => String(s).toLowerCase().replace(/[\s\-·._]/g, "");

function findEye(name, eyeNames) {
  const n = norm(name);
  return (eyeNames || []).find((e) => norm(e) === n) || null;
}
// A name in the shape of an Eye agent's (EYE·3, eye3, Eye-3): "EYE·3", or null.
function eyeShaped(name) {
  const m = /^eye(\d+)$/.exec(norm(name));
  return m ? `EYE·${Number(m[1])}` : null;
}

export function route(line, ctx) {
  const eyeNames = (ctx && ctx.eyeNames) || [];
  const target = (ctx && ctx.target) || null;
  const t = String(line == null ? "" : line).trim();
  if (!t) return { to: "empty" };

  if (t[0] === "/") {
    const m = /^\/(\S*)\s*([\s\S]*)$/.exec(t);
    const cmd = m[1].toLowerCase();
    const arg = m[2].trim();
    if (HUB_SLASH.includes(cmd)) return { to: "hub", typed: (cmd + " " + arg).trim() };
    return { to: "slash", cmd, arg };
  }

  if (t[0] === "@") {
    const m = /^@(\S*)\s*([\s\S]*)$/.exec(t);
    const name = m[1];
    const arg = m[2].trim();
    // A bare "@" must never reach the hub: an empty target broadcasts to every agent.
    if (!name) return { to: "empty" };
    if (name.toLowerCase() === "all") return arg ? { to: "hub", typed: "all " + arg } : { to: "empty" };
    const eye = findEye(name, eyeNames);
    if (eye) return { to: "eye", name: eye, text: arg };
    // An Eye agent that isn't here (cleared, or never was) is not a hub agent either.
    const gone = eyeShaped(name);
    if (gone) return { to: "eye-gone", name: gone, text: arg };
    return { to: "hub", typed: t };
  }

  if (target) {
    const eye = findEye(target, eyeNames);
    if (eye) return { to: "eye", name: eye, text: t };
    if (eyeShaped(target)) return { to: "eye-new", text: t }; // that Eye agent is gone: start fresh
    return { to: "hub", typed: "@" + target + " " + t };
  }
  return { to: "eye-new", text: t };
}

const clip = (s, n) => (n <= 0 ? "" : s.length > n ? s.slice(0, n) : s);

export function composeHubMessage({ text, page, selection, files, element } = {}) {
  const allFiles = files || [];
  const build = ({ selMax = MAX_SELECTION, htmlMax = Infinity, src = true, textMax = Infinity, nFiles = allFiles.length } = {}) => {
    const parts = [];
    if (page && (page.url || page.title)) {
      parts.push("Page: " + [page.title, page.url].filter(Boolean).join(" — "));
    }
    if (selection && selMax > 0) parts.push('Selected: "' + clip(selection, selMax) + '"');
    if (allFiles.length) {
      const shown = allFiles.slice(0, nFiles);
      const lines = shown.map((f) => f.path + (src && f.sourceUrl ? " (from " + f.sourceUrl + ")" : ""));
      if (shown.length < allFiles.length) lines.push("… (" + (allFiles.length - shown.length) + " more files)");
      parts.push("Files on this Mac:\n" + lines.join("\n"));
    }
    if (element && (element.selector || element.html)) {
      let e = "Element: " + (element.selector || "");
      const h = clip(element.html || "", htmlMax);
      if (h) e += "\n" + h;
      parts.push(e);
    }
    let t = String(text || "");
    if (t.length > textMax) t = t.slice(0, Math.max(0, textMax - 1)) + "…";
    return [t, ...parts].filter((p, i) => (i === 0 ? p !== "" : true)).join("\n\n");
  };

  // 1. everything (selection already capped at 1500).
  let out = build();
  if (out.length <= MAX_TOTAL) return out;

  // 2. clip html.
  const noHtml = build({ htmlMax: 0 });
  if (noHtml.length <= MAX_TOTAL) return build({ htmlMax: MAX_TOTAL - noHtml.length - 1 });

  // 3. clip selection (html gone).
  const noSel = build({ htmlMax: 0, selMax: 0 });
  const selRoom = MAX_TOTAL - noSel.length - 14; // "\n\n" + 'Selected: ""'
  if (selection && selRoom > 0) return build({ htmlMax: 0, selMax: selRoom });
  if (noSel.length <= MAX_TOTAL) return noSel;

  // 4. drop "(from url)" suffixes.
  const base = { htmlMax: 0, selMax: 0, src: false };
  out = build(base);
  if (out.length <= MAX_TOTAL) return out;

  // 5. clip the typed text, keeping the rest.
  const noText = build({ ...base, textMax: 0 });
  const textRoom = MAX_TOTAL - noText.length - 2;
  if (textRoom >= 20) return build({ ...base, textMax: textRoom });

  // 6. last resort: short text, then fewer files with a visible marker.
  const tm = Math.min(String(text || "").length, 200);
  for (let n = allFiles.length - 1; n >= 0; n--) {
    out = build({ ...base, textMax: tm, nFiles: n });
    if (out.length <= MAX_TOTAL) return out;
  }
  return out.slice(0, MAX_TOTAL);
}
