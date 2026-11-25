#!/usr/bin/env bash
# Builds the Litho Vault audit package: the exact sources of one commit, the build fingerprint and
# every check's output, with a checksum list, in one zip to send to the auditors.
#
#   scripts/audit-package.sh                 # from the repository root, on a clean checkout
#
# Optional: AUDIT_FUZZ_RUNS (default 500; 0 skips the long fuzz run), SKIP_SLITHER=1 (when Slither
# 0.11.6 is not installed; the package then says Slither was not run), AUDIT_E2E=0 (skips the browser
# tests; they need Playwright's Chromium), AUDIT_SINCE=<commit> (the changes listed since; default:
# the commit the Mainnet approval record approves), ALLOW_DIRTY=1 (local trial runs only: the
# results would not match the archived commit).
#
# Output: audit-package/litho-vault-audit-<tag or commit>/ and the .zip next to it.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
cd "$root"

if [ -n "$(git status --porcelain --untracked-files=no)" ] && [ "${ALLOW_DIRTY:-}" != "1" ]; then
  echo "The working tree has uncommitted changes; the package must match one commit. Commit or stash them first." >&2
  exit 1
fi

commit=$(git rev-parse HEAD)
tag=$(git describe --tags --exact-match HEAD 2>/dev/null || true)
version=${tag:-$(git rev-parse --short=12 HEAD)}
name="litho-vault-audit-$version"
out="$root/audit-package/$name"
fuzz_runs=${AUDIT_FUZZ_RUNS:-500}
e2e=${AUDIT_E2E:-1}
since=${AUDIT_SINCE:-$(node -e 'try { console.log(require("./deployments/approvals/mainnet-9005.json").build.commit) } catch {}')}

rm -rf "$out" "$out.zip"
mkdir -p "$out/source" "$out/build" "$out/results" "$out/docs"

step() { printf '\n== %s\n' "$1"; }
# Runs a command, keeps its full output in a results file, and stops the build if it fails.
record() {
  local file=$1; shift
  if ! "$@" 2>&1 | tee "$file"; then
    echo "FAILED: $* (output in ${file#"$root"/})" >&2
    exit 1
  fi
}

step "Sources at $commit"
git archive --format=tar.gz --prefix="litho-vault-$version/" -o "$out/source/litho-vault-$version.tar.gz" HEAD
# Autha O-01: a bare source tree binds to nothing. A bundle carries the commit itself, so a
# reviewer can check the tree against a history rather than trust a directory name. The history
# must be COMPLETE: the LVT-R3 bundle was cut from a shallow clone, so commits before the clone
# point were absent, `git fsck --strict` failed on the missing parent, and the earlier rounds'
# trees could not be verified against it. A shallow checkout therefore refuses to build the
# package at all rather than ship a bundle that cannot be checked.
if [ "$(git rev-parse --is-shallow-repository)" = "true" ]; then
  echo "This checkout is shallow; the bundle would have unverifiable history (Autha O-01)." >&2
  echo "Run: git fetch --unshallow origin   and build the package again." >&2
  exit 1
fi
git bundle create "$out/source/litho-vault-$version.bundle" HEAD 2>/dev/null \
  || { echo "git bundle failed; refusing to build a package without one (Autha O-01)." >&2; exit 1; }
{
  echo "commit      $commit"
  [ -n "$tag" ] && echo "tag         $tag"
  echo "bundle      litho-vault-$version.bundle"
  echo "            git clone litho-vault-$version.bundle checkout && git -C checkout rev-parse HEAD"
  echo "            must print the commit above"
  echo "archive     litho-vault-$version.tar.gz, git archive of that same commit; its entries"
  echo "            unpack under the prefix litho-vault-$version/ (Autha R4: the earlier wording"
  echo "            said source/, which is only this file's directory inside the package)"
  echo "generated   $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$out/source/COMMIT.txt"

step "Compile"
record "$out/build/compile.txt" npm run compile -w @litho-vault/contracts
record "$out/build/fingerprint.txt" npm run --silent fingerprint -w @litho-vault/launch
record "$out/build/contract-sizes.txt" npm run size -w @litho-vault/contracts
mkdir -p "$out/build/abi"
node -e '
  const fs = require("node:fs"), path = require("node:path");
  const [artifacts, dest] = process.argv.slice(1);
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const file of walk(path.join(artifacts, "contracts"))) {
    if (!file.endsWith(".json") || file.endsWith(".dbg.json") || /[/\\](test|tools)[/\\]/.test(file)) continue;
    const { contractName, abi } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (abi.length) fs.writeFileSync(path.join(dest, `${contractName}.json`), JSON.stringify(abi, null, 2) + "\n");
  }' packages/contracts/artifacts "$out/build/abi"

