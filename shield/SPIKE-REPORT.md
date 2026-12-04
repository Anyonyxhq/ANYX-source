# Spike: a fully post-quantum shielded pool on Elysium (own design, hash-based STARK)

Date: 2026-12-04 · Scope: Phase 0 feasibility of a private pool whose proofs, commitments and ownership rest only on hash functions · Status: **spike code, not audited, nothing deployed**

## TL;DR: go/no-go

| Question | Answer |
|---|---|
| **Can the proof be verified on-chain?** | **GO.** A generated Solidity verifier accepts a real 2-in-2-out spend proof at tree depth 24 (16.7M notes). It rejects every tampered proof tried: 24 targeted byte flips, truncation, extension, 256 random bit flips, and wrong public inputs or bound data. |
| **Gas per private transaction** | **≈ 5.9M gas**: 4.47M execution + 1.40M calldata (87,064-byte proof). At Elysium's 0.5 gwei that is **≈ 0.003 HYPE** per transfer or withdrawal. Elysium's block gas limit is 2^50, so size is not a blocker. |
| **Can a wallet prove in the browser?** | **GO.** **≈ 2.8–4.9 s** in Chromium inside a Web Worker on this laptop, with a 35 KiB bundle and no WASM. Node: ≈ 2.2–3 s. |
| **Post-quantum?** | **Yes by construction.** Every component is a hash: STARK (keccak256 Merkle + Fiat–Shamir), Poseidon2 for notes, keys, nullifiers and the note tree. There are no elliptic curves, no pairings and no trusted setup anywhere. Note encryption will use ML-KEM-768 (already in `sdk/`). |
| **Is the circuit sound?** | The value-creation attacks we know of are tested and rejected (§4). One example is the "negative" limb p − δ: it balances modulo p with every hash honest, and only the 28-bit range check stops it. The test proves that the range check is what stops it. |
| **Recommendation** | **GO to Phase 1** (pool contract, note encryption, relayer, UI), with two decisions first: the security level (§6.1) and an external audit before any real TVL. |

Built from scratch, independently. No code, text, parameters or branding from any other privacy project was used.

## Phase 1 progress (2026-12-04)

The numbers in §2–§3 are the Phase 0 spike. Since then:

| Change | Result |
|---|---|
| **Tree update in the circuit** (option (a) of §6.3) | The spend proof also shows that its two outputs land in the next free pair of the note tree and yields the new root. Two more Poseidon2 tracks walk one sibling path: from H(out1‖out2) to `rootNew`, and from H(0‖0) to `root`, so the pair was empty. The contract only stores the root and the next index. Trace 2048 × 78, 44 fixed columns, 364 constraints, 54 public inputs. |
| **Security level** (§6.1) | 37 queries, 16 grinding bits, final FRI polynomial of degree < 32: **≈ 164 bits conjectured** (about 82 against generic quantum search). |
| **Merkle multiproof** (§6.2) | Each tree is opened once for all queries. Siblings the verifier can compute itself are never sent, and the stream must be used up exactly. Proof **≈ 76–79 KB**, down from 87 KB, at the higher security level. |
| **Prover** | ≈ 3.5–4 s in Node at depth 24 (was 2.2–3 s), because the circuit now also updates the tree. |
| **On-chain cost** | **≈ 9.5M gas per transaction ≈ 0.005 HYPE at 0.5 gwei**: 8.23M execution + 1.25M calldata. |

Where the 8.23M execution gas goes (Foundry, depth 24):

| Part | Gas |
|---|---|
| Constraint evaluators (8 contracts, 364 constraints) | 1.57M |
| DEEP constants and the 74 denominators | 0.61M |
| Per query × 37: leaf hashes and DEEP | 2.55M |
| Per query × 37: FRI folds | 1.42M |
| Per query × 37: final polynomial (degree < 32) | 1.15M |
| Merkle multiproof, 5 trees | 0.85M |

