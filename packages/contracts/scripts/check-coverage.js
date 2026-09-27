// Fails the build when contract coverage drops below the Milestone 1 acceptance targets.
// Reads the Istanbul JSON that solidity-coverage writes to coverage.json.
const fs = require("node:fs");
const path = require("node:path");

const LINES = Number(process.env.MIN_LINE_COVERAGE ?? 95);
const BRANCHES = Number(process.env.MIN_BRANCH_COVERAGE ?? 90);

const data = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "coverage.json"), "utf8"));
let lineTotal = 0, lineHit = 0, branchTotal = 0, branchHit = 0;
const rows = [];
for (const [file, cov] of Object.entries(data)) {
  const lines = Object.values(cov.l);
  const branches = Object.values(cov.b).flat();
  const lh = lines.filter((n) => n > 0).length;
  const bh = branches.filter((n) => n > 0).length;
  lineTotal += lines.length; lineHit += lh; branchTotal += branches.length; branchHit += bh;
  rows.push([path.relative(process.cwd(), file), lines.length ? (100 * lh) / lines.length : 100, branches.length ? (100 * bh) / branches.length : 100]);
}
const linePct = (100 * lineHit) / lineTotal;
const branchPct = (100 * branchHit) / branchTotal;
for (const [f, l, b] of rows) console.log(`${f.padEnd(55)} lines ${l.toFixed(1).padStart(5)}%  branches ${b.toFixed(1).padStart(5)}%`);
console.log(`\nTOTAL lines ${linePct.toFixed(2)}% (min ${LINES}%)  branches ${branchPct.toFixed(2)}% (min ${BRANCHES}%)`);
if (linePct < LINES || branchPct < BRANCHES) {
  console.error("Coverage below the required minimum.");
  process.exit(1);
}
