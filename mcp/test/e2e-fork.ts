/**
 * End-to-end test of the MCP server on a LOCAL anvil fork of Elysium (never mainnet).
 *
 *   anvil --fork-url https://rpc.elysium.kinetiq.xyz --port 8552 --chain-id 99901 --auto-impersonate --silent
 *   (launch a test token with LaunchOnMontra, DEPLOY_TAG=fork-c)
 *   cd mcp && npx tsx test/e2e-fork.ts
 *
 * Flow: owner account (fresh phrase) → deploy + buy → stake to tier 2+ → scripts/setup-session.ts adds a session →
 * the MCP server is driven through the official MCP Client over stdio: read-only tools, send, buy, sell, local
 * refusals, confirmation reuse, restart persistence. Then, with the server stopped, ops signed by the same session
 * tree are pushed straight at the EntryPoint to show the ON-CHAIN refusals, and an expiring session is refused
 * both locally and on-chain. Submission is direct (handleOps from an anvil-funded gas wallet).
 */
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  createWalletClient,
  createPublicClient,
  createTestClient,
  http,
  parseEther,
  formatEther,
  encodeFunctionData,
  erc20Abi,
  pad,
  numberToHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { entryPoint07Abi } from "viem/account-abstraction";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { newMnemonic, masterFromMnemonic } from "../../sdk/src/seed.js";
import { QuantumWallet, encodeExecute, encodeBatch, type UserOp } from "../../sdk/src/account.js";
import { quantumHubAbi, quantumStakingAbi } from "../../sdk/src/abi.js";
import { elysium, EXTERNAL } from "../../sdk/src/addresses.js";
import { loadConfig } from "../src/config.js";
import { FileKeyStore } from "../src/state.js";
import { SessionKey, sessionTreeFromPhrase, readSession } from "../src/session.js";
import { buildSessionOp, makeSubmitter, simulateHandleOps, waitForOp } from "../src/ops.js";
import { ROUTER, swapCalldata } from "../src/montra.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP = resolve(HERE, "..");
const ROOT = resolve(MCP, "..");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8552";
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(RPC)) throw new Error("this test only runs against a local fork");
const TAG = process.env.DEPLOY_TAG ?? "fork-c";
const depFile = join(ROOT, "contracts/deployments", `${TAG}.json`);
const tokFile = join(ROOT, "contracts/deployments", `${TAG}-token.json`);
const dep = JSON.parse(readFileSync(depFile, "utf8"));
const tok = JSON.parse(readFileSync(tokFile, "utf8")) as { token: Address; staking: Address; poolId: Hex };
// anvil's default account #1 (public test key): pays gas for handleOps on the fork only.
const GAS_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const GAS_ADDR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;

const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const client = createPublicClient({ chain, transport: http(RPC) }) as PublicClient;
const test = createTestClient({ chain, mode: "anvil", transport: http(RPC) });

