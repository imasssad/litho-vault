/**
 * The host packages/app-core/src/market-price.ts reads LAX prices from. Spelled out here rather
 * than imported because the desktop and extension builds write their own CSP from plain .mjs
 * scripts and cannot import app-core; test/csp.test.ts checks all of them still agree with it.
 */
export const IGNITE_PRICE_ORIGIN = "https://api.ignite.trade";

/**
 * Content Security Policy for the web app: scripts only from the app's own origin (no inline
 * scripts, no eval), no framing, network access only to the configured RPC, indexer, price feed
 * and WalletConnect relay.
 */
export function contentSecurityPolicy(env: Record<string, string | undefined>) {
  const origin = (url?: string) => {
    if (!url) return null;
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  };
  const rpc = origin(env.VITE_RPC_URL) ?? "https://rpc-mainnet.litho.ai";
  const connect = [
    "'self'",
    rpc,
    origin(env.VITE_INDEXER_URL),
    // Exchange rates for the display-currency picker (Settings -> Currency), keyless and read-only.
    // It is listed because the alternative is a picker that silently falls back to USD for every
    // non-fixed currency. USD and LAX are fixed rates resolved locally and need no network at all,
    // so blocking this host degrades the feature rather than breaking the app. Nothing about a
    // vault, a signer or a proposal is sent here: the request carries no path but the currency.
    "https://api.coinbase.com",
    // Ignite's public market-data host: what one LAX is worth, for the Lithic balances this app
    // already shows. Same shape of exception as Coinbase above, and listed for the same reason.
    // Keyless and read-only; the request carries a market symbol and nothing else -- no address,
    // no vault, no proposal. packages/app-core/src/market-price.ts falls back to the contractual peg
    // when the host cannot be reached, so blocking it prices LAX slightly wrong rather than
    // breaking the app. Only the market-data routes are used: Ignite's trading routes are
    // region-checked and would make the number depend on where the reader is sitting.
    IGNITE_PRICE_ORIGIN,
    env.VITE_WALLETCONNECT_PROJECT_ID ? "https://*.walletconnect.com https://*.walletconnect.org wss://relay.walletconnect.com wss://relay.walletconnect.org" : null,
  ].filter(Boolean);
  const common = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connect.join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "worker-src 'self'",
  ];
  const header = [...common, "frame-ancestors 'none'"];
  // Only when the site itself is served over https. On a plain-http host (e.g. a staging IP) the
  // browser would rewrite the app's own scripts to https:// and the page would stay blank.
  if (servedOverHttps(env)) header.push("upgrade-insecure-requests");
  return { meta: common.join("; "), header: header.join("; ") };
}

/** True when VITE_PUBLIC_URL (the address users open) is https. */
function servedOverHttps(env: Record<string, string | undefined>): boolean {
  return /^https:\/\//.test(env.VITE_PUBLIC_URL?.trim() ?? "");
}

/** Headers every deployment must send (nginx.conf and _headers are generated from this). */
export function securityHeaders(env: Record<string, string | undefined>): Record<string, string> {
  return {
    "Content-Security-Policy": contentSecurityPolicy(env).header,
    ...(servedOverHttps(env) ? { "Strict-Transport-Security": "max-age=63072000; includeSubDomains" } : {}),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=()",
    // Browsers ignore (and log an error for) COOP on plain http.
    ...(servedOverHttps(env) ? { "Cross-Origin-Opener-Policy": "same-origin" } : {}),
    "Cross-Origin-Resource-Policy": "same-origin",
  };
}
