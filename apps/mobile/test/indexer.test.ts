import { describe, expect, it } from "vitest";
import { SITE_ORIGIN, resolveIndexerUrl } from "../src/indexer";

/**
 * One repository variable (INDEXER_URL) configures the web app, the browser extension and this
 * app. "/indexer" is the natural value for the web and correct there, because the browser
 * resolves it against the origin serving the page. React Native has no such origin, so without
 * src/indexer.ts that same value leaves every indexer call failing with nothing on screen to say
 * why — which is how the extension shipped before apps/extension/src/indexer.ts existed.
 */
describe("resolveIndexerUrl", () => {
  it("resolves a path against the deployment this app belongs to", () => {
    expect(resolveIndexerUrl("/indexer")).toBe("https://lithovault.ai/indexer");
  });

  it("leaves an absolute URL alone", () => {
    expect(resolveIndexerUrl("https://indexer.example.com")).toBe("https://indexer.example.com");
    expect(resolveIndexerUrl("http://127.0.0.1:8080/indexer")).toBe("http://127.0.0.1:8080/indexer");
  });

  it("stays undefined when nothing is configured, rather than inventing a host", () => {
    expect(resolveIndexerUrl(undefined)).toBeUndefined();
    expect(resolveIndexerUrl("")).toBeUndefined();
    expect(resolveIndexerUrl("   ")).toBeUndefined();
  });

  it("trims, so a stray newline from an env file does not become part of the URL", () => {
    expect(resolveIndexerUrl(" /indexer\n")).toBe("https://lithovault.ai/indexer");
  });

  it("takes an explicit origin, so a staging build can point elsewhere", () => {
    expect(resolveIndexerUrl("/indexer", "https://staging.example.com")).toBe("https://staging.example.com/indexer");
  });

  it("never returns a path, which is the failure this exists to prevent", () => {
    for (const input of ["/indexer", "/indexer/", "/a/b", " /x "]) {
      const resolved = resolveIndexerUrl(input);
      expect(resolved?.startsWith("http")).toBe(true);
    }
  });

  it("keeps SITE_ORIGIN an absolute origin", () => {
    expect(new URL(SITE_ORIGIN).origin).toBe(SITE_ORIGIN);
  });
});
