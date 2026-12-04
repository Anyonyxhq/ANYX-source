# Threat Model & Honest Scope

The contracts are **unaudited**. Do not put meaningful value in them until an external review is published.

## What "quantum-safe" covers here

| Asset / power | Protected by | After a large quantum computer breaks secp256k1 |
|---|---|---|
| Funds inside a **Quantum Account** | QWOTS hash-based signatures only (keccak256, ~128-bit post-quantum security). No ECDSA owner, no fallback, no EIP-7702. | Safe |
| Creator fees in **FeeCollector** | Nobody: it has no withdraw function, only fixed distribution rules | Safe |
| **Hub / FeeCollector / Paymaster admin** | The owner. Transfer ownership to a Quantum Account after setup. | Safe if the owner is a Quantum Account. An EC owner is **frozen automatically** on Q-Day. |
| **Guardian recovery** | Guardian approvals + 3-day delay, cancellable by the owner's PQ signature | After Q-Day only Quantum-Account guardians count |
| Relayer / keeper keys | EC keys that **only pay gas** | Attacker gets the relayer's gas money; users switch relayer or self-bundle |

## What it does NOT cover

- **Elysium itself**: its sequencer, bridge and the HYPE bridge from HyperEVM are run by Kinetiq with classical keys. A compromised chain operator could rewrite state, including faking a canary drain.
- **Montra and Uniswap v4 contracts**: Montra's hook owner can lower Montra's protocol fee. The token itself has no owner.
- **Ordinary wallets** (MetaMask, Rabby…): anything outside a Quantum Account is only as safe as its EC key. The Scanner shows whether that key is already exposed.
- **Your device**: the 24-word phrase is encrypted in browser storage (AES-GCM, PBKDF2 600k). Malware or a malicious extension on the device can still steal it.

## One-time keys (the main operational risk)

Each QWOTS leaf (one-time key) may sign **one** message. Signing two different messages with the same leaf leaks enough to forge. Mitigations:
- On-chain: each account keeps a bitmap of burned leaves; a reused leaf is rejected.
- SDK: a leaf is reserved and persisted **before** signing, and the next leaf is `max(local, on-chain) + 1`. An op that never lands still burns its leaf. Re-sending the *same* signed op is safe.
- Use one device per account at a time. For bots, add a **session key**: a separate tree with its own counter.
- 1,024 keys per tree. The account rotates to the next tree (`rotateKey`) and the address never changes.

## Quantum Canary assumptions

- The canary key is a NUMS point: x = SHA-256("QUANTUM-CANARY/secp256k1/v1" ‖ counter), derived **on-chain**. Knowing its private key means solving secp256k1's discrete log.
- Its native balance can only fall through a transaction signed by that key (or an EIP-7702 authorization, also signed by it). So a balance below the recorded floor is proof that the key was broken. That could be a quantum computer or a classical break; both should trigger.
- Not covered: the chain operator forging state (see above). The token balance at the canary is shown but **not** used as a trigger.

## Session keys (agents/bots)

A session is a bounded, expiring allowance, **not a sandbox**. It may only call whitelisted targets (never the account itself), and native value is capped per call and over its lifetime. A whitelisted router can still send swap output to any recipient, so whitelist only contracts you trust the agent with, and keep budgets small. A revoked session root can never be re-added.

## Admin powers and limits

| Contract | Power | Limit |
|---|---|---|
| QuantumHub | op/mail fees, tier thresholds | Hard caps (0.001 HYPE); 48h timelock; set-once wiring (factory, token, staking, collector) |
| FeeCollector | revenue split, buyback limits, lower Montra fee | Split capped and timelocked 48h; buyback ≤ 10 HYPE/call and ≤ 2% impact; Montra fee can only go down |
| QuantumPaymaster | daily budget, withdraw | Budget ≤ 1 HYPE/day; withdrawals only to FeeCollector |
| QuantumAccount | – | Non-upgradeable clones; no admin at all |

## Extras: QuantumInheritance and SealedOTC

