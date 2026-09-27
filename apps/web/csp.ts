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
  // Only for all-https deployments (a local http RPC would otherwise be upgraded and fail).
  if (rpc.startsWith("https://")) header.push("upgrade-insecure-requests");
  return { meta: common.join("; "), header: header.join("; ") };
}

/** Headers every deployment must send (nginx.conf and _headers are generated from this). */
export function securityHeaders(env: Record<string, string | undefined>): Record<string, string> {
  return {
    "Content-Security-Policy": contentSecurityPolicy(env).header,
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
}
