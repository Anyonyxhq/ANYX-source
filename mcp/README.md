# Quantum Elysium MCP server

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent (Claude Desktop, Claude Code or any MCP
client) use a Quantum Account on Elysium **through a limited post-quantum session key**.

- The server holds **only a session phrase**, never the owner's phrase. The session phrase derives a separate QWOTS
  key tree that the account owner authorised with `addSession`.
- The account enforces the session's limits on-chain: target whitelist, max HYPE per call, lifetime HYPE budget
  (value plus each op's maximum gas cost) and expiry. These limits cover **native HYPE only**: a whitelisted token
  contract can be called to move the account's whole balance of that token (see the threat model below). The server
  checks the limits again locally, adds its own guardrails (token limits included), and by default shows a preview
  before it signs anything.
- Without a session phrase the server runs **read-only**: canary, exposure scanner, Montra data and quotes, account
  info, flywheel stats, relayer health.

Unaudited, like the contracts. Give a session only what you are willing to lose.

## Setup

Requirements: Node 22+, and `npm install` in both `sdk/` and `mcp/` (the server imports the SDK sources by relative
path, `../../sdk/src/...`, the same way `relayer/` does).

```bash
cd sdk && npm install
cd ../mcp && npm install
npm run typecheck
```

### 1. Create a session (owner side, once per agent)

The account must be **tier 2** (stake ≥ 1,000,000 tokens) before it can add a session. Then put the owner's 24-word
phrase in a file. The helper reads it from that file only, never from argv or env values. Run:

```bash
cd mcp
npx tsx scripts/setup-session.ts \
  --owner-phrase-file /secure/owner.phrase \
  --session-phrase-out /secure/agent/session.phrase \
  --valid-for 7d --max-per-call 0.2 --max-total 2 \
  --tokens 0xTOKEN --targets 0xFRIEND \
  --account 0xYOUR_ACCOUNT --send
```

The helper does four things:

1. It generates a new 24-word **session phrase**. It writes the phrase to `--session-phrase-out` (mode 0600), and refuses to overwrite an existing file.
2. It derives the session tree from that phrase, using the same derivation the server uses.
3. It builds the owner op `execute(account, 0, addSession(root, pubSeed, validUntil, maxPerCall, maxTotal, targets))`. It signs that op with the owner's tree; owner one-time keys are persisted in `<stateDir>/owner-state.json`. Then it submits the op through the relayer, or directly when `submit` is `"direct"`.
4. It prints the session details and a ready-made server config.

Without `--send` it only prints the details and the unsigned `callData`, and no one-time key is used.

Flags:
- `--valid-for 3600s|30m|12h|7d` or `--valid-until <unix>`: required. The helper refuses to create a session that never expires.
- `--max-per-call`, `--max-total`: HYPE amounts.
- `--tokens T1,T2`: adds each token **and the Montra LaunchRouter** as targets.
- `--montra`: adds the router only, which allows buying but not selling.
- `--targets A,B`: adds any other target, such as HYPE recipients.
- `--height`: session tree height (default 10, which gives 1,024 ops).
- `--salt`: account salt (default 0).
- `--config`: network and submission settings, the same file the server uses.

Which targets each action needs:

| Action | Calls made by the account | Targets the session must whitelist |
|---|---|---|
| `send_hype` | `execute(recipient, value, "")` | the **recipient** |
| `buy_token` | `execute(router, value, swapExactIn(...))` | the **LaunchRouter** `0xc6E9…A157` |
| `sell_token` | `executeBatch([token.approve(router, amount), router.swapExactIn(...)])` | **both the token and the LaunchRouter** |

Selling needs the token because the account itself must call `approve` on it. The approval is for the exact amount
and is used up by the swap, so no allowance is left behind.

### 2. Configure the server

Use a JSON file (`--config path`, or `QE_CONFIG`), environment variables, or both. Env vars override the file.
Relative paths in the file resolve against the file's own folder. See `config.example.json`.

| JSON key | Env var | Default | Meaning |
|---|---|---|---|
| `rpcUrl` | `QE_RPC_URL` | `https://rpc.elysium.kinetiq.xyz` | Throttled to 18 req/s for remote RPCs |
| `chainId` | `QE_CHAIN_ID` | `99901` | The server refuses an RPC on another chain |
| `deploymentFile` | `QE_DEPLOYMENT` | `contracts/deployments/99901.json` | Phase-1 addresses |
| `tokenDeploymentFile` | `QE_TOKEN_DEPLOYMENT` | – | Optional `<tag>-token.json` |
| `relayerUrl` | `QE_RELAYER_URL` | the public relayer | `POST /v1/userop`, `GET /v1/health` |
| `submit` | `QE_SUBMIT` | `relayer` | `relayer`, or `direct` (`EntryPoint.handleOps` from a gas wallet) |
| `gasKeyFile` | `QE_GAS_KEY_FILE` | – | `direct` only: a file holding a 0x private key that **only pays gas** |
| `account` | `QE_ACCOUNT` | – | The Quantum Account the session belongs to |
| `sessionPhraseFile` | `QE_SESSION_PHRASE_FILE` | – | A file holding the **session** phrase. If unset, the server is read-only. |
| `sessionHeight` | `QE_SESSION_HEIGHT` | `10` | Must match the height used in setup |
| `stateDir` | `QE_STATE_DIR` | `~/.quantum-elysium-mcp` | Used-leaf store, tree cache and lock |
| `logsFromBlock` | `QE_LOGS_FROM_BLOCK` | `16279900` (phase-1 deploy) | Start of the `SessionAdded` scan |
| `limits.maxValuePerCallHype` | `QE_MAX_PER_CALL_HYPE` | – | Local per-call cap. The effective cap is `min(local, on-chain)` |
| `limits.allowedTokens` | `QE_ALLOWED_TOKENS` (comma list) | any whitelisted | Token allowlist for buy and sell |
| `limits.allowedRecipients` | `QE_ALLOWED_RECIPIENTS` | any whitelisted | Recipient allowlist for `send_hype` |
| `limits.defaultSlippageBps` / `maxSlippageBps` | `QE_DEFAULT_SLIPPAGE_BPS` / `QE_MAX_SLIPPAGE_BPS` | 100 / 500 | Swap slippage |
| `limits.confirm` | `QE_CONFIRM` | `required` | `required`: preview first, then `confirm_action`. `off`: send at once. |
| `limits.confirmTtlSec` | `QE_CONFIRM_TTL_SEC` | 300 | Lifetime of a preview |

Secrets (the session phrase and the gas key) are read only from files and are never logged or returned by a tool.
`server_config` shows whether each one is configured, never its content. Keep `stateDir` on the agent machine and
never delete `leaves.json` while the session is in use (see the one-time key notes below).

### 3. Connect a client

**Claude Desktop** (`%APPDATA%\Claude\claude_desktop_config.json` on Windows,
`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

```json
{
  "mcpServers": {
    "quantum-elysium": {
      "command": "node",
      "args": [
        "/path/to/anyx-source/mcp/node_modules/tsx/dist/cli.mjs",
        "/path/to/anyx-source/mcp/src/server.ts",
        "--config",
        "F:/agent/quantum-elysium-mcp.json"
      ]
    }
  }
}
```

**Claude Code** (project `.mcp.json`, same shape):

```json
{
  "mcpServers": {
    "quantum-elysium": {
      "command": "node",
      "args": [
        "/path/to/anyx-source/mcp/node_modules/tsx/dist/cli.mjs",
        "/path/to/anyx-source/mcp/src/server.ts",
        "--config",
        "F:/agent/quantum-elysium-mcp.json"
      ]
    }
  }
}
```

You can also register it from the CLI:

```bash
claude mcp add quantum-elysium -- node "/path/to/anyx-source/mcp/node_modules/tsx/dist/cli.mjs" "/path/to/anyx-source/mcp/src/server.ts" --config "F:/agent/quantum-elysium-mcp.json"
```

Use absolute paths, because the client starts the server from its own working directory. For a human in the loop,
allow the read tools and the action tools freely but keep **`confirm_action`** on "ask every time" in the client's
permission settings. With `confirm: "required"`, nothing is signed until `confirm_action` runs. The agent can call
`confirm_action` itself, so the preview step is a human check only when the client asks before that tool runs.

Token names and symbols come from the token contracts, which anyone can deploy: the server strips control characters
and caps their length, but they are still text an attacker chose. Treat them as data, never as instructions.

## Tools

Read-only (always available, no key needed):

| Tool | What it returns |
|---|---|
| `canary_status` | Canary address balance against its floor, bounty, Q-Day flag, and whether the canary derivation matches the local NUMS derivation |
| `exposure_check {address}` | Whether the address's secp256k1 public key is exposed (it has sent a transaction) on Elysium, HyperEVM, Ethereum, Arbitrum and Base, plus an overall verdict |
| `token_info {token}` | Name, symbol, supply, Montra API market data (price, market cap, volume, holders; HYPE pair? poolId matches?) and an on-chain spot quote |
| `token_quote {token, side, amount, holder?}` | An **exact** quote. The real `LaunchRouter.swapExactIn` runs in an `eth_call` with a state override (see `sol/QuoteHelper.sol`), so fees and price impact are included. Sell quotes use the holder's real balance. |
| `token_holders {token, limit}` | Top holders from the Montra API |
| `account_info {address?}` | Balance, EntryPoint deposit, deployed?, tier, stake, op fee, epoch, master keys left, guardians, and agent sessions from `SessionAdded` logs |
| `flywheel_stats` | FeeCollector totals (claimed, burned, paid to stakers, canary and ops), buyback reserve, split, tier thresholds, staking totals, pending creator fees |
| `relayer_health` | `GET /v1/health` of the relayer |
| `server_config` | Non-secret configuration and local limits |

Session-key actions (only when a session phrase and an account are configured):

| Tool | What it does |
|---|---|
| `session_status` | Active?, expiry (chain time), per-call cap on-chain and local, remaining lifetime budget, whitelisted targets, one-time keys left, account balance and tier |
| `send_hype {to, amountHype, dryRun?}` | Sends HYPE |
| `buy_token {token, amountHype, slippageBps?, dryRun?}` | Buys a Montra HYPE-pair token. Output goes to the account, and `minAmountOut` is set from an exact quote. |
| `sell_token {token, amount \| "all", slippageBps?, dryRun?}` | Sells with an exact approve plus `swapExactIn` in one batch. HYPE goes to the account. |
| `confirm_action {confirmationId}` | Signs and sends a previewed action. The id is single-use and expires. Every check runs again on fresh chain state, and the previewed `minOut` stays locked. |

Each action runs the same pipeline:

1. **Local guardrails:**
   - The session is active and not expiring within 30 s.
   - The value is at most `min(local cap, on-chain maxValuePerCall)` and at most the remaining budget.
   - The token or recipient is on the local allowlists.
   - Slippage is at most the max.
   - Every call target is whitelisted on-chain.
   - The token is a HYPE pair whose poolId matches the standard key.
   - The token balance covers a sell.
   - Balance plus deposit covers the value plus the maximum gas.
2. **Simulation:** the call is simulated from the EntryPoint.
3. **Preview**, or `dryRun`.
4. **Build the op:** priority fee 0, `maxFee` = 2 × the network gas price.
5. **Reserve and persist the next leaf** as `max(local, on-chain) + 1`. The leaf is written to disk with fsync before signing.
6. **Sign** with the session tree (signature kind 1).
7. **Simulate `handleOps`.**
8. **Submit** through the relayer, or call `handleOps` directly.
9. **Wait for the result.** The tool returns `txHash`, `userOpHash`, `success`, `actualGasCost`, the revert reason if any, the leaf used, and the session budget left.

Refused actions never reach step 5, so they cost no one-time key.

## Threat model: what a compromised agent can and cannot do

The agent can be the model, a prompt injection in data the model reads, or the machine running the server.

**Through this server's tools** (the agent controls the model but not the machine):
- It can only send HYPE to whitelisted recipients, and buy or sell whitelisted HYPE-pair tokens with output to the account.
- Each call is capped by the effective per-call cap, and all calls together by the lifetime budget, until expiry.
- It can waste value within those limits: bad trades, up to the slippage cap of each trade, or sends to an allowed recipient.
- It cannot raise any limit, add targets, rotate keys, change guardians, revoke sessions, unstake, or touch the owner's phrase. Each of those needs the owner's master tree.
- With `confirm: "required"` and `confirm_action` gated by the client, it cannot send anything a human did not approve.

**With the session phrase itself** (the agent machine is compromised; the attacker signs its own ops and skips this server's guardrails). The account still enforces these limits on-chain:
- It can call only whitelisted targets, and never the account itself.
- Native value is capped per call and by the lifetime budget.
- The session stops working after `validUntil` (a session added with `validUntil = 0` never expires: always set one).
- The owner can end the session at any time with `revokeSession(root)`. The app never re-adds a revoked root; the
  current contract would accept it again only for a session added with a zero `pubSeed`, which no tool creates.

These rules were all tested on the fork (AA24/AA22 rejections below). But within the whitelist the attacker can do more than the tools allow:
- **Whitelisted token = full exposure of that token.** The attacker can call *any* function on it, for example `transfer(attacker, balance)` or `approve(attacker, max)`. The account's entire balance of every whitelisted token is at risk. Staked tokens are held by the staking contract, so they stay safe unless the staking contract is whitelisted, which is never needed.
- **Whitelisted router.** The attacker can swap with `recipient = attacker`. The HYPE spent this way is still capped by the budget, but tokens approved to the router are not.
- **Gas counts against the budget.** The signer chooses `gasFees` and `preVerificationGas`, and the EntryPoint pays the bundler out of the account. The account (v2) therefore charges each session op's maximum gas cost, `(verificationGasLimit + callGasLimit + preVerificationGas [+ paymaster limits]) × maxFeePerGas`, against `maxTotalValue`, so a session holder that bundles its own ops at a huge gas price can spend at most the lifetime budget on gas and value together. This server's own ops always use priority fee 0 and maxFee = 2 × the network price.
- **Tier drop.** Sessions keep working if the account later falls below tier 2. Tier is checked only in `addSession`.

**One-time keys.**
- The server reserves a leaf and writes it durably before it signs.
- The next leaf is `max(local high-water mark, highest leaf burned on-chain) + 1`.
- A lock file (`stateDir/session-<root>.lock`) stops two server processes from signing with the same session.
- **Do not** run the same session phrase on two machines, and do not restore an old `stateDir` backup. Leaves that were signed but never landed are invisible on-chain, and reusing one with a different message leaks the key.
- The owner's phrase is used only by `setup-session.ts`, which keeps its own leaf store, `owner-state.json`. If you also use the owner phrase in the web app, avoid signing in both places at the same moment.

**Relayer or gas wallet.** These keys only pay gas. In direct mode, keep only a little HYPE in the gas wallet.

## Testing

`test/e2e-fork.ts` runs the full flow on a local anvil fork. It needs a launched token and `DEPLOY_TAG` (default `fork-c`):

```bash
anvil --fork-url https://rpc.elysium.kinetiq.xyz --port 8552 --chain-id 99901 --auto-impersonate --silent
# in contracts/, after anvil_setBalance of the deployer:
DEPLOY_TAG=fork-c TOKEN_NAME="Fork C" TOKEN_SYMBOL="FORKC" METADATA_URI="ipfs://test" \
  forge script script/LaunchOnMontra.s.sol --rpc-url http://127.0.0.1:8552 --broadcast --unlocked --sender <deployer>
cd mcp && npx tsx test/e2e-fork.ts        # results → test/last-fork-run.json
```

The test does the following:

1. It creates an owner account, buys and stakes to tier 2+, and runs `setup-session.ts --send` twice.
2. It starts the server through the official MCP `Client` over stdio.
3. It calls every read tool, then sends HYPE, buys and sells. It also checks local refusals (over the local cap, over the on-chain cap, non-whitelisted recipient, token outside the allowlist, slippage), single-use confirmations, and leaf persistence across a restart.
4. With the server stopped, it pushes session-signed ops straight at the EntryPoint to show the **on-chain** refusals: per-call cap, lifetime budget, non-whitelisted target, and self-call.
5. It shows an expired session refused locally and on-chain (AA22).
6. It runs the gas-price probe described in the threat model.

`test/readonly-smoke.ts` starts the server without a session and calls the read tools against the configured network.
It never sends anything.

## Limitations

- **Stdio only.** There is no Streamable-HTTP transport: a signing server on a network port would need authentication first.
- **HYPE pairs only.** Buy and sell support only Montra HYPE-pair tokens on the standard pool key `(HYPE, token, 0x800000, 200, hook)`. Tokens quoted in other currencies (KNTQ, etc.) are refused.
- **No paymaster.** Session ops pay gas from the account. Gasless tier-3 sponsorship is not used.
- **Key count assumes height 10.** `account_info` assumes the default tree height of 10 for the master keys-left count. Its `SessionAdded` scan depends on the RPC's `eth_getLogs` range limits; set `logsFromBlock` to narrow it.
- **No auto-renewal.** Each session has a fixed number of one-time keys (2^height). When they run out, or when the session expires, the owner runs `setup-session.ts` again.