Cheapest next savings: a smaller final polynomial (adds one FRI layer, saves most of the 1.15M), evaluating the
fixed selector columns in the verifier instead of opening them, and the Yul optimizer on the core verifier.

Tests: `npm test` in `shield/` 25/25, including multiproof tampering; `FOUNDRY_PROFILE=shield forge test` 5/5,
including a missing, an extra and a forged sibling.

### The pool contract (`contracts/src/shield/ShieldPool.sol`)

One call, `transact(Transaction, proof)`, covers deposit (msg.value), private transfer and withdrawal, native HYPE
only for now.

| The pool | How |
|---|---|
| Tree | Stores only `root` and `nextIndex`. The proof carries the new root, so the pool never hashes. The starting root is the empty depth-24 tree, fixed in the code, never a constructor argument: a planted root could hold notes nobody paid for. |
| Ordering | A proof is valid only on the exact current root and `idx == nextIndex`. Two transactions built on one root cannot both land; the second is proven again. |
| Nullifiers | Both recorded after the proof verifies; equal nullifiers in one transaction and any already spent are rejected. |
| Amounts | The pool computes the deposit from msg.value and the withdrawal and fee limbs itself (whole gwei, < 2^56 units). |
| Binding | `extra = keccak256(abi.encode(chainid, pool, recipient, relayer, fee, keccak(memo1), keccak(memo2)))`. A relayer cannot redirect the funds, change its fee, or swap the encrypted memos. |
| Memos | Emitted with each commitment (`Commitment(index, cm, memo)`), at most 2 KiB each. |
| Rails | Deposit cap per transaction and a cap on the pool balance. The guardian can only change the caps or give up the role; withdrawals and transfers never depend on it. Reentrancy guard on `transact`. |

Cost: **≈ 8.33M execution gas per transaction** (the pool adds ≈ 0.1M to the verifier), plus calldata for the
≈ 77–80 KB proof and the memos.

Tests (`FOUNDRY_PROFILE=shield forge test`, 20 for the pool) run on a real sequence proven in TypeScript
(`npm run gen:pool`): deposit 10 HYPE → private transfer of 4 HYPE with a relayer fee → withdrawal of 3.5 HYPE, with
the pool left holding exactly the unspent notes; a valid proof on the current root that spends a note again
(rejected by the nullifier set); stale and future roots; every bound field changed one at a time (relayer, fee,
memos, commitments, new root, nullifiers, a deposit or withdrawal smuggled in, chain, another pool); tampered
proofs; amounts that are not whole gwei; caps; guardian rights; and a recipient that re-enters on withdrawal.

Known limits to settle before real value:
- Anyone can submit a zero-value transaction to move the root, forcing pending proofs to be redone. It costs the
  spammer the full gas of a transaction each time; a relayer queue that proves on the latest root absorbs it.
- A sender can create two notes with the same commitment for one recipient, and only one can be spent. The note
  scanner must treat a repeated commitment as a single note.

### Deployability fix: evaluators deployed separately

The verifier used to deploy its 8 constraint evaluators in its constructor, so its initcode was **73 KB, over the
48 KB EIP-3860 limit**: it could not have been deployed on Elysium. Foundry tests did not catch it; a local chain
did. Each evaluator is now its own deployment, and the verifier takes their addresses and pins each by the hash of
its runtime code (`AIRi_CODEHASH`, written by `gen-solidity.ts` after compiling the evaluators). Verifier initcode is
now 8 KB. A test checks that swapped, missing or foreign evaluators are refused (`WrongEvaluator`). Deployment is
9 transactions: `SpendVerifierDeploy.deploy()` does it in tests and scripts.

### Wallet (`shield/src/wallet/`)

