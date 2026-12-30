/**
 * Phones: there is no Thanos Wallet extension in a phone browser, so Litho Vault connects to the
 * Thanos Wallet app (iOS and Android) over WalletConnect and opens it with its deep links
 * (apps/mobile in Thanos Wallet: thanoswallet://wc?uri=… pairs, thanoswallet://wc brings it up).
 */

/** True on a phone or tablet browser (iPadOS reports itself as a Mac with touch). */
export function isMobileBrowser(userAgent: string, maxTouchPoints = 0): boolean {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

/** Opens the Thanos Wallet app; with a WalletConnect pairing URI, the app pairs with this site. */
export function thanosAppLink(pairingUri?: string): string {
  return pairingUri ? `thanoswallet://wc?uri=${encodeURIComponent(pairingUri)}` : "thanoswallet://wc";
}

/**
 * Where a visitor gets the Thanos Wallet app. Both listings are live, and are the ones
 * thanos.fi itself links to from its own platform-aware prompt (Thanos Wallet
 * apps/web/components/ExtensionPrompt.tsx); the Play listing installs the same package,
 * ai.thanos.wallet, as the direct APK at thanos.fi/download.
 */
export const THANOS_PLAY_URL = "https://play.google.com/store/apps/details?id=ai.thanos.wallet";
export const THANOS_APP_STORE_URL = "https://apps.apple.com/app/thanos-wallet/id6738206983";
export const THANOS_SITE_URL = "https://thanos.fi";

export type MobilePlatform = "android" | "ios" | "other";

/**
 * Which phone platform this browser is, so a page can offer the one store the visitor can
 * actually install from instead of naming both. `other` covers desktop and anything unrecognised.
 *
 * iPadOS 13+ reports itself as a Mac, so a Mac that reports touch points counts as iOS — it can
 * install from the App Store and cannot install an APK. This mirrors `isMobileBrowser` above,
 * which treats the same case as a phone.
 */
export function mobilePlatform(userAgent: string, maxTouchPoints = 0): MobilePlatform {
  if (/Android/i.test(userAgent)) return "android";
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return "ios";
  return "other";
}

/** The store link and its label for one platform; off a phone, the site, which offers every build. */
export function thanosAppStore(platform: MobilePlatform): { href: string; label: string } {
  if (platform === "android") return { href: THANOS_PLAY_URL, label: "Get it on Google Play" };
  if (platform === "ios") return { href: THANOS_APP_STORE_URL, label: "Download on the App Store" };
  return { href: THANOS_SITE_URL, label: "Get Thanos Wallet at thanos.fi" };
}
