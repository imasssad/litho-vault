import path from "node:path";
import { runAll } from "./runner";

async function main() {
  const report = await runAll(path.join(__dirname, "lep100-15.vectors.json"), path.join(__dirname, "report"));
  for (const r of report.results) {
    const mark = r.status === "pass" ? "PASS" : r.status === "fail" ? "FAIL" : "N/A ";
    console.log(`${mark}  ${r.area.padEnd(16)} ${r.id}${r.status !== "pass" ? `  — ${r.detail}` : ""}`);
  }
  console.log(`\n${report.counts.pass} passed, ${report.counts.fail} failed, ${report.counts["n/a"]} not applicable (${report.results.length} vectors)`);
  console.log(`Report: conformance/report/conformance.md`);
  if (report.counts.fail > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
