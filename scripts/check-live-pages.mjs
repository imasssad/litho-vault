// Checks the DEPLOYED pages for HTML that this repository did not produce.
//
// The CDN in front of the site (Cloudflare) can rewrite HTML at the edge: it injects analytics
// and "email obfuscation" scripts, and rewrites mailto: links into /cdn-cgi/l/email-protection
// links whose address only renders if an injected script runs. None of that is in this repository,
// so the end-to-end tests — which run against a locally built copy — cannot see it. This runs
// against the real public URLs instead.
//
// Injection is triggered by the request's Accept header, not the User-Agent: a plain `curl` with
// no Accept header gets the unmodified HTML and would pass every check below while a browser
// loading the same URL gets rewritten HTML. Every request here therefore sends the Accept header
// a browser sends.
//
// That one header is a guess about what the CDN keys on, frozen when this was written, and the
// checks below are worth only as much as the guess. So each page is fetched TWICE, once in each
// shape, and the two bodies must match. A page served from a static file cannot legitimately
// differ by Accept, so any difference means the edge is rewriting conditionally -- which is a
// finding whatever it injected, including markers this file has never heard of. It also catches
// the inversion that would otherwise be silent: if the CDN ever stops keying on Accept, or starts
// skipping the shape this guard happens to send, every check below would pass while browsers kept
// getting rewritten HTML.
//
//   node scripts/check-live-pages.mjs [base-url]      (default: https://lithovault.ai)
//
// Exits non-zero, listing each finding, when a page carries anything unexpected.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = (process.argv[2] ?? process.env.SITE_URL ?? "https://lithovault.ai").replace(/\/+$/, "");
const ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
// The shape a plain `curl` sends. Not used for the checks -- only to prove the page does not
// change between the two.
const ACCEPT_BARE = "*/*";

// Each deployed path and the file in this repository it is served from, so that what the page is
// expected to contain is read from the source rather than restated here. The app's index.html is
// built, not committed, so "/app" has no source file and only the script rules below apply to it.
const PAGES = [
  { path: "/", source: "apps/web/public/home.html" },
  { path: "/app", source: null },
  { path: "/docs.html", source: "apps/web/public/docs.html" },
  { path: "/privacy", source: "apps/web/public/privacy.html" },
  { path: "/terms", source: "apps/web/public/terms.html" },
];

// Script sources this app serves. Everything under /assets carries a content hash, so the exact
// filenames change on every build and cannot be listed.
const ALLOWED_SCRIPT_PATHS = [
  /^\/boot\.js$/,
  // The front page's script is content-hashed at build time (home-redirect.<hash>.js), so the
  // exact filename changes whenever the file does.
  /^\/home-redirect(\.[a-f0-9]{8})?\.js$/,
  /^\/assets\/[A-Za-z0-9._-]+\.js$/,
];