const dir = mkdtempSync(join(tmpdir(), "qe-mcp-e2e-"));
const results: Record<string, unknown>[] = [];
let failures = 0;
function check(name: string, cond: boolean, detail: Record<string, unknown> = {}) {
  results.push({ name, pass: cond, ...detail });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${Object.keys(detail).length ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures++;
}

async function chainNow() {
  return Number((await client.getBlock()).timestamp);
}

// ───────────── owner setup (the SDK's QuantumWallet, master key) ─────────────
async function ownerSend(w: QuantumWallet, callData: Hex, label: string) {
  const op = await w.sign(await w.buildOp(callData));
  const hash = await w.userOpHash(op);
  const sub = makeSubmitter(cfgFor("owner"), client);
  const tx = await sub.submit(op);
  const r = await waitForOp(client, tx, hash);
  check(`owner: ${label}`, r.success, { tx: r.txHash, gasCostHype: formatEther(BigInt(r.actualGasCostWei)) });
  if (!r.success) throw new Error(`${label} failed: ${r.revertReason}`);
}

function cfgFor(name: string, extra: Record<string, unknown> = {}, limits: Record<string, unknown> = {}) {
  const path = join(dir, `config-${name}.json`);
  writeFileSync(
    path,
    JSON.stringify(
      {
        rpcUrl: RPC,
        chainId: 99901,
        deploymentFile: depFile,
        tokenDeploymentFile: tokFile,
        submit: "direct",
        gasKeyFile: join(dir, "gas.key"),
        stateDir: join(dir, "state"),
        logsFromBlock: 0,
        ...extra,
        limits: { confirm: "required", ...limits },
      },
      null,
      2,
    ),
  );
  return loadConfig(["--config", path]);
}

function setupSession(args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/setup-session.ts", ...args], { cwd: MCP, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`setup-session failed:\n${r.stderr}\n${r.stdout}`);
  // stdout: summary JSON, then {addSession}, then the config JSON
  const objs: any[] = [];
  let depth = 0,
    start = -1;
  for (let i = 0; i < r.stdout.length; i++) {
    const c = r.stdout[i];
    if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) objs.push(JSON.parse(r.stdout.slice(start, i + 1)));
    }
  }
  return { summary: objs[0], addSession: objs[1]?.addSession, mcpConfig: objs[2], stderr: r.stderr };
}

// ───────────── MCP client helpers ─────────────
async function startMcp(configPath: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/server.ts", "--config", configPath],
    cwd: MCP,
    stderr: "pipe",
  });
  const c = new Client({ name: "e2e-fork-test", version: "0.1.0" });
  await c.connect(transport);
  return c;
}
async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await c.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const body = JSON.parse(r.content[0].text);
  return { isError: !!r.isError, body };
}

