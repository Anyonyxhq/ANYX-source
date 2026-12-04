# Spike: stateless post-quantum signatures on Elysium via Arbitrum Stylus (ML-DSA, plus Falcon for comparison)

Date: 2026-12-03 · Scope: feasibility + prototype (idea #2 in `RISET-QUANTUM-UTILITY.md`) · Status: **spike code, not audited**

## TL;DR: go/no-go

| Question | Answer |
|---|---|
| **Technically feasible?** | **GO.** ML-DSA-44 and ML-DSA-65 verifiers compile to Stylus at **10.1 KB / 10.5 KB** compressed (limit 24 KB). Both pass all noble and NIST ACVP vectors **on-chain** on a Stylus v3 dev node. |
| **Gas** | Solidity→Stylus verify costs **258k (ML-DSA-44)** and 403k (ML-DSA-65), vs **94k for today's QWOTS** on the same node. That is 2.7x QWOTS, but stateless: no used-leaf SSTORE, no 1024-signature limit. **Falcon-512 costs 47k, half of QWOTS.** |
| **Deployable on Elysium today?** | **NO-GO / BLOCKED.** Elysium has Stylus enabled (v3), but **new program activation is paused by the chain owner**: `ArbWasm.activationGas() = 18446744073709551615` (2^64−1; the dev node has 0). Any `activateProgram` runs out of gas. Unblocking needs **Kinetiq** (chain owner `0xce4Ceced412aA9359840C7D52bbD99827a5d42b9`). |
| **Recommendation** | Build v2 on **ML-DSA-44 (FIPS 204)**, with the QWOTS key kept as a **mandatory recovery path**. Open the activation question with Kinetiq **now**; it gates everything. Treat Falcon/FN-DSA as v2.1 once FIPS 206 is final. Details in §8. |

Nothing was deployed or activated on Elysium. Against Elysium, only `eth_call`s were made (ArbWasm/ArbGasInfo reads and the `cargo stylus check` activation dry-run). No project wallet key was used; every transaction used the public nitro `--dev` key on a private dev node.

---

## 1. Environment and method

- **VPS** (Docker only, `qe-spike-*` names, resource-limited, loopback-only port):
  - `qe-spike-nitro`: `offchainlabs/nitro-node:v3.12.4-960ca0a --dev` (chain 412346), `127.0.0.1:18547`;
  - `qe-spike-rust`: `rust:1-bookworm`, toolchain pinned to **1.91.0** (cargo-stylus template), cargo-stylus **0.10.10**, foundry 1.10.1, binaryen, brotli;
  - all removed at the end. Sources and results are kept in `/opt/qe-spike/`.
- **Elysium parity:** `ArbWasm` parameters are **identical** on the dev node and Elysium: stylusVersion 3, inkPrice 10000, maxStackDepth 22000, freePages 2, pageGas 1000, pageLimit 128, minInitGas (8832, 352), initCostScalar 100, expiryDays 365, keepaliveDays 31. The only difference is `activationGas`. Elysium also charges **0 for L1 data**: `getL1BaseFeeEstimate() = 0`, `pricesInWei` per-L1-byte = 0. So I set the dev node's L1 price to 0 via ArbOwner and its minimum L2 base fee to 0.5 gwei, to match Elysium (gas price 0.5005 gwei). Gas measured on the dev node should therefore carry over to Elysium. Raw data: `results/arbwasm-params.log`, `results/l1-pricing.txt`.
  - Note: `ArbSys.arbOSVersion()` returns 116 on Elysium and 114 on the dev node. Nitro reports 55 + the ArbOS version, so these are probably ArbOS 61 and 59. Stylus behaviour is the same (v3).
- **Measurements:** real transactions on the dev node; `gasUsed` comes from receipts. "Inner" gas is measured inside Solidity with `gasleft()` around the STATICCALL. Script: `test/run-onchain.mjs`; output: `test/onchain-results.json`.

## 2. Q1: does it fit in 24 KB? Yes, with room to spare

`contract size` as reported by `cargo stylus check/deploy` (brotli-compressed, the on-chain size):

| Build (rust 1.91, LTO, `panic=abort`, no `stylus-sdk`) | ML-DSA-44 | ML-DSA-65 | FN-DSA-512 |
|---|---|---|---|
| **opt-level 3 + `wasm-opt -Oz` (final)** | **10,061 B** (raw 37,429) | **10,517 B** (raw 41,005) | **9,069 B** (raw 15,961) |
| opt-level "z" + `wasm-opt -Oz` | 11,848 B | 12,111 B | – |
| opt-level 2 + `wasm-opt -Oz` | 9,069 B | 9,056 B | – |

- About 41% of the 24,576-byte limit. Both parameter sets could even share one binary. Activation data fee on the dev node: about 0.000071 (dev) ETH.
- Crate: RustCrypto **`ml-dsa = "=0.1.2"`**, `default-features = false`. It is `no_std` with no alloc; the verify path only pulls `shake`/`keccak`, `module-lattice` and `hybrid-array`.
- I bypassed `stylus-sdk`: a raw `user_entrypoint` plus `vm_hooks` imports and a 40-line ABI decoder. That saves the router/alloy bloat.

## 3. Q2: gas

### 3.1 Main table (dev node, Elysium-equivalent pricing, msg = 32-byte userOpHash, ctx = `"QWOTS/account/v2"`)

| Scheme | pk | sig | **Inner verify gas** (Solidity→STATICCALL→verify) | Direct EOA→verifier tx | Same calldata to an EOA (baseline) | ⇒ verify execution only |
|---|---|---|---|---|---|---|
| **QWOTS v1** (today, `QWOTS.verifyPacked`, h=10) | 64 B (root+seed, stored) | 2,464 B body | **94,307** | – | – | – |
| **ML-DSA-44** | 1,312 B | 2,420 B | **258,096** | 334,846 | 82,296 | **252,550** |
| **ML-DSA-65** | 1,952 B | 3,309 B | **402,796** | 503,443 | 106,884 | **396,559** |
| **FN-DSA-512** (fn-dsa 0.4) | 897 B | 666 B | **46,915** | 90,339 | 48,064 | **42,275** |

- Tampered signatures cost the same as valid ones: they run the full computation (ML-DSA-44 tampered c̃: 334,820). Signatures rejected at decode are cheap (all-zero signature: 77,427 for the whole tx).
- QWOTS was measured on the **same node** with a real SDK signature (`test/qwots-vector.ts` imports `sdk/src/qwots.ts` read-only; `harness/src/QWOTSHarness.sol` imports the unmodified `contracts/src/pq/QWOTS.sol`). 94,307 gas agrees with the ~97k in the project docs. In the real account QWOTS **also** pays the used-leaf SSTORE (about 22k), which stateless schemes avoid.

### 3.2 Integration-sketch txs (`harness/src/MLDSAHarness.sol` → `MLDSAAccountSketch`)

| | Mode A: pk in SSTORE2 pointer, signature = sig only | Mode B: pk in signature, `keccak(pk)` checked |
|---|---|---|
| ML-DSA-44 tx / inner | **323,552** / 261,420 | 342,551 / 259,569 |
| ML-DSA-65 tx / inner | 482,806 / 406,350 | 512,177 / 404,619 |
| FN-DSA-512 tx / inner | 84,515 / 50,099 | 96,786 / 48,176 |
| QWOTS (harness tx, for scale) | 158,661 / 94,307 | |

Mode A is cheaper per transaction: EXTCODECOPY of 1.3 KB costs about 3k, versus about 21k of extra calldata in mode B. Mode A also costs a one-time pointer deployment of about 0.3M gas (estimate: 1,313 B × 200 gas/byte plus CREATE).

At Elysium's 0.5005 gwei: ML-DSA-44 mode-A tx ≈ **0.000162 HYPE**, QWOTS harness tx ≈ 0.000079, Falcon ≈ 0.000042. These are harness txs; EntryPoint overhead is extra and similar for all three.

### 3.3 Where ML-DSA's gas goes (measured micro-benchmarks, `bench` feature)

| Item | Gas |
|---|---|
| Stylus call floor (tx with 8 B calldata, program returns immediately) | 41,199 total ≈ 21,000 intrinsic + **~20k Stylus entry** |
| Program init gas (`ArbWasm.programInitGas`), uncached / cached | **16,669 / 2,729** (ML-DSA-44); 16,180 / 5,146 (Falcon). Memory footprint 5 pages (3 for Falcon) |
| **One Keccak-f[1600] permutation in WASM** | **≈ 964 gas** |
| `native_keccak256` hostio over 136 B, for comparison | ≈ 20 gas (but it is keccak256, not SHAKE, so it cannot implement FIPS 204) |

ML-DSA-44 verify needs about **99** Keccak-f permutations (analytic count: tr = H(pk) 10, ExpandA 16×~5 = 80, SampleInBall ~1, μ 1, final H 7). That is about **95k gas**. Most of it is ExpandA, which depends only on the public key. The remaining ~140k is NTTs, pointwise multiplication, decoding and RustCrypto's generic-array copies. Falcon needs about 17 permutations and a single 512-point NTT pair, which is why it is about 6x cheaper.

**Build-flag sensitivity:** with `opt-level="z"` the same code costs 1,041,441 gas per tx (vs 338,348 at O3). Small-size optimisation disables inlining, and Stylus charges per WASM instruction. The full sweep is in `results/optsweep-gas.txt`.

### 3.4 One-time costs (dev node)

Deploy tx 2.23M gas (ML-DSA-44) / 2.33M (65). Activation tx 2.92M / 3.00M; FN-DSA activation 2.29M. Activation is valid for `expiryDays = 365` and can be extended with `codehashKeepalive`.

## 4. Q3: correctness (all verified **on-chain** via `eth_call` against the deployed WASM, and on the host)

| Vector set | ML-DSA-44 | ML-DSA-65 | FN-DSA-512 |
|---|---|---|---|
| noble `@noble/post-quantum` 0.7.1 (`test/gen-vectors.mjs`): 3 / 2 keys × 3 msgs (32 B, empty, long) × 2 ctx, plus 10 tamper types per key (c̃ bit, z bit, hint byte, hint index, msg bit, ctx change, pk t1 bit, pk ρ bit, truncated sig, all-zero sig) | 78/78 | 52/52 | – |
| **NIST ACVP-Server** `ML-DSA-sigVer-FIPS204` (`internalProjection.json`), groups external/pure: valid + modified z / hint / commitment / message, ctx up to 255 B, msg up to 8 KiB | **15/15** | **15/15** | – |
| fn-dsa 0.4 self-generated (valid, msg bit, sig bit, ctx change) | – | – | 12/12 |
| **Total on-chain** | **93/93** | **67/67** | **12/12** |

Every valid signature is accepted and every tampered or malformed one is rejected; none reverts. The noble vectors use the **proposed SDK derivation** (§6), so they double as a prototype of the SDK flow.

Bug found and fixed during the spike: with a 64 KiB WASM stack, the verifier **trapped** (empty revert) on every signature that reached the NTT stage. Host tests did not catch it; on-chain tests did. Final stack: 256 KiB (128 KiB is enough for 44, not for 65).

## 5. Q4: sizes and calldata on Elysium

Elysium currently charges **no L1/DA component** for calldata, only the L2 intrinsic 16 gas per non-zero byte (4 per zero byte).

| | Bytes per signature (userOp.signature payload) | Calldata gas (≤ 16/B) | Key material |
|---|---|---|---|
| QWOTS v1 (today) | 2,144 + 320 path = **2,464** (+5–37 B header) | ≈ 39.4k | 64 B on-chain; 1,024 signatures per tree; stateful |
| **ML-DSA-44**, mode A | **2,420** | ≈ 38.7k | pk 1,312 B in an SSTORE2 pointer (one-time) |
| ML-DSA-44, mode B | 3,732 (pk ‖ sig) | ≈ 59.7k | 32 B hash on-chain |
| ML-DSA-65, mode A | 3,309 | ≈ 52.9k | pk 1,952 B |
| FN-DSA-512 | **666** | ≈ 10.7k | pk 897 B |

**ML-DSA-44 mode A has almost the same signature size as today's QWOTS body (2,420 vs 2,464 B).** Calldata does not regress. Risk: if Kinetiq turns on L1/DA pricing, calldata-heavy schemes get dearer, and Falcon gains further.

## 6. Q5: integration sketch

### 6.1 v2 account (new factory; `contracts/` was not touched; sketch in `harness/src/MLDSAHarness.sol`)

- `IMLDSAVerifier public immutable verifier` is set per factory (one Stylus deployment per parameter set).
- Account storage: `address pkPointer` (SSTORE2 code = `0x00 ‖ pk`; mode A, recommended). Alternative: `bytes32 pkHash` (mode B).
- **Keep `root`/`pubSeed` of a QWOTS tree** as the recovery/fallback key (see risk R1).
- `_validateSignature(userOp, userOpHash)`:
  - kind `0x02`, ML-DSA: `pk = EXTCODECOPY(pkPointer)`, then `verifier.staticcall(verify(pk, abi.encodePacked(userOpHash), "QWOTS/account/v2", sig))`. False or a failed call returns `SIG_VALIDATION_FAILED`. No used-leaf bookkeeping and no SSTORE.
  - kind `0x01`, QWOTS: the existing `_verifyAndBurn` path (rotation, recovery, and use when the verifier is unavailable).
- Key rotation: `rotateMLDSAKey(newPointer)` with `onlySelf` (signed by the current key). The new epoch comes from the SDK.
- Sessions: either keep QWOTS session trees as they are, or give sessions their own ML-DSA keys (same verifier).
- ERC-4337: `verificationGasLimit` around 350k for ML-DSA-44. The verifier is pure, with no storage or environment access, so it is ERC-7562-clean in spirit. But bundler tracers do not see opcodes inside WASM; check that our relayer/bundler accepts calls into a Stylus contract during simulation.

### 6.2 TS SDK changes (`sdk/src/` not touched; prototype in `test/gen-vectors.mjs`)

```ts
// same 24-word seed → master (unchanged); new domain-separated derivation, sibling of QWOTS/sk, QWOTS/pub, QWOTS/kem/*
const xi = keccak_256(concat(utf8("QWOTS/mldsa44/v1"), master, u256(epoch)));   // 32-byte FIPS 204 KeyGen seed ξ
const { publicKey, secretKey } = ml_dsa44.keygen(xi);                          // pk 1312 B, sk 2560 B (re-derivable)
const sig = ml_dsa44.sign(userOpHash, secretKey, { context: utf8("QWOTS/account/v2") }); // hedged (random) by default
userOp.signature = concat([0x02], sig);                                          // 2421 B
```

- Removes the 1024-leaf tree generation (about 1M keccak per tree), leaf caching, "leaves left" UX and the scanner's used-leaf tracking.
- Keep the QWOTS code for recovery-key signing.
- Factory v2 `createAccount(pk)` deploys the SSTORE2 pointer, and the CREATE2 salt includes `keccak(pk)`.

### 6.3 Falcon-512: better on-chain, not ready as a standard

| | ML-DSA-44 | FN-DSA/Falcon-512 |
|---|---|---|
| Inner verify gas | 258k | **47k** |
| Signature / pk | 2,420 / 1,312 | **666 / 897** |
| Stylus size | 10.1 KB | 9.1 KB (Pornin's `fn-dsa-vrfy` 0.4, `no_std`, integer-only verify, fits easily) |
| Standard | **FIPS 204 final** | FIPS 206 **not final**; `fn-dsa` warns its encoding may change |
| TS signer | noble `ml_dsa44`, deterministic from a seed | noble `falcon512` is **Falcon round 3**, *not* wire-compatible with fn-dsa (which binds hash(vk) and ctx into μ). Either fork the verifier to round-3 hash-to-point (~30 lines) or ship fn-dsa-sign as WASM |
| Signing | simple, integer | Gaussian sampling with floating point. Constant-time is hard on the client (side-channel risk on the user's device) |

Verdict: **yes, a Rust Falcon verifier fits, and it is 5.5x cheaper than ML-DSA-44 and 2x cheaper than QWOTS.** But for a product whose selling point is "real NIST PQ" (see the Minerva comparison in the research doc), launch on FIPS 204 and add FN-DSA once FIPS 206 is published. The verifier ABI is identical, so an account can register either.

## 7. Risks

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| R1 | **Activation paused on Elysium** (`activationGas = 2^64−1`). Even after a one-off activation, programs **expire after 365 days** unless kept alive, and an ArbOS upgrade that bumps the Stylus version requires re-activation. If activation is paused at that moment, **every v2 account depending on the verifier is frozen**. | **Critical** | Get a written policy from Kinetiq (allow-list or keep-alive commitment). Accounts must keep the **QWOTS fallback key**, which can rotate to a new verifier. Call `codehashKeepalive` periodically (a keeper job). |
| R2 | Audit status: RustCrypto `ml-dsa` README says "never been independently audited". noble post-quantum is self-audited only (0.6.1, Apr 2026). `fn-dsa` is not standard-final. | High | Pin exact versions (done: `=0.1.2`). Fuzz differentially against noble and the full ACVP set. External audit of the wrapper, plus a review of the ml-dsa verify path (about 1.5k LoC). |
| R3 | Determinism | Low | Stylus WASM is deterministic, and the verify paths are integer-only (no floats). Toolchain pinned (1.91.0) for `cargo stylus verify` reproducibility; this spike used `--no-verify` on the dev node. |
| R4 | Side channels | n/a for verify | Verify handles only public data, so side channels are irrelevant there. Signing in the SDK runs on the user's device: noble ML-DSA is fine; Falcon signing is the harder case. |
| R5 | Build-config traps: a small stack silently reverts, and `opt-level="z"` costs 3x the gas | Medium | Encoded in `build.sh` and `.cargo/config.toml`. CI must run on-chain vectors on a dev node, not only host tests. |
| R6 | Bundler/tracer support for Stylus inside `validateUserOp` | Medium | Test with our relayer. The verifier is stateless, so storage-access rules are not an issue. |
| R7 | Signature non-uniqueness (hedged ML-DSA produces many valid signatures per message) | Low | Never use signature bytes as an ID; `userOpHash` already contains the nonce. |
| R8 | Calldata pricing may change (L1/DA fee currently 0 on Elysium) | Low/Medium | ML-DSA-44 mode A ≈ QWOTS size; Falcon is much smaller. |

## 8. Recommended path and effort

1. **This week: talk to Kinetiq** (grant / partnership angle from the research doc). Ask, in order of preference:
   - (a) lower `activationGas` to a normal value;
   - (b) a one-off activation of our audited codehash, plus a keep-alive/reactivation commitment;
   - (c) longer term, an ML-DSA (and later FN-DSA) **precompile** in their Nitro fork. EIP-8051/8052-style designs price this around 3–5k gas.
   
   Without (a) or (b) there is no Stylus path on Elysium.
2. **In parallel, without waiting:** productionise the ML-DSA-44 verifier as-is (RustCrypto) and build Account v2 + Factory v2 + SDK, with the QWOTS fallback key. **~2.5–4 engineer-weeks** (verifier hardening, differential fuzzing and CI on a dev node about 1 week; account/factory/tests about 1–1.5 weeks; SDK/web about 1 week), plus an **external audit of 2–4 weeks**.
3. **Optional gas work: custom verify-only ML-DSA. Not built here; estimate only.**
   - Precompute `Â = ExpandA(ρ)` once at account creation and store it as code (16 KB for ML-DSA-44), read via the `account_code` hostio. That saves about 80 Keccak-f ≈ 77k.
   - A hand-written 32-bit Montgomery NTT without generic-array copies might halve the ~140k arithmetic part.
   - Target ≈ 100–130k inner gas, close to QWOTS. About 3–5 weeks plus a larger audit scope.
   - Do **not** swap SHAKE for the cheap keccak256 hostio: it would be ~95k cheaper but no longer FIPS 204.
4. **v2.1:** FN-DSA-512 once FIPS 206 is final. The verifier, about 9 KB at 47k gas, is already prototyped here.
5. **If Kinetiq says no:** a pure-Solidity verifier is the only route. Published figures (from READMEs and secondary reporting, not verified here) are about 1.2M–8M gas for ML-DSA-44 and about 0.45M–3.8M for Falcon-512 (ZKNox ETHDILITHIUM/ETHFALCON, Fireblocks). That is 5–30x the Stylus cost but possibly tolerable at 0.5 gwei. Alternatively, stay on QWOTS and move to XMSS^MT 2^20+ (gap G2 in the research doc).

## 9. Verified vs estimated

**Verified (measured / executed):**
- All sizes in §2.
- Every gas number in §3.1–3.4: dev node with Elysium-identical Stylus parameters and Elysium-like L1 pricing.
- Correctness in §4: on-chain and host, including NIST ACVP external/pure groups for 44 and 65.
- Elysium on-chain parameters: `activationGas`, ArbWasm params, L1 pricing, chain owner, via `eth_call`.
- The QWOTS baseline on the same node.

**Estimated / not verified:**
- The Keccak-permutation count per verify (analytic) and so the 95k/140k split.
- The optimised-verifier target (§8.3).
- The SSTORE2 pointer one-time cost.
- HYPE costs, which assume today's 0.5005 gwei.
- Solidity-verifier figures from third parties.
- Effort estimates.
- Bundler behaviour with Stylus (not tested).
- The ArbOS version mapping (116 → 61) comes from Nitro convention.
- Not run: the ACVP ML-DSA-87, preHash and internal/external-μ groups (out of scope for the contract's mode), and real execution on Elysium (impossible while activations are paused).

## 10. Files

```
stylus/
  SPIKE-REPORT.md                 this report
  mldsa-verifier/                 Rust crate (src/lib.rs, tests/{vectors,acvp}.rs, build.sh, Cargo.toml, README.md, out/*.opt.wasm)
  falcon-verifier/                FN-DSA-512 comparison crate (same ABI, tests generate test/falcon-vectors.json)
  harness/                        foundry: MLDSAHarness, MLDSAAccountSketch (modes A/B), QWOTSHarness (imports contracts/src/pq/QWOTS.sol via remapping)
  test/gen-vectors.mjs            noble vectors + proposed SDK derivation           → test/vectors.json
  test/qwots-vector.ts            QWOTS signature via the real SDK code             → test/qwots-vector.json
  test/run-onchain.mjs            on-chain correctness + gas (dev chain 412346 only) → test/onchain-results.json
  test/acvp-ml-dsa-{44,65}.json   NIST ACVP external/pure subset (from tests/acvp.rs)
  results/                        raw logs: Elysium/dev ArbWasm params, L1 pricing, check, deploys, opt sweep, keccak bench
```

VPS: `/opt/qe-spike/` (work/, results/, cargo-home/, acvp source JSON). All `qe-spike-*` containers and the `qe-spike-net` network have been removed. The `rust:1-bookworm` image pulled for the spike is still in the host image cache; `docker rmi rust:1-bookworm` removes it if wanted.