step "Contract tests"
record "$out/results/contract-tests.txt" npm test -w @litho-vault/contracts

step "Coverage"
record "$out/results/coverage.txt" npm run coverage -w @litho-vault/contracts
cp -r packages/contracts/coverage "$out/results/coverage-html"
# The gate's total includes tools/BatchSimulator.sol (never deployed); this is the audited code alone.
node -e '
  const data = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  let lt = 0, lh = 0, bt = 0, bh = 0;
  for (const [file, c] of Object.entries(data)) {
    if (/contracts[/\\](tools|test)[/\\]/.test(file)) continue;
    const l = Object.values(c.l), b = Object.values(c.b).flat();
    lt += l.length; lh += l.filter((n) => n > 0).length; bt += b.length; bh += b.filter((n) => n > 0).length;
  }
  console.log(`lines ${(100 * lh / lt).toFixed(1)}%, branches ${(100 * bh / bt).toFixed(1)}% (${bh} of ${bt})`);
' packages/contracts/coverage.json > "$out/results/coverage-in-scope.txt"

step "LEP100-15 behaviour suite"
record "$out/results/conformance.txt" npm run conformance -w @litho-vault/contracts
cp packages/contracts/conformance/report/conformance.md packages/contracts/conformance/report/conformance.json "$out/results/"
cp packages/contracts/conformance/lep100-15.vectors.json "$out/results/"

if [ "$fuzz_runs" != "0" ]; then
  step "Fuzz tests at $fuzz_runs runs per property"
  record "$out/results/fuzz-$fuzz_runs.txt" env FUZZ_RUNS="$fuzz_runs" npx -w @litho-vault/contracts hardhat test test/11.fuzz.test.ts
fi

step "Static analysis"
if [ "${SKIP_SLITHER:-}" = "1" ]; then
  echo "Slither was not run for this package (SKIP_SLITHER=1). CI runs it on every commit with --fail-medium." > "$out/results/slither.txt"
  slither_version="not run"
else
  slither_version=$(slither --version)
  (cd packages/contracts && record "$out/results/slither.txt" slither . --config-file slither.config.json --fail-medium --json "$out/results/slither.json")
fi

step "Signing path, deployment and address tests"
record "$out/results/sdk-tests.txt" npm test -w @litho-vault/sdk
record "$out/results/launch-tests.txt" npm test -w @litho-vault/launch

step "Wallet session, connections, services and apps"
record "$out/results/app-core-tests.txt" npm test -w @litho-vault/app-core
record "$out/results/walletconnect-tests.txt" npm test -w @litho-vault/walletconnect
record "$out/results/indexer-tests.txt" npm test -w @litho-vault/indexer
record "$out/results/monitor-tests.txt" npm test -w @litho-vault/monitor
for app in extension desktop mobile; do
  if find "apps/$app" -path '*/node_modules' -prune -o \( -name '*.test.*' -o -name '*.spec.*' \) -print | grep -vq '/e2e/'; then
    record "$out/results/$app-tests.txt" npm test -w "@litho-vault/$app"
  else
    echo "No unit tests in apps/$app (its logic is in the shared packages tested above)." > "$out/results/$app-tests.txt"
  fi
