import { readFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, loadEnv, type PreviewServer, type ViteDevServer } from "vite";
import { contentSecurityPolicy, securityHeaders } from "./csp";

/**
 * The front page is at /, the app is at /app — the same split nginx.conf serves in production.
 *
 * Without this, `vite dev` and `vite preview` would serve index.html at / and 404 /app, so the
 * end-to-end suite would exercise a layout the deployed site does not have, and a developer would
 * never see the front page. Only two routes need intercepting; everything else is left to Vite,
 * whose static handler already resolves /privacy to privacy.html the way nginx's $uri.html does.
 */
function splitFrontPageAndApp(options: {
  /** Absolute path to home.html: public/ in dev, the build output in preview. */
  home: string;
  /** Absolute path to index.html: the project root in dev, the build output in preview. */
  app: string;
  /** Dev only: index.html must go through Vite's transform or the app will not boot. */
  transform?: (html: string, url: string) => Promise<string> | string;
  /**
   * Response headers to set. This middleware runs before the one Vite builds from
   * `preview.headers`, and it answers the request itself, so that middleware never sees these two
   * routes: without this the front page and the app would be the only pages on the site served
   * with no Content-Security-Policy.
   */
  headers?: Record<string, string>;
}) {
  return (server: ViteDevServer | PreviewServer) => {
    server.middlewares.use(async (req, res, next) => {
      const url = (req.url ?? "/").split("?")[0]!;
      const file = url === "/" ? options.home : url === "/app" || url.startsWith("/app/") ? options.app : null;
      if (!file) return next();
      // Deliberately not wrapped in a try that falls through: a missing file here used to mean the
      // request quietly reached Vite's static handler, which serves index.html at / — the exact
      // layout this plugin exists to prevent, and indistinguishable from it working.
      const source = readFileSync(file, "utf8");
      const html = file === options.app && options.transform ? await options.transform(source, url) : source;
      res.statusCode = 200;
      for (const [name, value] of Object.entries(options.headers ?? {})) res.setHeader(name, value);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      res.end(html);
    });
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const csp = contentSecurityPolicy(env);
  let outDir = "";
  const headers = securityHeaders(env);
  return {
    plugins: [
      react(),
      // Tailwind v4. The shared stylesheet in @litho-vault/ui pulls in theme + utilities, so
      // every app that imports it needs this plugin or the @import is left unresolved.
      tailwindcss(),
      {
        // / is the front page and /app is the app, in dev and in preview, matching nginx.conf.
        name: "front-page-and-app-split",
        configureServer(server) {
          const root = server.config.root;
          splitFrontPageAndApp({
            home: path.resolve(root, "public/home.html"),
            app: path.resolve(root, "index.html"),
            transform: (html, url) => server.transformIndexHtml(url, html),
          })(server);
        },
        configurePreviewServer(server) {
          // The built output: public/ has been flattened into it, so home.html sits beside
          // index.html rather than under public/. Getting this wrong is what made the first
          // version of this plugin serve the app at / while appearing to work.
          const out = path.resolve(server.config.root, server.config.build.outDir);
          splitFrontPageAndApp({ home: path.join(out, "home.html"), app: path.join(out, "index.html"), headers })(server);
        },
      },
      {
        /**
         * Content-hashes the static pages' own stylesheets and scripts.
         *
         * public/ is copied to the build verbatim, so home.css, privacy.css and home-redirect.js
         * were served from fixed paths while the HTML that references them is sent no-cache. A
         * returning visitor therefore got new markup with whatever copy of the stylesheet their
         * browser still held: after the platform cards gained icons, anyone who had loaded the
         * site in the previous four hours saw 207px glyphs, because the rules sizing them were in
         * a stylesheet they already had and would not refetch.
         *
         * Hashing the filename makes a changed file a different URL, which no cache can get wrong
         * -- the same reason Vite already does it for the app's own bundle. It also does not
         * depend on any CDN setting, which is what set the four-hour lifetime in the first place.
         */
        name: "hash-static-page-assets",
        apply: "build",
        // The output directory is a CLI flag as often as a config value -- the end-to-end suite
        // builds with --outDir dist-e2e -- so it is read from the resolved config rather than
        // assumed to be dist/, which would hash the wrong directory and leave the real one alone.
        configResolved(config) {
          outDir = path.resolve(config.root, config.build.outDir);
        },
        async closeBundle() {
          const { createHash } = await import("node:crypto");
          const { readdirSync, readFileSync, renameSync, writeFileSync } = await import("node:fs");
          const out = outDir;
          const pages = readdirSync(out).filter((f) => f.endsWith(".html") && f !== "index.html");
          const renamed = new Map<string, string>();

          for (const page of pages) {
            const file = path.join(out, page);
            let html = readFileSync(file, "utf8");
            // Local .css/.js at the root of the site. /assets/ is already hashed by Vite, and
            // boot.js is the app's, loaded by index.html, which this does not touch.
            for (const match of html.matchAll(/(?:href|src)="(\/[A-Za-z0-9._-]+\.(?:css|js))"/g)) {
              const ref = match[1]!;
              if (ref.startsWith("/assets/")) continue;
              if (/\.[a-f0-9]{8}\.(css|js)$/.test(ref)) continue; // already hashed
              if (!renamed.has(ref)) {
                const source = path.join(out, ref.slice(1));
                let body: Buffer;
                try {
                  body = readFileSync(source);
                } catch {
                  continue; // referenced but not produced by this build; leave it alone
                }
                const hash = createHash("sha256").update(body).digest("hex").slice(0, 8);
                const dot = ref.lastIndexOf(".");
                const hashed = `${ref.slice(0, dot)}.${hash}${ref.slice(dot)}`;
                renameSync(source, path.join(out, hashed.slice(1)));
                renamed.set(ref, hashed);
              }
              html = html.split(`"${ref}"`).join(`"${renamed.get(ref)}"`);
            }
            writeFileSync(file, html);
          }
          if (renamed.size > 0) {
            this.info(`hashed ${renamed.size} static page asset(s): ${[...renamed.values()].join(", ")}`);
          }
        },
      },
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
