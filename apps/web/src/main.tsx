import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { configFromEnv, webStore } from "@litho-vault/app-core";
import { ThanosMultiSigApp } from "@litho-vault/ui";
import "@litho-vault/ui/styles.css";

const root = createRoot(document.getElementById("root")!);
try {
  const config = configFromEnv(import.meta.env as Record<string, string | undefined>, "VITE_");
  root.render(
    <StrictMode>
      <ThanosMultiSigApp config={config} store={webStore(window.localStorage)} platform={{ name: "web", injected: true, walletConnect: true }} />
    </StrictMode>,
  );
} catch (error) {
  root.render(
    <div className="boot failed" role="alert">
      <div className="boot-mark" aria-hidden="true">
        ◆
      </div>
      <div className="boot-name">Thanos MultiSig</div>
      <p className="boot-error">
        <strong>This deployment is misconfigured. </strong>
        <code>{(error as Error).message}</code>
      </p>
    </div>,
  );
}