done
record "$out/results/typecheck.txt" npm run typecheck

if [ "$e2e" != "0" ]; then
  step "Browser tests: the web app against a local chain"
  record "$out/results/web-e2e.txt" npm run test:e2e -w @litho-vault/web
fi

if [ -n "$since" ]; then
  step "Changes since $since"
  {
    echo "Commits since $since (the commit the Mainnet approval record approves, unless AUDIT_SINCE says otherwise):"
    echo
    git log --format='%h %ad %s' --date=short "$since..HEAD"
    echo
    echo "Contract sources (packages/contracts/contracts) changed since $since:"
    git diff --stat "$since..HEAD" -- packages/contracts/contracts | tail -1 | grep . || echo "none"
    echo
    git diff --stat "$since..HEAD"
  } > "$out/results/changes-since-${since:0:12}.txt"
fi

step "Documents"
for doc in AUDIT_HANDOFF ISSUE_LOG AUTHA_SOURCE_REVIEW_RESPONSE AUTHA_REVIEW_REPLY_2026-11-13 AUTHA_REVIEW_REPLY_LVT-R2 AUTHA_REVIEW_REPLY_LVT-R4 SECURITY_TEST_MATRIX CONFORMANCE_REPORT LEP100_15_EVM_PROFILE LEP100_15_COMPLIANCE \
  SECURITY_REVIEW_M2_M3 MIGRATION_PLAN INCIDENT_RESPONSE KEY_CEREMONY LAUNCH_RUNBOOK MAINNET_APPROVAL ADDRESSES USER_GUIDE ENGINEERING \
  UPGRADEABLE_PROXY_DESIGN; do
  cp "docs/$doc.md" "$out/docs/"
done
# Lives beside the contracts rather than in docs/, and has to travel with the package: the Slither
# row below reports a pass that is only a pass because a detector is excluded. An auditor reading
# "0 results" without this file would be told something misleading.
cp packages/contracts/SLITHER_EXCLUSIONS.md "$out/docs/SLITHER_EXCLUSIONS.md"
# Every Mainnet deployment record and the approval, when recorded. A chain carries more than one
# record once a release has been deployed, and copying the fixed name alone sent the auditor the
# superseded deployment while the current one went unmentioned.
for record in deployments/mainnet-9005*.json deployments/approvals/mainnet-9005.json; do
  [ -f "$record" ] && cp "$record" "$out/docs/$(echo "$record" | sed 's#^deployments/##; s#/#-#')"
done

# The chain-9005 agent scan Autha's LVT-01 criterion requires, "with the block it read at".
# .github/workflows/agent-scan.yml publishes it to the agent-scan branch after every run, so the
# package carries a current one without anyone remembering to fetch an artifact.
if [ -f agent-scan.json ]; then
  cp agent-scan.json "$out/agent-scan.json"
  echo "agent-scan.json: from this working tree"
elif git fetch --quiet origin agent-scan 2>/dev/null && git cat-file -e FETCH_HEAD:agent-scan.json 2>/dev/null; then
  git show FETCH_HEAD:agent-scan.json > "$out/agent-scan.json"
  echo "agent-scan.json: from the agent-scan branch"
else
  echo "No chain-9005 agent scan is in this package. Run the agent-scan workflow (Actions -> agent-scan -> Run workflow), which publishes the report to the agent-scan branch, then build the package again." > "$out/AGENT_SCAN_MISSING.txt"
  echo "agent-scan.json: MISSING -- see AGENT_SCAN_MISSING.txt" >&2
fi
for pdf in AUTHA_REVIEW_REPLY_2026-11-13 AUTHA_REVIEW_REPLY_LVT-R2 AUTHA_REVIEW_REPLY_LVT-R4; do
  [ -f "docs/$pdf.pdf" ] && cp "docs/$pdf.pdf" "$out/docs/"
done
cp README.md "$out/docs/PROJECT_README.md"
cp docs/rehearsal/local-31337.md "$out/docs/REHEARSAL_LOCAL.md"

