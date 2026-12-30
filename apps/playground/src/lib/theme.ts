export const THEMES = [["system", "System"], ["light", "Light"], ["dark", "Dark"]] as const;
export type Theme = (typeof THEMES)[number][0];
const STORAGE_KEY = "beavory.theme";

/** A browser that blocks site data refuses `localStorage`; the theme then lasts until a reload. */
export function savedTheme(): Theme {
  try { const saved = localStorage.getItem(STORAGE_KEY); return THEMES.find(([id]) => id === saved)?.[0] ?? "system"; } catch { return "system"; }
}
export function applyTheme(theme: Theme): void {
  if (theme === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme;
}
export function chooseTheme(theme: Theme): void {
  applyTheme(theme);
  try { localStorage.setItem(STORAGE_KEY, theme); } catch { /* See savedTheme. */ }
}
