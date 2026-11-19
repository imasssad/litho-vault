import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { configFromEnv, webStore } from "@litho-vault/app-core";
import { LithoVaultApp, SmoothScroll } from "@litho-vault/ui";
import "@litho-vault/ui/styles.css";

const root = createRoot(document.getElementById("root")!);
try {
  const config = configFromEnv(import.meta.env as Record<string, string | undefined>, "VITE_");
  root.render(
    <StrictMode>
      {/* Lenis, for this app only. Renders nothing; skips itself when the viewer
          prefers reduced motion. The extension popup deliberately does not mount it. */}
      <SmoothScroll />
      <LithoVaultApp config={config} store={webStore(window.localStorage)} platform={{ name: "web", injected: true, walletConnect: true }} />
    </StrictMode>,
  );
} catch (error) {
  root.render(
    <div className="boot failed" role="alert">
      <div className="boot-mark" aria-hidden="true" />
      <div className="boot-name">Litho Vault</div>
      <p className="boot-error">
        <strong>This deployment is misconfigured. </strong>
        <code>{(error as Error).message}</code>
      </p>
    </div>,
  );
}
