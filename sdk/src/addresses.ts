import { defineChain, type Address, type Hex } from "viem";

export const elysium = defineChain({
  id: 99901,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium Explorer", url: "https://elysium.kinetiq.xyz" } },
});

/** Third-party contracts on Elysium (verified on-chain 2026-12-03). */
export const EXTERNAL = {
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  poolManager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1",
  montra: {
    registry: "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7",
    factory: "0x38D3ef3A06D18fA3286Fb5dEAfe611be725fcD15",
    router: "0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157",
    hook: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC",
    lens: "0xb4c202910C40C3A83F6C55683460790AaEc487d4",
    api: "https://api.montramarkets.xyz",
    /** Launch menu row: HYPE pair, 2% fee (floor 1.1%), anti-snipe 99% → 2% over 5 minutes. */
    configHype2pctSnipe5m: 26,
  },
} as const satisfies Record<string, unknown>;

/** Our contracts. Filled from contracts/deployments/elysium.json after deployment. */
export interface Deployment {
  canary: Address;
  hub: Address;
  factory: Address;
  feeCollector: Address;
  paymaster: Address;
  mailbox: Address;
  staking?: Address;
  token?: Address;
  poolId?: Hex;
}

export const poolKeyFor = (token: Address) =>
  ({
    currency0: "0x0000000000000000000000000000000000000000",
    currency1: token,
    fee: 0x800000,
    tickSpacing: 200,
    hooks: EXTERNAL.montra.hook,
  }) as const;
