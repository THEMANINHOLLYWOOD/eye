// Eye — the side panel's Settings: your accounts, your name for BRN, the look, the bar, which engine
// Eye's agents run and whether Claude and Codex are signed in, linking your agents, the mic for
// /record mic, and the shortcuts. Each time Settings shows: what's saved, whether your agents are
// linked, whether Claude and Codex are signed in, and whether Eye may use the mic (a half-done link
// or unlink starts over). panel.js wires in what it shares and gets back what it calls.

/**
 * deps: $ · $$ · el · ask(msg) · flash(text) · showTab(name)   (panel.js's helpers)
 *       current() → the tab or view showing · hub() → your agents' state (agents:state)
 *       loadAgents() → that state again (it calls renderLink) · setDests(state) → the bin footer's destinations
 * → { openSettings, renderLink, loadAuth, authFailed, startMicTab }
 */
export function initSettings(deps) {
  const { $, $$, el, ask, flash, showTab } = deps;
  const d = deps;

  function openSettings() {
    resetLink({ open: false });
    $("#micMsg").textContent = "";
    settleSignIns();
    loadSettings().catch((e) => flash(e.message));
    d.loadAgents();
    loadAuth();
    watchMic();
    loadShortcuts();
  }
  async function loadSettings() {
    const st = await ask({ type: "state" });
    d.setDests(st);
    const acct = (id, app, name, a, extra) =>
      $(id).replaceChildren(
        el("div", { class: "who" }, el("b", { text: name }), el("span", { class: "sm", text: a.signedIn ? `${a.email}${extra || ""}` : app === "brn" ? "Admins sign in for Files" : "Sign in for your boards" })),
        el("button", { class: a.signedIn ? "btn" : "btn go", text: a.signedIn ? "Sign out" : "Sign in", onclick: () => ask({ type: a.signedIn ? "signOut" : "signIn", app }).then(loadSettings).catch((e) => flash(e.message)) }),
      );
    acct("#acctSbm", "sbm", "Storyboardmore", st.accounts.sbm);
    acct("#acctBrn", "brn", "BRN PRODUCTIONS", st.accounts.brn, st.accounts.brn.admin ? " · admin" : "");
    $("#idName").value = st.settings.identity?.name || "";
    $("#idEmail").value = st.settings.identity?.email || "";
    $("#setKeepBar").checked = !!st.settings.keepBarOpen;
    $("#setRipples").checked = !!st.settings.clickRipples;
    $("#setWebSearch").checked = !!st.settings.codexWebSearch;
    $("#setCommands").checked = !!st.settings.allowCommands;
    $("#cmdWarn").hidden = !st.settings.allowCommands;
    $("#setModel").value = st.settings.model || "";
    markTheme(st.settings.theme);
    markEngine(st.settings.engine);
  }
  // A segmented control's buttons: the one whose data-<key> is `value` is pressed.
  function markSeg(sel, key, value) {
    $$(`${sel} button`).forEach((b) => {
      const on = b.dataset[key] === value;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", String(on));
    });
  }
  const markTheme = (theme = "auto") => markSeg("#setTheme", "themeValue", theme);
  let engine = "claude";
  function markEngine(e = "claude") {
    engine = e;
    markSeg("#setEngine", "engine", e);
    $("#engineNote").hidden = !(e === "codex" && auth?.codex && !auth.codex.installed);
  }
  $$("#setTheme button").forEach((b) =>
    b.addEventListener("click", () => {
      markTheme(b.dataset.themeValue);
      ask({ type: "settings", patch: { theme: b.dataset.themeValue } }).catch((e) => flash(e.message));
    }),
  );
  $$("#setEngine button").forEach((b) =>
    b.addEventListener("click", () => {
      markEngine(b.dataset.engine);
      ask({ type: "settings", patch: { engine: b.dataset.engine } }).catch((e) => flash(e.message));
    }),
  );
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes["eye.settings"]) return;
    markTheme(changes["eye.settings"].newValue?.theme ?? "auto");
    markEngine(changes["eye.settings"].newValue?.engine ?? "claude");
  });
  $("#idSave").addEventListener("click", async () => {
    await ask({ type: "settings", patch: { identity: { name: $("#idName").value.trim(), email: $("#idEmail").value.trim() } } });
    $("#idMsg").textContent = "Saved.";
  });
  const saveToggle = (sel, key) => $(sel).addEventListener("change", (e) => ask({ type: "settings", patch: { [key]: e.target.checked } }).catch((err) => flash(err.message)));
  saveToggle("#setKeepBar", "keepBarOpen");
  saveToggle("#setRipples", "clickRipples");
  saveToggle("#setWebSearch", "codexWebSearch");
  saveToggle("#setCommands", "allowCommands");
  $("#setCommands").addEventListener("change", (e) => ($("#cmdWarn").hidden = !e.target.checked));
  $("#setModel").addEventListener("change", (e) => ask({ type: "settings", patch: { model: e.target.value } }).catch((err) => flash(err.message)));
  $("#openShortcuts").addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }));
  $$("[data-copy]").forEach((b) =>
    b.addEventListener("click", () =>
      navigator.clipboard.writeText(b.dataset.copy).then(
        () => flash("Copied · paste it in Terminal"),
        () => flash("Couldn't copy · select the line instead"),
      ),
    ),
  );

  // ----- shortcuts: the backtick, then Chrome's own, as they're set now (yours, if you changed them) -----
  const COMMANDS = [
    ["record-tab", "Record this tab (again: stop)"],
    ["_execute_action", "Open Eye · stops a recording"],
    ["eye-mode", "Eye mode: edit the page"],
    ["pick-code", "Pick a piece of the page's code"],
    ["open-bar", "Open the bar"],
  ];
  const DEFAULT_KEYS = { "record-tab": "⌥⇧R", _execute_action: "⌥⇧Y", "eye-mode": "⌥⇧E", "pick-code": "⌥⇧C", "open-bar": "" };
  async function loadShortcuts() {
    const set = await chrome.commands
      .getAll()
      .then((all) => Object.fromEntries(all.map((c) => [c.name, c.shortcut || ""])))
      .catch(() => DEFAULT_KEYS);
    $("#keys").replaceChildren(
      el("li", {}, el("kbd", { text: "`" }), " Open the bar (not while you type in a field)"),
      ...COMMANDS.filter(([name]) => name in set).map(([name, what]) =>
        el("li", { "data-command": name }, set[name] ? el("kbd", { text: set[name] }) : el("span", { class: "none", text: "no key" }), ` ${what}`),
      ),
    );
  }

  // ----- your agents: linking (here only; the bar just points here) -----
  // An Icarus save code (Eye derives the owner key Icarus uses), an owner key, or "Start fresh": a new
  // owner, and the helper adds daimon to Claude Code on this Mac. Nothing is made before you agree:
  // if Claude Code already reports to a hub, or Eye would leave a fresh space (which has no save code
  // to come back with), the first click only says so, and the second goes ahead.
  const link = { how: "icarus", open: false, armed: null, existing: false, busy: false }; // armed: "link" | "fresh" | "unlink"
  const LINKED_WITH = { icarus: "with your Icarus save code", key: "with an owner key", fresh: "a fresh space" };
  const UNSET = "Claude Code has no daimon setting now · run daimon's own setup again";
  const leavingFresh = () => !!(d.hub()?.linked && d.hub().how === "fresh");
  /** Back to a calm form: nothing armed, no message, and no key left in its field. */
  function resetLink({ open = link.open } = {}) {
    Object.assign(link, { open, armed: null, existing: false });
    $("#linkMsg").textContent = "";
    $("#linkKey").value = "";
  }
  function renderLink() {
    const s = d.hub();
    if (!s) return;
    const a = link.armed;
    $("#linkForm").hidden = s.linked && !link.open;
    $("#linkCode").hidden = link.how !== "icarus";
    $("#linkKey").hidden = link.how !== "key";
    $("#linkSwap").textContent = link.how === "icarus" ? "Use an owner key instead" : "Use an Icarus save code instead";
    $("#linkGo").disabled = $("#linkFresh").disabled = link.busy;
    $("#linkGo").textContent = a === "link" ? "Link anyway" : "Link";
    $("#linkFresh").textContent = a === "fresh" ? "Start fresh anyway" : "Start fresh";
    $("#freshWarn").hidden = $("#freshReplace").hidden = !(a === "fresh" && link.existing);
    $("#leaveWarn").hidden = !((a === "link" || a === "fresh") && leavingFresh());
    $("#armCancel").hidden = !(a === "link" || a === "fresh");
    const how = LINKED_WITH[s.how] || LINKED_WITH.key;
    $("#linkStatus").textContent = !s.linked ? "not linked" : s.connected ? `● connected · ${how}` : s.error ? `○ offline · ${how}` : `○ connecting · ${how}`;
    // (a fresh space's note says what its empty hint would)
    $("#linkHint").textContent = !s.linked ? "Your Claude Code sessions show in Agents and the bar once you link." : s.error || (s.how === "fresh" ? "" : s.hint);
    $("#linkNote").hidden = !(s.linked && s.how === "fresh");
    $("#linkMore").hidden = !s.linked;
    $("#linkMore").textContent = link.open ? "Cancel" : "Link another";
    $("#linkUnlink").hidden = !s.linked;
    $("#linkUnlink").textContent = a === "unlink" ? "Unlink anyway" : "Unlink";
    $("#unlinkWarn").hidden = a !== "unlink";
  }
  const linkField = () => (link.how === "icarus" ? $("#linkCode") : $("#linkKey"));
  const showLinkError = (text) => {
    $("#linkMsg").className = "sm bad";
    $("#linkMsg").textContent = text;
  };
  /** One agents:link call with the form busy meanwhile; its answer (a refusal is an answer too, in its own words). */
  async function linkCall(body, busyText) {
    const msg = $("#linkMsg");
    msg.className = "sm";
    msg.textContent = busyText;
    link.busy = true;
    renderLink();
    const r = await chrome.runtime.sendMessage({ type: "agents:link", ...body }).catch((e) => ({ ok: false, error: e.message }));
    link.busy = false;
    msg.textContent = "";
    return r || { ok: false, error: "Eye didn't answer · try again" };
  }
  async function linkDone(r) {
    if (r.ok) {
      $("#linkCode").value = "";
      resetLink({ open: false });
    }
    await d.loadAgents();
    renderLink();
  }
  async function linkWith(how) {
    if (link.busy) return;
    const field = linkField();
    const value = field.value.trim();
    if (!value) return field.focus();
    // Leaving a fresh space: say so first.
    if (leavingFresh() && link.armed !== "link") return void ((link.armed = "link"), (link.existing = false), renderLink());
    const r = await linkCall(how === "icarus" ? { how, code: value } : { how, key: value }, "linking…");
    link.armed = null;
    if (!r.ok) showLinkError(r.error || "that didn't link");
    await linkDone(r);
  }
  async function startFresh() {
    if (link.busy) return;
    const confirmed = link.armed === "fresh";
    if (!confirmed && leavingFresh()) {
      // Ask the helper first (it makes nothing), then one confirm for whatever there is to say.
      const r = await linkCall({ how: "fresh", check: true }, "checking Claude Code…");
      if (r.ok) Object.assign(link, { armed: "fresh", existing: !!r.existing });
      else showLinkError(r.error || "couldn't check Claude Code");
      return renderLink();
    }
    const force = confirmed && link.existing;
    const r = await linkCall({ how: "fresh", force }, "starting fresh…");
    link.armed = null;
    if (!r.ok && r.existing && !force) Object.assign(link, { armed: "fresh", existing: true }); // (nothing was made)
    else if (!r.ok) showLinkError(r.unset ? `${UNSET} · ${r.error}` : r.error || "that didn't start");
    await linkDone(r);
  }
  $("#linkGo").addEventListener("click", () => linkWith(link.how));
  for (const f of ["#linkCode", "#linkKey"]) $(f).addEventListener("keydown", (e) => e.key === "Enter" && !e.isComposing && linkWith(link.how));
  $("#linkFresh").addEventListener("click", startFresh);
  $("#linkSwap").addEventListener("click", () => {
    link.how = link.how === "icarus" ? "key" : "icarus";
    resetLink();
    renderLink();
    linkField().focus();
  });
  $("#armCancel").addEventListener("click", () => ((link.armed = null), renderLink()));
  $("#linkMore").addEventListener("click", () => {
    resetLink({ open: !link.open });
    renderLink();
    if (link.open) linkField().focus();
  });
  $("#linkUnlink").addEventListener("click", async () => {
    // A fresh space has no save code to link back with: say so first.
    if (leavingFresh() && link.armed !== "unlink") return void ((link.armed = "unlink"), renderLink());
    resetLink({ open: false });
    const r = await chrome.runtime.sendMessage({ type: "agents:unlink" }).catch((e) => ({ ok: false, error: e.message }));
    if (!r?.ok) {
      link.open = true; // (where the message shows)
      showLinkError(r?.error || "that didn't unlink · try again");
    }
    await d.loadAgents();
    renderLink();
  });

  // ----- Claude and Codex: installed? signed in? (the helper asks their CLIs; Eye only reads the answer) -----
  let auth = null; // {claude, codex} from the helper, or {error, off}
  let authBusy = false;
  let authAgain = false;
  // Until when a "Sign in" waits to see that engine signed in (0: it isn't waiting). Meanwhile its button
  // is off (one Terminal is enough), and Settings looks again every few seconds while it shows.
  const signing = { claude: 0, codex: 0 };
  const SIGN_WAIT = 180000;
  let signWatch = 0;
  async function loadAuth() {
    if (authBusy) return void (authAgain = true);
    authBusy = true;
    try {
      do {
        authAgain = false;
        const r = await chrome.runtime.sendMessage({ type: "helper:auth" }).catch((e) => ({ error: e.message }));
        auth = r && !r.error ? r : { error: r?.error || "Eye's helper didn't answer", off: r?.code === "HELPER_OFF" };
        renderAuth();
      } while (authAgain);
    } finally {
      authBusy = false;
    }
  }
  function renderAuth() {
    for (const name of ["claude", "codex"]) {
      const a = auth?.[name];
      const status = $(`#${name}Status`);
      let signIn = false;
      let install = false;
      if (!auth) status.textContent = "checking…";
      else if (auth.off) status.replaceChildren("Eye's helper isn't running · ", el("button", { class: "link", text: "how to start it", onclick: () => showTab("agents") }));
      else if (auth.error) status.textContent = auth.error;
      else if (!a?.installed) (status.textContent = "not installed on this Mac"), (install = true);
      else if (a.signedIn) status.textContent = a.account ? `signed in · ${a.account}` : "signed in";
      else (status.textContent = "not signed in"), (signIn = true);
      if (a?.signedIn && signing[name]) endSignIn(name);
      $(`#${name}SignIn`).hidden = !signIn;
      $(`#${name}SignIn`).disabled = !!signing[name];
      $(`#${name}Install`).hidden = !install;
    }
    markEngine(engine);
  }
  function endSignIn(name) {
    signing[name] = 0;
    $(`#${name}Msg`).textContent = "";
    $(`#${name}SignIn`).disabled = false;
  }
  /** Looks again every few seconds while Settings shows and a sign-in waits; openSettings picks it back up. */
  function watchSignIn() {
    clearInterval(signWatch);
    signWatch = 0;
    if (!signing.claude && !signing.codex) return;
    signWatch = setInterval(() => {
      for (const name in signing) if (signing[name] && Date.now() > signing[name]) endSignIn(name);
      if (d.current() !== "settings" || (!signing.claude && !signing.codex)) return void (clearInterval(signWatch), (signWatch = 0));
      loadAuth();
    }, 4000);
  }
  async function signIn(name) {
    if (signing[name]) return;
    signing[name] = Date.now() + SIGN_WAIT;
    $(`#${name}SignIn`).disabled = true;
    const msg = $(`#${name}Msg`);
    msg.className = "sm";
    msg.textContent = "opening Terminal…";
    const r = await chrome.runtime.sendMessage({ type: "helper:login", engine: name }).catch((e) => ({ error: e.message }));
    if (!r?.opened) {
      endSignIn(name);
      msg.className = "sm bad";
      msg.textContent = r?.error || "Terminal didn't open";
      return;
    }
    msg.textContent = "Terminal is open · finish signing in there";
    watchSignIn();
  }
  $("#claudeSignIn").addEventListener("click", () => signIn("claude"));
  $("#codexSignIn").addEventListener("click", () => signIn("codex"));
  /** On showing Settings: a sign-in still waiting goes on; one that ran out (or an old error) goes. */
  function settleSignIns() {
    for (const name in signing) {
      if (signing[name] && Date.now() > signing[name]) endSignIn(name);
      if (!signing[name]) $(`#${name}Msg`).textContent = "";
    }
    watchSignIn();
  }

  // ----- the microphone, for /record mic -----
  // The grant belongs to Eye (chrome-extension://…), so asking once from Eye's own page is what the
  // recorder needs. A side panel can't show Chrome's question (it's dismissed at once), so from there
  // Eye opens itself in a tab that asks (the same tab again on the next click), and closes once it's allowed.
  const MIC_TAB = location.hash === "#allow-mic";
  const MIC_TAB_KEY = "eye.micTab"; // session: the id of the tab Eye opened to ask
  const MIC_STATE = { granted: "· allowed", prompt: "· not yet", denied: "· blocked" };
  let mic = null; // the PermissionStatus, which says when it changes
  let micWatch = null; // (one per page)
  function watchMic() {
    micWatch ||= navigator.permissions.query({ name: "microphone" }).then(
      (p) => {
        mic = p;
        p.onchange = renderMic;
      },
      () => {},
    );
    return micWatch.then(renderMic);
  }
  function renderMic() {
    const st = mic?.state || "prompt";
    $("#micState").textContent = MIC_STATE[st] || "";
    $("#micAllow").hidden = st !== "prompt";
    $("#micHelp").hidden = st !== "denied";
    if (st !== "prompt") $("#micMsg").textContent = "";
    if (st === "granted" && MIC_TAB && !renderMic.closing) {
      renderMic.closing = true;
      $("#micMsg").textContent = "allowed · this tab closes by itself";
      setTimeout(() => chrome.tabs.getCurrent().then((t) => t && chrome.tabs.remove(t.id)).catch(() => {}), 1500);
    }
  }
  /** From the side panel: the tab Eye opened to ask before, if it's still open, else a new one. */
  async function openMicTab() {
    const id = (await chrome.storage.session.get(MIC_TAB_KEY).catch(() => ({})))[MIC_TAB_KEY];
    const old = id != null ? await chrome.tabs.get(id).catch(() => null) : null;
    if (old) {
      await chrome.tabs.update(old.id, { active: true });
      await chrome.windows.update(old.windowId, { focused: true }).catch(() => {});
      return;
    }
    const tab = await chrome.tabs.create({ url: chrome.runtime.getURL("panel.html#allow-mic") });
    await chrome.storage.session.set({ [MIC_TAB_KEY]: tab.id }).catch(() => {});
  }
  async function askMic() {
    const msg = $("#micMsg");
    msg.textContent = "";
    if (!(await chrome.tabs.getCurrent().catch(() => null))) return void openMicTab().catch((e) => flash(e.message));
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop()); // (only the permission was wanted)
    } catch (e) {
      if (e?.name === "NotFoundError") msg.textContent = "Chrome finds no microphone on this Mac";
      else if ((mic?.state || "prompt") === "prompt") msg.textContent = "Chrome didn't get an answer · try again";
    }
    renderMic();
  }
  $("#micAllow").addEventListener("click", askMic);
  $("#micSettings").addEventListener("click", () => chrome.tabs.create({ url: `chrome://settings/content/siteDetails?site=${encodeURIComponent(location.origin)}` }));

  /** Opened by "Allow microphone" in the side panel: ask at once, once (a reloaded or restored tab doesn't ask again). */
  function startMicTab() {
    if (!MIC_TAB) return;
    showTab("settings");
    $("#micAllow").closest(".row").scrollIntoView({ block: "center" });
    watchMic()
      .then(() => (mic?.state || "prompt") === "prompt" && askMic())
      .finally(() => history.replaceState(null, "", location.pathname));
  }

  return { openSettings, renderLink, loadAuth, authFailed: () => !!auth?.error, startMicTab };
}
