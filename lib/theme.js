// Eye's theme switch, shared by the side panel and the bar. The colours live
// in theme.css; this only says which set to use, from settings.theme
// ("auto" | "dark" | "light"). Auto leaves it to the system.

const SETTINGS = "eye.settings";
const themeOf = (settings) => settings?.theme ?? "auto";

/** Puts `setting` on `rootEl`: data-theme="dark"|"light", or none for auto (and anything unknown). */
export function applyTheme(rootEl, setting) {
  if (setting === "dark" || setting === "light") rootEl.setAttribute("data-theme", setting);
  else rootEl.removeAttribute("data-theme");
}

/** Applies the saved theme to `rootEl` now, and again whenever settings change. */
export async function watchTheme(rootEl) {
  let changed = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[SETTINGS]) return;
    changed = true;
    applyTheme(rootEl, themeOf(changes[SETTINGS].newValue));
  });
  const got = await chrome.storage.local.get(SETTINGS).catch(() => ({}));
  if (!changed) applyTheme(rootEl, themeOf(got[SETTINGS])); // a change that landed meanwhile is newer
}
