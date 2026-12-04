# Web app

The front end for the Quantum Account system on Elysium (chain 99901). It's a single-page app built with Vite, React 19 and TypeScript. It compiles the SDK in `../sdk/src` from source, so there's no SDK build step.

| Page | Route | Needs a deployment? |
| --- | --- | --- |
| Overview | `#/` | No. Live stats appear once contracts are configured. |
| Scanner | `#/scanner` | No. Uses public RPCs and the Montra API. |
| Exposure Index | `#/index` | No. Reads the indexer's `/data/*.json` (see `../indexer`); shows "not published yet" without them. |
| Q-Day Clock | `#/qday` | No. Live canary status plus a sourced timeline (`src/lib/milestones.ts`). |
| Canary | `#/canary` | No for the derivation proof and bounty. The floor, status and fund/poke/trigger need `VITE_CANARY`. |
| Account | `#/account` | Phrase, passphrase and key generation work without it. The address and all operations need `VITE_FACTORY` and `VITE_HUB`. |
| Flywheel | `#/flywheel` | `VITE_FEE_COLLECTOR` (claim also needs `VITE_POOL_ID`). |
| OTC | `#/otc` | `VITE_SEALED_OTC` and an unlocked account. Shows "coming soon" while the variable is empty. |
| Inherit (heir side) | `#/inherit` | `VITE_INHERITANCE` to claim. Creating heir words works without it. The owner side is the Inheritance tab of the Account page. |

Brand strings (name, ticker, badge, launchpad) are all in `src/brand.ts`. To rename the project, edit that one file.

## Run

```bash
cd web
npm install
npm run dev        # http://localhost:5173
npm run build      # tsc --noEmit + vite build → dist/
npm run preview    # serve dist/ on http://localhost:4173
```

You need Node 20 or newer. The SDK's runtime dependencies (`viem`, `@noble/hashes`, `@noble/post-quantum`, `@scure/bip39`) are installed in this package as well. `vite.config.ts` resolves the SDK's imports of them from `web/node_modules`, so the bundle contains only one copy of each.

## Environment

Copy `.env.example` to `.env.local`. Every variable is optional.

`web/.env.production` already holds the mainnet phase-1 addresses from `contracts/deployments/99901.json`. Vite loads it for `npm run build` and `npm run preview`, so a plain build targets mainnet. `npm run dev` doesn't load it; use `npm run dev -- --mode production` to develop against mainnet. A `.env.local` overrides both.

| Variable | Meaning |
| --- | --- |
| `VITE_RPC_URL` | Elysium RPC. Default: `https://rpc.elysium.kinetiq.xyz` |
| `VITE_EXPLORER_URL` | Block explorer. Default: `https://elysium.kinetiq.xyz` |
| `VITE_RELAYER_URL` | Optional relayer (`POST {url}/v1/userop`). Without it, users pay gas with a browser wallet. |
| `VITE_DATA_URL` | Where the indexer JSON is served. Default `/data` (same origin). `npm run dev` and `npm run preview` serve `../indexer/out` there. |
| `VITE_INHERITANCE`, `VITE_SEALED_OTC` | Extras (QuantumInheritance, SealedOTC). Not on mainnet yet: empty means "coming soon". Fork addresses: `contracts/deployments/fork-a-extras.json`. |
| `VITE_LOGS_FROM_BLOCK` | First block to scan for `Sealed` and `SessionAdded` events. Set this to the deployment block. |
| `VITE_HUB`, `VITE_FACTORY`, `VITE_CANARY`, `VITE_FEE_COLLECTOR`, `VITE_PAYMASTER`, `VITE_MAILBOX` | Phase-1 system contracts |
| `VITE_TOKEN`, `VITE_STAKING`, `VITE_POOL_ID` | Utility token, staking contract and Montra pool id. Leave them empty until the token launches. |

The public Elysium RPC is rate-limited (about 25 calls per second). It answers with error -32017 or HTTP 429. Because of this, `src/lib/clients.ts` does three things:

- groups contract reads into Multicall3 calls (`0xcA11…CA11`)
- treats -32017 as retryable and retries with backoff
- schedules each poll only after the previous one has settled

If you run your own RPC node, set `VITE_RPC_URL` to it.

If an address is missing or invalid, the app treats that contract as not deployed and shows a "not deployed yet" state instead of failing. If `VITE_TOKEN` or `VITE_STAKING` is empty, the app first tries `hub.utilityToken()` and `hub.staking()`.

### Before the token launches

Phase 1 ships the system without the token. In that case, set the six system addresses and leave `VITE_TOKEN`, `VITE_STAKING` and `VITE_POOL_ID` empty.

These work fully:

- account creation, sending HYPE, key rotation, guardians, sealed messages
- the canary page and the scanner

These show "launching soon":

- buy and sell, staking, tiers
- agent sessions (they need tier 2)
- Montra fee claims and buybacks

## Point it at a local anvil fork

The fork deployment is in `contracts/deployments/local-fork.json` and `local-fork-token.json`. Note that `99901.json` is the mainnet deployment. Start anvil on port 8547 with the contracts deployed (see `contracts/README.md`). Then create `web/.env.local` with the addresses from those two files:

```bash
VITE_RPC_URL=http://127.0.0.1:8547
VITE_LOGS_FROM_BLOCK=<the fork block number>
VITE_HUB=<local-fork.json hub>
VITE_FACTORY=<local-fork.json factory>
VITE_CANARY=<local-fork.json canary>
VITE_FEE_COLLECTOR=<local-fork.json feeCollector>
VITE_PAYMASTER=<local-fork.json paymaster>
VITE_MAILBOX=<local-fork.json mailbox>
VITE_TOKEN=<local-fork-token.json token>
VITE_STAKING=<local-fork-token.json staking>
VITE_POOL_ID=<local-fork-token.json poolId>
```

`npm run dev` then shows a "Connected to a local node" bar. To pay gas, add a browser-wallet network for `http://127.0.0.1:8547` (chain id 99901) and import an anvil dev key. Then fund your Quantum Account with `cast rpc anvil_setBalance <account> 0x8AC7230489E80000`. Montra's API doesn't know fork tokens, so the trade form has no price quote: set a minimum yourself or tick "no minimum".

## How the pages use the SDK

**Account** (`src/pages/account`, `src/state.tsx`):

- **Create or import.** `newMnemonic` and `isValidMnemonic` handle the phrase. Creating an account asks you to confirm 3 random words.
- **Vault.** `src/lib/vault.ts` stores the phrase encrypted with AES-256-GCM. The key comes from PBKDF2-SHA256 with 600,000 iterations and a random salt, all through WebCrypto.
- **Unlock.**
  1. `masterFromMnemonic` turns the phrase into the master key.
  2. `src/lib/treeWorker.ts` runs `generateTree` in a Web Worker and shows a progress bar. The leaves (public values) go into the localStorage `KeyStore` (`src/lib/keystore.ts`) under the same cache key the SDK uses.
  3. `QuantumWallet.create` then loads instantly from that cache.
- **Operations.** Every operation runs `buildOp`, then `sign`, then `submitToRelayer` (if `VITE_RELAYER_URL` is set) or `submitDirect`. `submitDirect` uses viem's `custom(window.ethereum)` wallet client on chain 99901.
- **Result.** The outcome is read from the `UserOperationEvent` in the receipt. The UI names the one-time key each operation burned.
- **Signing safety.** Operations are serialized: only one runs at a time in a tab. `sign()` also holds a Web Lock, so two tabs can't race the key counter.
- **Actions:**
  - **Send:** `encodeExecute`.
  - **Buy:** `swapExactIn` on the Montra router with `poolKeyFor(token)`. The minimum output comes from the Montra API price and your slippage setting.
  - **Sell:** `encodeBatch`: approve, then swap.
  - **Stake:** approve and stake as one batch. Request unstake, withdraw and claim are separate operations.
  - **Rotate:** `rotationCallData`. The next tree is generated in the worker first.
  - **Guardians:** `setGuardians` and `cancelRecovery` through a call to the account itself. The tab can also approve, propose or execute a recovery for another account.
  - **Agent sessions:** `sessionMaster` and `generateTree` (in the worker), then `addSession`. The form takes the targets, a per-call cap, a total budget and an expiry. Existing sessions are listed with spent/total and a revoke button.
  - **Sealed messages:** `kemKeysFromMaster` and `publishKey` set up your key. `seal` and `mailbox.send` send a message; the fee comes from `hub.mailFeeFor`. The inbox decrypts `Sealed` events addressed to you with `open`. The associated data is `QuantumMailbox/v1|from|to`.

**Scanner:** `checkExposure` and `verdict` check an address. The exposure index uses the Montra token list and `tokenExposure`, tagging Quantum Accounts through `hub.isQuantumAccount`.

**Canary:** the derivation proof uses `deriveCanary`, `CANARY_ADDRESS` and `CANARY_TAG`. It's recomputed step by step in the browser and checked against the SDK, the published address and the contract's `canary()`, `pubX()` and `pubY()`. `checkExposure(CANARY_ADDRESS)` shows the address's balance and sent-transaction count on 5 chains.

**Flywheel:** shows FeeCollector stats, the split (including `pendingSplit`) and staking totals. Buttons call `claimMontraFees`, `distribute`, `buyback` and `canary.poke` from a browser wallet. The buyback amount comes from `planBuyback`.

**Q-Day theme:** if `canary.isQDay()` is true, the app switches to a dark alarm theme and shows a banner. The Canary page has a preview toggle that only affects the current tab.

## Security notes

- The phrase is only ever stored encrypted. The master key exists only in memory while the account is unlocked. It's zeroed when you lock, and the account locks itself after 15 minutes without input. Only one tab of a browser can have it unlocked at a time, so two tabs can never pick the same one-time key.
- The one-time-key counter lives in localStorage. Clearing site data while an operation is in flight is safe: the SDK also reads the on-chain bitmap. But don't use the same phrase on two devices at the same time. Give each bot its own agent session.
- The contracts are unaudited.
