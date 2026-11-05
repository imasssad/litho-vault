// The approval a mainnet deployment needs before it may start (docs/MAINNET_APPROVAL.md). Preparing
// the launch does not authorise it: the deploy script refuses chain 9005 unless
// deployments/approvals/mainnet-<chainId>.json records, for this exact build and this deployer,
// the accepted audit, the approved deployment plan and initial settings, and the chain owner's and
// the technical approver's approval.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getAddress, isAddress } from "ethers";
import { REPO_ROOT } from "./artifacts";
import { MAINNET_CHAIN_ID, type NetworkTarget } from "./network";

export const APPROVAL_ROLES = ["chain owner", "technical approver"] as const;

export interface MainnetApproval {
  schema: 1;
  chainId: number;
  build: { tag: string; commit: string; sourcesSha256: string };
  audit: {
    auditor: string;
    /**
     * Whether `auditor` is an independent third party. An internal review (self-audit, in-house
     * tooling, an AI-generated or unsigned source review) is never audit-equivalent: it can
     * accept a deployment only as an explicit, named risk in `acceptedRisks`, never silently
     * through a nonempty `auditor` string alone.
     */
    external: boolean;
    report: string;
    reportSha256: string;
    /** Findings neither fixed in this build nor accepted as risks: must be 0. */
    openFindings: number;
    acceptedRisks: string[];
    acceptedBy: string;
    acceptedOn: string;
  };
  deployer: { address: string; fundedBy: string };
  deploymentPlan: { document: string; approvedOn: string };
  /** The system contracts have no owner, admin or upgrade key; the approvers confirm that is intended. */
  initialSettings: { ownerOrAdmin: "none"; notes?: string };
  approvals: { role: (typeof APPROVAL_ROLES)[number]; name: string; approvedOn: string; reference: string }[];
}

export interface ApprovalExpectation {
  chainId: number;
  sourcesSha256: string;
  /**
   * Why the approved commit (build.commit) does not approve this checkout, or null when it does.
   * The record is committed after the commit it approves, so the deployed checkout is that commit
   * or a descendant with the same contract sources (see approvedCommitProblem).
   */
  commitProblem?: (approvedCommit: string) => string | null;
  deployer: string;
}