Both are standalone singletons with no owner, no upgrade path and no fee. Existing accounts opt in with their own PQ-signed operations. The phase-1 contracts do not change.

**QuantumInheritance (dead-man switch).** The account adds the module as one of its guardians and calls `configure(heirRoot, heirPubSeed, period)` (30 days to 10 years). If the account's EntryPoint nonce (key 0) has not moved for `period`, anyone may call `trigger`. The module then calls `proposeRecovery` with the heir's key tree, and the account's normal 3-day delay lets a living owner cancel with any PQ-signed op.

- *Trust.* The module adds no new power. It can only propose the one heir tree that the owner configured, and it holds no funds. It cannot re-propose while that recovery is pending, so nobody can keep restarting the 3-day delay.
- *Activity is observed lazily.* The module notices a nonce change only when someone calls `poke` or `trigger`, and it dates the activity to that call. This favours the owner: after the last op the heir waits one to two periods, or exactly one if a keeper pokes regularly. Ops on a non-zero nonce key are invisible to it; such owners should call `poke(self)` from the account as a heartbeat. An owner who is alive but sends nothing for `period` *will* see a recovery proposed, and must cancel within 3 days. Keep the period long and watch for `RecoveryProposed` events.
- *Guardians.* The module counts as one approval. With threshold 1 it acts alone; with threshold k, k − 1 human guardians must approve as witnesses. Other guardians keep their full power. Any guardian's proposal replaces the module's and vice versa, so the module neither weakens nor protects against them. Installing it goes through `setGuardians`, which cancels any pending recovery.
- *Q-Day (known limitation, by design).* The module is not a Quantum Account, so after Q-Day its approval no longer counts. Its proposal is still recorded, so the heir path still completes if a Quantum-Account guardian approves it. Without one, the plan stops working after Q-Day.
- *Heir key hygiene.* `heirRoot` must be a fresh tree used nowhere else (the SDK's `heirTree` reserves epochs from 1,000,000 up). Reusing a tree that signs for another account risks signing one leaf twice, which lets anyone forge.

**SealedOTC (sealed-terms escrow).** The maker escrows HYPE or an ERC-20 and posts `keccak256(abi.encode(terms, salt))`. The taker reveals the terms to fill, and both legs settle atomically. The maker can cancel at any time; after expiry anyone can refund the maker.

- *What stays private.* Only the price (asked asset and amount) and the named taker stay sealed, and only until the fill. The maker, the sold asset and amount, and the expiry are public from creation, because the escrow transfer shows them anyway. The salt must be 32 random bytes, or the price can be brute-forced. Terms can travel sealed through QuantumMailbox (ML-KEM-768 + AES-GCM, bound to sender and recipient).
- *Open orders are front-runnable.* With `taker = 0`, a fill reveals the terms in calldata, and someone else may fill first. The maker still gets the agreed price. Name the taker for private deals.
- *Taker checks.* The contract cannot check the hidden half of a commitment at creation. At fill it verifies that the revealed public half matches the escrow, and the SDK's `openOtcTerms` checks the same before the taker approves anything.
- *Tokens.* SafeERC20 handles tokens that return no bool. Every leg checks the balance change and reverts on any shortfall, so fee-on-transfer and rebasing tokens are rejected rather than mis-accounted. A token that blacklists the maker or the contract can lock that order's escrow; that is the token issuer's power, not ours. Native payments are pushed: a maker that cannot receive HYPE only blocks its own order. All entry points are `nonReentrant` (transient storage).

## Known limitations

- No ERC-1271: one-time keys cannot safely sign arbitrary off-chain messages (Permit2 signatures, off-chain orders). Use on-chain approvals inside a batch instead.
- The paymaster reads `block.timestamp` and the hub during validation, so it suits the project's own relayer, not the public ERC-7562 mempool.
- Stateless NIST signatures (ML-DSA / Falcon) are on the roadmap through Arbitrum **Stylus**, which is active on Elysium (`ArbWasm.stylusVersion() = 3`).
