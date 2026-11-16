// Shared by scripts/audit-agent-selectors.mjs. It lives in its own module so the narrowing can be
// tested against a node that refuses wide spans without standing up a chain to do it.

/**
 * eth_getLogs in bounded ranges: nodes cap the span, and a silent cap would under-report.
 *
 * The cap is not advertised and differs between nodes, so any fixed chunk is a guess -- chain
 * 9005's node refused the 50,000 blocks this used to ask for, which stopped the scan. A refused
 * range is halved and retried, so the span finds the node's limit by itself rather than an
 * operator tuning it by trial.
 *
 * Narrowing stops at a single block. If one block still fails that is a real error and the scan
 * stops, because a scan that quietly skipped a range would under-report -- the failure this whole
 * script exists to avoid.
 *
 * @param contract  anything with queryFilter(filter, fromBlock, toBlock)
 * @param options.chunk  the span to start from
 * @param options.pause  overridable so tests do not wait out the retry backoff
 */
export async function logsInChunks(contract, filter, fromBlock, toBlock, options = {}) {
  const chunk = options.chunk ?? 10_000;
  const pause = options.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const out = [];
  const pending = [];
  for (let start = fromBlock; start <= toBlock; start += chunk) {
    pending.push([start, Math.min(start + chunk - 1, toBlock)]);
  }
  pending.reverse(); // pop() then walks the chain in ascending order
  while (pending.length > 0) {
    const [start, end] = pending.pop();
    try {
      out.push(...(await contract.queryFilter(filter, start, end)));
      continue;
    } catch (error) {
      if (start < end) {
        const mid = Math.floor(start + (end - start) / 2);
        pending.push([mid + 1, end], [start, mid]); // [start, mid] pops first
        continue;
      }
      // A single block: retry in case it was transient, then stop the scan.
      let last = error;
      for (let attempt = 1; attempt <= 3; attempt++) {
        await pause(500 * attempt);
        try {
          out.push(...(await contract.queryFilter(filter, start, end)));
          last = null;
          break;
        } catch (retry) {
          last = retry;
        }
      }
      if (last) throw new Error(`eth_getLogs failed for block ${start}: ${describe(last)}`);
    }
  }
  return out;
}

/**
 * What the node actually said. ethers wraps a response it cannot map as "could not coalesce
 * error", which hides the reason, so dig the node's own message out before giving up on it.
 */
export function describe(error) {
  return error?.info?.error?.message ?? error?.error?.message ?? error?.shortMessage ?? error?.message ?? String(error);
}
