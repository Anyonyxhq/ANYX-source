/**
 * The JSON files the indexer publishes under /data/. Type-only module: the web app imports it too, so keep it free of
 * runtime code and imports. Every percentage is 0–100. Token amounts and HYPE values are decimal strings in wei.
 * No file lists individual holder addresses: exposure data is aggregate only.
 */

export const DATA_VERSION = 1;

/** How one token's circulating supply splits up. The six parts add up to 100 (rounding aside). */
export interface Composition {
  /** EOAs whose public key is on-chain (sent a transaction, or an EIP-7702 delegated EOA). */
  exposedPct: number;
  /** EOAs that never sent: the key is still behind keccak256 until their first transaction. */
  hiddenPct: number;
  /** Contracts that are not Quantum Accounts (vaults, splitters, multisigs, other routers). */
  contractPct: number;
  /** Quantum Accounts (hub.isQuantumAccount). */
  quantumPct: number;
  /** In the Uniswap v4 pool (Montra's inPoolPct). */
  poolPct: number;
  /** Below the scanned top holders. */
  unscannedPct: number;
}

export interface TokenExposureRow extends Composition {
  address: string;
  symbol: string;
  name: string;
  quote: string;
  marketCapUsd: number;
  volume24hUsd: number;
  /** All holders Montra counts. */
  holders: number;
  /** Top holders classified this cycle. */
  holdersScanned: number;
  /** Exposed share of the supply held by wallets with a key (exposed + hidden + quantum). */
  walletExposedPct: number;
  /** Scanned holders plus the pool cover less than half the supply. */
  lowCoverage: boolean;
  /** 1 = the largest share behind exposed keys. */
  exposedRank: number;
  /** 1 = the most quantum-ready (see ExposureFile.readyOrder). */
  readyRank: number;
}

export interface ExposureTotals extends Composition {
  tokens: number;
  /** Sum of the indexed tokens' market caps (USD). Weights for every percentage above. */
  marketCapUsd: number;
  /** USD value behind exposed keys: Σ marketCap × exposedPct. */
  exposedUsd: number;
  quantumUsd: number;
  /** Plain mean of the tokens' exposedPct (each token counts once). */
  meanExposedPct: number;
  medianExposedPct: number;
  /** Distinct holder addresses classified (a wallet holding several tokens counts once). */
  addresses: number;
  addressesExposed: number;
  addressesHidden: number;
  addressesContract: number;
  addressesQuantum: number;
}

export interface ExposureFile {
  version: number;
  generatedAt: string;
  source: string;
  params: { tokens: number; holdersPerToken: number; sort: string };
  /** Market-cap-weighted across the indexed tokens. */
  totals: ExposureTotals;
  readyOrder: string;
  tokens: TokenExposureRow[];
}

export interface HistoryPoint {
  /** Unix seconds. */
  t: number;
  tokens: number;
  marketCapUsd: number;
  exposedUsd: number;
  exposedPct: number;
  hiddenPct: number;
  contractPct: number;
  quantumPct: number;
  poolPct: number;
  unscannedPct: number;
  addresses: number;
  addressesExposed: number;
  qSecured?: number;
}

export interface HistoryFile {
  version: number;
  generatedAt: string;
  max: number;
  points: HistoryPoint[];
}

/**
 * Where a pool's creator fees go, read on-chain from LaunchHook.poolConfig(poolId).recipient:
 * - feeCollector: our keyless FeeCollector
 * - quantumAccount: a Quantum Account (hub.isQuantumAccount)
 * - splitter: a Montra FeeSplitter; see slots
 * - holders: the token itself (fees streamed to its holders)
 * - wallet: anything else: an EOA, or a contract that is not one of the above (its keys are not checked)
 */
export type FeeRoute = "feeCollector" | "quantumAccount" | "splitter" | "holders" | "wallet";
export type SlotKind = "feeCollector" | "quantumAccount" | "holders" | "wallet";

export interface BadgeRow {
  address: string;
  symbol: string;
  name: string;
  marketCapUsd: number;
  volume24hUsd: number;
  route: FeeRoute;
  /** For a splitter: each slot's kind and share (no addresses). */
  slots?: { kind: SlotKind; sharePct: number }[];
  /** Share of the creator-fee stream that goes to post-quantum recipients (FeeCollector or Quantum Accounts). */
  pqSharePct: number;
  /** Every creator-fee recipient is post-quantum. */
  qSecured: boolean;
  /** The recipient, shown only when it is post-quantum (FeeCollector or a Quantum Account). */
  pqRecipient?: string;
}

export interface BadgeFile {
  version: number;
  generatedAt: string;
  method: string;
  hook: string;
  feeCollector: string;
  /** Tokens checked: the top `checked` Montra tokens by 24h volume (plus our own once launched). */
  checked: number;
  counts: { qSecured: number; partial: number; byRoute: Record<FeeRoute, number> };
  /** Pools where the Montra API's recipient differed from the hook (the hook wins). */
  apiMismatches: number;
  tokens: BadgeRow[];
}

export interface Donor {
  address: string;
  totalWei: string;
  /** Through QuantumCanary.fund() (Funded events). */
  viaContractWei: string;
  /** Plain transfers to the canary address (explorer API). */
  directWei: string;
  count: number;
  /** Unix seconds of the latest gift, when known. */
  lastAt?: number;
}

export interface CanaryFile {
  version: number;
  generatedAt: string;
  contract: string;
  address: string;
  bountyWei: string;
  floorWei: string;
  triggered: boolean;
  isQDay: boolean;
  fromBlock: number;
  toBlock: number;
  /** "explorer" when direct transfers were read, "unavailable" when the explorer API failed (contract gifts only). */
  directSource: "explorer" | "unavailable";
  totals: { donors: number; fundedWei: string; directWei: string; gifts: number };
  donors: Donor[];
}

export interface StatusFile {
  version: number;
  generatedAt: string;
  durationMs: number;
  intervalMin: number;
  nextRunAt: string;
  rpcCalls: number;
  rateLimitHits: number;
  montraRequests: number;
  sections: Record<"exposure" | "badges" | "canary", { ok: boolean; ms: number; error?: string }>;
}
