// Eye — the first moment of a hand-off to Animate (see "Send to Animate" in content.js and background.js).
// Animate says {type:"animate:ready", v:1} once, and may say it before content.js (document_idle) is on
// the page. This runs at document_start and only marks that it was said, in the world it shares with
// content.js, which takes it from there. On any other page (not the top frame, no ?from=eye) it stops here.
(() => {
  if (window.top !== window || new URLSearchParams(location.search).get("from") !== "eye") return;
  addEventListener("message", function heard(e) {
    const d = e.data;
    if (e.source !== window || e.origin !== location.origin || !d || typeof d !== "object" || d.type !== "animate:ready" || d.v !== 1) return;
    globalThis.__eyeAnimateReady = true;
    removeEventListener("message", heard);
  });
})();