# Figures for the cover page, read from the outputs above.
passing() { grep -Eo '[0-9]+ passing' "$1" | tail -1 || echo "?"; }
contract_tests=$(passing "$out/results/contract-tests.txt")
coverage_total=$(grep -E '^TOTAL' "$out/results/coverage.txt" | tail -1 | sed 's/^TOTAL //')
conformance_counts=$(grep -E 'passed, [0-9]+ failed' "$out/results/conformance.txt" | tail -1)
sources_sha=$(grep -E '^sources' "$out/build/fingerprint.txt" | sed -E 's/.*sha256 //')
# Whether this build's contracts are the deployed ones. Asserting it in prose went stale once the
# review fixes landed, so the package compares the two and says which it is.
deployed_sha=$(node -e 'try { console.log(require("./deployments/mainnet-9005.json").build.sourcesSha256) } catch {}')
if [ -z "$deployed_sha" ]; then
  sources_note="no mainnet deployment record in this checkout to compare against"
elif [ "$deployed_sha" = "$sources_sha" ]; then
  sources_note="**matches the mainnet deployment record**: these are the deployed contracts"
else
  sources_note="**differs from the deployed build** (\`${deployed_sha:0:8}…${deployed_sha: -6}\`): the contract fixes since launch are not deployed — see \`docs/AUDIT_HANDOFF.md\`, \"Status at handoff\""
fi
sdk_tests=$(grep -E 'Tests +[0-9]+' "$out/results/sdk-tests.txt" | tail -1 | sed -E 's/\x1b\[[0-9;]*m//g; s/^ *Tests +//')
launch_tests=$(grep -E 'Tests +[0-9]+' "$out/results/launch-tests.txt" | tail -1 | sed -E 's/\x1b\[[0-9;]*m//g; s/^ *Tests +//')
vitest_count() { grep -E 'Tests +[0-9]+' "$1" | tail -1 | sed -E 's/\x1b\[[0-9;]*m//g; s/^ *Tests +//' | grep . || echo "no unit tests"; }
service_tests="app-core $(vitest_count "$out/results/app-core-tests.txt"); walletconnect $(vitest_count "$out/results/walletconnect-tests.txt"); indexer $(vitest_count "$out/results/indexer-tests.txt"); monitor $(vitest_count "$out/results/monitor-tests.txt")"
app_tests="extension $(vitest_count "$out/results/extension-tests.txt"); desktop $(vitest_count "$out/results/desktop-tests.txt"); mobile $(vitest_count "$out/results/mobile-tests.txt")"
if [ "$e2e" != "0" ]; then
  e2e_row="| Browser tests (web app, real wallet flows against a local chain) | $(grep -Eo '[0-9]+ passed' "$out/results/web-e2e.txt" | tail -1) | \`results/web-e2e.txt\` |"
else
  e2e_row="| Browser tests | not run for this package (AUDIT_E2E=0) | |"
fi
if [ -n "$since" ]; then
  changes_row="| Changes since \`${since:0:12}\` (the approved, deployed build) | $(git rev-list --count "$since..HEAD") commits; contract sources changed: $(git diff --quiet "$since..HEAD" -- packages/contracts/contracts && echo none || echo YES). Issues and fixes: \`docs/ISSUE_LOG.md\` | \`results/changes-since-${since:0:12}.txt\` |"
else
  changes_row=""
fi
account_size=$(grep -E '^LithoVaultAccount' "$out/build/contract-sizes.txt" | sed -E 's/^LithoVaultAccount +//')
if [ "$fuzz_runs" != "0" ]; then
  fuzz_row="| Fuzzing at $fuzz_runs runs per property | $(passing "$out/results/fuzz-$fuzz_runs.txt") | \`results/fuzz-$fuzz_runs.txt\` |"
else
  fuzz_row="| Long fuzz run | not run for this package (the contract tests above fuzz at 20 runs per property) | |"
