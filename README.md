# ANYONYX: quantum-safe accounts on Elysium

Source code for **ANYONYX** and its token **$ANYX**: <https://anyonyx.com> · [X @anyonyxhq](https://x.com/anyonyxhq)

ANYONYX is an ERC-4337 smart account on [Elysium](https://elysium.kinetiq.xyz) (chain 99901, gas in HYPE) whose only
authorization is a hash-based one-time signature (QWOTS: WOTS+ under a Merkle tree). The account has no secp256k1 key
at all, so there is no elliptic-curve key for a quantum computer to break.

> **Unaudited.** The contracts went through an internal review only. Treat everything here as new software and start
> with amounts you can afford to lose. Read the honest scope in [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).

| | |
| --- | --- |
| **Quantum Account** | 1,024 one-time keys per tree, each burned on-chain after one signature; key rotation keeps the address. Guardians, inheritance, sealed messages (ML-KEM-768) and sealed OTC deals. |
| **Quantum Canary** | A nothing-up-my-sleeve secp256k1 address derived on-chain, whose key nobody knows. If its balance ever drops, secp256k1 has been broken and the system enters Q-Day mode. It is a backstop, not a guarantee: see the canary page for its limits. |
| **Keyless treasury** | Fees flow into a contract nobody holds a key to, then to stakers, the canary bounty, operations and capped buybacks, by fixed on-chain rules. See [docs/TOKENOMICS.md](docs/TOKENOMICS.md). |
| **Quantum Lifeboat** | Covers an ordinary wallet you keep using: register it with a Quantum Account as haven and approve the tokens. It detects Q-Day by itself (HYPE leaving the canary address below its own floor, code at that address, or the hub signal) and latches it for good; then anyone (our relayer watches) moves those tokens to the haven in the same block. Haven changes wait 3 days and freeze on Q-Day. A head start, not a guarantee. |
| **Exposure tools** | A scanner for any address across five EVM chains, and an index of how much Montra token supply sits behind already-public keys. |

## Repository

```text
contracts/   Foundry: pq/ (QWOTS), account/, canary/, hub/, inheritance/, staking/, fees/, paymaster/, mailbox/, otc/, lifeboat/, shield/
sdk/         TypeScript: QWOTS keygen and signing (bit-exact with Solidity), 24-word phrase, QuantumWallet (ERC-4337),
             canary derivation, exposure scanner, ML-KEM sealed messages
web/         The site and app (Vite + React), served at anyonyx.com
relayer/     Minimal bundler and treasury keeper (its key only pays gas)
indexer/     Builds the exposure index and canary data the site reads
mcp/         MCP server so an AI agent can operate an account through a session key
shield/      Research: a hash-only STARK for a post-quantum shielded pool (not deployed)
stylus/      Research: ML-DSA and Falcon verifiers in Arbitrum Stylus (see SPIKE-REPORT.md)
deploy/      How the site, relayer and indexer are served
docs/        Threat model and tokenomics
```

## Build and test

```bash
git clone --recurse-submodules https://github.com/Anyonyxhq/ANYX-source
cd ANYX-source

# contracts (fork tests need network access to rpc.elysium.kinetiq.xyz)
cd contracts && forge test && cd ..

# sdk
cd sdk && npm ci && npm test && npm run typecheck && cd ..

# web
cd web && npm ci && npm run build
```

## Verify the site you are using

Your 24 words are typed into a page our server sends you, so check that page instead of trusting it.

1. Every build writes `web/dist/SHA256SUMS`, and the live site serves it at <https://anyonyx.com/SHA256SUMS>.
2. The SHA-256 of that file is posted on [X @anyonyxhq](https://x.com/anyonyxhq) with each release:
   `curl -s https://anyonyx.com/SHA256SUMS | sha256sum`
3. Build this repository at the release commit (`cd web && npm ci && npm run build`) and compare your
   `dist/SHA256SUMS` with the live one. Builds are not yet guaranteed to be byte-for-byte reproducible across
   machines; reports of differences are welcome.

## Deployed on Elysium (chain 99901)

| Contract | Address |
| --- | --- |
| Hub | `0x792B8FdeC167Ea88eC3AC97cd3ef98c96b26E75A` |
| Account factory | `0xF31A6311253DC358E046C3e5158B1C3dbdf18B78` |
| Account implementation | `0xd1D24E3A4F3651daB5b56ABCE25396C416f667Df` |
| Paymaster | `0xC04988215bF315722297D5fE151DA767c2Ca95A0` |
| Fee collector | `0xFA92F632C34E2e536fe94C532704dc0F62E109a7` |
| Mailbox | `0x2Fe6Dc984A0406De84D49e7F2665e4c58Bc58d72` |
| Inheritance | `0x07FB59E5324f0bDa41eb35E078FC5fC87654186c` |
| Sealed OTC | `0xA09a00bD313b6abBAf6844bbA7d96c58a17b6BED` |
| Quantum Lifeboat | `0x2F814406115e35c1c17815AbD3266180Dc9A2A56` |
| Quantum Canary (contract) | `0x9719731709DE4d737a44d61665FA9590a1962a4B` |
| Canary address (same on every EVM chain) | `0xAc7d3B73Af3841dA7E70f753dc8DF6E19779bb08` |
| EntryPoint v0.7 | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` |
| **$ANYX token (official)** | `0x6b49bECB1D9558E670DEE26635daF04263F340d6` |
| Staking | `0x35e86932078E4e25177486a57B50E9C9E4d93983` |
| Montra pool id | `0x37ad0d81f2fafd7b70d0b72054db9bf1d7f0e0b2fa8810b80eb951cb72c16c45` |

These are the v3 contracts (deployed 2026-12-05; the Lifeboat on 2026-12-06). $ANYX trades on [Montra](https://montramarkets.xyz/token/0x6b49becb1d9558e670dee26635daf04263f340d6);
any other address using the name is not ours. Its Montra creator fees go to the wallet that launched the pool, so the
fee collector is funded by account fees. Machine-readable copies, earlier versions included, live in
[contracts/deployments/](contracts/deployments/).

## Security

Found a problem? Please report it privately by direct message to [@anyonyxhq](https://x.com/anyonyxhq) before
publishing it.

## License

[MIT](LICENSE). Third-party libraries under `contracts/lib/` keep their own licenses.
