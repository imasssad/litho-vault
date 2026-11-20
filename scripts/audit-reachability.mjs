// Where each accepted advisory's package actually sits in the shipped dependency tree.
//
// An exception's reason used to assert reachability in prose ("reached only through Expo CLI
// tooling"), which the internal self-review (R2-07; ours, not an Autha record) was right to treat as unproven — and one of them was
// wrong: zod is reachable through @litho-vault/walletconnect, a shipped package, not only through
// the mobile app's build tooling. This derives the paths from the dependency tree instead and
// fails when they change, so a new path into shipped code cannot hide behind an old sentence.
//
// The tree comes from package-lock.json, not from `npm ls`, for two reasons: it needs no install
// (the CI job that runs this checks the lockfile and never populates node_modules, and an empty
// node_modules would silently report every path as gone), and it is the same tree `npm audit`
// judges in scripts/audit-gate.mjs, so the two steps cannot disagree about what is installed.
//
//   node scripts/audit-reachability.mjs          # check the declared paths, exit 1 on a difference
//   node scripts/audit-reachability.mjs --print  # print what the lockfile says, to paste into the file
import { readFileSync } from "node:fs";

const file = new URL("../.github/audit-exceptions.json", import.meta.url);
const { exceptions } = JSON.parse(readFileSync(file, "utf8"));
const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
const print = process.argv.includes("--print");

if (lock.lockfileVersion < 3) {
  console.error(`package-lock.json is version ${lock.lockfileVersion}; this reads the v3 "packages" map.`);
  process.exit(1);
}

const tree = lock.packages;

/** The workspaces, which are what `npm ls` shows at the top of the tree. */
const workspaces = Object.entries(tree).filter(
  ([key, entry]) => key && entry.name && !key.split("/").includes("node_modules"),
);

/** npm's own resolution: look in dir/node_modules, then walk up to the root. */
function resolveFrom(dir, dep) {
  for (let at = dir; ; ) {
    const key = `${at ? `${at}/` : ""}node_modules/${dep}`;
    if (tree[key] && !tree[key].dev) return key;
    if (!at) return null;
    const cut = at.lastIndexOf("/");
    at = cut === -1 ? "" : at.slice(0, cut);
  }
}

/** A link entry (a workspace) keeps its dependencies under the workspace directory. */
const dirOf = (key) => (tree[key].link && tree[key].resolved ? tree[key].resolved : key);

/**
 * Every edge `npm ls --omit=dev --all` would follow out of an entry: its dependencies, its
 * optional dependencies, and the peer dependencies something else in the tree satisfies — that
 * last kind is how abitype reaches zod, the path the internal self-review (R2-07) found the old prose missing.
 */
const edgesOf = (entry) => [
  ...new Set([
    ...Object.keys(entry.dependencies ?? {}),
    ...Object.keys(entry.optionalDependencies ?? {}),
    ...Object.keys(entry.peerDependencies ?? {}),
  ]),
];

/**
 * Where `name` is reachable from, as "workspace > ... > dependent > name".
 *
 * One chain per (workspace, immediate dependent) pair, by breadth-first search, because those two
 * ends are what the acceptance actually claims: which of our packages reaches it, and whether the
 * thing that pulls it in is build tooling or code we ship. Enumerating every chain instead would
 * record thousands of near-identical routes through the same two facts, and any new dependent
 * would churn the file without telling anyone anything.
 */
function pathsTo(name) {
  const found = new Set();
  for (const [from, workspace] of workspaces) {
    const trails = new Map([[from, [workspace.name]]]);
    for (const queue = [from]; queue.length; ) {
      const dir = queue.shift();
      const trail = trails.get(dir);
      for (const dep of edgesOf(tree[dir])) {
        const key = resolveFrom(dir, dep);
        if (!key) continue; // an optional dependency or peer that is not installed
        if (dep === name) {
          found.add([...trail, dep].join(" > "));
          continue;
        }
        const next = dirOf(key);
        if (trails.has(next)) continue; // already reached, by a route no longer than this one
        trails.set(next, [...trail, dep]);
        queue.push(next);
      }
    }
  }
  return [...found].sort();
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
  console.error(`\nDependency exceptions do not match the dependency tree:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(`Dependency exceptions match package-lock.json (${packages.length} packages, ${exceptions.length} advisories).`);
