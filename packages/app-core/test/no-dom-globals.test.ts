import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Browser globals must be reached through typeof, never through ?. 
 *
 * document?.addEventListener(...) looks defensive and is not. Optional
 * chaining guards a null VALUE; it does nothing for an UNDECLARED BINDING,
 * and evaluating an undeclared identifier throws ReferenceError before ?.
 * is reached. On web it never shows, because document exists. React Native
 * declares none of these, so the same line is fatal there.
 *
 * It cost an Android build: the app crashed on first render with
 * "Property 'document' doesn't exist", thrown from the polling effect in
 * hooks.ts, which had exactly that shape. Nothing else here could catch it.
 * TypeScript types document as present because the DOM lib is loaded, and
 * every test in this repo runs in Node or a browser, never on a device.
 *
 * So this reads the source, for the packages the mobile app pulls in.
 * apps/web and packages/ui are browser-only and may use these freely.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");

/** Globals a browser has and React Native does not. */
const GLOBALS = ["document", "window", "navigator", "localStorage", "sessionStorage", "location"];

/** Packages the mobile app depends on, so their code runs on a phone. */
const SHARED = ["packages/app-core/src", "packages/sdk/src", "packages/walletconnect/src"];

/** Characters that, just before the name, make it a property rather than a global. */
const WORDISH =
  "._$0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ" + "'\"`";

function sources(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      if (statSync(p).isDirectory()) {
        if (name !== "node_modules" && name !== "dist") walk(p);
      } else if (p.endsWith(".ts") || p.endsWith(".tsx")) {
        out.push(p);
      }
    }
  };
  walk(dir);
  return out;
}

/** True when name?. appears as a bare identifier, not as someone's property. */
function chainsGlobal(line: string, name: string): boolean {
  const needle = name + "?.";
  let at = line.indexOf(needle);
  while (at !== -1) {
    // at === 0 is handled first and explicitly: String.includes("") is TRUE for
    // any string, so an empty "before" would read as a property access and the
    // check would pass everything at the start of a trimmed line - which is
    // precisely where these appear.
    if (at === 0) return true;
    if (!WORDISH.includes(line.charAt(at - 1))) return true;
    at = line.indexOf(needle, at + 1);
  }
  return false;
}

function isComment(line: string): boolean {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
}

describe("shared code does not optional-chain a browser global", () => {
  it.each(SHARED)("%s", (rel) => {
    const offenders: string[] = [];
    for (const file of sources(path.join(root, rel))) {
      const text = readFileSync(file, "utf8");
      text.split(String.fromCharCode(10)).forEach((raw, i) => {
        const line = raw.trim();
        if (isComment(line)) return;
        if (GLOBALS.some((g) => chainsGlobal(line, g))) {
          offenders.push(path.relative(root, file) + ":" + (i + 1) + ": " + line);
        }
      });
    }
    expect(
      offenders,
      [
        "Optional chaining does not guard an undeclared binding, so these throw",
        "ReferenceError on React Native. Use: typeof x === " + "\"undefined\"" + " ? undefined : x",
        ...offenders,
      ].join(String.fromCharCode(10)),
    ).toEqual([]);
  });
});
