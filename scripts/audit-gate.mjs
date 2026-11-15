// Fails on high or critical advisories in shipped (non-dev) dependencies, except advisories listed
// in .github/audit-exceptions.json with a reason and an unexpired date. Used by CI instead of a bare
// `npm audit --audit-level=high`, so an advisory without any fixed release cannot block every build
// while still being tracked and re-checked when its exception expires.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const GATED = new Set(["high", "critical"]);
const EXPIRY_WARNING_DAYS = 14;
// Packages that reach users inside a build artifact although npm calls them devDependencies, so
// `--omit=dev` cannot see them. Electron is the whole desktop runtime and electron-builder needs
// it declared this way; Autha LVT-06 found a high advisory on it that this gate passed over.
const SHIPPED_DEV_PACKAGES = new Set(["electron"]);
const { exceptions } = JSON.parse(readFileSync(new URL("../.github/audit-exceptions.json", import.meta.url), "utf8"));
const today = new Date().toISOString().slice(0, 10);

function audit(args) {
  let raw;
  try {
    raw = execFileSync("npm", ["audit", ...args, "--json"], { encoding: "utf8", shell: process.platform === "win32", maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    // npm audit exits non-zero when it finds anything; the JSON report is still on stdout.
    raw = error.stdout;
  }
  const report = JSON.parse(raw);
  if (report.error) throw new Error(`npm audit failed: ${report.error.summary ?? JSON.stringify(report.error)}`);
  return report;
}

const advisories = new Map();
function collect(report, keep) {
  for (const vuln of Object.values(report.vulnerabilities ?? {})) {
    for (const via of vuln.via) {
      if (typeof via !== "object" || !GATED.has(via.severity)) continue;
      if (!keep(via.name)) continue;
      const id = via.url.split("/").pop();
      advisories.set(id, { id, package: via.name, severity: via.severity, title: via.title, range: via.range });
    }
  }
}
collect(audit(["--omit=dev"]), () => true);
// And the handful of devDependencies that ship anyway.
collect(audit([]), (name) => SHIPPED_DEV_PACKAGES.has(name));

const failures = [];
const used = new Set();
for (const a of advisories.values()) {
  const ex = exceptions.find((e) => e.advisory === a.id);
  if (!ex) {
    failures.push(`${a.severity.toUpperCase()} ${a.id} ${a.package} ${a.range}: ${a.title}`);
  } else if (ex.expires < today) {
    failures.push(`${a.severity.toUpperCase()} ${a.id} ${a.package}: exception expired on ${ex.expires}; re-check for a fixed release`);
  } else {
    used.add(ex.advisory);
    // An exception that lapses unnoticed turns into a build failure on a day nobody chose. Say so
    // while there is still time to find a fixed release or re-accept it deliberately.
    const days = Math.ceil((Date.parse(ex.expires) - Date.parse(today)) / 86_400_000);
    const soon = days <= EXPIRY_WARNING_DAYS ? `  <-- expires in ${days} day(s): re-check or re-accept` : "";
    console.log(`accepted until ${ex.expires}: ${a.severity} ${a.id} ${a.package} (${a.title})${soon}`);
  }
}
for (const ex of exceptions) if (!used.has(ex.advisory)) console.log(`exception no longer needed, remove it: ${ex.advisory} ${ex.package}`);

if (failures.length) {
  console.error(`\n${failures.length} high/critical advisory(ies) without an exception:\n${failures.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
console.log(`\nNo unaccepted high/critical advisories in shipped dependencies, including ${[...SHIPPED_DEV_PACKAGES].join(", ")} (${advisories.size} accepted).`);
