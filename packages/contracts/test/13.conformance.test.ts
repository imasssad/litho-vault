import { expect } from "chai";
import { readFileSync } from "node:fs";
import path from "node:path";
import { deployConformanceSystem, runVector, type Vector } from "../conformance/runner";

// The conformance suite itself runs with `npm run conformance`. These tests check that the runner
// is not vacuous: vectors with a wrong expectation must be reported as failures.
describe("13 · Conformance runner self-check", function () {
  this.timeout(120_000);
  const suite = JSON.parse(readFileSync(path.join(__dirname, "../conformance/lep100-15.vectors.json"), "utf8")) as { vectors: Vector[] };
  const byId = (id: string) => structuredClone(suite.vectors.find((v) => v.id === id)!);

  it("contains every vendor vector and the areas the milestone adds", () => {
    expect(suite.vectors.filter((v) => v.origin === "vendor")).to.have.length(43);
    const areas = new Set(suite.vectors.map((v) => v.area));
    for (const area of ["provenance", "cancellation", "threshold changes", "expiry/timelock", "policies"]) expect(areas.has(area), area).to.equal(true);
    expect(new Set(suite.vectors.map((v) => v.id)).size).to.equal(suite.vectors.length);
  });

  it("passes a correct vector and fails the same vector with a wrong expectation", async () => {
    const sys = await deployConformanceSystem();
    expect((await runVector(sys, byId("execute-under-threshold"))).status).to.equal("pass");

    const expectsSuccess = byId("execute-under-threshold");
    expectsSuccess.steps[1]!.expect = "PASS";
    const r1 = await runVector(sys, expectsSuccess);
    expect(r1.status).to.equal("fail");
    expect(r1.detail).to.contain("NotReady");

    const wrongCode = byId("approve-duplicate");
    wrongCode.steps[1]!.expect = "LEP15_NOT_SIGNER";
    const r2 = await runVector(sys, wrongCode);
    expect(r2.status).to.equal("fail");
    expect(r2.detail).to.contain("LEP15_DUPLICATE_APPROVAL");

    const missingRevert = byId("proposal-active-signer");
    missingRevert.steps[0]!.expect = "LEP15_NOT_SIGNER";
    expect((await runVector(sys, missingRevert)).status).to.equal("fail");

    const wrongState = byId("approve-threshold-detected");
    wrongState.steps[3]!.state = "EXECUTED";
    expect((await runVector(sys, wrongState)).status).to.equal("fail");
  });
});
