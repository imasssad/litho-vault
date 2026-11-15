import colle from "./coins/colle.png";
import fgpt from "./coins/fgpt.png";
import image from "./coins/image.png";
import jot from "./coins/jot.png";
import lax from "./coins/lax.png";
import litho from "./coins/litho.png";
import musa from "./coins/musa.png";

/**
 * Bundled coin logos, by symbol.
 *
 * Every image this app shows is served from its own origin: the Content-Security-Policy is
 * `img-src 'self' data:` (apps/web/csp.ts), so a logo URL from a token list or a CDN would simply
 * be blocked, and fetching one would tell a third party which vault a user is looking at. Logos
 * therefore have to be committed here and imported, which also means a token cannot change the
 * picture the app shows by editing its own metadata.
 *
 * These are the marks Thanos Wallet ships and binds to these same symbols in its own token table
 * (`apps/web/lib/tokens.ts`, the 2026-06 client icon pack), copied from that repository and scaled
 * to 128x128 — large enough for the biggest place a coin is drawn (the balance card) on a 2x
 * screen, small enough that the whole set costs about as much as one screenshot. Taking them from
 * the wallet rather than drawing anything means a holder sees the same mark for the same asset in
 * both apps, and nothing here is invented.
 *
 * `WLITHO` is wrapped LITHO: the same underlying asset, so it carries LITHO's mark, as it does
 * everywhere else in the ecosystem.
 *
 * Symbols with no entry fall back to the lettered coin in `CoinIcon`, which is deliberate rather
 * than a gap to be filled with a guess: LitBTC, BLDR, DOGE, QTT and AGII have no mark the wallet
 * binds to them, and showing the wrong picture for an asset someone is about to send funds to is
 * worse than showing a letter.
 *
 * To add one, put the file in `coins/` and import it:
 *
 *   import newcoin from "./coins/newcoin.png";
 *   const LOGOS: Record<string, string> = { ..., NEWCOIN: newcoin };
 *
 * SVG is preferred where it exists (sharp at every size, a few hundred bytes); a PNG at 128x128 or
 * larger also works. Anything not listed falls back safely, so adding a logo never breaks a token.
 */
const LOGOS: Record<string, string> = {
  LITHO: litho,
  WLITHO: litho,
  JOT: jot,
  LAX: lax,
  COLLE: colle,
  IMAGE: image,
  FGPT: fgpt,
  MUSA: musa,
};

/** The bundled logo for a symbol, or null when there is none and the lettered coin is used. */
export function coinLogo(symbol: string): string | null {
  return LOGOS[(symbol || "").trim().toUpperCase()] ?? null;
}

/** Whether any logo is bundled at all — used to keep the picker honest about what it can show. */
export const HAS_COIN_LOGOS = Object.keys(LOGOS).length > 0;
