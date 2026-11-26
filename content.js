// Eye — the in-page half: the bar's core, on every page.
//
// The bar: a handle at the bottom centre that opens into Eye's bar (an extension iframe in a
// closed shadow root; see "the bar" below and bar.js). ⌥-click a picture or video (or click one
// while the bar is open) and it's attached; text selected when the bar opens comes with it.
// Where the bar's iframe can't load, a quiet note points to the side panel instead.
// The rest loads only when it's asked for, from page/: Eye mode and the code picker (⌥⇧E, ⌥⇧C,
// /edit, /code: page/edit.js) and the screenshot helpers (/shot area, /shot full: page/shots.js).
// The agent's page tools (read / edit / notify), the site map's link collection and the
// recording's ripples run here too. Nothing else of Eye's is drawn on a page.
(() => {
  if (window.top !== window) return;
  // One Eye per page. One left here by an Eye that has since been reloaded or updated (its
  // runtime gone) steps aside for this one, so re-injecting brings the bar back.
  const prev = window.__eyeLoaded;
  if (prev && !(typeof prev.alive === "function" && !prev.alive())) return;
  try {
    prev?.teardown?.();
  } catch {
    /* it's going anyway */
  }
  const runtime = chrome.runtime; // (this copy's own: a later Eye's doesn't make it live again)
  const isAlive = () => {
    try {
      return !!runtime?.id;
    } catch {
      return false;
    }
  };
  const me = { alive: isAlive, teardown: () => teardown() };
  window.__eyeLoaded = me;

  // ---------- messaging ----------
  function ask(msg) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) return reject(new Error(/context invalidated/i.test(err.message) ? "Eye was updated — reload this page." : err.message));
          if (res?.error) {
            const e = new Error(res.error);
            e.code = res.code;
            return reject(e);
          }
          resolve(res);
        });
      } catch {
        reject(new Error("Eye was updated — reload this page."));
      }
    });
  }

  // Settings come from the worker (asked for now, pushed as "settings:changed"): content
  // scripts can't read chrome.storage, which holds things a site must never see. Only the
  // ones this script uses come here, and it can't change any.
  let settings = { clickRipples: false };
  ask({ type: "page:settings" }).then((s) => (settings = { ...settings, ...s })).catch(() => {});

  // ---------- page facts + media (same picking rules as the clippers) ----------
  const abs = (u) => {
    if (!u) return null;
    try {
      return new URL(u, location.href).href;
    } catch {
      return null;
    }
  };
  const meta = (sel) => document.querySelector(sel)?.getAttribute("content")?.trim() || null;
  function pageMeta() {
    return {
      pageUrl: location.href,
      pageTitle: meta('meta[property="og:title"]') || document.title || location.hostname,
      description: meta('meta[property="og:description"]') || meta('meta[name="description"]'),
      siteName: meta('meta[property="og:site_name"]') || location.hostname.replace(/^www\./, ""),
      ogImage: abs(meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]')),
    };
  }
  function parseSrcset(srcset) {
    const out = [];
    if (!srcset) return out;
    for (const part of srcset.split(/,\s+(?=\S)/)) {
      const [u, d] = part.trim().split(/\s+/);
      const url = abs(u?.replace(/,$/, ""));
      if (!url) continue;
      const m = (d || "").match(/^(\d+(?:\.\d+)?)([wx])$/);
      out.push({ url, w: m?.[2] === "w" ? +m[1] : 0, x: m?.[2] === "x" ? +m[1] : m ? 0 : 1 });
    }
    return out;
  }
  function upgrade(url) {
    try {
      const u = new URL(url);
      if (u.hostname === "pbs.twimg.com" && u.searchParams.has("name")) {
        u.searchParams.set("name", "orig");
        return u.href;
      }
      if (u.hostname === "i.pinimg.com") return url.replace(/\/(\d+x|\d+x\d+)\//, "/originals/");
      if (/(^|\.)googleusercontent\.com$/.test(u.hostname)) return url.replace(/=w\d+-h\d+[^/]*$/, "=s0").replace(/=s\d+[^/]*$/, "=s0");
    } catch {
      /* leave it */
    }
    return url;
  }
  function bestImageSrc(img) {
    const cands = [];
    const push = (list, scale = img.naturalWidth || img.width || 1) => list.forEach((c) => cands.push({ url: c.url, score: c.w || (c.x || 1) * scale }));
    push(parseSrcset(img.getAttribute("srcset")));
    push(parseSrcset(img.getAttribute("data-srcset") || img.getAttribute("data-lazy-srcset")));
    img.closest("picture")?.querySelectorAll("source").forEach((s) => push(parseSrcset(s.getAttribute("srcset") || s.getAttribute("data-srcset"))));
    for (const a of ["data-src", "data-original", "data-lazy-src", "data-full", "data-large", "data-hi-res-src"]) {
      const v = abs(img.getAttribute(a));
      if (v && !/^data:image\/(gif|svg)/.test(v)) cands.push({ url: v, score: (img.naturalWidth || 1) * 1.01 });
    }
    const cur = img.currentSrc || img.src;
    if (cur) cands.push({ url: cur, score: img.naturalWidth || img.width || 1 });
    cands.sort((a, b) => b.score - a.score);
    const best = cands.find((c) => !/^data:image\/gif/.test(c.url))?.url || cur;
    return best && !best.startsWith("data:") ? upgrade(best) : best;
  }
  function youtubeId(url) {
    try {
      const u = new URL(url);
      if (u.hostname === "youtu.be") return u.pathname.slice(1);
      if (u.hostname.endsWith("youtube.com")) return u.searchParams.get("v") || (u.pathname.match(/\/(shorts|embed|live)\/([\w-]+)/) || [])[2] || null;
    } catch {
      /* no */
    }
    return null;
  }
  /** The post a piece of media belongs to (X / Instagram style feeds), else the page. */
  function postUrlFor(el) {
    const art = el?.closest?.("article");
    const link = art?.querySelector('a[href*="/status/"], a[href*="/p/"], a[href*="/reel/"], time')?.closest("a");
    return link ? abs(link.getAttribute("href")) : location.href;
  }
  function videoMomentUrl(time, el) {
    const t = Math.max(0, Math.floor(time || 0));
    const id = youtubeId(location.href);
    if (id) return `https://www.youtube.com/watch?v=${id}${t ? `&t=${t}s` : ""}`;
    if (/vimeo\.com$/.test(location.hostname)) return `${location.href.split("#")[0]}${t ? `#t=${t}s` : ""}`;
    return postUrlFor(el);
  }
  function textFragmentUrl(text) {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return location.href;
    const base = location.href.split("#")[0];
    const words = clean.split(" ");
    const enc = (s) => encodeURIComponent(s).replace(/-/g, "%2D");
    if (clean.length <= 90) return `${base}#:~:text=${enc(clean)}`;
    return `${base}#:~:text=${enc(words.slice(0, 5).join(" "))},${enc(words.slice(-5).join(" "))}`;
  }
  function imageClip(img) {
    const src = bestImageSrc(img);
    const same = src === (img.currentSrc || img.src) && !img.getAttribute("srcset");
    return { kind: "image", src, alt: img.alt || null, width: same ? img.naturalWidth || null : null, height: same ? img.naturalHeight || null : null, title: img.alt || img.title || document.title, url: postUrlFor(img), ...pageMeta() };
  }
  function videoClip(video) {
    const direct = video.currentSrc && /^https?:/.test(video.currentSrc) ? video.currentSrc : video.querySelector("source[src]")?.src || null;
    const id = youtubeId(location.href);
    return {
      kind: "video",
      src: direct && !/\.m3u8|\.mpd/.test(direct) ? direct : null,
      url: videoMomentUrl(video.currentTime, video),
      poster: abs(video.poster) || (id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : pageMeta().ogImage),
      time: video.currentTime || 0,
      width: video.videoWidth || null,
      height: video.videoHeight || null,
      title: document.title,
      ...pageMeta(),
    };
  }
  const pageClip = () => {
    const m = pageMeta();
    return { kind: "page", url: location.href, title: m.pageTitle, ...m };
  };
  function selectionClip(text) {
    const t = (text ?? String(getSelection() || "")).trim();
    if (!t) return null;
    return { kind: "text", text: t.slice(0, 20000), fragmentUrl: textFragmentUrl(t), title: document.title, ...pageMeta() };
  }
  const fmtTime = (s) => {
    s = Math.floor(s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
  };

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

  // ---------- capture ----------
  // (a video frame the page won't let a canvas read: what's on screen there, Eye out of the picture)
  async function captureRect(rect, type = "image/png", quality = 0.95) {
    const sh = await getShots();
    await sh.hide(true);
    let shot;
    try {
      shot = await ask({ type: "captureVisible" });
    } finally {
      sh.hide(false);
    }
    const img = new Image();
    img.src = shot.dataUrl;
    await img.decode();
    const scale = img.naturalWidth / innerWidth;
    const x = Math.max(0, rect.left), y = Math.max(0, rect.top);
    const w = Math.min(innerWidth, rect.left + rect.width) - x;
    const h = Math.min(innerHeight, rect.top + rect.height) - y;
    if (w < 2 || h < 2) throw new Error("That area is off screen.");
    const c = document.createElement("canvas");
    c.width = Math.round(w * scale);
    c.height = Math.round(h * scale);
    c.getContext("2d").drawImage(img, x * scale, y * scale, w * scale, h * scale, 0, 0, c.width, c.height);
    return { dataUrl: c.toDataURL(type, quality), width: c.width, height: c.height };
  }
  function looksBlack(canvas) {
    const s = document.createElement("canvas");
    s.width = s.height = 16;
    const g = s.getContext("2d");
    g.drawImage(canvas, 0, 0, 16, 16);
    const d = g.getImageData(0, 0, 16, 16).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
    return sum / (d.length / 4) / 3 < 3;
  }
  function videoContentRect(v) {
    const r = v.getBoundingClientRect();
    const fit = getComputedStyle(v).objectFit;
    if (!v.videoWidth || !v.videoHeight || fit === "fill" || fit === "cover") return r;
    const va = v.videoWidth / v.videoHeight, ea = r.width / r.height;
    if (Math.abs(va - ea) < 0.01) return r;
    if (va > ea) {
      const h = r.width / va;
      return { left: r.left, top: r.top + (r.height - h) / 2, width: r.width, height: h };
    }
    const w = r.height * va;
    return { left: r.left + (r.width - w) / 2, top: r.top, width: w, height: r.height };
  }
  async function captureVideoFrame(v) {
    if (!v.videoWidth) throw new Error("The video hasn't shown a frame yet — press play first.");
    const time = v.currentTime;
    let dataUrl = null, width = v.videoWidth, height = v.videoHeight;
    try {
      const c = document.createElement("canvas");
      c.width = width;
      c.height = height;
      c.getContext("2d").drawImage(v, 0, 0, width, height);
      if (!looksBlack(c)) dataUrl = c.toDataURL("image/jpeg", 0.95);
    } catch {
      dataUrl = null;
    }
    if (!dataUrl) {
      const shot = await captureRect(videoContentRect(v), "image/jpeg", 0.95);
      const probe = new Image();
      probe.src = shot.dataUrl;
      await probe.decode();
      const c = document.createElement("canvas");
      c.width = c.height = 32;
      c.getContext("2d").drawImage(probe, 0, 0, 32, 32);
      if (looksBlack(c)) throw new Error("This video is copy-protected, so the frame comes out black.");
      ({ dataUrl, width, height } = shot);
    }
    return { dataUrl, width, height, time };
  }
  /** A video becomes its current frame (with a link back to the moment); pictures stay pictures. */
  async function clipFor(target) {
    if (target instanceof HTMLVideoElement) {
      const v = videoClip(target);
      try {
        const f = await captureVideoFrame(target);
        const base = (document.title || "frame").replace(/[^\w\- ]+/g, "").trim().slice(0, 60) || "frame";
        return { ...v, kind: "frame", src: null, videoSrc: v.src, dataUrl: f.dataUrl, width: f.width, height: f.height, time: f.time, fileName: `${base} ${fmtTime(f.time).replace(/:/g, "-")}.jpg`, title: `${document.title} · ${fmtTime(f.time)}` };
      } catch {
        return v;
      }
    }
    return imageClip(target);
  }

  function mediaAt(x, y) {
    for (const n of document.elementsFromPoint(x, y)) {
      if (n === barHost) continue;
      if (n instanceof HTMLVideoElement || n instanceof HTMLImageElement) return n;
      if (n.tagName === "PICTURE") return n.querySelector("img");
    }
    return null;
  }
  const bigEnough = (n) => {
    const r = n.getBoundingClientRect();
    return r.width >= 120 && r.height >= 90;
  };
  const editableNode = (node) => {
    const n = node?.nodeType === 1 ? node : node?.parentElement;
    return !!n?.closest?.("input, textarea, [contenteditable=''], [contenteditable='true']");
  };

  // ---------- pieces of the page (the agent's tools and the code inspector) ----------
  function cssPath(node) {
    if (!(node instanceof Element)) return null;
    if (node.id && /^[A-Za-z][\w-]*$/.test(node.id) && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) return `#${CSS.escape(node.id)}`;
    const parts = [];
    let n = node;
    while (n && n.nodeType === 1 && n !== document.documentElement && parts.length < 10) {
      let part = n.tagName.toLowerCase();
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) {
        parts.unshift(`#${CSS.escape(n.id)}`);
        break;
      }
      const sib = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [];
      if (sib.length > 1) part += `:nth-of-type(${sib.indexOf(n) + 1})`;
      parts.unshift(part);
      const sel = parts.join(" > ");
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch {
        /* keep climbing */
      }
      n = n.parentElement;
    }
    return parts.join(" > ");
  }
  const labelOf = (n) => {
    const cls = typeof n.className === "string" ? n.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c).join("") : "";
    return `${n.tagName.toLowerCase()}${n.id ? "#" + n.id : ""}${cls}`;
  };
  function keyStyles(n) {
    const cs = getComputedStyle(n);
    const keys = ["display", "position", "width", "height", "margin", "padding", "color", "background-color", "background-image", "font-family", "font-size", "font-weight", "line-height", "border", "border-radius", "box-shadow", "gap", "flex-direction", "justify-content", "align-items", "grid-template-columns", "opacity", "transform"];
    return Object.fromEntries(keys.map((k) => [k, cs.getPropertyValue(k)]).filter(([, v]) => v && v !== "none" && v !== "normal" && v !== "auto" && v !== "0px"));
  }

  // One undo list for the page: what Eye mode and the inspector change, and what the agent edits.
  // Typing (in Eye mode) is undone by the browser itself.
  const undo = []; // { label, revert }
  function pushUndo(label, revert) {
    undo.push({ label, revert });
    if (undo.length > 200) undo.shift();
  }
  function undoLast() {
    const u = undo.pop();
    if (!u) return void note(document.execCommand?.("undo") ? "undid · typing" : "nothing to undo");
    try {
      u.revert();
      note(`undid · ${u.label.toLowerCase()}`);
    } catch {
      note(`couldn't undo · ${u.label.toLowerCase()} · the page has changed since`);
    }
  }

  // ---------- the agent's page tools ----------
  function trimHtml(rootNode, max) {
    const clone = rootNode.cloneNode(true);
    clone.querySelectorAll?.("script, style, noscript").forEach((s) => {
      if ((s.textContent || "").length > 300) s.textContent = `/* ${s.textContent.length} chars */`;
    });
    clone.querySelectorAll?.("svg path").forEach((p) => p.getAttribute("d")?.length > 120 && p.setAttribute("d", "…"));
    clone.querySelectorAll?.("eye-ui").forEach((n) => n.remove());
    const html = clone.outerHTML || "";
    return html.length > max ? html.slice(0, max) + `\n<!-- cut at ${max} of ${html.length} characters -->` : html;
  }
  function pageRead({ part = "text", selector, maxChars }) {
    const max = Math.min(Math.max(Number(maxChars) || 30000, 500), 200000);
    const pick = () => {
      if (!selector) return null;
      const n = document.querySelector(selector);
      if (!n) throw new Error(`Nothing on the page matches ${selector}`);
      return n;
    };
    switch (part) {
      case "html":
        return { text: trimHtml(pick() || document.documentElement, max) };
      case "selection":
        return { text: String(getSelection() || "") || "(nothing is highlighted)" };
      case "element": {
        const n = pick() || edit?.inspected();
        if (!n) throw new Error("No element picked — pass a selector.");
        const r = n.getBoundingClientRect();
        return { text: JSON.stringify({ selector: cssPath(n), box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }, styles: keyStyles(n), html: trimHtml(n, max) }, null, 1) };
      }
      case "links": {
        const links = [...document.querySelectorAll("a[href]")].slice(0, 400).map((a) => `${(a.innerText || a.getAttribute("aria-label") || "").trim().slice(0, 80)} → ${a.href}`);
        return { text: links.join("\n") || "(no links)" };
      }
      default: {
        const n = pick() || document.body;
        const t = (n.innerText || "").replace(/\n{3,}/g, "\n\n");
        return { text: t.length > max ? t.slice(0, max) + `\n… (${t.length} characters in all)` : t };
      }
    }
  }
  function pageEdit({ selector, action, value, attribute, position = "append", all = false }) {
    if (!selector) throw new Error("Give a CSS selector.");
    const nodes = all ? [...document.querySelectorAll(selector)] : [document.querySelector(selector)].filter(Boolean);
    if (!nodes.length) throw new Error(`Nothing on the page matches ${selector}`);
    for (const n of nodes) {
      const parent = n.parentNode, next = n.nextSibling;
      switch (action) {
        case "replace_html": {
          const tpl = document.createElement("template");
          tpl.innerHTML = value ?? "";
          const kids = [...tpl.content.childNodes];
          n.replaceWith(...kids);
          pushUndo("Agent edit", () => (kids.forEach((k) => k.remove()), parent.insertBefore(n, next)));
          break;
        }
        case "set_text": {
          const prev = n.innerHTML;
          n.textContent = value ?? "";
          pushUndo("Agent text", () => (n.innerHTML = prev));
          break;
        }
        case "set_style": {
          const prev = n.getAttribute("style");
          n.style.cssText += ";" + (value ?? "");
          pushUndo("Agent style", () => (prev == null ? n.removeAttribute("style") : n.setAttribute("style", prev)));
          break;
        }
        case "set_attribute": {
          if (!attribute) throw new Error("Say which attribute.");
          const prev = n.getAttribute(attribute);
          if (value == null) n.removeAttribute(attribute);
          else n.setAttribute(attribute, value);
          pushUndo("Agent attribute", () => (prev == null ? n.removeAttribute(attribute) : n.setAttribute(attribute, prev)));
          break;
        }
        case "insert_html": {
          const where = { before: "beforebegin", after: "afterend", prepend: "afterbegin", append: "beforeend" }[position] || "beforeend";
          const tpl = document.createElement("template");
          tpl.innerHTML = value ?? "";
          const kids = [...tpl.content.childNodes];
          if (where === "beforebegin") n.before(...kids);
          else if (where === "afterend") n.after(...kids);
          else if (where === "afterbegin") n.prepend(...kids);
          else n.append(...kids);
          pushUndo("Agent insert", () => kids.forEach((k) => k.remove()));
          break;
        }
        case "remove":
          n.remove();
          pushUndo("Agent remove", () => parent.insertBefore(n, next));
          break;
        case "hide": {
          const prev = n.style.display;
          n.style.display = "none";
          pushUndo("Agent hide", () => (n.style.display = prev));
          break;
        }
        default:
          throw new Error(`Unknown action ${action}`);
      }
    }
    return { text: `Changed ${nodes.length} element${nodes.length === 1 ? "" : "s"} (${action}). It lasts until the page reloads.` };
  }

  function pageContext() {
    const t = (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n");
    return { url: location.href, title: document.title, text: t.slice(0, 15000), selection: String(getSelection() || "").slice(0, 5000) || null };
  }

  function mapCollect() {
    const links = new Set();
    document.querySelectorAll("a[href], link[rel=alternate][href], area[href], [data-href], form[action]").forEach((a) => {
      const raw = a.getAttribute("href") || a.getAttribute("data-href") || a.getAttribute("action");
      const u = abs(raw);
      if (u && u.startsWith(location.origin)) links.add(u);
    });
    const scripts = new Set([...document.scripts].map((s) => s.src).filter(Boolean));
    for (const r of performance.getEntriesByType("resource")) {
      if (r.initiatorType === "script" || /\.m?js(\?|$)/.test(r.name)) scripts.add(r.name);
    }
    document.querySelectorAll('link[rel="modulepreload"][href], link[rel="preload"][as="script"][href]').forEach((l) => scripts.add(abs(l.getAttribute("href"))));
    const inline = new Set();
    let budget = 3_000_000;
    for (const s of document.scripts) {
      if (s.src || budget <= 0) continue;
      const t = (s.textContent || "").slice(0, budget);
      budget -= t.length;
      for (const m of t.matchAll(/["'`](\/[A-Za-z0-9_\-./:$[\]{}*@~%+]{1,139})["'`]/g)) inline.add(m[1]);
    }
    return { origin: location.origin, url: location.href, links: [...links].slice(0, 5000), scripts: [...scripts].filter(Boolean), inlineRoutes: [...inline].slice(0, 5000) };
  }

  // ---------- context menu helpers ----------
  function findMedia(srcUrl) {
    if (!srcUrl) return null;
    for (const n of document.querySelectorAll("img, video")) {
      if (n.currentSrc === srcUrl || n.src === srcUrl || n.querySelector?.(`source[src="${CSS.escape(srcUrl)}"]`)) return n;
    }
    return null;
  }
  async function clipFromMenu(info) {
    if (info.selectionText) return selectionClip(info.selectionText);
    if (info.srcUrl && (info.mediaType === "image" || info.mediaType === "video")) {
      const n = findMedia(info.srcUrl);
      if (n) return clipFor(n);
      return info.mediaType === "image" ? { kind: "image", src: info.srcUrl, title: document.title, ...pageMeta() } : { kind: "video", src: info.srcUrl, url: location.href, title: document.title, ...pageMeta() };
    }
    if (info.mediaType === "video") {
      const v = [...document.querySelectorAll("video")].find(bigEnough);
      if (v) return clipFor(v);
    }
    if (info.linkUrl) return { kind: "link", url: info.linkUrl, title: info.linkUrl, ...pageMeta() };
    return pageClip();
  }
  /** What the right-click menu picked, as a chip for the bar (the page itself needs none: the agent sees it anyway). */
  function menuChip(clip) {
    if (!clip || clip.kind === "page") return null;
    const kind = { text: "text", image: "image", video: "video", frame: "video" }[clip.kind] || clip.kind;
    const title = clip.kind === "text" ? String(clip.text || "").slice(0, 80) : clip.title || clip.alt || clip.url || "";
    return { kind, title, thumb: clip.dataUrl || clip.src || clip.poster || null, clip };
  }

  // ---------- the bar ----------
  // A 36×4 handle at the bottom centre that grows into Eye's bar. The bar itself (input,
  // chips, chat) is bar.html in an iframe, so the site can neither read it nor hear its
  // keys; this script only places and sizes that iframe, opens it (backtick, the bottom
  // edge, a click on the handle), draws the hover outline and turns ⌥-clicks and the
  // selection into chips. Its shadow root is closed. If the iframe can't load here, nothing is
  // typed into the page instead: a note says so and points to the side panel, and the iframe
  // is tried again when you go to open the bar (it takes over once it answers).
  const BAR_WAIT = 1500; // no word from the iframe in this long: it can't load here
  const BAR_RETRY = 3000; // tried again (when you go to open the bar) at most this often
  const NO_BAR = "Eye's bar can't load on this page · use the side panel (⌥⇧Y)";
  const NOTE_MS = 8000; // the note shows this long each time
  const EDGE = 24; // the pointer this close to the bottom edge opens the bar…
  const EDGE_HALF = 232; // …within this of the centre (half the bar, and some)
  const EDGE_DWELL = 90; // after resting there this long (a pass on the way to the Dock doesn't)
  const EXT = new URL(chrome.runtime.getURL("")).origin;
  const TYPING = "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='searchbox'], [role='combobox']";
  // (dead: Eye was reloaded or updated under this page, and this script has taken itself off it)
  let dead = false;
  const barHost = document.createElement("eye-ui");
  barHost.setAttribute("contenteditable", "false");
  barHost.style.cssText = "all:initial;display:block;position:fixed;left:0;right:0;bottom:0;height:0;z-index:2147483647;pointer-events:none;";
  const barRoot = barHost.attachShadow({ mode: "closed" });
  const ours = (e) => e.composedPath().includes(barHost);
  const barStyle = document.createElement("style");
  barStyle.textContent = `
    :host{all:initial}
    .eye{position:fixed;left:0;right:0;bottom:0;height:0;--d:var(--eye-dur,180ms);--e:var(--eye-ease,cubic-bezier(.2,.7,.2,1))}
    .handle{position:fixed;left:50%;bottom:11px;width:76px;height:22px;margin:0 0 0 -38px;padding:0;border:0;background:none;cursor:pointer;display:flex;align-items:center;justify-content:center;pointer-events:none;opacity:0;transform:translateY(3px);transition:opacity var(--d) var(--e),transform var(--d) var(--e)}
    .handle span{display:block;width:36px;height:4px;border-radius:2px;background:var(--eye-muted);opacity:.7}
    .handle:hover span{background:var(--eye-fg);opacity:1}
    .eye[data-ready]:not([data-open]) .handle{opacity:1;transform:none;pointer-events:auto}
    .eye[data-ready][data-edit]:not([data-open]) .handle{opacity:0;pointer-events:none}
    .frame{position:fixed;left:0;right:0;bottom:16px;margin:0 auto;width:min(360px,calc(100vw - 32px));height:0;border:0;padding:0;background:transparent;color-scheme:normal;visibility:hidden;pointer-events:none;display:block;overflow:hidden}
    .nobar{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);display:none;max-width:calc(100vw - 32px);padding:6px 14px 7px;border-radius:999px;background:var(--eye-bg);border:1px solid var(--eye-hairline);color:var(--eye-muted);font:400 12px/1.3 var(--eye-font,"DM Sans",system-ui,sans-serif);letter-spacing:.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none;animation:nb var(--d) var(--e)}
    .eye[data-nobar]:not([data-ready]) .nobar{display:block}
    @keyframes nb{from{opacity:0}to{opacity:1}}
    .outline{position:fixed;display:none;pointer-events:none;border:1px solid var(--eye-hairline);border-radius:3px}
    @media (prefers-reduced-motion:reduce){.handle{transition:none}.nobar{animation:none}}
  `;
  const sheet = (file) => el("link", { rel: "stylesheet", href: chrome.runtime.getURL(file) });
  // (theme.css's [data-theme] sets the tokens on .eye; the bar says which theme it's in)
  const barUi = el("div", { class: "eye", "data-theme": matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark" });
  const barHandle = el("button", { class: "handle", type: "button", tabindex: "-1", "aria-label": "Eye's bar", title: "Eye · press ` to type", onmousedown: (e) => e.isTrusted && e.preventDefault(), onclick: (e) => e.isTrusted && openBar({ focus: true }) }, el("span"));
  const barOutline = el("div", { class: "outline" });
  const barNote = el("div", { class: "nobar", role: "status", text: NO_BAR });
  barUi.append(barHandle, barOutline, barNote);
  barRoot.append(sheet("theme.css"), barStyle, barUi);
  (document.documentElement || document.body).appendChild(barHost);

  let barReady = false;
  let barOpen = false;
  let barPort = null;
  let barFrame = null;
  let barNonce = "";
  let barLoads = 0;
  let barTimer = 0;
  let barFailed = false; // the iframe didn't answer in time (the note shows; it's tried again on the way)
  let barTried = 0;
  let noteTimer = 0;
  let barPick = false; // the bar asks for hover outlines and click-to-attach (it's open and in use)
  let pickOn = false;
  let altHeld = false;
  let hoverOpened = false;
  let pendingOpen = null;
  let recOn = false; // Eye is recording (or Chrome asks what to record): nothing of Eye's on the page
  let ripples = null; // {host, layer} while recording with click ripples on
  let heldNotes = []; // notes for the bar while Eye recorded (or before the bar was up): shown when it ends
  let heldChips = []; // chips for the bar before it was up
  const uid = () => crypto.randomUUID();
  const tell = (m) => barPort?.postMessage(m);

  // ----- the parts that load on demand (page/*.js), each imported once from Eye's per-session address -----
  const mods = new Map();
  const load = (name) => {
    if (!mods.has(name)) mods.set(name, import(chrome.runtime.getURL(`page/${name}.js`)).catch((e) => (mods.delete(name), Promise.reject(e))));
    return mods.get(name);
  };
  let shots = null; // page/shots.js: keeping Eye out of a capture, the area box, the full page's steps
  let edit = null; // page/edit.js: Eye mode, the code picker and its inspector
  async function getShots() {
    const m = await load("shots");
    if (!live()) throw new Error("Eye was updated — reload this page.");
    return (shots ||= m.makeShots({ hosts: () => [barHost], root: barRoot, layer: barUi }));
  }
  async function getEdit() {
    const m = await load("edit");
    if (!live()) throw new Error("Eye was updated — reload this page.");
    return (edit ||= m.makeEdit({ root: barRoot, layer: barUi, ours, cssPath, labelOf, keyStyles, pageMeta, pushUndo, undoLast, chip: attachChip, note, changed: onEditMode }));
  }
  // Eye mode or the code picker began or ended. Meanwhile the bar is that mode's (its own bar sits
  // where Eye's does): the handle hides, the bottom edge doesn't open the bar, ⌥-click doesn't attach.
  function onEditMode() {
    const on = !!edit?.active();
    const was = barUi.hasAttribute("data-edit");
    barUi.toggleAttribute("data-edit", on);
    if (on) {
      clearTimeout(edgeTimer);
      edgeTimer = 0;
      if (barOpen) tell({ t: "close", why: "mode" });
    } else if (was) tell({ t: "resume" }); // (a bar that's kept open opens again)
    updatePick();
  }
  // Eye mode or the code picker, from the bar (folded by now): what goes wrong shows as a line over it.
  const withEdit = (fn, what) =>
    getEdit().then(
      (x) => {
        try {
          fn(x);
        } catch {
          note(`${what} didn't start · reload this page`);
        }
      },
      () => note(`${what} couldn't load · reload this page`),
    );

  // ----- what Eye says on a page: a line over the bar (its own chat), nothing else -----
  // While Eye records nothing of it shows (the notes wait for the end, as agents' lines do in the bar).
  // → "shown" · "held" (while Eye records, or before the bar is up) · "lost" (no bar can load here).
  function note(text) {
    const t = String(text ?? "").slice(0, 300);
    if (!t) return "lost";
    if (barFailed && !recOn) return "lost";
    if (recOn || !barReady) {
      heldNotes = [...heldNotes, t].slice(-5);
      return "held";
    }
    tell({ t: "deliver", lines: [t], chips: [] });
    return "shown";
  }
  function flushHeld() {
    if (recOn || !barReady) return;
    const lines = heldNotes;
    const chips = heldChips;
    heldNotes = [];
    heldChips = [];
    if (lines.length || chips.length) tell({ t: "deliver", lines, chips });
  }
  /** A chip for the bar ({kind, title, clip, thumb?}), and the bar opened to say what to do with it. */
  function attachChip(c) {
    if (!c?.clip || recOn) return;
    const chip = { id: uid(), ...c };
    openBar({ focus: true, selection: false });
    if (barReady) tell({ t: "chip", chip });
    else heldChips = [...heldChips, chip].slice(-8);
  }

  // Eye reloaded or updated under this page: this script is left behind with no extension.
  // It then takes itself off the page (its host, every listener) instead of swallowing keys
  // and clicks for a bar that can't answer.
  const offs = [];
  const on = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    offs.push(() => target.removeEventListener(type, fn, opts));
  };
  const alive = () => !dead && isAlive();
  function teardown() {
    if (dead) return;
    dead = true;
    for (const off of offs.splice(0)) off();
    clearTimeout(barTimer);
    clearTimeout(edgeTimer);
    try {
      barPort?.close();
    } catch {
      /* gone */
    }
    removeEventListener("mousemove", onMove, MOVE);
    try {
      edit?.destroy(); // (Eye mode off, the page as you left it)
    } catch {
      /* going anyway */
    }
    try {
      shots?.restore(); // (a full-page shot's hidden headers and scroll, put back)
    } catch {
      /* going anyway */
    }
    barHost.remove();
    ripples?.host.remove();
    if (window.__eyeLoaded === me) delete window.__eyeLoaded; // (a later Eye can load here)
  }
  // In a handler: false (and the page is cleaned up) once Eye is gone.
  const live = () => alive() || (teardown(), false);

  async function makeFrame() {
    if (!live()) return;
    barFrame?.remove();
    barPort?.close();
    barPort = null;
    barLoads = 0;
    barNonce = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");
    clearTimeout(barTimer);
    barTried = Date.now();
    barTimer = setTimeout(() => !barReady && noBar(), BAR_WAIT);
    // The worker learns the nonce first: bar.html runs only for the nonce Eye gave this tab.
    await ask({ type: "bar:nonce", n: barNonce }).catch(() => {});
    const f = el("iframe", { class: "frame", title: "Eye", tabindex: "-1" });
    f.addEventListener("load", () => onFrameLoad(f));
    f.src = `${chrome.runtime.getURL("bar.html")}#n=${barNonce}`;
    barFrame = f;
    barUi.append(f);
  }
  function onFrameLoad(f) {
    if (f !== barFrame) return;
    // A second load means it was sent somewhere else (only the page could): start over.
    if (++barLoads > 1) return void makeFrame();
    const ch = new MessageChannel();
    barPort = ch.port1;
    barPort.onmessage = (e) => onBar(e.data);
    f.contentWindow.postMessage({ t: "port", n: barNonce }, EXT, [ch.port2]);
  }
  // The iframe didn't answer: no bar here (nothing is ever typed into the page itself), just the note.
  function noBar() {
    if (barReady || !live()) return;
    barFailed = true;
    pendingOpen = null; // (an open asked for long ago isn't wanted when the bar turns up later)
    showNoBar();
  }
  function showNoBar() {
    barUi.setAttribute("data-nobar", "");
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => barUi.removeAttribute("data-nobar"), NOTE_MS);
  }

  function onBar(m) {
    if (!m || typeof m !== "object") return;
    if (m.t === "ready") {
      // (late is fine: the bar takes over from the note)
      clearTimeout(barTimer);
      barFailed = false;
      clearTimeout(noteTimer);
      barUi.removeAttribute("data-nobar");
      barReady = true;
      barUi.setAttribute("data-ready", "");
      if (recOn) tell({ t: "rec", on: true });
      if (pendingOpen) {
        const p = pendingOpen;
        pendingOpen = null;
        openBar(p);
      }
      flushHeld();
      syncMoves();
      return;
    }
    switch (m.t) {
      case "size":
        sizeFrame(m);
        setBarOpen(!!m.open);
        break;
      case "collapse":
        setBarOpen(false);
        giveFocusBack();
        break;
      case "blur":
        giveFocusBack();
        break;
      case "pick":
        barPick = !!m.on;
        updatePick();
        break;
      case "local":
        // (the bar has folded already: what goes wrong is said as a line over it)
        if (m.cmd === "edit") withEdit((x) => x.startEye(), "Eye mode");
        else if (m.cmd === "code") withEdit((x) => x.startPick(), "the code picker");
        // The box you drag goes back to the bar, which sends it with its line (/shot area) to be captured.
        else if (m.cmd === "shot" && m.arg === "area")
          getShots()
            .catch(() => null)
            .then(async (sh) => {
              if (!sh) return note("the area picker couldn't load · reload this page");
              const rect = await sh.area();
              if (rect && live()) tell({ t: "area", rect });
            })
            .catch(() => note("the area shot didn't work · try again"));
        break;
      case "focus":
        // (the bar has something to show you: an area shot it just took)
        openBar({ focus: true });
        break;
      case "theme":
        if (m.theme === "light" || m.theme === "dark") barUi.setAttribute("data-theme", m.theme);
        break;
    }
  }
  function sizeFrame(m) {
    const hgt = Math.max(0, Math.min(Math.round(Number(m.h) || 0), innerHeight - 24));
    barFrame.style.height = `${hgt}px`;
    barFrame.style.visibility = hgt ? "visible" : "hidden";
    // (only an open bar takes the pointer: a page can't find what's showing with elementFromPoint)
    barFrame.style.pointerEvents = hgt && m.open ? "auto" : "none";
  }
  function setBarOpen(on) {
    if (on === barOpen) return;
    barOpen = on;
    barUi.toggleAttribute("data-open", on);
    if (!on) {
      hoverOpened = false;
      barPick = false;
    }
    updatePick();
    syncMoves();
  }
  function giveFocusBack() {
    if (barRoot.activeElement === barFrame) barFrame.blur();
  }
  // `selection`: text highlighted when the bar opens comes with it (not when something else is being attached).
  function openBar({ focus = false, selection = true } = {}) {
    if (!live() || document.fullscreenElement || recOn) return;
    if (!barReady) {
      pendingOpen = { focus: focus || !!pendingOpen?.focus, selection: selection && pendingOpen?.selection !== false };
      // No bar here: the note again, and the iframe tried again (it opens if it answers now).
      if (barFailed) {
        showNoBar();
        if (Date.now() - barTried > BAR_RETRY) makeFrame();
      }
      return;
    }
    const chip = selection ? selectionChip() : null;
    if (barFrame) {
      if ((parseFloat(barFrame.style.height) || 0) < 46) barFrame.style.height = "46px";
      barFrame.style.visibility = "visible";
      barFrame.style.pointerEvents = "auto";
      if (focus) barFrame.focus();
    }
    tell({ t: "open", focus });
    if (chip) tell({ t: "chip", chip });
    setBarOpen(true);
  }

  // ----- chips: ⌥-click (or a click while the bar is open) on a picture or video; the selection -----
  function selectionChip() {
    const sel = getSelection();
    const text = String(sel || "").trim();
    if (!sel || sel.isCollapsed || text.length < 2 || editableNode(sel.anchorNode)) return null;
    const clip = selectionClip(text);
    return clip ? { id: uid(), kind: "text", title: text.slice(0, 80), clip } : null;
  }
  async function attachMedia(node, openIt) {
    if (openIt && !barOpen) openBar({ focus: true });
    let clip;
    try {
      clip = await clipFor(node);
    } catch {
      return;
    }
    const video = node instanceof HTMLVideoElement;
    tell({ t: "chip", chip: { id: uid(), kind: video ? "video" : "image", title: clip.title || clip.alt || "", thumb: clip.dataUrl || clip.src || clip.poster || null, clip } });
  }
  // A click aimed at the page's own control (a video's pause button, a link, a field) stays the page's.
  const CONTROLS = "button, a[href], input, select, textarea, [role='button'], [contenteditable]:not([contenteditable='false'])";
  function controlInTheWay(e, media) {
    for (const n of e.composedPath()) {
      if (n === media) return false; // (a picture inside a link is still the picture)
      if (n instanceof Element && n.matches(CONTROLS)) return true;
    }
    return false;
  }
  // Only real presses count: a page's own synthetic events never open the bar or attach anything.
  // (In Eye mode ⌥ drags a piece of the page, and the code picker takes every click: neither attaches.)
  const onPickPress = (e) => {
    if (!e.isTrusted || !barReady || recOn || !(e.altKey || barPick) || e.button !== 0 || ours(e) || edit?.active()) return;
    if (!live()) return;
    const m = mediaAt(e.clientX, e.clientY);
    if (!m || !bigEnough(m) || controlInTheWay(e, m)) return;
    // Taken by Eye (⌥-click on a link would download it; a click would follow it).
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === "click") attachMedia(m, e.altKey);
  };
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) on(window, t, onPickPress, true);

  // ----- hover outline: only while the bar is open or ⌥ is held -----
  let pickRaf = 0;
  let pickXY = null;
  let outlined = null;
  function updatePick() {
    const on = barReady && (barPick || altHeld) && !edit?.active();
    if (on === pickOn) return;
    pickOn = on;
    if (!on) showOutline(null);
  }
  function showOutline(n) {
    outlined = n;
    if (!n) return void (barOutline.style.display = "none");
    const r = n.getBoundingClientRect();
    Object.assign(barOutline.style, { display: "block", left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  }
  function pickAt(x, y) {
    pickXY = [x, y];
    if (pickRaf) return;
    pickRaf = requestAnimationFrame(() => {
      pickRaf = 0;
      if (!pickOn || !pickXY) return;
      const m = mediaAt(pickXY[0], pickXY[1]);
      showOutline(m && bigEnough(m) ? m : null);
    });
  }
  on(window, "scroll", () => outlined && showOutline(outlined), { passive: true, capture: true });
  const setAlt = (on) => {
    if (altHeld === on) return;
    altHeld = on;
    updatePick();
    syncMoves();
  };

  // ----- the bottom edge -----
  let edgeTimer = 0;
  let edgeNear = false;
  function edgeAt(x, y) {
    const near = y >= innerHeight - EDGE && Math.abs(x - innerWidth / 2) <= EDGE_HALF;
    edgeNear = near;
    if (near) {
      if (!barOpen && !edgeTimer && !edit?.active())
        edgeTimer = setTimeout(() => {
          edgeTimer = 0;
          if (edgeNear && !barOpen && !document.fullscreenElement) {
            hoverOpened = true;
            openBar();
          }
        }, EDGE_DWELL);
      return;
    }
    clearTimeout(edgeTimer);
    edgeTimer = 0;
    if (!hoverOpened || !barOpen) return;
    // Away from the bar it opened (above it by a margin, or well to the side): it folds, unless it's in use.
    const top = innerHeight - 16 - (parseFloat(barFrame?.style.height) || 46) - 40;
    if (y < top || Math.abs(x - innerWidth / 2) > EDGE_HALF + 64) {
      hoverOpened = false;
      tell({ t: "close", why: "leave" });
    }
  }
  // ----- pointer moves: listened to only while they can matter -----
  // The bar is open (hover outlines; folding when the pointer leaves a bar it opened), ⌥ is held
  // (outlines), or the pointer is over something that reaches down to where the bar opens: what it
  // just entered (mouseover, once per element) is near the bottom, or a box that covers that edge.
  // Anywhere else on the page there's no mousemove listener at all.
  const MOVE = { passive: true, capture: true };
  const BAND = 120; // the pointer entering something this close to the bottom
  let nearEdge = false;
  let moving = false;
  function onMove(e) {
    if (!e.isTrusted || !live()) return;
    if (e.altKey !== altHeld) setAlt(e.altKey);
    if (barReady) edgeAt(e.clientX, e.clientY);
    if (pickOn) pickAt(e.clientX, e.clientY);
  }
  function syncMoves() {
    const want = !dead && barReady && (barOpen || altHeld || nearEdge);
    if (want === moving) return;
    moving = want;
    if (want) addEventListener("mousemove", onMove, MOVE);
    else removeEventListener("mousemove", onMove, MOVE);
  }
  // (each element's box read once until the page scrolls or resizes: no layout forced on every crossing)
  let boxes = new WeakMap();
  const forget = () => (boxes = new WeakMap());
  function reachesEdge(e) {
    if (e.clientY >= innerHeight - BAND || ours(e)) return true;
    const t = e.target;
    if (!(t instanceof Element)) return false;
    let r = boxes.get(t);
    if (!r) boxes.set(t, (r = t.getBoundingClientRect()));
    return r.bottom >= innerHeight - EDGE && r.top < innerHeight && r.left <= innerWidth / 2 + EDGE_HALF && r.right >= innerWidth / 2 - EDGE_HALF;
  }
  on(window, "scroll", forget, { passive: true, capture: true });
  on(window, "resize", forget, { passive: true });
  on(
    window,
    "mouseover",
    (e) => {
      if (!e.isTrusted || !live()) return;
      if (e.altKey !== altHeld) setAlt(e.altKey);
      nearEdge = reachesEdge(e);
      syncMoves();
    },
    MOVE,
  );
  on(
    window,
    "dragenter",
    (e) => {
      // Files dragged in: the bar opens to take them (they drop straight into it).
      if (!e.isTrusted || !live()) return;
      if (barReady && !barOpen && [...(e.dataTransfer?.types || [])].includes("Files")) {
        hoverOpened = true;
        openBar();
      }
    },
    true,
  );
  on(window, "drop", (e) => e.isTrusted && hoverOpened && tell({ t: "close", why: "leave" }), true);

  // ----- keys: backtick opens (unless you're typing in the page), Esc folds -----
  function typingInPage(e) {
    if (document.designMode === "on") return true;
    let a = document.activeElement;
    while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
    for (const n of [e.composedPath?.()[0], e.target, a]) {
      if (!(n instanceof Element)) continue;
      if (n === barHost) return true; // Eye's own field (the inspector's HTML)
      if (n.isContentEditable || n.closest(TYPING)) return true;
    }
    return false;
  }
  on(
    window,
    "keydown",
    (e) => {
      if (!e.isTrusted) return; // (a page's synthetic keys never open the bar or move focus)
      if (e.key !== "Alt" && e.key !== "Escape" && e.key !== "`") return;
      if (!live()) return; // Eye is gone: the key is the page's
      if (e.key === "Alt") return setAlt(true);
      if (e.key === "Escape") {
        if (barOpen && !e.isComposing) tell({ t: "close", why: "esc" });
        return;
      }
      if (e.key !== "`" || e.isComposing || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (typingInPage(e)) return;
      if (recOn) {
        // (while Eye records, the backtick stops it)
        e.preventDefault();
        e.stopImmediatePropagation();
        return void ask({ type: "rec:stop" }).catch(() => {});
      }
      if (document.fullscreenElement) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      openBar({ focus: true });
    },
    true,
  );
  on(window, "keyup", (e) => e.isTrusted && e.key === "Alt" && setAlt(false), true);
  on(window, "blur", () => setAlt(false));
  // While something is fullscreen (a video), and while Eye records, Eye draws nothing.
  function syncHosts() {
    barHost.style.display = document.fullscreenElement || recOn ? "none" : "block";
  }
  on(document, "fullscreenchange", () => {
    syncHosts();
    if (document.fullscreenElement && barOpen) tell({ t: "close", why: "fullscreen" });
  });

  // ----- recording: Eye out of the page, the bar told; click ripples if they're on -----
  function setRec(on) {
    if (!!on === recOn) return;
    recOn = !!on;
    if (recOn) {
      giveFocusBack();
      clearTimeout(edgeTimer);
      edgeTimer = 0;
      hoverOpened = false;
      pendingOpen = null;
      showOutline(null);
    } else {
      ripples?.host.remove();
      ripples = null;
    }
    tell({ t: "rec", on: recOn });
    syncHosts();
    flushHeld(); // (what agents asked to show meanwhile, now)
  }
  // A click shows as a ring for a moment, in the recording (its own host: the <eye-ui> is hidden).
  function ripple(e) {
    if (!recOn || !settings.clickRipples || !e.isTrusted || e.button !== 0 || !live()) return;
    if (!ripples) {
      const rh = document.createElement("eye-ripples");
      rh.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
      const rr = rh.attachShadow({ mode: "closed" });
      const css = document.createElement("style");
      css.textContent = `
        :host{all:initial}
        .layer{position:fixed;inset:0;pointer-events:none}
        .rp{position:fixed;width:40px;height:40px;margin:-20px 0 0 -20px;border-radius:50%;box-sizing:border-box;border:2px solid var(--eye-fg);box-shadow:0 0 0 1px var(--eye-bg),inset 0 0 0 1px var(--eye-bg);opacity:0;animation:rp 600ms var(--eye-ease,cubic-bezier(.2,.7,.2,1)) forwards}
        @keyframes rp{0%{opacity:1;transform:scale(.5)}33%{opacity:1;transform:none}70%{opacity:1;transform:none}100%{opacity:0;transform:none}}
        @media (prefers-reduced-motion:reduce){.rp{animation:rp-still 600ms steps(1,end) forwards}@keyframes rp-still{0%{opacity:1}100%{opacity:0}}}
      `;
      const layer = el("div", { class: "layer", "data-theme": matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark" });
      rr.append(sheet("theme.css"), css, layer);
      document.documentElement.append(rh);
      ripples = { host: rh, layer };
    }
    const dot = el("div", { class: "rp" });
    dot.style.left = `${e.clientX}px`;
    dot.style.top = `${e.clientY}px`;
    ripples.layer.append(dot);
    dot.addEventListener("animationend", () => dot.remove(), { once: true });
    setTimeout(() => dot.remove(), 1200);
  }
  on(window, "pointerdown", ripple, { capture: true, passive: true });
  // (a page that loads while Eye records)
  ask({ type: "rec:state" }).then((r) => r?.on && live() && setRec(true), () => {});
  // A prerendered page gets its bar when it's shown (its 1.5 s wait would run out unseen).
  if (document.prerendering) on(document, "prerenderingchange", () => makeFrame(), { once: true });
  else makeFrame();

  // ----- Send to Animate: Eye opened this tab as <Animate>/?from=eye#eye=<nonce> (see background.js) -----
  // When Animate's page says it's ready, the worker hands this page the brief and the files (in chunks),
  // and they go to the page as Files, in one message to this window; what Animate answers goes back to
  // the worker, for the bar that asked. The worker gives nothing unless this is the origin the hand-off
  // was opened for, in the tab it opened: on any other page (and without ?from=eye) nothing happens here.
  // Animate says it's ready once; said before this script was there, animate-early.js heard it.
  if (new URLSearchParams(location.search).get("from") === "eye") {
    let step = "waiting"; // → "taking" → "sent" (Animate's answer is awaited) → "done"
    // (only this window's own messages, from its own origin: no frame or other page is heard)
    const fromPage = (e) => e.source === window && e.origin === location.origin && !!e.data && typeof e.data === "object" && e.data.v === 1;
    const bytesOf = (b64) => {
      const s = atob(String(b64 ?? ""));
      const out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
      return out;
    };
    const handOver = async () => {
      const h = await ask({ type: "animate:pending" });
      if (!h?.ok || !Array.isArray(h.files) || typeof h.nonce !== "string") return void (step = "done");
      const files = [];
      for (let i = 0; i < h.files.length; i++) {
        const f = h.files[i];
        const parts = []; // (each chunk a Blob as it comes: its bytes needn't stay in memory twice)
        for (let n = 0; n < Math.min(Number(f.chunks) || 0, 1000); n++) parts.push(new Blob([bytesOf((await ask({ type: "animate:chunk", tabId: h.tabId, i, n })).data)]));
        files.push(new File(parts, String(f.name || "file"), { type: String(f.mime || "") }));
      }
      if (!live()) return void (step = "done");
      step = "sent";
      window.postMessage({ type: "eye:animate", v: 1, nonce: h.nonce, brief: String(h.brief ?? ""), files }, location.origin);
    };
    const take = () => {
      if (step !== "waiting" || !live()) return;
      step = "taking";
      handOver().catch(() => (step = "done"));
    };
    on(window, "message", (e) => {
      if (!fromPage(e) || !live()) return;
      const d = e.data;
      if (d.type === "animate:ready") take();
      else if (step === "sent" && d.type === "animate:accepted" && typeof d.filmId === "string") {
        step = "done";
        ask({ type: "animate:accepted", filmId: d.filmId.slice(0, 200) }).catch(() => {});
      } else if (step === "sent" && d.type === "animate:refused" && typeof d.reason === "string") {
        step = "done";
        ask({ type: "animate:refused", reason: d.reason.slice(0, 40) }).catch(() => {});
      }
    });
    if (globalThis.__eyeAnimateReady === true) take(); // (animate-early.js shares this script's world)
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    // Taken off the page (Eye was reloaded): no answer at all, not even to ping, so a new copy gets injected.
    if (dead) return;
    const run = async () => {
      switch (msg?.type) {
        case "ping":
          return { ok: true };
        case "settings:changed":
          if (msg.settings) settings = { ...settings, ...msg.settings };
          return { ok: true };
        case "menu": {
          // Chrome's shortcuts (⌥⇧E, ⌥⇧C), the panel's buttons, /edit and /code from elsewhere, and the right-click menu.
          const a = msg.action;
          if (a === "eye-mode") return (await getEdit()).startEye(), { ok: true };
          if (a === "pick-code") return (await getEdit()).startPick(), { ok: true };
          const clip = await clipFromMenu(msg.info || {});
          // "Add to Eye bin": the worker keeps it (and says so over the bar); "Ask Eye about this": it's attached.
          if (a === "bin") return { ok: true, clip };
          if (a === "ask") {
            const chip = menuChip(clip);
            if (chip) attachChip(chip);
            else openBar({ focus: true });
          }
          return { ok: true };
        }
        case "tool":
          if (msg.name === "page_read") return pageRead(msg.args || {});
          if (msg.name === "page_edit") return pageEdit(msg.args || {});
          if (msg.name === "notify") {
            // A line over the bar. (Nothing of Eye's shows while it records: the note waits, as agents' lines do.)
            const how = note(msg.args?.message);
            if (how === "shown") return { text: "Shown to the person." };
            if (how === "held") return { text: recOn ? "Eye is recording; this will show when the recording ends." : "Eye's bar is still loading on this page; this will show once it's up." };
            return { text: "Not shown: Eye's bar can't load on this page. Say it in your answer instead." };
          }
          throw new Error(`Unknown page tool ${msg.name}`);
        case "shot:hide":
          return (await getShots()).hide(!!msg.on);
        case "rec":
          setRec(!!msg.on);
          // (painted before the worker goes on: the first frame of a recording has none of Eye in it)
          await new Promise((r) => {
            requestAnimationFrame(() => requestAnimationFrame(r));
            setTimeout(r, 250);
          });
          return { ok: true };
        case "bar:open":
          // Chrome's "Open the bar" command: what the backtick does (while Eye records, it stops it).
          if (recOn) await ask({ type: "rec:stop" });
          else openBar({ focus: true });
          return { ok: true };
        case "shot:full": {
          const sh = await getShots();
          if (msg.op === "start") return sh.fullStart();
          if (msg.op === "step") return sh.fullStep(Number(msg.i) || 0, Number(msg.y) || 0);
          return sh.fullEnd();
        }
        case "page:context":
          return pageContext();
        case "map:collect":
          return mapCollect();
        default:
          return { ok: false };
      }
    };
    run()
      .then(reply)
      .catch((e) => reply({ error: e?.message || String(e) }));
    return true;
  });
})();