| Piece | What it does |
|---|---|
| `keys.ts` | Shield keys from the account's master secret, in their own domain: spend key (Poseidon2), owner key, and an ML-KEM-768 pair whose secret key is the viewing key (sees incoming notes, cannot spend). Shielded address `anyxs1…` = owner key + encapsulation key + checksum. |
| `memo.ts` | Each output's opening sealed to its owner with ML-KEM-768 + AES-256-GCM, bound to chain, pool and commitment; 1161 bytes. Accepted only if it recomputes the commitment it sits next to. Change and zero outputs get memos too, so every transaction looks alike. |
| `scanner.ts` | Rebuilds the note tree from `Commitment` events, finds the wallet's notes by trial decryption, credits a repeated commitment once, marks spends from `Nullified` events, and checks its root against the pool's. |
| `send.ts` | Builds and proves deposits, private transfers and withdrawals: picks notes, makes change, seals memos, binds the relayer and fee. |

End to end on a local chain (`npx tsx scripts/e2e-anvil.ts`, 11/11): the real contracts are deployed (all under the
initcode limit); Alice deposits 1 HYPE; pays Bob 0.4 HYPE privately through a relayer; Bob, who has only his own
keys, finds the note by scanning the pool's events and withdraws 0.3 HYPE to a fresh address; every balance and the
pool's holdings match to the wei; a proof made on a root that moved is refused and lands once proven again.
Measured: **≈ 9.6M gas per transaction including calldata ≈ 0.005 HYPE at 0.5 gwei**; proving ≈ 4–5 s in Node.

Relayer economics: the relayer pays that gas and is repaid only by the fee bound in the proof, so its fee must
cover ≈ 0.005 HYPE plus a margin at today's base fee.

### Relayer flow (`relayer/src/shield.ts`, `shield/src/wallet/relay.ts`)

