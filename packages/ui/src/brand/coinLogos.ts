import agii from "./coins/agii.png";
import btc from "./coins/btc.png";
import colle from "./coins/colle.png";
import dgn from "./coins/dgn.png";
import fgpt from "./coins/fgpt.png";
import image from "./coins/image.png";
import jot from "./coins/jot.png";
import lax from "./coins/lax.png";
import litho from "./coins/litho.png";
import musa from "./coins/musa.png";
import quantt from "./coins/quantt.png";

/**
 * Bundled coin logos, by symbol.
 *
 * Every image this app shows is served from its own origin: the Content-Security-Policy is
 * `img-src 'self' data:` (apps/web/csp.ts), so a logo URL from a token list or a CDN would simply
 * be blocked, and fetching one would tell a third party which vault a user is looking at. Logos
 * therefore have to be committed here and imported, which also means a token cannot change the
 * picture the app shows by editing its own metadata.
 *
 * These are the marks Thanos Wallet ships and binds to these same symbols, copied from that
 * repository and scaled to 128x128 — large enough for the biggest place a coin is drawn (the
 * balance card) on a 2x screen, small enough that the whole set costs about as much as one
 * screenshot. The binding follows the wallet's own resolvers, `apps/mobile/lib/token-icons.ts`
 * (the fuller one, keyed by ticker) and `apps/web/lib/tokens.ts`, so a holder sees the same mark
 * for the same asset in the wallet and here, and nothing is invented.
 *
 * Three entries are worth their reasoning. `WLITHO` is wrapped LITHO, the same underlying asset,
 * so it carries LITHO's mark. `LITBTC` carries Bitcoin's, as the wallet maps `litbtc` to `btc.png`
 * — it is Lithosphere's bridged BTC. `QTT` is the Quantts token (that is the name in this app's
 * own Kamet list), so it carries the Quantt mark the wallet bundles.
 *
 * `DGN` is a fourth. No DGN mark existed in the wallet's token set or anywhere the explorer
 * serves, so this one did not arrive by the route above: it is the coin from the client's own
 * Degens Launch artwork, and the client confirmed it as the token's mark before it was added. The
 * Degens Casino wordmark that sits beside it in the same artwork pack is the venue's brand rather
 * than the token's, and is unreadable at the size a row draws, so it was not a candidate.
 *
 * That covers every token in the three bundled lists but BLDR and DOGE, which have no mark
 * anywhere in the wallet; they keep the lettered coin, as does any token a deployment configures
 * itself. That is deliberate rather than a gap to be filled with a guess: showing the wrong
 * picture for an asset someone is about to send funds to is worse than showing a letter.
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
  DGN: dgn,
  COLLE: colle,
  IMAGE: image,
  FGPT: fgpt,
  MUSA: musa,
  AGII: agii,
  LITBTC: btc,
  QTT: quantt,
};

/** The bundled logo for a symbol, or null when there is none and the lettered coin is used. */
export function coinLogo(symbol: string): string | null {
  return LOGOS[(symbol || "").trim().toUpperCase()] ?? null;
}

/** Whether any logo is bundled at all — used to keep the picker honest about what it can show. */
export const HAS_COIN_LOGOS = Object.keys(LOGOS).length > 0;
