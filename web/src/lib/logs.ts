import { publicClient } from "./clients";
import { LOGS_FROM_BLOCK } from "../config";

const CHUNK = 50_000n;
const FALLBACK_SPAN = 1_000_000n;

/**
 * Reads logs from LOGS_FROM_BLOCK to the latest block in one request. Public RPCs often cap the range, so on failure
 * it retries over the most recent million blocks in 50k-block chunks. Set VITE_LOGS_FROM_BLOCK to the deployment
 * block to keep this to a single cheap request.
 */
export async function fetchLogs<T>(query: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>): Promise<T[]> {
  // Uncached: right after an operation lands, a block number cached by the receipt poll would end the range before
  // the block that holds the new logs, and lists would only catch up at their next poll.
  const latest = await publicClient.getBlockNumber({ cacheTime: 0 });
  try {
    return await query(LOGS_FROM_BLOCK, latest);
  } catch {
    const start = latest > FALLBACK_SPAN && latest - FALLBACK_SPAN > LOGS_FROM_BLOCK ? latest - FALLBACK_SPAN : LOGS_FROM_BLOCK;
    const out: T[] = [];
    for (let from = start; from <= latest; from += CHUNK) {
      const to = from + CHUNK - 1n < latest ? from + CHUNK - 1n : latest;
      out.push(...(await query(from, to)));
    }
    return out;
  }
}
