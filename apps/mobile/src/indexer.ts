/**
 * Where the mobile app's indexer calls go.
 *
 * A path-shaped indexer URL ("/indexer") means "on the app's own origin". That is right for the
 * website, where the browser resolves it against the origin serving the page, and the extension
 * handles it in apps/extension/src/indexer.ts by resolving it against the app origin it trusts.
 * A native app has neither: `fetch("/indexer/v1/…")` from React Native has no base URL to resolve
 * against and simply fails, so a path would leave vault discovery, history, the signature relay
 * and the AI receipts all silently broken — the exact defect the extension shipped with until
 * that file existed.
 *
 * This matters more than it looks, because one repository variable (INDEXER_URL) now configures
 * the web, the extension and this app. "/indexer" is the natural value for the web and correct
 * there; without this it would quietly break only the mobile build.
 *
 * So a path is resolved against the deployment this app belongs to, and an absolute URL is used
 * as given.
 */
export const SITE_ORIGIN = "https://lithovault.ai";

export function resolveIndexerUrl(indexerUrl: string | undefined, siteOrigin: string = SITE_ORIGIN): string | undefined {
  const url = indexerUrl?.trim();
  if (!url) return undefined;
  if (!url.startsWith("/")) return url;
  return new URL(url, siteOrigin).href;
}
