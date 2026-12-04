/**
 * Owner-side helper: creates an agent session for a Quantum Account in one step.
 *
 *   npx tsx scripts/setup-session.ts --owner-phrase-file <file> --session-phrase-out <file> \
 *       --valid-for 7d --max-per-call 0.5 --max-total 5 --tokens 0xTOKEN[,0xTOKEN2] [--targets 0xA,0xB] \
 *       [--config config.json] [--send]
 *
 * 1. Reads the OWNER's 24-word phrase from a file (never from argv or env values).
 * 2. Generates a fresh SESSION phrase, writes it to --session-phrase-out (refuses to overwrite, mode 0600), and
 *    derives the session tree from it (the same derivation the MCP server uses).
 * 3. Builds the PQ-signed owner op `execute(account, 0, addSession(root, pubSeed, validUntil, maxPerCall, maxTotal,
 *    targets))`. Without --send it only prints the details and the unsigned callData (no one-time key is used).
 *    With --send it signs with the owner's tree and submits via the relayer, or handleOps with the gas wallet when
 *    the config says submit "direct".
 *
 * --tokens T adds T and the Montra LaunchRouter as targets (buy needs the router; sell needs the token AND the
 * router, because it batches token.approve(router) + router.swapExactIn). --montra adds only the router (buy only).
 * Other flags: --valid-until <unix seconds>, --height <n> (session tree height, default 10), --salt <n> (account
 * salt, default 0), --account <addr> (check the derived address), --owner-state <file> (owner leaf store, default <stateDir>/owner-state.json).
 */
import { writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { encodeFunctionData, formatEther, getAddress, parseEther, type Address, type Hex } from "viem";
import { masterFromMnemonic, newMnemonic } from "../../sdk/src/seed.js";
import { QuantumWallet, encodeExecute, submitToRelayer } from "../../sdk/src/account.js";
import { quantumAccountAbi, quantumHubAbi } from "../../sdk/src/abi.js";
import { loadConfig, readSecretFile } from "../src/config.js";
import { makeClient, assertChain, loadDeployment } from "../src/chain.js";
import { FileKeyStore } from "../src/state.js";
import { sessionTreeFromPhrase } from "../src/session.js";
import { rootOf, toHex } from "../../sdk/src/qwots.js";
import { makeSubmitter, waitForOp, simulateExecution, reason } from "../src/ops.js";
import { ROUTER } from "../src/montra.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? "" : v;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const die = (m: string): never => {
  console.error(`error: ${m}`);
  process.exit(1);
};

