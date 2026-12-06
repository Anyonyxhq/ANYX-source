import { type Address, type Hex, defineChain, isAddress, getAddress } from "viem";
import { elysium } from "@sdk/addresses.js";

/**
 * Runtime configuration from Vite env vars (see .env.example). Nothing is deployed to mainnet yet, so every
 * contract address is optional and every page must render without it.
 */
const env = import.meta.env;

const addr = (v: string | undefined): Address | undefined => {
  const s = v?.trim();
  return s && isAddress(s) ? getAddress(s) : undefined;
};
const bytes32 = (v: string | undefined): Hex | undefined => {
  const s = v?.trim();
  return s && /^0x[0-9a-fA-F]{64}$/.test(s) ? (s as Hex) : undefined;
};

export const RPC_URL: string = env.VITE_RPC_URL?.trim() || elysium.rpcUrls.default.http[0];
export const EXPLORER_URL: string = (env.VITE_EXPLORER_URL?.trim() || elysium.blockExplorers.default.url).replace(/\/$/, "");
export const RELAYER_URL: string | undefined = env.VITE_RELAYER_URL?.trim() || undefined;
/** Where the indexer publishes its JSON (Exposure Index, Q-Secured badges, canary donors). Same origin by default. */
export const DATA_URL: string = (env.VITE_DATA_URL?.trim() || "/data").replace(/\/$/, "");
/** First block to scan for logs (sealed messages, sessions). Set it to the deployment block on mainnet. */
export const LOGS_FROM_BLOCK: bigint = BigInt(env.VITE_LOGS_FROM_BLOCK?.trim() || "0");

/** The Elysium chain, pointed at the configured RPC (mainnet by default, or a local fork). */
export const chain = defineChain({
  ...elysium,
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Elysium Explorer", url: EXPLORER_URL } },
  // Multicall3 at its canonical address (verified on Elysium mainnet, so also present on a fork of it).
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});

export interface AppDeployment {
  hub?: Address;
  factory?: Address;
  canary?: Address;
  feeCollector?: Address;
  paymaster?: Address;
  mailbox?: Address;
  staking?: Address;
  token?: Address;
  poolId?: Hex;
  /** Extras (inheritance, sealed OTC): optional; a page shows "not deployed" while its address is empty. */
  inheritance?: Address;
  sealedOtc?: Address;
  /** Quantum Lifeboat: optional; its page shows "not deployed" while the address is empty. */
  lifeboat?: Address;
}

export const DEPLOYMENT: AppDeployment = {
  hub: addr(env.VITE_HUB),
  factory: addr(env.VITE_FACTORY),
  canary: addr(env.VITE_CANARY),
  feeCollector: addr(env.VITE_FEE_COLLECTOR),
  paymaster: addr(env.VITE_PAYMASTER),
  mailbox: addr(env.VITE_MAILBOX),
  staking: addr(env.VITE_STAKING),
  token: addr(env.VITE_TOKEN),
  poolId: bytes32(env.VITE_POOL_ID),
  inheritance: addr(env.VITE_INHERITANCE),
  sealedOtc: addr(env.VITE_SEALED_OTC),
  lifeboat: addr(env.VITE_LIFEBOAT),
};

/** True when the core account contracts are configured (the factory is what an account needs to exist). */
export const ACCOUNTS_LIVE = !!(DEPLOYMENT.factory && DEPLOYMENT.hub);
export const IS_LOCAL_RPC = /127\.0\.0\.1|localhost/.test(RPC_URL);

export const explorerAddress = (a: string) => `${EXPLORER_URL}/address/${a}`;
export const explorerTx = (h: string) => `${EXPLORER_URL}/tx/${h}`;