// Markers of edge-rewritten HTML. These are same-origin or inline, so an origin check alone does
// not catch them: /cdn-cgi/scripts/.../email-decode.min.js passes "script-src 'self'" and runs.
const REWRITE_MARKERS = [
  { pattern: /\/cdn-cgi\//, what: "a /cdn-cgi/ reference (CDN-injected asset or link)" },
  { pattern: /data-cf-beacon/, what: "a Cloudflare Web Analytics beacon" },
  { pattern: /data-cfemail/, what: "a Cloudflare-obfuscated email address" },
  { pattern: /email-protection/, what: "a Cloudflare email-protection link" },
];

function fetchPage(url, accept = ACCEPT) {
  const headerFile = join(mkdtempSync(join(tmpdir(), "live-pages-")), "headers.txt");
  const body = execFileSync(
    "curl",
    ["-sS", "--max-time", "30", "--fail-with-body", "-D", headerFile, "-H", `Accept: ${accept}`, url],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  // curl appends a header block per response it saw: a proxy's CONNECT reply and any redirect come
  // before the one that carries the body. Only the last block describes the page being checked.
  const blocks = readFileSync(headerFile, "utf8").split(/\r?\n\r?\n/).filter((b) => /^HTTP\//.test(b.trim()));
  const headers = new Map();
  for (const line of (blocks.at(-1) ?? "").split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  return { headers, body };
}

/** Every <script> tag, as { attrs, inline }. */
function scriptTags(html) {
  const tags = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = re.exec(html))) tags.push({ attrs: m[1], inline: m[2].trim() });
  return tags;
}

const attr = (attrs, name) => attrs.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"))?.slice(2).find((v) => v !== undefined) ?? null;

/** A <script> that the browser executes as JavaScript (not JSON-LD, importmap, or a template). */
const isExecutable = (attrs) => {
  const type = attr(attrs, "type");
  return !type || /^(text\/javascript|application\/javascript|module)$/i.test(type.trim());
};

const findings = [];
const add = (page, detail) => findings.push({ page, detail });

for (const { path, source } of PAGES) {
  const url = `${BASE}${path}`;
  let page;
  try {
    page = fetchPage(url);
  } catch (error) {
    add(path, `could not be fetched: ${error.message.split("\n")[0]}`);
    continue;
  }
  const { headers, body } = page;

  for (const { attrs, inline } of scriptTags(body)) {
    if (!isExecutable(attrs)) continue;
    const src = attr(attrs, "src");
    if (!src) {
      add(path, `an inline <script> is present; this app ships none (first 80 chars: ${JSON.stringify(inline.slice(0, 80))})`);
      continue;
    }
    let resolved;
    try {
      resolved = new URL(src, url);
    } catch {
      add(path, `a <script> has an unparseable src: ${src}`);
      continue;
    }
    if (resolved.origin !== new URL(url).origin) {
      add(path, `a <script> loads from another origin: ${resolved.href}`);
    } else if (!ALLOWED_SCRIPT_PATHS.some((re) => re.test(resolved.pathname))) {
      add(path, `a <script> loads an unexpected same-origin file: ${resolved.pathname}`);
    }
  }

  for (const { pattern, what } of REWRITE_MARKERS) {
    if (pattern.test(body)) add(path, `the HTML contains ${what}; this repository does not produce it`);
  }

  // Same URL, same moment, only the Accept header differs. These pages are static files, so the
  // two bodies have to be identical; a difference is the edge deciding what to serve from the
  // request, which is the behaviour every check above is trying to catch.
  try {
    const bare = fetchPage(url, ACCEPT_BARE).body;
    if (bare !== body) {
      const [longer, shorter] = body.length >= bare.length ? ["browser", "bare"] : ["bare", "browser"];
      add(
        path,
        `the page differs by request: ${body.length} bytes for a browser's Accept, ${bare.length} for "*/*" ` +
          `(the ${longer} one is larger by ${Math.abs(body.length - bare.length)}). A static file cannot vary ` +
          `this way, so the CDN is rewriting it for some clients and not others -- the ${shorter} response is ` +
          `what a naive check would see`,
      );
    }
  } catch (error) {
    add(path, `could not be fetched with Accept: */* for comparison: ${error.message.split("\n")[0]}`);
  }

  // The mailto: links this repository puts on the page must survive to the browser. The CDN's
  // email obfuscation replaces them, which leaves the contact address on the legal pages
  // unreadable without JavaScript.
  if (source) {
    const expected = (readFileSync(new URL(`../${source}`, import.meta.url), "utf8").match(/mailto:/g) ?? []).length;
    const served = (body.match(/mailto:/g) ?? []).length;
    if (served < expected) add(path, `${source} has ${expected} mailto: link(s) but the served page has ${served}; they are being rewritten in transit`);
  }

  // A loosened script-src would let edge-injected scripts run instead of being blocked.
  const csp = headers.get("content-security-policy") ?? "";
  const scriptSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src"));
  if (!scriptSrc) add(path, "no script-src directive in the Content-Security-Policy response header");
  else if (scriptSrc !== "script-src 'self'") add(path, `script-src is "${scriptSrc}", not "script-src 'self'"`);
}

const label = `${findings.length === 0 ? "no" : findings.length} finding${findings.length === 1 ? "" : "s"}`;
console.log(`Checked ${PAGES.length} pages on ${BASE}: ${label}.`);
for (const { page, detail } of findings) console.log(`  ${page}: ${detail}`);
if (findings.length > 0) {
  console.log("\nThese pages are rewritten after they leave this repository, so a CI run against a local");
  console.log("build cannot see it. Change the CDN's settings (Cloudflare: Web Analytics, and Scrape");
  console.log("Shield -> Email Address Obfuscation) rather than relaxing the Content-Security-Policy.");
  process.exit(1);
}