Wallets prove on their own device and hand the finished transaction to a relayer, which pays gas and is repaid by
the fee bound into the proof. `GET /v1/shield/quote` gives the fee (gas at today's price + 20%, whole gwei);
`POST /v1/shield/tx` sends it. A transaction built on a root that has since moved is answered `409 stale`, and the
wallet syncs, proves again and resends.

### Internal security review (2026-12-05) and fixes

An independent read of the pool, wallet and relayer found no way to steal, mint or double spend; the contract and
TypeScript agree on every public input and on `extra`. It found these, all fixed and tested:

| Finding | Fix |
|---|---|
| A withdrawal recipient that accepts in simulation and reverts on chain made the relayer pay ≈ 9.6M gas for nothing, repeatably. | Payouts never fail a verified transaction: each is sent with a 100k gas cap and no return-data copy, and anything undelivered is credited to `owed` and claimed later (`claim(to)`). The fee is still paid. |
| The wallet took any fee a relayer quoted. | `sendViaRelayer` needs `maxFee` and refuses a dearer quote before proving. |
| A dishonest relayer could answer "stale" after broadcasting, so a retry would pay twice. | Before proving again the wallet syncs: if the previous attempt's nullifiers are spent it stops (paid once); if the root has not moved, the "stale" answer is false and it stops. |
| Junk proofs and receipt waits could hold the relayer's single queue, delaying UserOps; a receipt timeout could lead to sending a transaction twice. | Simulation happens before queueing; shield jobs have their own bounded queue (503 when full); only the send uses the nonce queue; jobs are keyed by nullifiers so nothing is sent twice; quotes are cached 5 s. |
| A memo with `token = p` matches a real commitment (hashing reduces mod p) and showed a balance the circuit cannot spend. | Only canonical openings are notes: token 0, every element < p. |
| The pool trusted the verifier address its deployer passed. | The pool creates its verifier from the evaluators (verifier pins evaluators by code hash, the pool's code pins the verifier). |
| HYPE forced into the contract could push the balance over the cap and block deposits. | The cap counts value in notes (`shielded`), kept by the pool itself. |
| Tests did not bind the leaf index or the token. | Added: index moved under a valid proof is refused; token and index mutations in the verifier tests; a known-spent nullifier is refused before the 8M-gas verification. |

Found while wiring the relayer, and fixed: the production relayer's send queue stalled for good after one failed
send (a rejected promise chain). Its queue now runs each job after the previous one settles either way.

A second review of the relayer (2026-12-05) found it could still lose gas on shield transactions, now fixed:
- **The fee was checked against the estimate, not against what the send could cost.** Now the fee must cover the
  whole gas limit at the price the transaction is sent with, and that price is pinned.
- **A transaction still unconfirmed after the 120 s wait released the queue.** The next job then passed its root
  check against a root about to change, and reverted. A sent transaction now holds the shield queue until it is
  mined (up to 10 min).
- **Junk proofs cost a full simulation.** A fee below the quote is refused before the 8M-gas simulation.

Tests now: Foundry shield 34/34; TypeScript shield 32/32; end to end on a local chain through the real relayer
server 27/27, including the reverting-recipient attack, two wallets racing on one root, both fee refusals, and the
wallet refusing an over-limit fee.

Still to do in Phase 1: the UI with in-worker proving, then an external audit before any deployment.

---

## 1. What was built

```text
shield/
  src/field.ts        BabyBear p = 15·2^27 + 1 and Fp4 = Fp[x]/(x^4 − 11); exact fast mul (Math.imul + rounded quotient)
  src/ntt.ts          radix-2 NTT, coset LDE
  src/hash.ts         keccak transcript (Fiat–Shamir), keccak Merkle trees, byte encodings
  src/poseidon2.ts    Poseidon2, width 16, x^7, 4+23+4 rounds; constants derived from keccak (nothing up the sleeve)
  src/stark/          AIR interface, constraint DAG (one source for prover, TS verifier and Solidity), prover + verifier,
                      byte-exact proof (de)serialization
  src/spend/          notes, keys, commitments, nullifiers, note tree; the 2-in-2-out spend AIR and its witness builder
  src/solidity/       Solidity code generator (verifier core + AIR evaluators, auto-split for the 24 KiB limit)
  scripts/            gen-solidity.ts (contracts + test vector), bench.ts, search-internal-diag.ts
  bench/              browser (Web Worker) benchmark entry
  test/               23 tests (field, NTT, Merkle, transcript, STARK, Poseidon2, spend circuit, attacks, Solidity math)
contracts/
  src/shield/         GENERATED: SpendVerifier.sol + SpendAirEval0..2.sol
  test/shield/        Foundry tests against the TS-generated vector
  foundry.toml        new profile `shield` (does not touch the settings of the deployed contracts)
```

## 2. Cryptographic design

### 2.1 Notes

| Object | Definition |
|---|---|
| spend key | `sk`: 8 random field elements (≈ 248 bits) |
| owner key | `pk = H(sk ‖ 1, 0…)` |
| commitment | `cm = H(H(pk ‖ ρ) ‖ v_lo, v_hi, token, 2, 0, 0, 0, 0)` |
| nullifier | `nf = H(cm ‖ sk)` |
| note tree | depth 24, `node = H(left ‖ right)`, empty leaf `0^8` |
| value | units of 1 gwei, two **28-bit** limbs (max 2^56 − 1 units ≈ 7.2·10^7 HYPE per note) |

`H` is the truncated Poseidon2 permutation (16 → 8 elements). Ownership is "knows `sk` with `H(sk) = pk`", which is a hash preimage, so no discrete log is involved.

### 2.2 Spend statement (one circuit for deposit, transfer and withdrawal)

Public inputs: `root`, `nf1`, `nf2`, `out1`, `out2`, `pin` (into the pool), `pout` (out of the pool, including fees), `token`, and 32 bytes of **extra data** bound into the transcript. The extra data is meant to hold a hash of recipient, relayer and fee, so a proof cannot be replayed with a different recipient.

The prover shows, for 2 inputs and 2 outputs:
- each real input note is in the tree under `root`, owned by `sk`, and has nullifier `nf_i`;
- a dummy input (flag 0) must have value 0; its Merkle check is skipped;
- each output commitment is well formed, and each output limb is < 2^28 (range check, bit-decomposed);
- `Σ in + pin = Σ out + pout` **over the integers**. The limbs are 28 bits and the carry is bounded to [−3, 3], so no sum gets near p. The argument is in a comment in `spend/air.ts`.

### 2.3 Proof system

- Univariate STARK, DEEP-ALI + FRI (folding by 8), BabyBear with an Fp4 extension for challenges and the OOD point.
- Trace 2048 × 44, 40 fixed columns, 192 constraints of degree ≤ 8. One vanishing polynomial `x^N − 1`, so row selection is done with fixed selector columns.
- Parameters: blowup 16, 27 queries, 16 grinding bits → **124 bits conjectured** (ethSTARK-style bound).
- The verifier is the TypeScript reference. The Solidity verifier mirrors it byte for byte: same transcript, same encodings. Two places compute the same values in a cheaper form, and tests pin them to the reference: the FRI fold uses three radix-2 folds, and the Fp4 inverse uses the norm.

## 3. Results

### 3.1 Tests

| Suite | Result |
|---|---|
| TypeScript (`npm test` in `shield/`) | **23/23 pass**: field (10^6 random products against BigInt), NTT, Merkle, transcript, STARK end to end (toy AIR) with 12 proof-tampering mutations, spend circuit, attacks |
| Solidity (`FOUNDRY_PROFILE=shield forge test`) | **4/4 pass**, including a 256-run fuzz of random bit flips |

### 3.2 Prover (depth 24, N = 2048, LDE 2^15)

| Where | Prove | Notes |
|---|---|---|
| Node 26, first run in a fresh process | 2.2–3.0 s (+ grinding, avg ≈ 0.2 s) | setup 0.5 s (fixed columns, cacheable); witness 5 ms; verify 15–50 ms |
| Chromium (Web Worker) | **2.8–4.9 s** | bundle 35 KiB; the first run includes JIT warm-up |

Two things found during benchmarking:
- **A big speed-up:** `%` on doubles drops V8 into a slow path, so field multiplication now uses `Math.imul` with a rounded quotient. It is exact, tested against BigInt, and **2× faster overall**.
- **Measurement caveat:** on this Windows laptop, repeated runs in one console process slow down 2–3×. Even a pure arithmetic loop slows down, so this is OS power throttling of a background process, not the code. Browser numbers come from fresh contexts.

### 3.3 On-chain cost (Foundry; EVM opcode gas equals Nitro/Elysium's)

| Item | Gas |
|---|---|
| Verifier execution | **4,471,939** |
| … of which the AIR evaluators (3 contracts) | ≈ 607,000 |
| … of which the 27 queries (Merkle, DEEP, FRI) | ≈ 3.4M (≈ 125k each) |
| Calldata, 87,064-byte proof (16/4 gas per byte) | 1,395,464 |
| **Total per transaction (+21k base)** | **≈ 5.89M ≈ 0.003 HYPE at 0.5 gwei** |

Elysium today (`eth_getBlockByNumber`): block gas limit 2^50, base fee 0.5 gwei, L1 data fee 0 (see `stylus/SPIKE-REPORT.md`).

Code sizes: SpendVerifier 5.2 KiB, evaluators 14.9 / 5.1 / 6.4 KiB, all well below the 24 KiB limit. The generator splits the constraints automatically when a circuit grows.

## 4. Soundness checks done in the spike

Each of these is a test:
- Spending a note that is not in the tree, or a note owned by someone else: the witness builder refuses, and the constraints would reject it.
- Forged traces, each caught by a constraint:
  - inflated output commitment, wrong withdrawal amount, edited amount register, non-boolean range bit, wrong carry, broken running balance, wrong root, wrong nullifier;
  - a cheating prover that skips its own checks cannot produce a low-degree composition.
- **Value through the modulus:** outputs of 1,000 + δ and p − δ from a 1,000 input. With honest hashes and public inputs, the trace satisfies **every constraint except the range checks**. The full AIR rejects it, and the prover cannot complete a proof.
- Proof binding: changing any public input or the extra data makes verification fail, both in TS and on-chain.

## 5. What the pool contract must enforce (Phase 1)

The circuit proves the statement. These checks belong to the contract:
1. `pin` and `pout` limbs < 2^28, recomputed from `msg.value` / amounts by the contract, never taken from the caller.
2. `nf1 ≠ nf2`, and both unseen, to block double spends. Dummy-input nullifiers are random and harmless to record.
3. `root` must be a recent root of the contract's own tree (a root history window).
4. `out1` and `out2` are appended to the tree **only** after a successful verify. Every leaf in the tree is then range-checked by construction; input notes rely on this.
5. `extra = keccak(recipient, relayer, fee, chainid, pool address)`, recomputed by the contract.
6. `token` checked against the asset actually moved.

## 6. Open decisions and Phase 1 work

### 6.1 Security level (decided: 164 bits, see Phase 1 progress)

- **Current setting:** 124 bits conjectured classical security. A generic quantum (Grover-type) search roughly halves query-based soundness, so against a quantum attacker this is about 62 bits.
- **Notes and tree:**
  - Poseidon2 with an 8-element digest gives ≈ 124-bit classical collision resistance, ≈ 82 bits quantum (BHT).
  - keccak256 Merkle commitments give 128-bit classical collision resistance, ≈ 85 bits quantum.
- **Proposed Phase 1 setting:** about 36 queries + 20 grinding bits (≈ 164 bits conjectured classical, ≈ 80 bits against quantum search). It costs about +33% in proof size and gas, ≈ 7.5M gas ≈ 0.004 HYPE. It is a one-line parameter change plus regeneration.

### 6.2 Gas and proof-size optimizations (not needed to launch, all mechanical)

- Turning the Yul optimizer on for the core verifier alone measured −14% (3.84M vs 4.45M). It needs the evaluators deployed separately and pinned by code hash.
- Merkle multiproofs (shared upper path nodes between the 27 queries) save an estimated 25–30% of the proof.
- The fixed-column opening is 17 KiB of the proof. Structured selectors could instead be evaluated by the verifier itself.
- Prover: WASM or WebGPU, and parallel columns in workers. Today's JS is already usable.

### 6.3 Phase 1 scope

Pool contract work:
- **Tree update (design decision).** A Poseidon2 permutation in Solidity costs tens of thousands of gas. Appending 2 leaves at depth 24 directly on-chain could therefore cost more than the verification. Two options:
  - (a) the spend circuit also proves the new root after appending its two outputs at the next free index. The contract then only stores roots. This needs sequencing, because two transactions racing for the same index cannot both land.
  - (b) outputs go into a cheap queue, and a batch proof inserts them periodically.

  (a) is simpler and fits a relayer-submitted flow. Measure first, then decide.
- nullifier set, root history;
- deposit and withdraw.

Off-chain and UI:
- ML-KEM-768 note encryption to recipients (reuse `sdk/src/mlkem.ts`) and a note scanner;
- relayer and paymaster integration;
- a UI with in-worker proving.

Compliance rails: deposit caps, an optional withdrawal delay, and viewing keys / receipts.

Independent review of the circuit and verifier before any real value.

## 7. Reproduce

```bash
cd shield
npm test                              # 23 TS tests
npx tsx scripts/bench.ts 24 1         # Node prover benchmark (trust run 0 of a fresh process)
npx tsx scripts/gen-solidity.ts 24    # regenerate contracts + vector
cd ../contracts
FOUNDRY_PROFILE=shield forge test -vv # on-chain verifier tests and gas
```

Nothing was deployed. No wallet key was used. The only network access was public read-only `eth_*` calls to the Elysium RPC.
