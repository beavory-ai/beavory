import { useState } from "react";
import { chooseTheme, savedTheme, THEMES } from "@/lib/theme";

/** How the playground itself looks; kept in this browser. */
export function SettingsPage() {
  const [theme, setTheme] = useState(savedTheme);
  return (
    <div className="flex max-w-xl flex-col gap-6 p-4 text-sm">
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 font-medium">Theme</legend>
        <div className="grid grid-cols-3 gap-2">
          {THEMES.map(([id, title]) => (
            <label key={id} className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 hover:bg-muted has-checked:border-foreground has-focus-visible:ring-2 has-focus-visible:ring-ring/50">
              <input type="radio" name="theme" value={id} checked={theme === id} onChange={() => { chooseTheme(id); setTheme(id); }} className="accent-foreground outline-none" />{title}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">System follows your device. The choice stays in this browser.</p>
      </fieldset>
    </div>
  );
}
