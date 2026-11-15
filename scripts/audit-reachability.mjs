// Where each accepted advisory's package actually sits in the shipped dependency tree.
//
// An exception's reason used to assert reachability in prose ("reached only through Expo CLI
// tooling"), which Autha's retest (R2-07) was right to treat as unproven — and one of them was
// wrong: zod is reachable through @litho-vault/walletconnect, a shipped package, not only through
// the mobile app's build tooling. This derives the paths from the installed tree instead and fails
// when they change, so a new path into shipped code cannot hide behind an old sentence.
//
//   node scripts/audit-reachability.mjs          # check the declared paths, exit 1 on a difference
//   node scripts/audit-reachability.mjs --print  # print what is installed, to paste into the file
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const file = new URL("../.github/audit-exceptions.json", import.meta.url);
const { exceptions } = JSON.parse(readFileSync(file, "utf8"));
const print = process.argv.includes("--print");

/** Every dependency chain from a workspace root down to `name`, as "a > b > c". */
function pathsTo(name) {
  let raw;
  try {
    raw = execFileSync("npm", ["ls", name, "--omit=dev", "--all", "--json"], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (error) {
    // npm ls exits non-zero for an extraneous/missing tree; the JSON is still on stdout.
    raw = error.stdout;
  }
  const found = [];
  const walk = (node, trail) => {
    for (const [dep, child] of Object.entries(node.dependencies ?? {})) {
      const next = [...trail, dep];
      if (dep === name) found.push(next.join(" > "));
      else walk(child, next);
    }
  };
  walk(JSON.parse(raw || "{}"), []);
  return [...new Set(found)].sort();
}

const packages = [...new Set(exceptions.map((e) => e.package))].sort();
const observed = new Map(packages.map((p) => [p, pathsTo(p)]));

if (print) {
  for (const [pkg, paths] of observed) console.log(JSON.stringify({ package: pkg, paths }, null, 2));
  process.exit(0);
}

const problems = [];
for (const ex of exceptions) {
  if (!ex.owner) problems.push(`${ex.advisory} (${ex.package}): no owner; a temporary acceptance needs someone's name on it`);
  if (!Array.isArray(ex.paths)) {
    problems.push(`${ex.advisory} (${ex.package}): no "paths"; run with --print and record where it is reachable from`);
    continue;
  }
  const now = observed.get(ex.package) ?? [];
  const added = now.filter((p) => !ex.paths.includes(p));
  const gone = ex.paths.filter((p) => !now.includes(p));
  if (added.length) problems.push(`${ex.advisory} (${ex.package}): reachable by a path the exception does not record:\n      ${added.join("\n      ")}`);
  if (gone.length) problems.push(`${ex.advisory} (${ex.package}): no longer reachable by:\n      ${gone.join("\n      ")}\n    — re-check whether the exception is still needed`);
}

if (problems.length) {
  console.error(`\nDependency exceptions do not match the installed tree:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(`Dependency exceptions match the installed tree (${packages.length} packages, ${exceptions.length} advisories).`);
