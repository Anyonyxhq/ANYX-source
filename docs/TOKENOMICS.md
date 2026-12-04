# Token Utility & Flywheel

> Brand **ANYONYX ($ANYX)**. The name and ticker are fixed at the Montra launch and cannot change afterwards.

## Launch

| | |
|---|---|
| Venue | [Montra](https://montramarkets.xyz) on Elysium (chain 99901) |
| Pair | HYPE (native) |
| Mechanics | One Uniswap v4 pool; the whole supply sits in one locked position from block 1. No bonding-curve migration and no LP to rug. |
| Supply | 1,000,000,000. Montra tokens have no owner, no mint and no tax, and supply can only fall (burns). |
| Pool fee | 2% per trade (Montra config **26**): 1.6% to the creator side (1.3% past the LP line), 0.4% to Montra protocol. Can only be lowered (floor 1.1%), never raised. |
| Anti-snipe | Buys start at a 99% fee that falls linearly to 2% over 5 minutes. The excess goes to the creator side. |
| Creator-fee recipient | **`FeeCollector`**, a contract that nobody holds a key to. |

## Where the money comes from (all paid in HYPE)

1. **Montra creator fees** on every trade of the token, live from the first second.
2. **Per-operation fee** on Quantum Accounts: 0.0001 HYPE (hard cap 0.001), waived at tier 2+.
3. **Sealed-message fee**: 0.00005 HYPE, free at tier 1+.

## Where it goes: `FeeCollector.distribute()` (permissionless)

| Share | Destination | Why |
|---|---|---|
| **50%** | Buyback reserve → `buyback()` buys the token on its own Montra pool and sends it to `0x…dEaD` | Supply only goes down |
| **30%** | `QuantumStaking`: real yield in **HYPE**, pro rata to stakers | Holding the token pays |
| **10%** | **Quantum Canary** bounty | The Q-Day alarm grows with usage |
| **10%** | Operations treasury (a Quantum Account) | Audits, infrastructure, relayer gas |

- Caps in code: stakers ≤ 60%, canary ≤ 20%, ops ≤ 30%. Any change sits in a **48-hour public timelock**.
- Buybacks: at most 1 HYPE per call and one call every 12 s. A buyback reverts if it would move the price by more than 1%. With a 2% pool fee each way, sandwiching that does not pay.
- Anyone can call `claimMontraFees`, `distribute` and `buyback`, so a keeper bot can run them. The caller's key only pays gas.

## What the token does: stake from your Quantum Account

| Tier | Stake | Unlocks |
|---|---|---|
| 0 | – | Full Quantum Account (zero-ECDSA, trade any Montra token). 0.0001 HYPE per operation. |
| 1 | ≥ 100,000 | 50% off the operation fee · free ML-KEM sealed messages |
| 2 | ≥ 1,000,000 | **No operation fee** · **AI/bot agent session keys** (own PQ key tree, target whitelist, per-call and lifetime HYPE limits, expiry) · "Q-Secured" badge |
| 3 | ≥ 5,000,000 | Everything above + **gasless** operations through the QuantumPaymaster (0.02 HYPE of gas per day) |

All tiers also earn the stakers' 30% share in HYPE. Unstaking has a 7-day cooldown, and cooling-down tokens neither count for tiers nor earn yield, which blocks flash-staking. Tier thresholds live in `QuantumHub` and change only through the 48-hour timelock, so they can follow the token's price.

## The loop

```
trading on Montra ──2% fee──► FeeCollector (keyless)
      ▲                          │ 50% buyback → burn   (supply ↓)
      │                          │ 30% → stakers in HYPE (stake to earn + unlock tiers)
 more Quantum Accounts ◄─────────┤ 10% → Canary bounty  (bigger, more visible alarm)
 (op fees, stake demand)         │ 10% → ops treasury   (audits, relayer, growth)
```

## Note

Revenue sharing with token holders can raise regulatory questions in some jurisdictions. The stakers' share can be set to 0% through the timelock, in which case the token's utility is the fee waivers, agent keys and gasless tier, plus buyback-and-burn. Get legal advice before you publish yield figures.
