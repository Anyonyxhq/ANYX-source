/** RPC clients (throttled for the public Elysium RPC, about 25 calls/s) and deployment files. */
import { readFileSync, existsSync } from "node:fs";
import { createPublicClient, http, getAddress, type Address, type Hex, type PublicClient } from "viem";
import { elysium } from "../../sdk/src/addresses.js";
import type { Config } from "./config.js";

export interface DeploymentFile {
  canary: Address;
  canaryAddress?: Address;
  hub: Address;
  factory: Address;
  feeCollector: Address;
  paymaster: Address;
  mailbox: Address;
  chainId?: number;
}

export interface TokenDeploymentFile {
  token: Address;
  poolId: Hex;
  staking: Address;
}

export function loadDeployment(path: string): DeploymentFile {
  if (!existsSync(path)) throw new Error(`deployment file not found: ${path}`);
  const d = JSON.parse(readFileSync(path, "utf8"));
  for (const k of ["hub", "factory", "feeCollector", "paymaster", "canary"]) {
    if (!d[k]) throw new Error(`deployment file ${path} lacks "${k}"`);
    d[k] = getAddress(d[k]);
  }
  return d;
}

export function loadTokenDeployment(path?: string): TokenDeploymentFile | undefined {
  if (!path || !existsSync(path)) return undefined;
  const d = JSON.parse(readFileSync(path, "utf8"));
  return { token: getAddress(d.token), poolId: d.poolId, staking: getAddress(d.staking) };
}

/** A fetch that keeps at most `perSec` requests per second (a JSON-RPC batch counts as one request). */
function throttledFetch(perSec: number): typeof fetch {
  const stamps: number[] = [];
  let chain: Promise<void> = Promise.resolve();
  const wait = () =>
    (chain = chain.then(async () => {
      for (;;) {
        const now = Date.now();
        while (stamps.length && now - stamps[0] >= 1000) stamps.shift();
        if (stamps.length < perSec) {
          stamps.push(now);
          return;
        }
        await new Promise((r) => setTimeout(r, 1000 - (now - stamps[0]) + 5));
      }
    }));
  return (async (input: any, init?: any) => {
    await wait();
    return fetch(input, init);
  }) as typeof fetch;
}

export function makeChain(cfg: Config) {
  return { ...elysium, id: cfg.chainId, rpcUrls: { default: { http: [cfg.rpcUrl] } } } as typeof elysium;
}

export function makeClient(cfg: Config): PublicClient {
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)/.test(cfg.rpcUrl);
  return createPublicClient({
    chain: makeChain(cfg),
    transport: http(cfg.rpcUrl, { retryCount: 3, retryDelay: 400, fetchFn: local ? undefined : throttledFetch(18) }),
  }) as PublicClient;
}

/** Refuses to run against an RPC whose chain id is not the configured one. */
export async function assertChain(client: PublicClient, cfg: Config) {
  const id = await client.getChainId();
  if (id !== cfg.chainId) throw new Error(`RPC ${cfg.rpcUrl} is chain ${id}, expected ${cfg.chainId}`);
}