export function approvalPath(chainId: number): string {
  return path.join(REPO_ROOT, "deployments", "approvals", `mainnet-${chainId}.json`);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const text = (v: unknown) => typeof v === "string" && v.trim().length > 0;

/** Every reason this record does not approve this deployment; empty when it does. */
export function approvalProblems(record: unknown, expected: ApprovalExpectation): string[] {
  const r = record as Partial<MainnetApproval> | null;
  if (!r || typeof r !== "object") return ["The approval record is not a JSON object"];
  const problems: string[] = [];
  if (r.schema !== 1) problems.push("schema must be 1");
  if (r.chainId !== expected.chainId) problems.push(`chainId must be ${expected.chainId}`);

  if (!text(r.build?.tag)) problems.push("build.tag: the approved release tag");
  if (r.build?.sourcesSha256 !== expected.sourcesSha256) {
    problems.push(`build.sourcesSha256 is ${r.build?.sourcesSha256 ?? "missing"}; this build is ${expected.sourcesSha256}`);
  }
  if (!/^[0-9a-f]{40}$/.test(String(r.build?.commit ?? ""))) {
    problems.push("build.commit: the approved commit (full 40-character hash)");
  } else if (expected.commitProblem) {
    const problem = expected.commitProblem(r.build!.commit);
    if (problem) problems.push(problem);
  }

  const a = r.audit;
  if (!text(a?.auditor)) problems.push("audit.auditor");
  if (typeof a?.external !== "boolean") {
    problems.push("audit.external: true only for an independent third-party auditor, false for an internal or unsigned review");
  }
  if (!text(a?.report)) problems.push("audit.report: where the final report is");
  if (!/^[0-9a-f]{64}$/.test(String(a?.reportSha256 ?? ""))) problems.push("audit.reportSha256: SHA-256 of the final report");
  if (a?.openFindings !== 0) problems.push("audit.openFindings must be 0 (each finding fixed in this build or listed in audit.acceptedRisks)");
  if (!Array.isArray(a?.acceptedRisks)) problems.push("audit.acceptedRisks: a list, empty when no risk was accepted");
  else if (a.external === false && a.acceptedRisks.length === 0) {
    problems.push("audit.acceptedRisks: audit.external is false, so the decision to deploy without an independent audit must be named here, not left implicit");
  }
  if (!text(a?.acceptedBy)) problems.push("audit.acceptedBy: who accepted the findings");
  if (!DATE.test(String(a?.acceptedOn ?? ""))) problems.push("audit.acceptedOn: YYYY-MM-DD");

  const deployer = r.deployer?.address;
  if (!deployer || !isAddress(deployer)) problems.push("deployer.address");
  else if (getAddress(deployer) !== getAddress(expected.deployer)) problems.push(`deployer.address is ${deployer}; this run's deployer is ${expected.deployer}`);
  if (!text(r.deployer?.fundedBy)) problems.push("deployer.fundedBy: who funded the deployer");

  if (!text(r.deploymentPlan?.document)) problems.push("deploymentPlan.document");
  if (!DATE.test(String(r.deploymentPlan?.approvedOn ?? ""))) problems.push("deploymentPlan.approvedOn: YYYY-MM-DD");

  if (r.initialSettings?.ownerOrAdmin !== "none") problems.push('initialSettings.ownerOrAdmin must be "none": the contracts have no owner, admin or upgrade key');

  for (const role of APPROVAL_ROLES) {
    const entry = Array.isArray(r.approvals) ? r.approvals.find((x) => x?.role === role) : undefined;
    if (!entry) problems.push(`approvals: no entry for the ${role}`);
    else if (!text(entry.name) || !DATE.test(String(entry.approvedOn ?? "")) || !text(entry.reference)) {
      problems.push(`approvals (${role}): name, approvedOn (YYYY-MM-DD) and reference are required`);
    }
  }
  return problems;
}

/** The contract sources the approval covers (the same files buildFingerprint hashes). */
const CONTRACT_SOURCES = "packages/contracts/contracts";

/**
 * Checks the approved commit against this checkout with git: it must be HEAD or one of its
 * ancestors, with no change to the contract sources in between. (Commits after it, such as the
 * approval record itself and docs, do not change what is deployed.)
 */
export function approvedCommitProblem(approvedCommit: string, cwd: string = REPO_ROOT): string | null {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  try {
    git("merge-base", "--is-ancestor", approvedCommit, "HEAD");
  } catch {
    return `build.commit ${approvedCommit} is not in this checkout's history`;
  }
  try {
    git("diff", "--quiet", approvedCommit, "HEAD", "--", CONTRACT_SOURCES);
  } catch {
    return `the contract sources changed after the approved commit ${approvedCommit}`;
  }
  return null;
}

/**
 * Throws unless the committed approval record approves exactly this deployment. Only Lithosphere
 * Mainnet needs one; testnets and local chains deploy freely.
 */
export function requireMainnetApproval(
  target: Pick<NetworkTarget, "chainId">,
  expected: Omit<ApprovalExpectation, "chainId">,
  file: string = approvalPath(target.chainId),
): void {
  if (target.chainId !== MAINNET_CHAIN_ID) return;
  if (!existsSync(file)) {
    throw new Error(
      `Refusing to deploy to Lithosphere Mainnet: no approval record at ${path.relative(REPO_ROOT, file)}. ` +
        "Launch preparation does not authorise deployment; see docs/MAINNET_APPROVAL.md.",
    );
  }
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${path.relative(REPO_ROOT, file)} is not valid JSON: ${(e as Error).message}`);
  }
  const problems = approvalProblems(record, { ...expected, chainId: target.chainId });
  if (problems.length) {
    throw new Error(`Refusing to deploy to Lithosphere Mainnet; the approval record does not approve this deployment:\n  - ${problems.join("\n  - ")}`);
  }
}
