import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { contentSecurityPolicy, securityHeaders } from "./csp";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const csp = contentSecurityPolicy(env);
  const headers = securityHeaders(env);
  return {
    plugins: [
      react(),
      {
        // Production builds carry the CSP as a meta tag (for hosts that cannot set headers) and
        // ship header files for nginx and for static hosts that read `_headers`.
        name: "security-headers",
        apply: "build",
        transformIndexHtml: (html) => html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${csp.meta}" />`),
        generateBundle() {
          const lines = Object.entries(headers);
          this.emitFile({ type: "asset", fileName: "_headers", source: `/*\n${lines.map(([k, v]) => `  ${k}: ${v}`).join("\n")}\n` });
          this.emitFile({
            type: "asset",
            fileName: "security-headers.conf",
            source: lines.map(([k, v]) => `add_header ${k} "${v}" always;`).join("\n") + "\n",
          });
        },
      },
    ],
    build: { target: "es2022", sourcemap: true },
    server: { port: 5173, strictPort: true },
    preview: { port: 4173, strictPort: true, headers },
  };
});
