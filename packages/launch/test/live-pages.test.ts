// Drives scripts/check-live-pages.mjs against a local server that serves this repository's real
// front, privacy, terms and docs pages, then against the same pages rewritten the way the
// production CDN rewrites them.
//
// Why this exists: the guard runs only against the deployed site, where it currently reports
// findings. A check that is red everywhere it can run is indistinguishable from a check that is
// simply broken, so its clean case has to be proved somewhere. It lives in this package because
// this is where the tests that drive the repository-root scripts/ already live.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../src";

const GUARD = path.join(REPO_ROOT, "scripts/check-live-pages.mjs");
const PUBLIC_DIR = path.join(REPO_ROOT, "apps/web/public");
const STRICT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'self'; frame-ancestors 'none'";

/** The app's index.html as the browser receives it: two same-origin scripts, no inline script. */
const INDEX = `<!doctype html><html><head><meta charset="utf-8"><title>Litho Vault</title>
<script src="/boot.js"></script>
<script type="module" crossorigin src="/assets/index-B3o18yDJ.js"></script>
</head><body><div id="root"></div></body></html>`;

// "/" is the committed front page; the built app is at "/app", matching nginx.conf.
const FILES: Record<string, string> = {
  "/": "home.html",
  "/privacy": "privacy.html",
  "/terms": "terms.html",
  "/docs.html": "docs.html",
};

const page = (p: string) => (p === "/app" ? INDEX : readFileSync(path.join(PUBLIC_DIR, FILES[p]!), "utf8"));

type Rewrite = { html?: (html: string, path: string) => string; csp?: string; byAccept?: (html: string, accept: string) => string };

let server: Server | undefined;

function serve({ html = (h) => h, csp = STRICT_CSP, byAccept }: Rewrite = {}): Promise<string> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0]!;
      if (!["/", "/app", "/docs.html", "/privacy", "/terms"].includes(urlPath)) {
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": csp });
      const served = html(page(urlPath), urlPath);
      res.end(byAccept ? byAccept(served, String(req.headers.accept ?? "")) : served);
    });
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server!.address() as { port: number }).port}`));
  });
}

/**
 * Runs the guard; returns its exit status and combined output.
 *
 * Asynchronously, deliberately: the server under test runs in this process, so a synchronous child
 * process would block the event loop that has to answer the guard's own requests, and every fetch
 * would time out.
 */
async function run(base: string): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout } = await promisify(execFile)("node", [GUARD, base], { encoding: "utf8" });
    return { ok: true, out: stdout };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string };
    return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

// What Cloudflare injects today, reproduced from the live HTML.
const BEACON =
  '<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/vTEST" data-cf-beacon=\'{"version":"2024.11.0","token":"t","spa":2}\' crossorigin="anonymous"></script>';
const EMAIL_DECODER = '<script data-cfasync="false" src="/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js"></script>';

afterEach(() => {
  server?.close();
  server = undefined;
});

describe("scripts/check-live-pages.mjs", () => {
  it("passes on the pages this repository actually produces", async () => {
    const base = await serve();
    const { ok, out } = await run(base);
    expect(out).toContain("no findings");
    expect(ok).toBe(true);
  });

  // The guard sends one Accept header, chosen because that is what Cloudflare keys its injection
  // on. That choice is a guess about the CDN, and these two tests are what stop the guard being
  // worth only as much as the guess.
  it("fails when the page differs between a browser's Accept and a bare one", async () => {
    // Deliberately NOT a known marker: a bare comment, which no REWRITE_MARKER matches and which
    // passes every script and mailto check. The finding has to come from the two bodies differing,
    // so the guard catches edge rewriting it has never been taught to recognise.
    const base = await serve({
      byAccept: (h, accept) => (accept.includes("text/html") ? h.replace("</head>", "<!-- injected for browsers only --></head>") : h),
    });
    const { ok, out } = await run(base);
    expect(ok).toBe(false);
    expect(out).toContain("the page differs by request");
    expect(out).toContain("rewriting it for some clients and not others");
  });

  it("fails the same way when the rewrite targets the OTHER shape", async () => {
    // The inversion that would otherwise be silent: if the CDN ever skips the shape the guard
    // sends, every other check passes on an unmodified page while real browsers get a rewritten
    // one. Catching it needs the comparison, not the markers.
    const base = await serve({
      byAccept: (h, accept) => (accept.includes("text/html") ? h : h.replace("</head>", "<!-- only for non-browsers --></head>")),
    });
    const { ok, out } = await run(base);
    expect(ok).toBe(false);
    expect(out).toContain("the page differs by request");
  });

  it("fails when an analytics beacon is injected from another origin", async () => {
    const base = await serve({ html: (h) => h.replace("</head>", `${BEACON}</head>`) });
    const { ok, out } = await run(base);
    expect(ok).toBe(false);
    expect(out).toContain("loads from another origin: https://static.cloudflareinsights.com");
    expect(out).toContain("Cloudflare Web Analytics beacon");
  });

  it("fails on the same-origin email decoder, which script-src 'self' would allow to run", async () => {
    const base = await serve({ html: (h, p) => (p === "/privacy" ? h.replace("</body>", `${EMAIL_DECODER}</body>`) : h) });
    const { ok, out } = await run(base);
    expect(ok).toBe(false);
    expect(out).toContain("unexpected same-origin file: /cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js");
  });

  it("fails when a mailto: link this repository ships is rewritten away", async () => {
    const base = await serve({
      html: (h) => h.replace(/<a href="mailto:([^"]+)">[^<]*<\/a>/g, '<a href="/cdn-cgi/l/email-protection#abc"><span data-cfemail="abc">[email&#160;protected]</span></a>'),
    });
    const { ok, out } = await run(base);
    expect(ok).toBe(false);
    expect(out).toMatch(/privacy\.html has 1 mailto: link\(s\) but the served page has 0/);
    expect(out).toContain("Cloudflare-obfuscated email address");
  });

  it("fails when script-src is loosened to admit the beacon's host", async () => {
    const base = await serve({ csp: STRICT_CSP.replace("script-src 'self'", "script-src 'self' https://static.cloudflareinsights.com") });
    const { ok, out } = await run(base);
    expect(ok).toBe(false);
    expect(out).toContain("script-src is \"script-src 'self' https://static.cloudflareinsights.com\"");
  });

  it("reads the page's own headers, not a proxy's CONNECT reply or a redirect's", async () => {
    // curl writes one header block per response it saw. Taking the first would read a 3xx (or, on
    // a proxied runner, "HTTP/1.1 200 Connection Established") and find no CSP at all.
    const base = await serve();
    const { out } = await run(base);
    expect(out).not.toContain("no script-src directive");
  });
});
