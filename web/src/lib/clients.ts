import { createPublicClient, http, type PublicClient } from "viem";
import { chain, RPC_URL } from "../config";

/**
 * The public Elysium RPC rate-limits at roughly 25 calls per second and reports it with a non-standard JSON-RPC code
 * (-32017). Rewriting it to the standard "limit exceeded" code (-32005) lets viem retry with backoff.
 */
const rateLimitAwareFetch: typeof fetch = async (input, init) => {
  const r = await fetch(input, init);
  if (!r.ok) return r;
  const text = await r.text();
  const body = text.includes("-32017") ? text.replace(/"code"\s*:\s*-32017/g, '"code":-32005') : text;
  return new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
};

/**
 * One shared read client. Concurrent readContract calls are folded into Multicall3 (deployed on Elysium). JSON-RPC
 * batching stays off: when the public RPC rate-limits a batch it can answer with a single error object, which leaves
 * the batched calls waiting for their timeout.
 */
export const publicClient: PublicClient = createPublicClient({
  chain,
  batch: { multicall: { wait: 16, batchSize: 4096 } },
  transport: http(RPC_URL, {
    retryCount: 4,
    retryDelay: 400,
    timeout: 20_000,
    fetchFn: rateLimitAwareFetch,
  }),
}) as PublicClient;
