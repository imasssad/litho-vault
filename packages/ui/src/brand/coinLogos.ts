/**
 * Bundled coin logos, by symbol.
 *
 * Every image this app shows is served from its own origin: the Content-Security-Policy is
 * `img-src 'self' data:` (apps/web/csp.ts), so a logo URL from a token list or a CDN would simply
 * be blocked, and fetching one would tell a third party which vault a user is looking at. Logos
 * therefore have to be committed here and imported, which also means a token cannot change the
 * picture the app shows by editing its own metadata.
 *
 * To add one, put the file in this directory and import it:
 *
 *   import litho from "./litho.svg";
 *   const LOGOS: Record<string, string> = { LITHO: litho };
 *
 * SVG is preferred (it stays sharp at every size and costs a few hundred bytes); a PNG at 64x64 or
 * larger also works. Anything not listed falls back to the lettered coin in `CoinIcon`, so adding
 * a logo is always safe and never breaks an unknown token.
 *
 * Deliberately empty: this repository holds no artwork for LITHO or for any ecosystem token. The
 * only mark committed anywhere is Litho Vault's own (brand/lithovault-mark.png), which is this
 * application's logo and not the coin's, so using it here would misrepresent the asset.
 */
const LOGOS: Record<string, string> = {};

/** The bundled logo for a symbol, or null when there is none and the lettered coin is used. */
export function coinLogo(symbol: string): string | null {
  return LOGOS[(symbol || "").trim().toUpperCase()] ?? null;
}

/** Whether any logo is bundled at all — used to keep the picker honest about what it can show. */
export const HAS_COIN_LOGOS = Object.keys(LOGOS).length > 0;