async function main() {
  console.log(`fork ${RPC}, block ${await client.getBlockNumber()}, temp dir ${dir}`);
  writeFileSync(join(dir, "gas.key"), GAS_KEY);
  await test.setBalance({ address: GAS_ADDR, value: parseEther("100") });

  // 1. Owner account: fresh phrase in a file, deploy + buy + stake.
  const ownerPhrase = newMnemonic();
  writeFileSync(join(dir, "owner.phrase"), ownerPhrase);
  const ownerStore = new FileKeyStore(join(dir, "state", "owner-state.json"));
  const w = await QuantumWallet.create(masterFromMnemonic(ownerPhrase), { client: client as any, deployment: dep, store: ownerStore });
  const A = w.address;
  console.log(`owner account ${A}`);
  await test.setBalance({ address: A, value: parseEther("200") });
  await test.increaseTime({ seconds: 301 }); // past the launch's anti-snipe window
  await test.mine({ blocks: 1 });
  const deadline = BigInt((await chainNow()) + 3600);
  await ownerSend(w, encodeExecute(ROUTER, parseEther("5"), swapCalldata(tok.token, "buy", parseEther("5"), 0n, A, deadline)), "deploy account + buy 5 HYPE of token");
  const bal = await client.readContract({ address: tok.token, abi: erc20Abi, functionName: "balanceOf", args: [A] });
  await ownerSend(
    w,
    encodeBatch([
      { target: tok.token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [tok.staking, bal] }) },
      { target: tok.staking, value: 0n, data: encodeFunctionData({ abi: quantumStakingAbi, functionName: "stake", args: [bal] }) },
    ]),
    `stake ${formatEther(bal)} tokens`,
  );
  const tier = Number(await client.readContract({ address: dep.hub, abi: quantumHubAbi, functionName: "tierOf", args: [A] }));
  check("account reaches tier >= 2", tier >= 2, { tier, staked: formatEther(bal) });

  // 2. Owner helper adds session A (send + buy + sell) and session B (router only, expires in 5 minutes).
  const friend = "0x000000000000000000000000000000000000bEEF" as Address;
  cfgFor("owner");
  const sA = setupSession([
    "--config", join(dir, "config-owner.json"),
    "--owner-phrase-file", join(dir, "owner.phrase"),
    "--session-phrase-out", join(dir, "session-a.phrase"),
    "--valid-for", "7d", "--max-per-call", "0.5", "--max-total", "2",
    "--tokens", tok.token, "--targets", friend, "--account", A, "--send",
  ]);
  check("setup-session: addSession A via owner PQ op", sA.addSession?.success === true, {
    tx: sA.addSession?.txHash,
    sessionRoot: sA.summary.sessionRoot,
    targets: sA.summary.targets,
    validUntil: sA.summary.validUntilIso,
  });
  const ownerPhraseLeaked = sA.stderr.includes(ownerPhrase.split(" ")[0] + " " + ownerPhrase.split(" ")[1]) || JSON.stringify(sA).includes(ownerPhrase);
  check("setup-session never prints the owner or session phrase", !ownerPhraseLeaked && !JSON.stringify(sA).includes(readFileSync(join(dir, "session-a.phrase"), "utf8").trim()));
  const sB = setupSession([
    "--config", join(dir, "config-owner.json"),
    "--owner-phrase-file", join(dir, "owner.phrase"),
    "--session-phrase-out", join(dir, "session-b.phrase"),
    "--valid-for", "300s", "--max-per-call", "0.5", "--max-total", "1", "--montra", "--send",
  ]);
  check("setup-session: addSession B (router only, 300 s)", sB.addSession?.success === true, { tx: sB.addSession?.txHash, validUntil: sB.summary.validUntilIso });

  // 3. MCP server A over stdio: local per-call cap 0.3 (< on-chain 0.5), token allowlist, confirmation required.
  const cfgA = cfgFor("a", { account: A, sessionPhraseFile: join(dir, "session-a.phrase") }, { maxValuePerCallHype: "0.3", allowedTokens: [tok.token] });
  void cfgA;
  let c = await startMcp(join(dir, "config-a.json"));
  const tools = (await c.listTools()).tools.map((t) => t.name);
  check("tools listed", tools.length === 14, { tools });

  const canary = await call(c, "canary_status");
  check("canary_status", !canary.isError && canary.body.derivationMatches === true, { qDay: canary.body.qDay, bountyHype: canary.body.bountyHype, floorHype: canary.body.floorHype });
  const expo = await call(c, "exposure_check", { address: "0x108e71197bEb6147a90e75Cfd5c9a797D7da21c2" });
  check("exposure_check (deployer EOA)", !expo.isError && !!expo.body.verdict, { verdict: expo.body.verdict });
  const info = await call(c, "account_info");
  check("account_info", !info.isError && info.body.deployed && info.body.tier >= 2 && Array.isArray(info.body.sessions) && info.body.sessions.length === 2, {
    tier: info.body.tier,
    sessions: Array.isArray(info.body.sessions) ? info.body.sessions.length : info.body.sessions,
    masterKeysLeft: info.body.masterKeysLeft,
  });
  const fly = await call(c, "flywheel_stats");
  check("flywheel_stats", !fly.isError && fly.body.hub?.utilityToken === tok.token, { totalMontraClaimedHype: fly.body.totalMontraClaimedHype, staking: fly.body.staking });
  const ti = await call(c, "token_info", { token: tok.token });
  const forkSymbol = await client.readContract({ address: tok.token, abi: erc20Abi, functionName: "symbol" });
  check("token_info (fork token, not in Montra API)", !ti.isError && ti.body.symbol === forkSymbol, { symbol: ti.body.symbol, onchainSpot: ti.body.onchainSpot, listed: ti.body.montra?.listed });
  const q = await call(c, "token_quote", { token: tok.token, side: "buy", amount: "0.25" });
  check("token_quote buy", !q.isError && BigInt(q.body.amountOutRaw) > 0n, { amountOut: q.body.amountOut });
  const holders = await call(c, "token_holders", { token: "0x5dc40ed2bfc50edaea60f46e725d2105b8e1193b", limit: 3 });
  check("token_holders (a live Montra token, API read)", !holders.isError, { count: holders.body.holders?.length });
  const rh = await call(c, "relayer_health");
  check("relayer_health (GET only)", !rh.isError && rh.body.ok === true, { chainId: rh.body.chainId });

  const st = await call(c, "session_status");
  check("session_status", !st.isError && st.body.active && st.body.local.effectivePerCallCapHype === "0.3", {
    onchain: st.body.onchain,
    effectiveCap: st.body.local.effectivePerCallCapHype,
    keysLeft: st.body.oneTimeKeysLeft,
  });

  // send
  const friendBefore = await client.getBalance({ address: friend });
  const p1 = await call(c, "send_hype", { to: friend, amountHype: "0.1" });
  check("send_hype returns a preview + confirmationId", !p1.isError && p1.body.mode === "preview" && !!p1.body.confirmationId, { preview: p1.body.preview?.calls });
  const x1 = await call(c, "confirm_action", { confirmationId: p1.body.confirmationId });
  const friendAfter = await client.getBalance({ address: friend });
  check("send_hype confirmed: 0.1 HYPE arrives", !x1.isError && x1.body.ok && friendAfter - friendBefore === parseEther("0.1"), {
    tx: x1.body.txHash, userOpHash: x1.body.userOpHash, success: x1.body.success, gasCostHype: x1.body.actualGasCostHype, leaf: x1.body.leaf, sessionRemainingHype: x1.body.sessionRemainingHype,
  });
  const reuse = await call(c, "confirm_action", { confirmationId: p1.body.confirmationId });
  check("a confirmationId is single-use", reuse.isError, { error: reuse.body.error });

  // buy
  const dry = await call(c, "buy_token", { token: tok.token, amountHype: "0.25", dryRun: true });
  check("buy_token dryRun returns only a preview", !dry.isError && dry.body.mode === "dry-run" && !dry.body.confirmationId, { expectedOut: dry.body.preview?.expectedOut, minOut: dry.body.preview?.minOut });
  const tokBefore = await client.readContract({ address: tok.token, abi: erc20Abi, functionName: "balanceOf", args: [A] });
  const p2 = await call(c, "buy_token", { token: tok.token, amountHype: "0.25", slippageBps: 200 });
  const x2 = await call(c, "confirm_action", { confirmationId: p2.body.confirmationId });
  const tokAfter = await client.readContract({ address: tok.token, abi: erc20Abi, functionName: "balanceOf", args: [A] });
  check("buy_token 0.25 HYPE", !x2.isError && x2.body.ok && tokAfter > tokBefore, {
    tx: x2.body.txHash, userOpHash: x2.body.userOpHash, received: formatEther(tokAfter - tokBefore), minOut: p2.body.preview?.minOut, gasCostHype: x2.body.actualGasCostHype, leaf: x2.body.leaf,
  });

  // sell half
  const half = formatEther((tokAfter - tokBefore) / 2n);
  const hypeBefore = await client.getBalance({ address: A });
  const p3 = await call(c, "sell_token", { token: tok.token, amount: half });
  const x3 = await call(c, "confirm_action", { confirmationId: p3.body.confirmationId });
  const hypeAfter = await client.getBalance({ address: A });
  const tokAfterSell = await client.readContract({ address: tok.token, abi: erc20Abi, functionName: "balanceOf", args: [A] });
  const allowance = await client.readContract({ address: tok.token, abi: erc20Abi, functionName: "allowance", args: [A, ROUTER] });
  check("sell_token (approve + swap batch)", !x3.isError && x3.body.ok && tokAfterSell < tokAfter, {
    tx: x3.body.txHash, userOpHash: x3.body.userOpHash, sold: half, expectedOutHype: p3.body.preview?.expectedOutHype, netHypeChange: formatEther(hypeAfter - hypeBefore), leftoverAllowance: allowance.toString(), leaf: x3.body.leaf,
  });

  // local refusals
  const over1 = await call(c, "send_hype", { to: friend, amountHype: "0.4" });
  check("local refusal: 0.4 HYPE > local cap 0.3 (on-chain cap 0.5)", over1.isError && /per-call cap/.test(over1.body.error), { error: over1.body.error });
  const over2 = await call(c, "buy_token", { token: tok.token, amountHype: "0.6" });
  check("local refusal: 0.6 HYPE > on-chain cap", over2.isError && /per-call cap/.test(over2.body.error), { error: over2.body.error });
  const notWl = await call(c, "send_hype", { to: "0x000000000000000000000000000000000000cafE", amountHype: "0.01" });
  check("local refusal: recipient not a whitelisted session target", notWl.isError && /whitelisted target/.test(notWl.body.error), { error: notWl.body.error });
  const notAllowed = await call(c, "buy_token", { token: "0x5dc40ed2bfc50edaea60f46e725d2105b8e1193b", amountHype: "0.01" });
  check("local refusal: token outside allowedTokens", notAllowed.isError && /allowedTokens/.test(notAllowed.body.error), { error: notAllowed.body.error });
  const slip = await call(c, "buy_token", { token: tok.token, amountHype: "0.01", slippageBps: 4000 });
  check("local refusal: slippage above max", slip.isError && /slippage/.test(slip.body.error), { error: slip.body.error });
  await c.close();

  // 4. Restart: leaves persist (the next op uses the next leaf, never a used one).
  const store = JSON.parse(readFileSync(join(dir, "state", "leaves.json"), "utf8"));
  const persisted = Number(Object.values(store)[0]);
  c = await startMcp(join(dir, "config-a.json"));
  const p4 = await call(c, "send_hype", { to: friend, amountHype: "0.05" });
  const x4 = await call(c, "confirm_action", { confirmationId: p4.body.confirmationId });
  check("after restart the next op uses leaf = persisted + 1", !x4.isError && x4.body.ok && x4.body.leaf === persisted + 1, { persistedLeaf: persisted, newLeaf: x4.body.leaf, tx: x4.body.txHash });
  await c.close();

  // 5. On-chain refusals: ops signed by session A's tree, bypassing the MCP guardrails, sent at the EntryPoint.
  const cfgDirect = loadConfig(["--config", join(dir, "config-a.json")]);
  const treeA = sessionTreeFromPhrase(readFileSync(join(dir, "session-a.phrase"), "utf8").trim(), 10, new FileKeyStore(join(dir, "state", "tree-cache.json")));
  const keyA = new SessionKey(treeA, A, client, new FileKeyStore(join(dir, "state", "leaves.json")), join(dir, "state"));
  const sub = makeSubmitter(cfgDirect, client);
  async function onchainAttempt(label: string, callData: Hex, expect: RegExp, key = keyA) {
    const op = await buildSessionOp(client, A, callData, 100_000n);
    const signed = await key.sign(op);
    const sim = await simulateHandleOps(client, signed.op, GAS_ADDR);
    let sendErr = "";
    try {
      await sub.submit(signed.op);
    } catch (e) {
      sendErr = (e as Error).message;
    }
    check(label, !sim.ok && expect.test(sim.error) && !!sendErr, { entryPoint: sim.ok ? "accepted!" : sim.error, leafBurnedLocally: signed.leaf });
  }
  await onchainAttempt("on-chain refusal: 0.6 HYPE > maxValuePerCall 0.5", encodeExecute(friend, parseEther("0.6"), "0x"), /AA24/);
  const sesA = await readSession(client, A, keyA.root);
  const batch = Array.from({ length: 5 }, () => ({ target: friend, value: parseEther("0.45"), data: "0x" as Hex }));
  await onchainAttempt(`on-chain refusal: batch 5 x 0.45 HYPE > remaining budget ${formatEther(sesA.maxTotalValue - sesA.spentValue)}`, encodeBatch(batch), /AA24/);
  await onchainAttempt("on-chain refusal: non-whitelisted target", encodeExecute("0x000000000000000000000000000000000000cafE", 1n, "0x"), /AA24/);
  await onchainAttempt(
    "on-chain refusal: session may not call the account itself",
    encodeExecute(A, 0n, "0x"),
    /AA24/,
  );

  // 6. Expiry: session B is refused locally and on-chain after validUntil.
  cfgFor("b", { account: A, sessionPhraseFile: join(dir, "session-b.phrase") });
  c = await startMcp(join(dir, "config-b.json"));
  const bSell = await call(c, "sell_token", { token: tok.token, amount: "1", dryRun: true });
  check("session B: sell refused locally (token not whitelisted; sell needs token AND router)", bSell.isError && /whitelisted target/.test(bSell.body.error), { error: bSell.body.error });
  const bBuy = await call(c, "buy_token", { token: tok.token, amountHype: "0.01", dryRun: true });
  check("session B: buy preview OK before expiry (router only is enough)", !bBuy.isError, { secondsLeft: bBuy.body.preview?.sessionBudget?.secondsLeft });
  await test.increaseTime({ seconds: 400 });
  await test.mine({ blocks: 1 });
  const bExp = await call(c, "buy_token", { token: tok.token, amountHype: "0.01" });
  check("session B expired: refused locally", bExp.isError && /expired/.test(bExp.body.error), { error: bExp.body.error });
  const bSt = await call(c, "session_status");
  check("session_status shows expiry", !bSt.isError && bSt.body.expired === true, { validUntil: bSt.body.validUntilIso, chainTime: bSt.body.chainTime });
  await c.close();
  const treeB = sessionTreeFromPhrase(readFileSync(join(dir, "session-b.phrase"), "utf8").trim(), 10, new FileKeyStore(join(dir, "state", "tree-cache.json")));
  const keyB = new SessionKey(treeB, A, client, new FileKeyStore(join(dir, "state", "leaves.json")), join(dir, "state"));
  const dl = BigInt((await chainNow()) + 600);
  await onchainAttempt("session B expired: refused on-chain", encodeExecute(ROUTER, parseEther("0.01"), swapCalldata(tok.token, "buy", parseEther("0.01"), 0n, A, dl)), /AA22/, keyB);

  // 7. Fixed finding: the session signer chooses the gas price, so the op's maximum gas cost counts against the
  //    session budget. A self-bundled op at an absurd price is refused at validation; nothing leaves the account.
  const before = await client.getBalance({ address: A });
  const op = await buildSessionOp(client, A, encodeExecute(friend, 1n, "0x"), 100_000n);
  const price = parseEther("0.00001"); // 10,000 gwei, far above the network price
  op.gasFees = pad(numberToHex((price << 128n) | price), { size: 32 });
  const signed = await keyA.sign(op);
  const attacker = "0x00000000000000000000000000000000000a77ac" as Address;
  const attBefore = await client.getBalance({ address: attacker });
  let refusal = "";
  try {
    await createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(GAS_KEY) }).writeContract({
      address: EXTERNAL.entryPoint,
      abi: entryPoint07Abi,
      functionName: "handleOps",
      args: [[signed.op], attacker],
    });
  } catch (e) {
    refusal = (e as Error).message.match(/AA\d\d [a-z ]+/)?.[0]?.trim() ?? (e as Error).message.split("\n")[0];
  }
  const attGain = (await client.getBalance({ address: attacker })) - attBefore;
  check("on-chain refusal: session op priced above its remaining budget (gas drain fixed)", /AA24/.test(refusal) && attGain === 0n, {
    entryPoint: refusal,
    accountLostHype: formatEther(before - (await client.getBalance({ address: A }))),
    beneficiaryGainedHype: formatEther(attGain),
  });

  keyA.release();
  keyB.release();
  writeFileSync(join(MCP, "test", "last-fork-run.json"), JSON.stringify({ rpc: RPC, account: A, token: tok.token, results }, null, 2));
  console.log(`\n${results.length - failures}/${results.length} checks passed. Results: mcp/test/last-fork-run.json`);
}

main()
  .catch((e) => {
    console.error(e);
    failures++;
  })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true }); // fork-only throwaway phrases and state
    process.exit(failures ? 1 : 0);
  });
