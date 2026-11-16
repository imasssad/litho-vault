/**
 * Content Security Policy for the web app: scripts only from the app's own origin (no inline
 * scripts, no eval), no framing, network access only to the configured RPC, indexer and
 * WalletConnect relay.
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
