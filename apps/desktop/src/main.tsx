import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { configFromEnv, webStore } from "@litho-vault/app-core";
import { LithoVaultApp, SmoothScroll } from "@litho-vault/ui";
import "@litho-vault/ui/styles.css";

// Lets the stylesheet respond to the platform without any IPC: macOS is the
// only one that gets window vibrancy (see electron/main.ts), and the shell has
// to be translucent for it to show. Read from the user agent rather than added
// to the preload bridge, because the bridge is an audited surface and this is
// a cosmetic hint, not a capability.
try {
  if (/Mac/i.test(navigator.userAgent)) document.documentElement.dataset.platform = "darwin";
} catch {
  /* no navigator (a test renderer): the solid default applies */
}

const root = createRoot(document.getElementById("root")!);
try {
  const config = configFromEnv(import.meta.env as Record<string, string | undefined>, "VITE_");
  root.render(
    <StrictMode>
      {/* Lenis, for this app only. Renders nothing; skips itself when the viewer
          prefers reduced motion. The extension popup deliberately does not mount it. */}
      <SmoothScroll />
      <LithoVaultApp config={config} store={webStore(window.localStorage)} platform={{ name: "desktop", injected: false, walletConnect: true }} />
    </StrictMode>,
  );
} catch (error) {
  root.render(<p>Configuration error: {(error as Error).message}</p>);
}
