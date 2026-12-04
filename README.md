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
| **Exposure tools** | A scanner for any address across five EVM chains, and an index of how much Montra token supply sits behind already-public keys. |

## Repository

```text
contracts/   Foundry: pq/ (QWOTS), account/, canary/, hub/, inheritance/, staking/, fees/, paymaster/, mailbox/, otc/, shield/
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
| Hub | `0x1796428e16DF32323afbf43C3b0cAdBaB73F5F2F` |
| Account factory | `0x2C4E369f9104B8b62A79c09F04A9136Ed201516f` |
| Account implementation | `0x959de1C6384515c0AacdA073F23728C2003e571A` |
| Paymaster | `0x52aeADb0182575C9d9bF79E8D0041B073D2bcf47` |
| Fee collector | `0xeCD20feDB6BED3Aeca3e553604D34898091660c4` |
| Mailbox | `0xa48b8e65021F75343b3027638F5DcF510D9FfFA2` |
| Inheritance | `0x91315FDF1ED9E9aB3dd5a9E659FC1f8AcA53e5eb` |
| Sealed OTC | `0x276383fA27b8F5BE8D4720486aCcFf310B7F7b9B` |
| Quantum Canary (contract) | `0x3a8C083B9A64192343A48dC78c1813869Ff54989` |
| Canary address (same on every EVM chain) | `0xAc7d3B73Af3841dA7E70f753dc8DF6E19779bb08` |
| EntryPoint v0.7 | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` |

The $ANYX token, staking and pool addresses are published at the Montra launch. Machine-readable copies live in
[contracts/deployments/](contracts/deployments/).

## Security

Found a problem? Please report it privately by direct message to [@anyonyxhq](https://x.com/anyonyxhq) before
publishing it.

## License

[MIT](LICENSE). Third-party libraries under `contracts/lib/` keep their own licenses.