fi
if [ "${SKIP_SLITHER:-}" = "1" ]; then
  slither_result="not run"
else
  slither_result="$(grep -Eo '[0-9]+ result\(s\) found' "$out/results/slither.txt" | tail -1) after the triaged exclusions"
fi

# Whether any reviewer has signed off on THIS build. The approval record shipped in docs/ approves
# an earlier commit, so without this the package carries an approval beside contracts it does not
# cover. State it at the top rather than leaving it to be inferred from a sha comparison.
approved_commit=$(node -e 'try { console.log(require("./deployments/approvals/mainnet-9005.json").build.commit) } catch {}')
if [ -n "$approved_commit" ] && [ "$approved_commit" = "$commit" ]; then
  review_banner="This commit is the one the Mainnet approval record approves."
else
  review_banner="> ## Nothing in this build has been reviewed yet
>
> **No audit, no sign-off and no approval covers the contracts in this package.** It is submitted
> to be reviewed, not as the result of a review.
>
> - The approval record in \`docs/approvals-mainnet-9005.json\` approves commit
>   \`${approved_commit:0:12}\`, **not** this one. It is included for provenance and does not
>   extend to anything here.
> - Nothing in this build is deployed. Mainnet (chain 9005) still runs the previously deployed
>   contracts, and every deploy workflow is dispatch-only behind a typed confirmation, a \`v*\` tag
>   and a merged approval record for that exact build.
> - The passing checks below are OUR OWN tests and tooling. They are evidence for a reviewer to
>   weigh, not a substitute for one.
>
> **Why this package exists:** it carries the **C-1 round** of Autha's LVT-R4 disposition, which
> accepted commit \`9daeb335\` with conditions. The two new Lows are fixed — LVT-11 by removing
> \`transferFrom\` from the level-1 agent set entirely, LVT-12 by reviewing an upgrade against the
> chain's release registry or the vault's own pre-batch registry and never one the same batch
> installs. \`docs/AUTHA_REVIEW_REPLY_LVT-R4.md\` answers each per finding, with the test that holds
> it and the limit it does not close, and states where each of C-1 to C-5 stands.
>
> **What was new in the round this one builds on, and is still the reason for it:** vaults become ERC-1967 proxies instead of
> EIP-1167 clones, so a vault keeps one address for life and takes a new contract version through a
> proposal at its own threshold (\`upgradeTo\`, \`onlySelf\`). Start with
> \`docs/UPGRADEABLE_PROXY_DESIGN.md\`. The new contracts are \`LithoVaultProxy\`,
> \`VaultImplementationRegistry\` and \`SignatureOracle\`; the account changed to gain the upgrade
> path, and the signature path moved out of it to fit under EIP-170. The open question for the
> reviewer is in that note, section 4: whether the implementation registry should exist at all.
>
> Two things we want looked at specifically, both stated against ourselves:
> \`docs/SLITHER_EXCLUSIONS.md\` (a static-analysis detector is now excluded, with what that costs),
> and the fact that a vault no longer implements ERC-5267 directly."
fi

cat > "$out/README.md" <<EOF
# Litho Vault audit package — $version

$review_banner

| | |
|---|---|
| Repository | https://github.com/imasssad/litho-vault |
| Commit | \`$commit\`${tag:+ (tag \`$tag\`)} |
| Built | $(date -u +%Y-%m-%dT%H:%M:%SZ) |
| Toolchain | Node.js $(node --version), npm $(npm --version), solc 0.8.36 (npm package, EVM Paris, optimizer 200 runs, viaIR), Slither $slither_version |
| Sources SHA-256 | \`$sources_sha\` (from \`build/fingerprint.txt\`) — $sources_note |

## Results in this package

| Check | Result | File |
|---|---|---|
| Contract tests (unit, security, property and stateful fuzzing, gas limits) | $contract_tests | \`results/contract-tests.txt\` |
| Coverage of the audited contracts | $(cat "$out/results/coverage-in-scope.txt") | \`results/coverage-in-scope.txt\`, \`results/coverage-html/index.html\` |
| Coverage gate (95% lines / 90% branches; total includes the never-deployed simulator) | $coverage_total | \`results/coverage.txt\` |
| LEP100-15 behaviour suite | $conformance_counts | \`results/conformance.md\`, \`results/conformance.json\` |
$fuzz_row
| Slither 0.11.6 (fails on medium or higher) | $slither_result — **read \`docs/SLITHER_EXCLUSIONS.md\` before reading this as clean**: \`locked-ether\` is excluded, and what that costs is stated there | \`results/slither.txt\`, \`results/slither.json\` |
| Contract size (EIP-170, 24,576 bytes) | LithoVaultAccount $account_size; all others well below | \`build/contract-sizes.txt\` |
| SDK (signing path, decoding, \`litho1\` addresses) | $sdk_tests | \`results/sdk-tests.txt\` |
| Deployment and verification tooling | $launch_tests | \`results/launch-tests.txt\` |
| Wallet session, WalletConnect, indexer API, monitor | $service_tests | \`results/*-tests.txt\` |
| Extension, desktop and mobile app tests | $app_tests | \`results/*-tests.txt\` |
| Typecheck of every workspace | passed | \`results/typecheck.txt\` |
$e2e_row
$changes_row

## Contents

- \`source/\`: the repository at the commit above (\`git archive\`). Reproduce every result with the
  commands in \`docs/AUDIT_HANDOFF.md\`, "Build and reproduce".
- \`build/\`: compiler output log, build fingerprint, contract sizes, ABIs.
- \`results/\`: the full output of every check.
- \`docs/\`: for this round start with \`AUTHA_REVIEW_REPLY_LVT-R4.md\` (LVT-11 and LVT-12 each with
  the test that holds it, the status of conditions C-1 to C-5, and the work deliberately kept out
  of this package), then \`AUTHA_REVIEW_REPLY_LVT-R2.md\` (every LVT-R1 finding against
  the acceptance criterion set for it), then
  \`AUDIT_HANDOFF.md\` (scope, threat model, invariants, known limits) and
  \`ISSUE_LOG.md\` (issues found and fixed since the previous package), \`SECURITY_TEST_MATRIX.md\`,
  \`LEP100_15_EVM_PROFILE.md\` and \`LEP100_15_COMPLIANCE.md\`. The Mainnet deployment record and its
  approval are \`mainnet-9005.json\` and \`approvals-mainnet-9005.json\`.
- \`SHA256SUMS\`: checksums of every file above.
- \`source/COMMIT.txt\` and the Git bundle beside it: the commit this package was built from, and
  a bundle carrying it. Clone the bundle and check HEAD is that commit; the tree in \`source/\` is
  \`git archive\` of the same one. The archive's own digest is in the \`.sha256\` file beside it,
  not inside it.

## Not in this package

\`agent-scan.json\` from chain 9005, which Autha's LVT-01 acceptance criterion asks for.
\`scripts/audit-agent-selectors.mjs\` needs an RPC endpoint and the build environment has no route
to \`rpc-mainnet.litho.ai\`; \`docs/AUTHA_REVIEW_REPLY_LVT-R2.md\` §3 says what this means for that
criterion. Run it where there is a route:

    LITHO_RPC_URL=https://rpc-mainnet.litho.ai node scripts/audit-agent-selectors.mjs --json agent-scan.json
EOF

(cd "$out" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
(cd "$root/audit-package" && zip -qr "$name.zip" "$name")
# The sidecar: the archive's own digest, beside it rather than inside it, so an intake check has
# something to compare against that did not travel in the archive (Autha O-01).
(cd "$root/audit-package" && sha256sum "$name.zip" > "$name.zip.sha256")

step "Done"
echo "Package: ${out#"$root"/}.zip ($(du -h "$out.zip" | cut -f1))"
echo "SHA-256: $(sha256sum "$out.zip" | cut -d' ' -f1)"
