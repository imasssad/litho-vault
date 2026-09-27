import path from "node:path";
import { describe, expect, it } from "vitest";
import { isAllowedExternalUrl, resolveAppPath } from "../electron/security";

const root = path.resolve("/opt/app/dist");
const base = "app://bundle";

describe("app:// file resolution", () => {
  it("serves files inside the bundle", () => {
    expect(resolveAppPath(root, "app://bundle/index.html", base)).toBe(path.join(root, "index.html"));
    expect(resolveAppPath(root, "app://bundle/", base)).toBe(path.join(root, "index.html"));
    expect(resolveAppPath(root, "app://bundle/assets/index-abc.js", base)).toBe(path.join(root, "assets/index-abc.js"));
  });

  it("never resolves outside the bundle, whatever the encoding", () => {
    const attacks = [
      "app://bundle/../secret.txt",
      "app://bundle/%2e%2e/%2e%2e/etc/passwd",
      "app://bundle/..%2f..%2fetc%2fpasswd",
      "app://bundle/%252e%252e/etc/passwd",
      "app://bundle/assets/../../../../etc/passwd",
      "app://bundle//etc/passwd",
    ];
    for (const url of attacks) {
      const resolved = resolveAppPath(root, url, base);
      expect(resolved === null || resolved.startsWith(root + path.sep), url).toBe(true);
    }
  });

  it("refuses encoded separators, NUL bytes, other hosts and malformed URLs", () => {
    expect(resolveAppPath(root, "app://bundle/..%5c..%5cwindows", base)).toBeNull();
    expect(resolveAppPath(root, "app://bundle/%00", base)).toBeNull();
    expect(resolveAppPath(root, "app://other/index.html", base)).toBeNull();
    expect(resolveAppPath(root, "not a url", base)).toBeNull();
  });

  it("only lets https links out", () => {
    expect(isAllowedExternalUrl("https://lithoscan.ai/tx/0x1")).toBe(true);
    expect(isAllowedExternalUrl("http://lithoscan.ai")).toBe(false);
    expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedExternalUrl("https://user:pass@evil.com")).toBe(false);
  });
});