function duration(s: string): number {
  const m = /^(\d+)([smhd])$/.exec(s);
  if (!m) die(`--valid-for must look like 3600s, 30m, 12h or 7d`);
  return Number(m![1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m![2] as "s" | "m" | "h" | "d"];
}

async function main() {
  const cfg = loadConfig(process.argv.slice(2));
  const ownerFile = arg("owner-phrase-file") ?? process.env.QE_OWNER_PHRASE_FILE ?? die("--owner-phrase-file is required");
  const outFile = arg("session-phrase-out") ?? die("--session-phrase-out is required");
  if (existsSync(outFile!)) die(`${outFile} already exists: refusing to overwrite a session phrase`);
  const height = Number(arg("height") ?? cfg.sessionHeight);
  const maxPerCall = parseEther(arg("max-per-call") ?? die("--max-per-call <HYPE> is required"));
  const maxTotal = parseEther(arg("max-total") ?? die("--max-total <HYPE> is required"));
  if (maxPerCall > maxTotal) die("--max-per-call is larger than --max-total");

  const client = makeClient(cfg);
  await assertChain(client, cfg);
  const dep = loadDeployment(cfg.deploymentFile);
  const now = Number((await client.getBlock()).timestamp);
  const validUntil = arg("valid-until") ? Number(arg("valid-until")) : arg("valid-for") ? now + duration(arg("valid-for")!) : die("--valid-for or --valid-until is required (a session must expire)");
  if (!(validUntil > now)) die("validUntil is in the past");

  const targets = new Set<Address>();
  for (const t of (arg("targets") ?? "").split(",").filter(Boolean)) targets.add(getAddress(t.trim()));
  const tokens = (arg("tokens") ?? "").split(",").filter(Boolean).map((t) => getAddress(t.trim()));
  for (const t of tokens) targets.add(t);
  if (tokens.length || flag("montra")) targets.add(ROUTER);
  if (targets.size === 0) die("no targets: pass --tokens, --montra and/or --targets");

  // Owner wallet (master tree). Its leaf store is a file, so owner one-time keys are never reused across runs.
  const owner = readSecretFile(resolve(ownerFile!), "owner phrase");
  const master = masterFromMnemonic(owner);
  const salt = BigInt(arg("salt") ?? 0);
  const t0 = Date.now();
  // One file holds the owner tree cache (public leaves) and the leaf high-water marks, keyed by account and root.
  const ownerStore = new FileKeyStore(resolve(arg("owner-state") ?? join(cfg.stateDir, "owner-state.json")));
  const w = await QuantumWallet.create(master, { client: client as any, deployment: dep, store: ownerStore, salt });
  const account = w.address;
  if (arg("account") && getAddress(arg("account")!) !== account) die(`the owner phrase controls ${account}, not ${arg("account")}`);
  if (targets.has(account)) die("the account itself cannot be a session target");
  console.error(`owner account ${account} (owner tree ready in ${Date.now() - t0} ms)`);

  // Session phrase + tree.
  const phrase = newMnemonic();
  writeFileSync(outFile!, phrase + "\n", { flag: "wx", mode: 0o600 });
  const tree = sessionTreeFromPhrase(phrase, height, new FileKeyStore(join(cfg.stateDir, "tree-cache.json")));
  const root = toHex(rootOf(tree));
  const pubSeed = toHex(tree.pubSeed);

  const inner = encodeFunctionData({
    abi: quantumAccountAbi,
    functionName: "addSession",
    args: [root, pubSeed, validUntil, maxPerCall, maxTotal, [...targets]],
  });
  const callData = encodeExecute(account, 0n, inner);

  const summary = {
    account,
    sessionRoot: root,
    sessionPubSeed: pubSeed,
    sessionTreeHeight: height,
    oneTimeKeys: 1 << height,
    validUntil,
    validUntilIso: new Date(validUntil * 1000).toISOString(),
    maxValuePerCallHype: formatEther(maxPerCall),
    maxTotalValueHype: formatEther(maxTotal),
    targets: [...targets],
    sessionPhraseFile: resolve(outFile!),
    callData,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (tokens.length) {
    console.error(
      "WARNING: a whitelisted token lets the session key call ANY function on that token, including transfer() and " +
        "approve() of the account's whole balance of it. Whitelist only what the agent may risk.",
    );
  }

  const tier = Number(await client.readContract({ address: dep.hub, abi: quantumHubAbi, functionName: "tierOf", args: [account] }));
  if (tier < 2) console.error(`WARNING: the account is tier ${tier}; addSession needs tier 2 (stake >= the tier-2 threshold first).`);

  if (!flag("send")) {
    console.error("Not sent (no --send). Submit the callData above as an owner op, or rerun with --send.");
    return;
  }
  const sim = await simulateExecution(client, account, callData);
  if (!sim.ok) die(`addSession would revert: ${sim.error}`);
  const op = await w.sign(await w.buildOp(callData));
  const userOpHash = await w.userOpHash(op);
  let txHash: Hex;
  if (cfg.submit === "direct") txHash = await makeSubmitter(cfg, client).submit(op);
  else txHash = (await submitToRelayer(cfg.relayerUrl, op)).txHash;
  const res = await waitForOp(client, txHash, userOpHash);
  console.log(JSON.stringify({ addSession: res }, null, 2));
  if (!res.success) die(`addSession failed: ${res.revertReason ?? "unknown"}`);

  console.error("\nMCP server config (put it in a JSON file and pass --config, or use the env vars in mcp/README.md):");
  console.log(
    JSON.stringify(
      {
        rpcUrl: cfg.rpcUrl,
        chainId: cfg.chainId,
        deploymentFile: cfg.deploymentFile,
        relayerUrl: cfg.relayerUrl,
        submit: "relayer",
        account,
        sessionPhraseFile: resolve(outFile!),
        sessionHeight: height,
        limits: { maxValuePerCallHype: formatEther(maxPerCall), allowedTokens: tokens.length ? tokens : undefined, confirm: "required" },
      },
      null,
      2,
    ),
  );
}

main().catch((e) => die(reason(e)));
