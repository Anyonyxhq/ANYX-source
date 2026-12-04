/**
 * Chain-wide Quantum Exposure Index over the top Montra tokens.
 *
 * Classification follows sdk/src/scanner.ts: an EOA is exposed once its nonce is above zero (it has signed a
 * transaction) or its code starts with 0xef0100 (EIP-7702 delegation, which is also a signature). Contracts are
 * checked against hub.isQuantumAccount. Results are cached across cycles to save RPC calls:
 *   - exposed and delegated are permanent (a public key cannot be hidden again);
 *   - contract status and the Quantum Account flag are permanent (code does not come back to an EOA);
 *   - hidden EOAs are re-checked every cycle with one eth_getTransactionCount (a deploy or a 7702 authorization would
 *     raise the nonce too), and only a non-zero nonce costs a second call for the code.
 */
import { quantumHubAbi } from "../../sdk/src/abi.js";
import type { Address } from "viem";
import type { Rpc } from "./rpc.js";
import type { Montra, MontraToken } from "./montra.js";
import type { ExposureFile, ExposureTotals, TokenExposureRow } from "./types.js";
import { DATA_VERSION } from "./types.js";

export type Status = "exposed" | "delegated" | "contract" | "hidden";

export interface CacheEntry {
  s: Status;
  /** Quantum Account flag for contracts (checked once). */
  q?: boolean;
  /** Last cycle (unix seconds) the address appeared in a holder list. */
  seen: number;
}

export type AddrCache = Record<string, CacheEntry>;

function classify(nonce: number, code: string): Status {
  if (code && code !== "0x") return code.toLowerCase().startsWith("0xef0100") ? "delegated" : "contract";
  return nonce > 0 ? "exposed" : "hidden";
}

/** Brings every address in `addrs` up to date in `cache`. */
export async function classifyAll(rpc: Rpc, hub: Address | undefined, addrs: string[], cache: AddrCache, now: number, log: (s: string) => void) {
  const fresh = addrs.filter((a) => !cache[a]);
  const recheck = addrs.filter((a) => cache[a]?.s === "hidden");
  log(`classify: ${addrs.length} addresses, ${fresh.length} new, ${recheck.length} hidden to re-check`);

  // New addresses: nonce + code.
  // In slices, so progress is visible and a crash keeps nothing half-done.
  const SLICE = 500;
  for (let k = 0; k < fresh.length; k += SLICE) {
    const part = fresh.slice(k, k + SLICE);
    const res = await rpc.batch(
      part.flatMap((a) => [
        { method: "eth_getTransactionCount", params: [a, "latest"] },
        { method: "eth_getCode", params: [a, "latest"] },
      ]),
    );
    part.forEach((a, i) => {
      cache[a] = { s: classify(parseInt(res[2 * i], 16), res[2 * i + 1]), seen: now };
    });
    log(`classify: ${Math.min(k + SLICE, fresh.length)}/${fresh.length} new addresses (${rpc.calls} RPC calls, ${rpc.rateLimitHits} rate-limit retries)`);
  }

  // Hidden EOAs: nonce first; code only for those that moved.
  if (recheck.length) {
    const nonces = await rpc.batch(recheck.map((a) => ({ method: "eth_getTransactionCount", params: [a, "latest"] })));
    const moved = recheck.filter((_, i) => parseInt(nonces[i], 16) > 0);
    if (moved.length) {
      const codes = await rpc.batch(moved.map((a) => ({ method: "eth_getCode", params: [a, "latest"] })));
      moved.forEach((a, i) => (cache[a].s = classify(1, codes[i])));
    }
  }

  // Quantum Account flag for contracts that do not have one yet (Multicall3: one RPC call per 150 addresses).
  const unknownQ = addrs.filter((a) => cache[a].s === "contract" && cache[a].q === undefined);
  if (unknownQ.length) {
    if (hub) {
      const flags = await rpc.readMany<boolean>(hub, quantumHubAbi as any, "isQuantumAccount", unknownQ.map((a) => [a]));
      // A failed sub-call leaves the flag unknown, so it is retried next cycle.
      unknownQ.forEach((a, i) => {
        if (flags[i] !== undefined) cache[a].q = flags[i];
      });
    }
  }
  for (const a of addrs) cache[a].seen = now;
}

