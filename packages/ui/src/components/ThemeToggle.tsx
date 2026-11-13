import { useEffect, useState } from "react";

type ThemeChoice = "system" | "dark" | "light";

const KEY = "litho-vault:theme";
/** Key used before the rename to Litho Vault; read so a saved choice survives the update. */
const LEGACY_KEY = "thanos-multisig:theme";

/** The saved choice on this device ("system" follows the operating system's setting). */
function readTheme(): ThemeChoice {
  try {
    const value = window.localStorage.getItem(KEY) ?? window.localStorage.getItem(LEGACY_KEY);
    return value === "dark" || value === "light" ? value : "system";
  } catch {
    return "system";
  }
}

function applyTheme(choice: ThemeChoice) {
  const root = document.documentElement;
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
}

function saveTheme(choice: ThemeChoice) {
  try {
    window.localStorage.removeItem(LEGACY_KEY);
    if (choice === "system") window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, choice);
  } catch {
    // Storage unavailable (private window): the choice lasts for this session only.
  }
}

// Apply the saved theme as soon as the app code loads, before the first paint.
if (typeof document !== "undefined") applyTheme(readTheme());

const OPTIONS: { value: ThemeChoice; label: string; icon: string }[] = [
  { value: "system", label: "System", icon: "◐" },
  { value: "dark", label: "Dark", icon: "☾" },
  { value: "light", label: "Light", icon: "☀" },
];

/**
 * Dark / light / follow-the-system switch. Lives in Settings → Appearance; it is a per-device
 * preference, so it is deliberately not in the top bar next to the vault's own controls.
 */
export function ThemeToggle({ labelledBy }: { labelledBy?: string } = {}) {
  const [choice, setChoice] = useState<ThemeChoice>(readTheme);
  useEffect(() => {
    applyTheme(choice);
    saveTheme(choice);
  }, [choice]);
  return (
    <div className="segmented theme-toggle" role="group" aria-label={labelledBy ? undefined : "Theme"} aria-labelledby={labelledBy}>
      {OPTIONS.map((o) => (
        <button
          key={o.value}
          type="button"
          className={choice === o.value ? "active" : ""}
          aria-pressed={choice === o.value}
          title={`${o.label} theme`}
          data-testid={`theme-${o.value}`}
          onClick={() => setChoice(o.value)}
        >
          <span aria-hidden="true">{o.icon}</span>
          <span className="theme-label">{o.label}</span>
        </button>
      ))}
    </div>
  );
}
