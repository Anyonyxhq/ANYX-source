#!/usr/bin/env -S npx tsx
/**
 * Quantum Elysium MCP server (stdio).
 *
 * Lets an AI agent read Elysium / Montra / Quantum Account state, and act through a LIMITED post-quantum session
 * key: the server holds only a session phrase, never the owner's phrase. Limits are enforced on-chain by the
 * account (target whitelist, per-call and lifetime HYPE caps, expiry) and again locally (see config.ts).
 *
 *   npx tsx src/server.ts [--config path/to/config.json]
 *
 * stdout is the MCP channel; all logs go to stderr.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Address } from "viem";
import { loadConfig, publicConfig } from "./config.js";
import { makeClient, assertChain, loadDeployment, loadTokenDeployment } from "./chain.js";
import { Reads } from "./reads.js";
import { Agent, jsonText, type Action } from "./agent.js";

const log = (s: string) => process.stderr.write(`[quantum-elysium-mcp] ${s}\n`);

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "an 0x-prefixed 20-byte address");
const decimal = z.string().regex(/^\d+(\.\d+)?$/, "a positive decimal number as a string, e.g. \"0.05\"");

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (v: unknown): ToolResult => ({ content: [{ type: "text", text: jsonText(v) }] });
const fail = (e: unknown): ToolResult => ({
  content: [{ type: "text", text: jsonText({ error: e instanceof Error ? e.message.split("\n")[0] : String(e) }) }],
  isError: true,
});
const wrap =
  <A,>(f: (a: A) => Promise<unknown>) =>
  async (a: A): Promise<ToolResult> => {
    try {
      return ok(await f(a));
    } catch (e) {
      return fail(e);
    }
  };

export async function createServer(argv = process.argv.slice(2)) {
  const cfg = loadConfig(argv);
  const client = makeClient(cfg);
  await assertChain(client, cfg);
  const dep = loadDeployment(cfg.deploymentFile);
  const tok = loadTokenDeployment(cfg.tokenDeploymentFile);
  const reads = new Reads(cfg, client, dep, tok);
  const agent = await Agent.init(cfg, client, dep, log);

  const server = new McpServer({ name: "quantum-elysium", version: "0.1.0" });
  const RO = { readOnlyHint: true, openWorldHint: true } as const;
  const ACT = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

  // ───────────── read-only ─────────────
  server.registerTool(
    "canary_status",
    {
      title: "Quantum Canary status",
      description: "Quantum Canary: canary address balance vs floor, bounty in HYPE, and whether Q-Day mode (secp256k1 broken) is on.",
      annotations: RO,
    },
    wrap(() => reads.canary()),
  );
  server.registerTool(
    "exposure_check",
    {
      title: "Quantum exposure check",
      description:
        "Checks whether an address's secp256k1 public key is already exposed on-chain (it has sent a transaction) on Elysium, HyperEVM, Ethereum, Arbitrum and Base.",
      inputSchema: { address },
      annotations: RO,
    },
    wrap(({ address }: { address: string }) => reads.exposure(address as Address)),
  );
  server.registerTool(
    "token_info",
    {
      title: "Montra token info",
      description: "Montra token: name, symbol, supply, Montra API market data (price, market cap, volume, holders) and an on-chain spot quote.",
      inputSchema: { token: address },
      annotations: RO,
    },
    wrap(({ token }: { token: string }) => reads.tokenInfo(token as Address)),
  );
  server.registerTool(
    "token_quote",
    {
      title: "Montra swap quote",
      description:
        "Exact quote for a Montra HYPE-pair swap, simulated on the live pool. side=buy: amount is HYPE in. side=sell: amount is tokens in, and the holder (default: the configured account) must own them.",
      inputSchema: { token: address, side: z.enum(["buy", "sell"]), amount: decimal, holder: address.optional() },
      annotations: RO,
    },
    wrap(({ token, side, amount, holder }: { token: string; side: "buy" | "sell"; amount: string; holder?: string }) =>
      reads.quote(token as Address, side, amount, holder as Address | undefined),
    ),
  );
  server.registerTool(
    "token_holders",
    {
      title: "Montra token holders",
      description: "Top holders of a Montra token (from the Montra API).",
      inputSchema: { token: address, limit: z.number().int().min(1).max(200).default(20) },
      annotations: RO,
    },
    wrap(({ token, limit }: { token: string; limit: number }) => reads.holders(token as Address, limit)),
  );
  server.registerTool(
    "account_info",
    {
      title: "Quantum Account info",
      description:
        "A Quantum Account's HYPE balance, deployed?, staking tier and stake, master one-time keys left, guardians and agent sessions. Defaults to the configured account.",
      inputSchema: { address: address.optional() },
      annotations: RO,
    },
    wrap(({ address }: { address?: string }) => reads.accountInfo(address as Address | undefined)),
  );
  server.registerTool(
    "flywheel_stats",
    {
      title: "FeeCollector / flywheel stats",
      description: "Keyless FeeCollector: Montra fees claimed, buyback-and-burn totals, staker/canary/ops payouts, split, tier thresholds, staking totals.",
      annotations: RO,
    },
    wrap(() => reads.flywheel()),
  );
  server.registerTool(
    "relayer_health",
    {
      title: "Relayer health",
      description: "Health of the configured gas relayer (its key only pays gas and has no authority over accounts).",
      annotations: RO,
    },
    wrap(() => reads.relayerHealth()),
  );
  server.registerTool(
    "server_config",
    {
      title: "Server configuration",
      description: "This server's non-secret configuration: network, submission mode, account and local guardrails.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async () => publicConfig(cfg)),
  );

  // ───────────── session-key actions ─────────────
  if (agent.hasSession) {
    const dryRun = z.boolean().default(false).describe("true: only return the preview, never sign");
    const slippageBps = z.number().int().min(0).max(5000).optional().describe("max slippage in basis points (default from config)");

    server.registerTool(
      "session_status",
      {
        title: "Session budget and expiry",
        description: "The agent session: active?, expiry, per-call cap (on-chain and local), remaining HYPE budget, whitelisted targets, one-time keys left.",
        annotations: RO,
      },
      wrap(() => agent.status()),
    );
    server.registerTool(
      "send_hype",
      {
        title: "Send HYPE (session key)",
        description:
          "Sends HYPE from the Quantum Account with the session key. The recipient must be a whitelisted session target. Returns a preview (and a confirmationId if confirmation is required).",
        inputSchema: { to: address, amountHype: decimal, dryRun },
        annotations: ACT,
      },
      wrap(({ to, amountHype, dryRun }: { to: string; amountHype: string; dryRun: boolean }) =>
        agent.request({ kind: "send", to: to as Address, amountHype }, dryRun),
      ),
    );
    server.registerTool(
      "buy_token",
      {
        title: "Buy a Montra token (session key)",
        description:
          "Buys a Montra HYPE-pair token with HYPE from the Quantum Account (LaunchRouter.swapExactIn, output to the account). Needs the router whitelisted. min output is locked from an exact quote.",
        inputSchema: { token: address, amountHype: decimal, slippageBps, dryRun },
        annotations: ACT,
      },
      wrap(({ token, amountHype, slippageBps, dryRun }: { token: string; amountHype: string; slippageBps?: number; dryRun: boolean }) =>
        agent.request({ kind: "buy", token: token as Address, amountHype, slippageBps }, dryRun),
      ),
    );
    server.registerTool(
      "sell_token",
      {
        title: "Sell a Montra token (session key)",
        description:
          'Sells a Montra token for HYPE (exact approve + swapExactIn in one batch, HYPE to the account). Needs BOTH the token and the router whitelisted. amount is a token amount or "all".',
        inputSchema: { token: address, amount: z.union([decimal, z.literal("all")]), slippageBps, dryRun },
        annotations: ACT,
      },
      wrap(({ token, amount, slippageBps, dryRun }: { token: string; amount: string; slippageBps?: number; dryRun: boolean }) =>
        agent.request({ kind: "sell", token: token as Address, amount, slippageBps } as Action, dryRun),
      ),
    );
    server.registerTool(
      "confirm_action",
      {
        title: "Confirm a previewed action",
        description:
          "Signs and sends an action previewed earlier, by its confirmationId (single use, expires). All guardrails are re-checked; the min output is the one shown in the preview.",
        inputSchema: { confirmationId: z.string().uuid() },
        annotations: ACT,
      },
      wrap(({ confirmationId }: { confirmationId: string }) => agent.confirm(confirmationId)),
    );
  }

  return { server, cfg, agent };
}

async function main() {
  const { server, cfg, agent } = await createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`ready on stdio: chain ${cfg.chainId} via ${cfg.rpcUrl}, ${agent.hasSession ? `session key for ${cfg.account}, submit=${cfg.submit}` : "read-only"}`);
  const stop = () => {
    agent.session?.release();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdin.on("close", stop);
}

main().catch((e) => {
  log(`fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
