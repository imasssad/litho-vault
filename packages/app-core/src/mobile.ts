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
