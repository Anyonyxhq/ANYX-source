/**
 * End-to-end on a local Elysium fork (anvil on :8547, with Deploy + LaunchOnMontra already run):
 * 24-word phrase → Quantum Account → send, trade on Montra, stake (tier), gasless op, key rotation, keeper flywheel.
 *   npx tsx scripts/e2e-fork.ts
 */
import { readFileSync } from "node:fs";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  parseEther,
  formatEther,
  encodeFunctionData,
  decodeEventLog,
  erc20Abi,
  type Address,
  type Hex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import {
  elysium,
  EXTERNAL,
  poolKeyFor,
  newMnemonic,
  masterFromMnemonic,
  QuantumWallet,
  encodeExecute,
  encodeBatch,
  submitDirect,
  entryPointAbi,
  quantumHubAbi,
  quantumStakingAbi,
  quantumPaymasterAbi,
  feeCollectorAbi,
  montraRouterAbi,
  runKeeper,
  type UserOp,
} from "../src/index.js";

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8547";
const TAG = process.env.DEPLOY_TAG ?? "local-fork";
const dep = JSON.parse(readFileSync(`../contracts/deployments/${TAG}.json`, "utf8"));
const tok = JSON.parse(readFileSync(`../contracts/deployments/${TAG}-token.json`, "utf8"));
const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const client = createPublicClient({ chain, transport: http(RPC) });
const test = createTestClient({ chain, mode: "anvil", transport: http(RPC) });
const bundler = createWalletClient({
  chain,
  transport: http(RPC),
  account: mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 1 }),
});
const trader = createWalletClient({
  chain,
  transport: http(RPC),
  account: mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 2 }),
});

async function send(w: QuantumWallet, op: UserOp, label: string) {
  const signed = await w.sign(op);
  const hash = await submitDirect(bundler, signed);
  const rc = await client.waitForTransactionReceipt({ hash });
  let ok = false;
  let cost = 0n;
  for (const l of rc.logs) {
    try {
      const ev = decodeEventLog({ abi: entryPointAbi, data: l.data, topics: l.topics });
      if (ev.eventName === "UserOperationEvent") {
        ok = ev.args.success;
        cost = ev.args.actualGasCost;
      }
    } catch {}
  }
  console.log(`${ok ? "✔" : "✘"} ${label}  (tx gas ${rc.gasUsed}, op cost ${formatEther(cost)} HYPE)`);
  if (!ok) throw new Error(`${label} failed`);
}

async function main() {
  const phrase = newMnemonic();
  const master = masterFromMnemonic(phrase);
  const t0 = Date.now();
  const w = await QuantumWallet.create(master, { client, deployment: dep, height: 10 });
  console.log(`account ${w.address}  (1024 one-time keys generated in ${Date.now() - t0} ms)`);

  await test.setBalance({ address: w.address, value: parseEther("10") });
  await test.increaseTime({ seconds: 301 }); // past the launch's anti-snipe window
  await test.mine({ blocks: 1 });

  // 1. First op deploys the account (initCode) and sends HYPE.
  const friend = "0x000000000000000000000000000000000000bEEF" as Address;
  await send(w, await w.buildOp(encodeExecute(friend, parseEther("0.1"))), "deploy + send 0.1 HYPE");
  console.log("  friend balance:", formatEther(await client.getBalance({ address: friend })));

  // 2. Buy the token on Montra straight from the Quantum Account.
  const key = poolKeyFor(tok.token);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600 * 24);
  // enough for tier 3 (gasless) at the pool's price: a fresh test token, or the live token on a fork of mainnet
  const spend = parseEther(process.env.BUY_HYPE ?? "1.5");
  const buy = encodeFunctionData({
    abi: montraRouterAbi,
    functionName: "swapExactIn",
    args: [{ key, zeroForOne: true, amountIn: spend, minAmountOut: 0n, recipient: w.address, deadline }],
  });
  await send(w, await w.buildOp(encodeExecute(EXTERNAL.montra.router, spend, buy)), "buy token on Montra");
  const bal = await client.readContract({ address: tok.token, abi: erc20Abi, functionName: "balanceOf", args: [w.address] });
  console.log("  token balance:", formatEther(bal));

  // 3. Stake → tier.
  const stakeOp = encodeBatch([
    { target: tok.token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [tok.staking, bal] }) },
    { target: tok.staking, value: 0n, data: encodeFunctionData({ abi: quantumStakingAbi, functionName: "stake", args: [bal] }) },
  ]);
  await send(w, await w.buildOp(stakeOp), "approve + stake (batch)");
  const tier = await client.readContract({ address: dep.hub, abi: quantumHubAbi, functionName: "tierOf", args: [w.address] });
  console.log("  tier:", tier);

  // 4. Gasless op through the paymaster (tier 3).
  const pmDeposit = encodeFunctionData({ abi: quantumPaymasterAbi, functionName: "deposit" });
  await bundler.sendTransaction({ to: dep.paymaster, value: parseEther("1"), data: pmDeposit });
  const before = await client.getBalance({ address: w.address });
  await send(w, await w.buildOp(encodeExecute(friend, parseEther("0.05")), { sponsored: true }), "gasless send (paymaster)");
  const after = await client.getBalance({ address: w.address });
  console.log("  account paid:", formatEther(before - after), "HYPE (= only the 0.05 sent)");

  // 5. Rotate to the next key tree, then keep using the account.
  await send(w, await w.buildOp(await w.rotationCallData()), "rotate key → epoch 1");
  await send(w, await w.buildOp(encodeExecute(friend, parseEther("0.01"))), "send with epoch-1 tree");
  console.log("  keys left in epoch 1:", await w.keysLeft());

  // 6. Organic trading, then the permissionless keeper runs the flywheel.
  for (let i = 0; i < 3; i++) {
    await test.setBalance({ address: trader.account.address, value: parseEther("100") });
    const h = await trader.writeContract({
      address: EXTERNAL.montra.router,
      abi: montraRouterAbi,
      functionName: "swapExactIn",
      value: parseEther("3"),
      args: [{ key, zeroForOne: true, amountIn: parseEther("3"), minAmountOut: 0n, recipient: trader.account.address, deadline }],
    });
    await client.waitForTransactionReceipt({ hash: h });
  }
  const log = await runKeeper(client, bundler, dep.feeCollector, tok.poolId as Hex);
  log.forEach((l) => console.log("  keeper", l));
  const burned = await client.readContract({ address: dep.feeCollector, abi: feeCollectorAbi, functionName: "totalBurned" });
  const staked = await client.readContract({ address: tok.staking, abi: quantumStakingAbi, functionName: "earned", args: [w.address] });
  console.log("  tokens burned:", formatEther(burned), "| account's HYPE yield:", formatEther(staked));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
