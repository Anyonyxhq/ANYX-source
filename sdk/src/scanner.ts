/**
 * Quantum Exposure Scanner. A wallet's public key is on-chain as soon as it has SENT a transaction (nonce > 0).
 * A large enough quantum computer can derive the private key from that public key (Shor). Addresses that have only
 * received are still hidden behind keccak256, until their first send.
 */
import { EXTERNAL } from "./addresses.js";

export interface ScanChain {
  key: string;
  name: string;
  rpc: string;
}

export const SCAN_CHAINS: ScanChain[] = [
  { key: "elysium", name: "Elysium", rpc: "https://rpc.elysium.kinetiq.xyz" },
  { key: "hyperevm", name: "HyperEVM", rpc: "https://rpc.hyperliquid.xyz/evm" },
  { key: "ethereum", name: "Ethereum", rpc: "https://ethereum-rpc.publicnode.com" },
  { key: "arbitrum", name: "Arbitrum", rpc: "https://arb1.arbitrum.io/rpc" },
  { key: "base", name: "Base", rpc: "https://mainnet.base.org" },
];

export type ExposureStatus = "exposed" | "hidden" | "contract" | "delegated";

export interface ChainExposure {
  chain: string;
  name: string;
  nonce: number;
  balance: bigint;
  status: ExposureStatus;
  error?: string;
}

async function rpcBatch(rpc: string, calls: { method: string; params: unknown[] }[]): Promise<any[]> {
  const body = calls.map((c, i) => ({ jsonrpc: "2.0", id: i, method: c.method, params: c.params }));
  const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  const arr = Array.isArray(j) ? j : [j];
  return arr.sort((a, b) => a.id - b.id).map((x) => {
    if (x.error) throw new Error(x.error.message);
    return x.result;
  });
}

function classify(nonce: number, code: string): ExposureStatus {
  if (code && code !== "0x") {
    // EIP-7702 delegated EOA: code 0xef0100 ‖ address. Still a plain EC key underneath.
    if (code.toLowerCase().startsWith("0xef0100")) return "delegated";
    return "contract";
  }
  return nonce > 0 ? "exposed" : "hidden";
}

/** Checks one address on every chain in `chains`. */
export async function checkExposure(address: string, chains = SCAN_CHAINS): Promise<ChainExposure[]> {
  return Promise.all(
    chains.map(async (c) => {
      try {
        const [n, code, bal] = await rpcBatch(c.rpc, [
          { method: "eth_getTransactionCount", params: [address, "latest"] },
          { method: "eth_getCode", params: [address, "latest"] },
          { method: "eth_getBalance", params: [address, "latest"] },
        ]);
        const nonce = parseInt(n, 16);
        return { chain: c.key, name: c.name, nonce, balance: BigInt(bal), status: classify(nonce, code) };
      } catch (e) {
        return { chain: c.key, name: c.name, nonce: 0, balance: 0n, status: "hidden" as const, error: String(e) };
      }
    }),
  );
}

/** Overall verdict: one exposed chain is enough to expose the key everywhere (same key on every EVM chain). */
export function verdict(results: ChainExposure[]): ExposureStatus {
  if (results.some((r) => r.status === "exposed" || r.status === "delegated")) return "exposed";
  if (results.some((r) => r.status === "contract")) return "contract";
  return "hidden";
}

export interface TokenExposure {
  token: string;
  holdersScanned: number;
  supplyScannedPct: number;
  exposedPct: number; // % of supply held by EOAs whose public key is on-chain
  hiddenPct: number; // % held by EOAs that never sent
  contractPct: number; // % held by contracts (pools, vaults, Quantum Accounts…)
  quantumPct: number; // % held by Quantum Accounts (subset of contractPct)
  rows: { address: string; pct: number; status: ExposureStatus; quantum: boolean }[];
}

/**
 * Quantum Exposure Index of a Montra token: how much of its supply sits behind exposed public keys.
 * Uses Montra's public holder list and Elysium state. Pass `isQuantumAccount` to tag Quantum Accounts.
 */
export async function tokenExposure(
  token: string,
  o: { limit?: number; isQuantumAccount?: (a: string) => Promise<boolean> } = {},
): Promise<TokenExposure> {
  const limit = o.limit ?? 100;
  const r = await fetch(`${EXTERNAL.montra.api}/api/tokens/${token}/holders?limit=${limit}`);
  if (!r.ok) throw new Error(`Montra API ${r.status}`);
  const j = (await r.json()) as { holders: { address: string; pct: number }[] };
  const holders = j.holders;
  const rpc = SCAN_CHAINS[0].rpc;
  const calls = holders.flatMap((h) => [
    { method: "eth_getTransactionCount", params: [h.address, "latest"] },
    { method: "eth_getCode", params: [h.address, "latest"] },
  ]);
  const res: any[] = [];
  // The public Elysium RPC rate-limits at roughly 25 calls per second (batched or not): small chunks, paced, retried.
  const CHUNK = 20;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < calls.length; i += CHUNK) {
    if (i) await sleep(1100);
    for (let attempt = 0; ; attempt++) {
      try {
        res.push(...(await rpcBatch(rpc, calls.slice(i, i + CHUNK))));
        break;
      } catch (e) {
        if (attempt >= 3 || !/rate limit/i.test(String(e))) throw e;
        await sleep(1500 * (attempt + 1));
      }
    }
  }
  const out: TokenExposure = {
    token,
    holdersScanned: holders.length,
    supplyScannedPct: 0,
    exposedPct: 0,
    hiddenPct: 0,
    contractPct: 0,
    quantumPct: 0,
    rows: [],
  };
  for (let i = 0; i < holders.length; i++) {
    const h = holders[i];
    const status = classify(parseInt(res[2 * i], 16), res[2 * i + 1]);
    const quantum = status === "contract" && o.isQuantumAccount ? await o.isQuantumAccount(h.address) : false;
    out.supplyScannedPct += h.pct;
    if (status === "exposed" || status === "delegated") out.exposedPct += h.pct;
    else if (status === "hidden") out.hiddenPct += h.pct;
    else out.contractPct += h.pct;
    if (quantum) out.quantumPct += h.pct;
    out.rows.push({ address: h.address, pct: h.pct, status, quantum });
  }
  return out;
}
