/**
 * Where the extension's indexer calls go.
 *
 * A path-shaped indexer URL ("/indexer") means "on the app's own origin". That is right for the
 * website: nginx proxies the indexer under the same origin that serves the page, so the browser
 * resolves the path against it. An extension page has no such origin — `fetch("/indexer/v1/…")`
 * from chrome-extension://<id>/popup.html resolves to chrome-extension://<id>/indexer/v1/…,
 * which is not the indexer and never will be. Until this existed, the production build
 * (VITE_INDEXER_URL=/indexer) shipped with vault discovery, history, the signature relay and the
 * AI receipts all silently failing.
 *
 * So a path is resolved against the app origin: the deployment the extension already trusts, and
 * the one whose proxy actually serves the indexer. An absolute URL is used as given.
 *
 * This rule is shared with scripts/manifest.mjs, which needs the resulting ORIGIN for
 * host_permissions and connect-src. The two MUST agree, or the build grants permission for one
 * host and talks to another — the shape of Autha O-03. test/indexer.test.ts runs the real
 * manifest script and compares its output against this function.
 */
export function resolveIndexerUrl(indexerUrl: string | undefined, appOrigin: string): string | undefined {
  const url = indexerUrl?.trim();
  if (!url) return undefined;
  if (!url.startsWith("/")) return url;
  return new URL(url, appOrigin).href;
}