/** Drops cache entries not seen in a holder list for `maxAgeSec`. */
export function pruneCache(cache: AddrCache, now: number, maxAgeSec = 14 * 86400) {
  for (const [a, e] of Object.entries(cache)) if (now - e.seen > maxAgeSec) delete cache[a];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export const READY_ORDER =
  "Q-Secured fee route first, then the largest share held in Quantum Accounts, then the smallest share behind exposed keys.";

export async function buildExposure(o: {
  rpc: Rpc;
  montra: Montra;
  hub?: Address;
  tokens: MontraToken[];
  holdersPerToken: number;
  sort: string;
  cache: AddrCache;
  qSecured: Set<string>;
  log: (s: string) => void;
}): Promise<ExposureFile> {
  const now = Math.floor(Date.now() / 1000);
  const lists: { t: MontraToken; holders: { address: string; pct: number }[]; inPoolPct: number; count: number }[] = [];
  for (const t of o.tokens) {
    try {
      const h = await o.montra.holders(t.address, o.holdersPerToken);
      lists.push({ t, holders: h.holders.map((x) => ({ address: x.address.toLowerCase(), pct: Number(x.pct) || 0 })), inPoolPct: h.inPoolPct, count: h.count });
    } catch (e) {
      o.log(`holders ${t.symbol}: ${String(e)} (token skipped this cycle)`);
    }
  }
  const addrs = [...new Set(lists.flatMap((l) => l.holders.map((h) => h.address)))];
  await classifyAll(o.rpc, o.hub, addrs, o.cache, now, o.log);

  const rows: TokenExposureRow[] = lists.map(({ t, holders, inPoolPct, count }) => {
    let exposed = 0,
      hidden = 0,
      contract = 0,
      quantum = 0,
      scanned = 0;
    for (const h of holders) {
      const e = o.cache[h.address];
      scanned += h.pct;
      if (e.s === "exposed" || e.s === "delegated") exposed += h.pct;
      else if (e.s === "hidden") hidden += h.pct;
      else if (e.q) quantum += h.pct;
      else contract += h.pct;
    }
    const pool = Math.min(inPoolPct, 100);
    const wallets = exposed + hidden + quantum;
    return {
      address: t.address.toLowerCase(),
      symbol: t.symbol,
      name: t.name,
      quote: t.quote?.symbol ?? "",
      marketCapUsd: t.marketCapUsd ?? 0,
      volume24hUsd: t.volume24hUsd ?? 0,
      holders: count || t.holders || 0,
      holdersScanned: holders.length,
      exposedPct: r2(exposed),
      hiddenPct: r2(hidden),
      contractPct: r2(contract),
      quantumPct: r2(quantum),
      poolPct: r2(pool),
      unscannedPct: r2(Math.max(0, 100 - scanned - pool)),
      walletExposedPct: r2(wallets ? (exposed / wallets) * 100 : 0),
      lowCoverage: scanned + pool < 50,
      exposedRank: 0,
      readyRank: 0,
    };
  });

  [...rows].sort((a, b) => b.exposedPct - a.exposedPct).forEach((r, i) => (r.exposedRank = i + 1));
  [...rows]
    .sort(
      (a, b) =>
        Number(o.qSecured.has(b.address)) - Number(o.qSecured.has(a.address)) || b.quantumPct - a.quantumPct || a.exposedPct - b.exposedPct,
    )
    .forEach((r, i) => (r.readyRank = i + 1));

  const cap = rows.reduce((s, r) => s + r.marketCapUsd, 0);
  const w = (k: keyof Pick<TokenExposureRow, "exposedPct" | "hiddenPct" | "contractPct" | "quantumPct" | "poolPct" | "unscannedPct">) =>
    cap ? r2(rows.reduce((s, r) => s + r.marketCapUsd * r[k], 0) / cap) : 0;
  const count = (f: (e: CacheEntry) => boolean) => addrs.filter((a) => f(o.cache[a])).length;
  const totals: ExposureTotals = {
    tokens: rows.length,
    marketCapUsd: Math.round(cap),
    exposedUsd: Math.round(rows.reduce((s, r) => s + (r.marketCapUsd * r.exposedPct) / 100, 0)),
    quantumUsd: Math.round(rows.reduce((s, r) => s + (r.marketCapUsd * r.quantumPct) / 100, 0)),
    exposedPct: w("exposedPct"),
    hiddenPct: w("hiddenPct"),
    contractPct: w("contractPct"),
    quantumPct: w("quantumPct"),
    poolPct: w("poolPct"),
    unscannedPct: w("unscannedPct"),
    meanExposedPct: r2(rows.length ? rows.reduce((s, r) => s + r.exposedPct, 0) / rows.length : 0),
    medianExposedPct: r2(median(rows.map((r) => r.exposedPct))),
    addresses: addrs.length,
    addressesExposed: count((e) => e.s === "exposed" || e.s === "delegated"),
    addressesHidden: count((e) => e.s === "hidden"),
    addressesContract: count((e) => e.s === "contract" && !e.q),
    addressesQuantum: count((e) => e.s === "contract" && !!e.q),
  };

  return {
    version: DATA_VERSION,
    generatedAt: new Date().toISOString(),
    source: "Montra API holder lists (api.montramarkets.xyz) + Elysium account state (nonce, code, hub.isQuantumAccount)",
    params: { tokens: rows.length, holdersPerToken: o.holdersPerToken, sort: o.sort },
    totals,
    readyOrder: READY_ORDER,
    tokens: rows.sort((a, b) => a.exposedRank - b.exposedRank),
  };
}
